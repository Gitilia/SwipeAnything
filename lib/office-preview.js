'use strict';

// Lightweight Office document text preview extractor — zero npm dependencies.
// Supports:
//   - OOXML / ODF zip containers (.docx, .xlsx, .xlsm, .pptx, .odt) in pure Node
//   - Legacy .doc and .rtf via macOS `textutil` (with pure-Node fallback)
//   - Legacy binary .xls / .ppt via readable UTF-16LE / ASCII text extraction

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
const MAX_EOCD_SCAN = 64 * 1024;
const MAX_CEN_SIZE = 16 * 1024 * 1024; // cap central directory allocation (16 MiB)
const MAX_MEMBER_RAW = 4 * 1024 * 1024; // cap per-member compressed read
const MAX_MEMBER_INFLATED = 16 * 1024 * 1024; // cap per-member inflated bytes
const MAX_TOTAL_INFLATED = 24 * 1024 * 1024; // cap cumulative inflated bytes across members
const MAX_TARGETS = 32;
const MAX_RTF_BYTES = 2 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 4000;
const TEXTUTIL_TIMEOUT_MS = 3000;

const OFFICE_EXT = new Set(['doc', 'docx', 'rtf', 'odt', 'xls', 'xlsx', 'xlsm', 'ppt', 'pptx']);

