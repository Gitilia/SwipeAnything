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
      'xl/workbook.xml': '<workbook><sheets><sheet name="Rentals 2024" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>Property</t></si><si><t>153 Niagara</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Rent</t></is></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>2400</v></c></row>' +
        '</sheetData></worksheet>',
    });
    const text = await extractOfficePreview(p);
    assert.match(text, /Rentals 2024/);
    assert.match(text, /Property \| Rent/);
    assert.match(text, /153 Niagara \| 2400/);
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
