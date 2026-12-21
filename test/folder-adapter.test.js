'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FolderAdapter } = require('../adapters/folder');

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-test-'));
  fs.writeFileSync(path.join(dir, 'keep-me.txt'), 'hello world');
  fs.writeFileSync(path.join(dir, 'reject-me.txt'), 'bye world');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'nested.txt'), 'nested');
  return dir;
}

test('list() finds top-level files and skips dotfiles/hidden trash dir', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const items = await adapter.list();
  const titles = items.map((i) => i.title).sort();
  assert.deepEqual(titles, ['keep-me.txt', 'reject-me.txt']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('list() with recursive:true includes subfolders', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '', recursive: true });
  await adapter.init();
  const items = await adapter.list();
  assert.ok(items.some((i) => i.title === 'nested.txt' && i.subtitle === 'sub'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('list() filters by extension allowlist', async () => {
  const dir = makeFixture();
  fs.writeFileSync(path.join(dir, 'photo.png'), 'not-really-a-png');
  const adapter = new FolderAdapter({ folderPath: dir, extensions: 'png' });
  await adapter.init();
  const items = await adapter.list();
  assert.deepEqual(items.map((i) => i.title), ['photo.png']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('list() sets previewType for video, audio, csv, pdf, raw, and unknown binary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-preview-'));
  fs.writeFileSync(path.join(dir, 'clip.mp4'), 'fake-mp4-bytes');
  fs.writeFileSync(path.join(dir, 'clip.MOV'), 'fake-mov-bytes'); // case-insensitive
  fs.writeFileSync(path.join(dir, 'song.mp3'), 'fake-mp3-bytes');
  fs.writeFileSync(path.join(dir, 'rows.csv'), 'a,b\n1,2\n');
  fs.writeFileSync(path.join(dir, 'scan.pdf'), '%PDF-1.0');
  fs.writeFileSync(path.join(dir, 'shot.dng'), 'fake-dng');
  fs.writeFileSync(path.join(dir, 'shot.CR2'), 'fake-cr2');
  fs.writeFileSync(path.join(dir, 'bundle.zip'), 'PK\x03\x04');
  fs.writeFileSync(path.join(dir, 'sheet.xlsx'), 'PK\x03\x04-not-really-xlsx');
  fs.writeFileSync(path.join(dir, 'photo.webp'), 'fake-webp');
  fs.writeFileSync(path.join(dir, 'blob.bin'), 'unknown-binary');
  fs.writeFileSync(path.join(dir, 'old.WMV'), 'fake-wmv'); // no browser playback, still a video
  fs.writeFileSync(path.join(dir, 'dvd.mpg'), 'fake-mpg');

  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const byTitle = Object.fromEntries((await adapter.list()).map((i) => [i.title, i.previewType]));

  assert.equal(byTitle['clip.mp4'], 'video');
  assert.equal(byTitle['clip.MOV'], 'video');
  assert.equal(byTitle['song.mp3'], 'audio');
  assert.equal(byTitle['rows.csv'], 'text');
  assert.equal(byTitle['scan.pdf'], 'pdf');
  assert.equal(byTitle['shot.dng'], 'image');
  assert.equal(byTitle['shot.CR2'], 'image');
  assert.equal(byTitle['bundle.zip'], 'archive');
  assert.equal(byTitle['photo.webp'], 'image');
  assert.equal(byTitle['sheet.xlsx'], 'text');
  assert.equal(byTitle['blob.bin'], 'none');
  assert.equal(byTitle['old.WMV'], 'video');
  assert.equal(byTitle['dvd.mpg'], 'video');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('list() marks non-browser video containers as not playable in the browser', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-video-'));
  fs.writeFileSync(path.join(dir, 'clip.mp4'), 'fake-mp4-bytes');
  fs.writeFileSync(path.join(dir, 'old.wmv'), 'fake-wmv-bytes');
  fs.writeFileSync(path.join(dir, 'dvd.MPG'), 'fake-mpg-bytes');

  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const byTitle = Object.fromEntries((await adapter.list()).map((i) => [i.title, i]));

  assert.equal(byTitle['old.wmv'].previewType, 'video');
  assert.equal(byTitle['old.wmv'].browserPlayable, false);
  assert.equal(byTitle['dvd.MPG'].previewType, 'video');
  assert.equal(byTitle['dvd.MPG'].browserPlayable, false);
  assert.equal(byTitle['clip.mp4'].previewType, 'video');
  assert.equal(byTitle['clip.mp4'].browserPlayable, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('list() classifies iWork, ODF, design images, epub, email/markup text, and extra audio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-more-types-'));
  const fixtures = [
    // Apple iWork + ODF -> Quick Look image preview
    'doc.pages', 'budget.numbers', 'deck.key', 'calc.ods', 'slides.odp',
    // Extra images & design files
    'art.psd', 'logo.ai', 'vec.eps', 'fav.ico', 'pic.jp2', 'pic.jxl',
    // Ebook -> Quick Look cover preview
    'book.epub',
    // Email / calendar / markup / config / scripts -> plain text preview
    'msg.eml', 'invite.ics', 'contact.vcf',
    'page.html', 'old.htm', 'cfg.xml', 'app.ini', 'nginx.conf', 'app.toml',
    'run.sh', 'mod.py', 'app.js', 'index.ts', 'style.css', 'query.sql',
    // Extra audio
    'voice.opus', 'track.aiff', 'clip.aif', 'old.wma', 'memo.amr',
  ];
  for (const name of fixtures) {
    fs.writeFileSync(path.join(dir, name), 'fixture-bytes');
  }

  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const byTitle = Object.fromEntries((await adapter.list()).map((i) => [i.title, i]));

  for (const name of ['doc.pages', 'budget.numbers', 'deck.key', 'calc.ods', 'slides.odp',
    'art.psd', 'logo.ai', 'vec.eps', 'fav.ico', 'pic.jp2', 'pic.jxl', 'book.epub']) {
    assert.equal(byTitle[name].previewType, 'image', name);
  }
  for (const name of ['msg.eml', 'invite.ics', 'contact.vcf', 'page.html', 'old.htm', 'cfg.xml',
    'app.ini', 'nginx.conf', 'app.toml', 'run.sh', 'mod.py', 'app.js', 'index.ts', 'style.css', 'query.sql']) {
    assert.equal(byTitle[name].previewType, 'text', name);
  }
  for (const name of ['voice.opus', 'track.aiff', 'clip.aif']) {
    assert.equal(byTitle[name].previewType, 'audio', name);
    assert.equal(byTitle[name].browserPlayable, true, name);
  }
  for (const name of ['old.wma', 'memo.amr']) {
    assert.equal(byTitle[name].previewType, 'audio', name);
    assert.equal(byTitle[name].browserPlayable, false, name);
  }

  fs.rmSync(dir, { recursive: true, force: true });
});

test('reject moves the file to the trash dir, undo restores it', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const items = await adapter.list();
  const target = items.find((i) => i.title === 'reject-me.txt');

  const record = await adapter.applyAction(target, 'reject');
  assert.equal(record.type, 'move');
  assert.ok(!fs.existsSync(path.join(dir, 'reject-me.txt')));
  assert.ok(fs.existsSync(record.to));

  const trash = await adapter.describeTrash();
  assert.equal(trash.count, 1);

  await adapter.undo(record);
  assert.ok(fs.existsSync(path.join(dir, 'reject-me.txt')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('keep and skip have no filesystem effect', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const items = await adapter.list();
  const target = items[0];
  const keepRecord = await adapter.applyAction(target, 'keep');
  const skipRecord = await adapter.applyAction(target, 'skip');
  assert.equal(keepRecord, null);
  assert.equal(skipRecord, null);
  assert.ok(fs.existsSync(path.join(dir, target.title)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('emptyTrash permanently deletes trashed files', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const items = await adapter.list();
  const target = items.find((i) => i.title === 'reject-me.txt');
  await adapter.applyAction(target, 'reject');
  assert.equal((await adapter.describeTrash()).count, 1);
  await adapter.emptyTrash();
  assert.equal((await adapter.describeTrash()).count, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('streamPreview rejects item ids that escape the folder', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const evilId = Buffer.from('../../etc/passwd').toString('base64url');
  const fakeRes = { sendFile: () => assert.fail('should not have sent a file'), type: () => {} };
  await assert.rejects(() => adapter.streamPreview(evilId, fakeRes), /Invalid item id/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('streamPreview serves an existing file via res.sendFile', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const items = await adapter.list();
  const target = items[0];
  let sentPath = null;
  const fakeRes = { sendFile: (p) => (sentPath = p), type: () => {} };
  const handled = await adapter.streamPreview(target.id, fakeRes);
  assert.equal(handled, true);
  assert.equal(sentPath, path.join(dir, target.title));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('streamPreview sets MIME overrides for opus, aiff, and ico', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-mime-'));
  fs.writeFileSync(path.join(dir, 'voice.opus'), 'fake-opus');
  fs.writeFileSync(path.join(dir, 'track.aiff'), 'fake-aiff');
  fs.writeFileSync(path.join(dir, 'fav.ico'), 'fake-ico');

  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const byTitle = Object.fromEntries((await adapter.list()).map((i) => [i.title, i]));

  for (const [name, expectedType] of [
    ['voice.opus', 'audio/ogg'],
    ['track.aiff', 'audio/aiff'],
    ['fav.ico', 'image/x-icon'],
  ]) {
    let gotType = null;
    let sentPath = null;
    const fakeRes = { type: (t) => (gotType = t), sendFile: (p) => (sentPath = p) };
    const handled = await adapter.streamPreview(byTitle[name].id, fakeRes);
    assert.equal(handled, true, name);
    assert.equal(gotType, expectedType, name);
    assert.equal(sentPath, path.join(dir, name), name);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('init() throws a clear error for a missing folder', async () => {
  const adapter = new FolderAdapter({ folderPath: '/definitely/does/not/exist' });
  await assert.rejects(() => adapter.init(), /Folder not found/);
});

test('getActions() adds organize actions only for configured destination keys', async () => {
  const dir = makeFixture();
  const destA = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-dest-a-'));
  const destB = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-dest-b-'));
  const adapter = new FolderAdapter({
    folderPath: dir,
    extensions: '',
    destinations: {
      1: { path: destA, label: 'Vacation' },
      7: destB,
    },
  });
  await adapter.init();
  const actions = adapter.getActions();
  assert.ok(actions.some((a) => a.id === 'keep'));
  assert.ok(actions.some((a) => a.id === 'move-1' && a.label === 'Vacation' && a.key === '1'));
  assert.ok(actions.some((a) => a.id === 'move-7' && a.key === '7'));
  assert.equal(actions.filter((a) => a.group === 'organize').length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(destA, { recursive: true, force: true });
  fs.rmSync(destB, { recursive: true, force: true });
});

test('move-N moves the file into the destination folder and undo restores it', async () => {
  const dir = makeFixture();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-dest-'));
  const adapter = new FolderAdapter({
    folderPath: dir,
    extensions: '',
    destinations: { 2: { path: dest, label: 'Work' } },
  });
  await adapter.init();
  const items = await adapter.list();
  const target = items.find((i) => i.title === 'keep-me.txt');
  const record = await adapter.applyAction(target, 'move-2');
  assert.equal(record.type, 'move');
  assert.equal(record.destKey, '2');
  assert.ok(!fs.existsSync(path.join(dir, 'keep-me.txt')));
  assert.ok(fs.existsSync(path.join(dest, 'keep-me.txt')));
  await adapter.undo(record);
  assert.ok(fs.existsSync(path.join(dir, 'keep-me.txt')));
  assert.ok(!fs.existsSync(path.join(dest, 'keep-me.txt')));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dest, { recursive: true, force: true });
});

test('list() skips destination folders that sit inside the source tree', async () => {
  const dir = makeFixture();
  const nestedDest = path.join(dir, 'sorted');
  fs.mkdirSync(nestedDest);
  fs.writeFileSync(path.join(nestedDest, 'already-sorted.txt'), 'done');
  const adapter = new FolderAdapter({
    folderPath: dir,
    extensions: '',
    recursive: true,
    destinations: { 0: { path: nestedDest, label: 'Sorted' } },
  });
  await adapter.init();
  const titles = (await adapter.list()).map((i) => i.title);
  assert.ok(!titles.includes('already-sorted.txt'));
  assert.ok(titles.includes('keep-me.txt'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('move-N refuses an unconfigured key', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '', destinations: {} });
  await adapter.init();
  const items = await adapter.list();
  await assert.rejects(() => adapter.applyAction(items[0], 'move-3'), /No destination configured/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('getDetails() returns path, size, and type fields', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
  await adapter.init();
  const items = await adapter.list();
  const target = items.find((i) => i.title === 'keep-me.txt');
  const details = await adapter.getDetails(target.id);
  const labels = details.fields.map((f) => f.label);
  assert.ok(labels.includes('Path'));
  assert.ok(labels.includes('Size'));
  assert.ok(labels.includes('Type'));
  assert.equal(details.path, path.join(dir, 'keep-me.txt'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('uiHints() reflects showDetailsByDefault', async () => {
  const dir = makeFixture();
  const adapter = new FolderAdapter({ folderPath: dir, extensions: '', showDetailsByDefault: true });
  await adapter.init();
  assert.deepEqual(adapter.uiHints(), { showDetailsByDefault: true, supportsDetails: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('constructor rejects unsafe trashDirName values (., .., slashes)', () => {
  const dir = makeFixture();
  for (const bad of ['.', '..', '../escape', 'a/b', 'a\\b']) {
    assert.throws(() => new FolderAdapter({ folderPath: dir, trashDirName: bad }), /Invalid trash folder name/);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('list() skips broken symlinks, directory symlinks, and escaping symlinks; streamPreview blocks symlink escape', async () => {
  const dir = makeFixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-outside-'));
  const secretFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(secretFile, 'top-secret');
  const outsideDir = path.join(outside, 'subdir');
  fs.mkdirSync(outsideDir);

  fs.symlinkSync(secretFile, path.join(dir, 'escape.txt'));
  fs.symlinkSync(path.join(dir, 'does-not-exist.txt'), path.join(dir, 'broken.txt'));
  fs.symlinkSync(outsideDir, path.join(dir, 'dirlink'));

  try {
    const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
    await adapter.init();
    const titles = (await adapter.list()).map((i) => i.title).sort();
    assert.deepEqual(titles, ['keep-me.txt', 'reject-me.txt']);

    const escapeId = Buffer.from('escape.txt').toString('base64url');
    const fakeRes = { sendFile: () => assert.fail('must not serve escaping symlink'), type: () => {} };
    await assert.rejects(() => adapter.streamPreview(escapeId, fakeRes), /Invalid item id/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('list() does not hide subfolders when an organize destination is an ancestor of folderPath', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-ancestor-'));
  const inbox = path.join(parent, 'inbox');
  const nested = path.join(inbox, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'top.txt'), 'top');
  fs.writeFileSync(path.join(nested, 'deep.txt'), 'deep');

  try {
    const adapter = new FolderAdapter({
      folderPath: inbox,
      extensions: '',
      recursive: true,
      destinations: { 1: { path: parent, label: 'Parent' } },
    });
    await adapter.init();
    const titles = (await adapter.list()).map((i) => i.title).sort();
    assert.deepEqual(titles, ['deep.txt', 'top.txt']);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('streamPreview forces text/plain + sandbox CSP + nosniff for .html files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-xss-'));
  fs.writeFileSync(path.join(dir, 'poc.html'), '<script>alert(1)</script>');
  try {
    const adapter = new FolderAdapter({ folderPath: dir, extensions: '' });
    await adapter.init();
    const [item] = await adapter.list();
    const headers = {};
    let contentType = null;
    let sentPath = null;
    const fakeRes = {
      setHeader: (k, v) => (headers[k.toLowerCase()] = v),
      type: (t) => (contentType = t),
      sendFile: (p) => (sentPath = p),
    };
    const handled = await adapter.streamPreview(item.id, fakeRes);
    assert.equal(handled, true);
    assert.equal(contentType, 'text/plain; charset=utf-8');
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.match(headers['content-security-policy'], /sandbox/);
    assert.equal(sentPath, path.join(dir, 'poc.html'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