function decodeXmlEntities(str) {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function collapseWhitespace(str) {
  return str
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncatePreview(text, maxChars = MAX_PREVIEW_CHARS) {
  const clean = collapseWhitespace(text);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n\n… (preview truncated)`;
}

/**
 * Strictly linear-time O(N) XML element scanner using indexOf (no backtracking).
 * Returns [{ attrs, inner }] where inner === null for self-closing tags (<tag/>).
 */
function scanElements(xml, tagName, maxMatches = Infinity) {
  const results = [];
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let pos = 0;
  let cachedGt = -1;

  while (pos < xml.length && results.length < maxMatches) {
    const start = xml.indexOf(openPrefix, pos);
    if (start < 0) break;
    const afterName = start + openPrefix.length;
    const ch = xml[afterName];
    if (ch !== '>' && ch !== '/' && ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      pos = afterName;
      continue;
    }
    if (cachedGt < afterName) {
      cachedGt = xml.indexOf('>', afterName);
      if (cachedGt < 0) break;
    }
    const nextLt = xml.indexOf('<', afterName);
    if (nextLt >= 0 && nextLt < cachedGt) {
      pos = nextLt;
      continue;
    }
    const gt = cachedGt;
    const selfClosing = xml[gt - 1] === '/';
    const attrsEnd = selfClosing ? gt - 1 : gt;
    const attrs = xml.slice(afterName, attrsEnd);
    if (selfClosing) {
      results.push({ attrs, inner: null });
      pos = gt + 1;
      continue;
    }
    const closeIdx = xml.indexOf(closeTag, gt + 1);
    if (closeIdx < 0) break;
    results.push({ attrs, inner: xml.slice(gt + 1, closeIdx) });
    pos = closeIdx + closeTag.length;
  }
  return results;
}

/**
 * Read selected members from a standard ZIP container (store or deflate).
 * Returns Map<entryName, Buffer>.
 */
async function readZipMembers(absPath, matchFn, { maxTargets = MAX_TARGETS } = {}) {
  const stat = await fsp.stat(absPath);
  const fd = await fsp.open(absPath, 'r');
  try {
    const scanLen = Math.min(stat.size, MAX_EOCD_SCAN);
    const tail = Buffer.alloc(scanLen);
    await fd.read(tail, 0, scanLen, stat.size - scanLen);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === EOCD_SIG && tail.readUInt16LE(i + 20) === tail.length - i - 22) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('Not a valid Office zip container');

    const cenSize = tail.readUInt32LE(eocd + 12);
    const cenOffset = tail.readUInt32LE(eocd + 16);
    if (cenOffset === 0xffffffff || cenSize === 0xffffffff) {
      throw new Error('Zip64 containers are not supported');
    }
    if (cenSize > MAX_CEN_SIZE) {
      throw new Error('Zip central directory exceeds size limit');
    }
    if (cenOffset + cenSize > stat.size) {
      throw new Error('Invalid zip central directory bounds');
    }

    const cen = Buffer.alloc(cenSize);
    const { bytesRead: cenRead } = await fd.read(cen, 0, cenSize, cenOffset);
    if (cenRead !== cenSize) throw new Error('Truncated zip central directory');

    const targets = [];
    const seenOffsets = new Set();
    let offset = 0;
    while (offset + 46 <= cen.length && targets.length < maxTargets) {
      if (cen.readUInt32LE(offset) !== CEN_SIG) break;
      const method = cen.readUInt16LE(offset + 10);
      const compSize = cen.readUInt32LE(offset + 20);
      const uncompSize = cen.readUInt32LE(offset + 24);
      const nameLen = cen.readUInt16LE(offset + 28);
      const extraLen = cen.readUInt16LE(offset + 30);
      const commentLen = cen.readUInt16LE(offset + 32);
      const localOffset = cen.readUInt32LE(offset + 42);
      const name = cen.slice(offset + 46, offset + 46 + nameLen).toString('utf8');
      offset += 46 + nameLen + extraLen + commentLen;

      if (
        matchFn(name) &&
        !seenOffsets.has(localOffset) &&
        (method === 0 || method === 8) &&
        compSize <= MAX_MEMBER_RAW &&
        uncompSize <= MAX_MEMBER_INFLATED
      ) {
        seenOffsets.add(localOffset);
        targets.push({ name, method, compSize, localOffset });
      }
    }

    const result = new Map();
    let totalInflated = 0;
    for (const t of targets) {
      if (t.localOffset + 30 > stat.size) continue;
      const locHdr = Buffer.alloc(30);
      const { bytesRead: hdrRead } = await fd.read(locHdr, 0, 30, t.localOffset);
      if (hdrRead !== 30 || locHdr.readUInt32LE(0) !== LOC_SIG) continue;
      const locNameLen = locHdr.readUInt16LE(26);
      const locExtraLen = locHdr.readUInt16LE(28);
      const dataOffset = t.localOffset + 30 + locNameLen + locExtraLen;
      if (dataOffset + t.compSize > stat.size) continue;
      const raw = Buffer.alloc(t.compSize);
      const { bytesRead: dataRead } = await fd.read(raw, 0, t.compSize, dataOffset);
      if (dataRead !== t.compSize) continue;
      const remainingBudget = MAX_TOTAL_INFLATED - totalInflated;
      if (remainingBudget <= 0) break;
      const maxOut = Math.min(MAX_MEMBER_INFLATED, remainingBudget);
      let data;
      if (t.method === 0) {
        if (raw.length > maxOut) continue;
        data = raw;
      } else {
        try {
          data = zlib.inflateRawSync(raw, { maxOutputLength: maxOut });
        } catch {
          throw new Error('Office archive member exceeds safe decompression limit');
        }
      }
      totalInflated += data.length;
      result.set(t.name, data);
    }
    return result;
  } finally {
    await fd.close();
  }
}

async function previewDocx(absPath) {
  const members = await readZipMembers(absPath, (n) => n === 'word/document.xml');
  const buf = members.get('word/document.xml');
  if (!buf) return '';
  const xml = buf.toString('utf8');
  const text = xml
    .replace(/<w:tab\b[^<>]*\/>/g, '\t')
    .replace(/<w:br\b[^<>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<[^<>]+>/g, '');
  return truncatePreview(decodeXmlEntities(text));
}

async function previewOdt(absPath) {
  const members = await readZipMembers(absPath, (n) => n === 'content.xml');
  const buf = members.get('content.xml');
  if (!buf) return '';
  const xml = buf.toString('utf8');
  const text = xml
    .replace(/<text:tab\b[^<>]*\/>/g, '\t')
    .replace(/<text:line-break\b[^<>]*\/>/g, '\n')
    .replace(/<\/text:(?:p|h)>/g, '\n')
    .replace(/<[^<>]+>/g, '');
  return truncatePreview(decodeXmlEntities(text));
}

async function previewXlsx(absPath) {
  const members = await readZipMembers(
    absPath,
    (n) =>
      n === 'xl/workbook.xml' ||
      n === 'xl/sharedStrings.xml' ||
      /^xl\/worksheets\/sheet[1-5]\.xml$/i.test(n)
  );

  const sheetNames = [];
  if (members.has('xl/workbook.xml')) {
    const wb = members.get('xl/workbook.xml').toString('utf8');
    for (const el of scanElements(wb, 'sheet', 100)) {
      const m = el.attrs.match(/\bname="([^"]+)"/);
      if (m) sheetNames.push(decodeXmlEntities(m[1]));
    }
  }

  const sharedStrings = [];
  if (members.has('xl/sharedStrings.xml')) {
    const ss = members.get('xl/sharedStrings.xml').toString('utf8');
    for (const el of scanElements(ss, 'si')) {
      if (el.inner === null) {
        sharedStrings.push('');
        continue;
      }
      const parts = [];
      for (const t of scanElements(el.inner, 't')) {
        if (t.inner !== null) parts.push(decodeXmlEntities(t.inner));
      }
      sharedStrings.push(parts.join(''));
    }
  }

  const lines = [];
  if (sheetNames.length) {
    lines.push(`Sheets (${sheetNames.length}): ${sheetNames.join(' · ')}`);
    lines.push('');
  }

  const sheetFiles = [...members.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = parseInt(a.match(/\d+/)[0], 10);
      const nb = parseInt(b.match(/\d+/)[0], 10);
      return na - nb;
    });

  let rowsPrinted = 0;
  const maxRows = 60;
  for (const sf of sheetFiles) {
    if (rowsPrinted >= maxRows) break;
    const idx = parseInt(sf.match(/\d+/)[0], 10) - 1;
    const label = sheetNames[idx] || path.basename(sf, '.xml');
    lines.push(`=== ${label} ===`);

    const xml = members.get(sf).toString('utf8');
    for (const row of scanElements(xml, 'row')) {
      if (rowsPrinted >= maxRows) break;
      if (row.inner === null) continue;
      const cells = [];
      for (const cell of scanElements(row.inner, 'c', 64)) {
        if (cell.inner === null) continue;
        const typeMatch = cell.attrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch ? typeMatch[1] : '';
        let val = '';
        if (cellType === 's') {
          const v = scanElements(cell.inner, 'v', 1)[0];
          if (v && v.inner !== null && /^\d+$/.test(v.inner.trim())) {
            val = sharedStrings[parseInt(v.inner.trim(), 10)] || '';
          }
        } else if (cellType === 'inlineStr') {
          const t = scanElements(cell.inner, 't', 1)[0];
          if (t && t.inner !== null) val = decodeXmlEntities(t.inner);
        } else {
          const v = scanElements(cell.inner, 'v', 1)[0];
          if (v && v.inner !== null) val = decodeXmlEntities(v.inner);
        }
        val = val.replace(/\s+/g, ' ').trim();
        if (val) cells.push(val);
      }
      if (cells.length) {
        lines.push(cells.slice(0, 12).join(' | '));
        rowsPrinted += 1;
      }
    }
    lines.push('');
  }

  return truncatePreview(lines.join('\n'));
}

async function previewPptx(absPath) {
  const members = await readZipMembers(
    absPath,
    (n) => /^ppt\/slides\/slide(?:[1-9]|1[0-5])\.xml$/i.test(n),
    { maxTargets: 15 }
  );
  const slides = [...members.keys()]
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10))
    .slice(0, 15);

  const out = [];
  for (const s of slides) {
    const num = s.match(/\d+/)[0];
    const xml = members.get(s).toString('utf8');
    const paras = [];
    for (const p of scanElements(xml, 'a:p', 200)) {
      if (p.inner === null) continue;
      const chunks = [];
      for (const t of scanElements(p.inner, 'a:t')) {
        if (t.inner !== null) chunks.push(decodeXmlEntities(t.inner));
      }
      const line = chunks.join('').trim();
      if (line) paras.push(line);
    }
    if (paras.length) {
      out.push(`--- Slide ${num} ---`);
      out.push(paras.join('\n'));
      out.push('');
    }
  }
  return truncatePreview(out.join('\n'));
}

async function previewWithTextutil(absPath) {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync(
      'textutil',
      ['-convert', 'txt', '-stdout', absPath],
      { timeout: TEXTUTIL_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }
    );
    return stdout ? truncatePreview(stdout) : null;
  } catch {
    return null;
  }
}

function stripRtfBasic(raw) {
  return truncatePreview(
    raw
      .replace(/\\par[d]?\b/g, '\n')
      .replace(/\\tab\b/g, '\t')
      .replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
      .replace(/[{}]/g, '')
  );
}

const OLE_NOISE = new Set([
  'Root Entry',
  'Workbook',
  'Book',
  'SummaryInformation',
  'DocumentSummaryInformation',
  'CompObj',
  'WordDocument',
  '1Table',
  '0Table',
  'PowerPoint Document',
  'Current User',
  'Microsoft Excel',
  'Microsoft Word',
  'Arial',
  'Calibri',
  'Times New Roman',
  'Cambria',
  'Tahoma',
  'Verdana',
  'General',
]);

async function previewLegacyBinary(absPath, ext) {
  // Read up to 2 MiB and extract readable UTF-16LE and ASCII text runs.
  const fd = await fsp.open(absPath, 'r');
  try {
    const stat = await fd.stat();
    const len = Math.min(stat.size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    await fd.read(buf, 0, len, 0);

    const seen = new Set();
    const lines = [`[${ext.toUpperCase()} binary text extract]`, ''];

    // Extract UTF-16LE printable runs (how BIFF8 .xls & .doc store Unicode strings)
    const u16 = buf.toString('utf16le');
    const u16Rx = /[A-Za-z0-9][A-Za-z0-9 ,.$%/:()\-_@#&+'"!?]{3,160}/g;
    let m;
    while ((m = u16Rx.exec(u16)) !== null && lines.length < 140) {
      const s = m[0].replace(/\s+/g, ' ').trim();
      if (s.length < 4 || OLE_NOISE.has(s) || seen.has(s)) continue;
      if (!/[A-Za-z]{2}/.test(s)) continue;
      seen.add(s);
      lines.push(s);
    }

    // Supplement with ASCII printable runs if few UTF-16LE strings were found
    if (lines.length < 25) {
      const ascii = buf.toString('latin1');
      const aRx = /[A-Za-z0-9][A-Za-z0-9 ,.$%/:()\-_@#&+'"!?]{4,160}/g;
      while ((m = aRx.exec(ascii)) !== null && lines.length < 140) {
        const s = m[0].replace(/\s+/g, ' ').trim();
        if (s.length < 5 || OLE_NOISE.has(s) || seen.has(s)) continue;
        if (!/[A-Za-z]{3}/.test(s)) continue;
        seen.add(s);
        lines.push(s);
      }
    }

    return lines.length > 2 ? truncatePreview(lines.join('\n')) : '';
  } finally {
    await fd.close();
  }
}

async function extractOfficePreview(absPath) {
  const ext = path.extname(absPath).slice(1).toLowerCase();
  if (ext === 'docx') return previewDocx(absPath);
  if (ext === 'xlsx' || ext === 'xlsm') return previewXlsx(absPath);
  if (ext === 'pptx') return previewPptx(absPath);
  if (ext === 'odt') return previewOdt(absPath);
  if (ext === 'doc' || ext === 'rtf') {
    const tu = await previewWithTextutil(absPath);
    if (tu) return tu;
    if (ext === 'rtf') {
      const fd = await fsp.open(absPath, 'r');
      try {
        const stat = await fd.stat();
        const len = Math.min(stat.size, MAX_RTF_BYTES);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fd.read(buf, 0, len, 0);
        return stripRtfBasic(buf.subarray(0, bytesRead).toString('utf8'));
      } finally {
        await fd.close();
      }
    }
    return previewLegacyBinary(absPath, ext);
  }
  if (ext === 'xls' || ext === 'ppt') {
    return previewLegacyBinary(absPath, ext);
  }
  return '';
}

module.exports = { OFFICE_EXT, extractOfficePreview, MAX_PREVIEW_CHARS };
