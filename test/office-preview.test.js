'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { extractOfficePreview } = require('../lib/office-preview');
const { FolderAdapter } = require('../adapters/folder');

function writeZip(destPath, files) {
  // Build a valid deflate-compressed zip archive for OOXML tests.
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const n = Buffer.from(name, 'utf8');

    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(8, 8); // deflate
    loc.writeUInt32LE(comp.length, 18);
    loc.writeUInt32LE(raw.length, 22);
    loc.writeUInt16LE(n.length, 26);
    locals.push(loc, n, comp);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(8, 10); // deflate
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(n.length, 28);
    cen.writeUInt32LE(offset, 42);
    centrals.push(cen, n);

    offset += 30 + n.length + comp.length;
  }

  const cenBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  fs.writeFileSync(destPath, Buffer.concat([...locals, cenBuf, eocd]));
}

test('extractOfficePreview extracts paragraphs from .docx', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-office-'));
  try {
    const p = path.join(dir, 'letter.docx');
    writeZip(p, {
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>Hello Tenant &amp; Welcome</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>Garbage day is Tuesday.</w:t></w:r></w:p></w:body></w:document>',
    });
    const text = await extractOfficePreview(p);
    assert.match(text, /Hello Tenant & Welcome/);
    assert.match(text, /Garbage day is Tuesday\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractOfficePreview extracts sheet names and cells from .xlsx', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-office-'));
  try {
    const p = path.join(dir, 'budget.xlsx');
    writeZip(p, {
      'xl/workbook.xml': '<workbook><sheets><sheet name="Sample Budget" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>Location</t></si><si><t>123 Example St</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>1000</v></c></row>' +
        '</sheetData></worksheet>',
    });
    const text = await extractOfficePreview(p);
    assert.match(text, /Sample Budget/);
    assert.match(text, /Location \| Amount/);
    assert.match(text, /123 Example St \| 1000/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractOfficePreview handles self-closing <si/> and <c .../> tags in .xlsx', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-office-xml-'));
  try {
    const p = path.join(dir, 'sparse.xlsx');
    writeZip(p, {
      'xl/workbook.xml': '<workbook><sheets><sheet name="Sparse" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si/><si><t>Widget</t></si><si><t>Gadget</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" s="5"/><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>InStock</t></is></c></row>' +
        '<row r="2"><c r="A2" s="2"/><c r="B2" t="s"><v>2</v></c><c r="C2"><v>42</v></c></row>' +
        '</sheetData></worksheet>',
    });
    const text = await extractOfficePreview(p);
    assert.match(text, /Widget \| InStock/);
    assert.match(text, /Gadget \| 42/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractOfficePreview rejects crafted EOCD bounds and zip bombs safely', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-office-dos-'));
  try {
    // 1. 22-byte EOCD claiming a 2 GiB central directory
    const badEocd = path.join(dir, 'huge-cen.docx');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt32LE(0x7fffffff, 12); // cenSize
    eocd.writeUInt32LE(0, 16); // cenOffset
    fs.writeFileSync(badEocd, eocd);
    await assert.rejects(() => extractOfficePreview(badEocd), /size limit|bounds/i);

    // 2. Deflate bomb: header claims uncompSize=100, actual stream inflates to >16 MiB
    const bombPath = path.join(dir, 'bomb.docx');
    const bigRaw = Buffer.alloc(18 * 1024 * 1024, 0x41);
    const comp = zlib.deflateRawSync(bigRaw);
    const nameBuf = Buffer.from('word/document.xml', 'utf8');
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(8, 8);
    loc.writeUInt32LE(comp.length, 18);
    loc.writeUInt32LE(100, 22); // spoofed small uncompSize
    loc.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(100, 24); // spoofed small uncompSize
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(0, 42);
    const cenOffset = 30 + nameBuf.length + comp.length;
    const cenBuf = Buffer.concat([cen, nameBuf]);
    const bombEocd = Buffer.alloc(22);
    bombEocd.writeUInt32LE(0x06054b50, 0);
    bombEocd.writeUInt16LE(1, 8);
    bombEocd.writeUInt16LE(1, 10);
    bombEocd.writeUInt32LE(cenBuf.length, 12);
    bombEocd.writeUInt32LE(cenOffset, 16);
    fs.writeFileSync(bombPath, Buffer.concat([loc, nameBuf, comp, cenBuf, bombEocd]));
    await assert.rejects(() => extractOfficePreview(bombPath), /decompression limit/i);

    // 3. Unclosed tag flood must run in strictly linear time (no ReDoS)
    const redosPath = path.join(dir, 'redos.xlsx');
    writeZip(redosPath, {
      'xl/workbook.xml': '<workbook><sheets><sheet name="Flood" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst>' + '<si>'.repeat(50000) + '</sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData>' + '<row>'.repeat(50000) + '</sheetData></worksheet>',
    });
    const t0 = Date.now();
    await extractOfficePreview(redosPath);
    assert.ok(Date.now() - t0 < 2000, 'linear XML scan must finish quickly on unclosed tags');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractOfficePreview extracts slide text from .pptx', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-office-'));
  try {
    const p = path.join(dir, 'deck.pptx');
    writeZip(p, {
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Q4 Overview</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Action Items</a:t></a:r></a:p></p:sld>',
    });
    const text = await extractOfficePreview(p);
    assert.match(text, /--- Slide 1 ---/);
    assert.match(text, /Q4 Overview/);
    assert.match(text, /--- Slide 2 ---/);
    assert.match(text, /Action Items/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FolderAdapter marks Office extensions as previewType text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-office-'));
  try {
    writeZip(path.join(dir, 'note.docx'), {
      'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Body text</w:t></w:r></w:p></w:body></w:document>',
    });
    fs.writeFileSync(path.join(dir, 'legacy.rtf'), '{\\rtf1\\ansi Hello RTF\\par Second line}');

    const adapter = new FolderAdapter({ folderPath: dir, extensions: 'docx,rtf' });
    await adapter.init();
    const items = await adapter.list();
    assert.equal(items.length, 2);
    for (const item of items) {
      assert.equal(item.previewType, 'text');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
