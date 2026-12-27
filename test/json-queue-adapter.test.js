'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JsonQueueAdapter } = require('../adapters/json-queue');

function makeQueue(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-jq-'));
  const file = path.join(dir, 'queue.json');
  fs.writeFileSync(file, JSON.stringify(doc));
  return { dir, file };
}

const DOC = {
  title: 'Demo',
  actions: [
    { id: 'keep', label: 'Looks right', key: 'ArrowRight', direction: 'right' },
    { id: 'flag', label: 'Flag', key: 'ArrowLeft', direction: 'left' },
    { id: 'skip', label: 'Skip', key: 'ArrowDown', direction: 'down' },
    { id: 'to-a', label: 'Bucket A', key: '1', group: 'organize' },
  ],
  items: [
    { id: 'r1', title: 'Row one', subtitle: 'first', meta: { amount: '10.00' }, text: 'body one', details: [{ label: 'Note', value: 'x' }] },
    { id: 'r2', title: 'Row two' },
  ],
};

test('list() returns cards and actions from the file', async () => {
  const { dir, file } = makeQueue(DOC);
  const adapter = new JsonQueueAdapter({ queueFile: file });
  await adapter.init();
  const items = await adapter.list();
  assert.deepEqual(items.map((i) => i.id), ['r1', 'r2']);
  assert.equal(items[0].previewType, 'text');
  assert.equal(items[1].previewType, 'none');
  assert.deepEqual(adapter.getActions().map((a) => a.id), ['keep', 'flag', 'skip', 'to-a']);
  assert.match(adapter.describeSource(), /Demo/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('applyAction appends a decision; decided items are hidden on the next list()', async () => {
  const { dir, file } = makeQueue(DOC);
  const adapter = new JsonQueueAdapter({ queueFile: file });
  await adapter.init();
  const [first] = await adapter.list();
  await adapter.applyAction(first, 'to-a');
  const decisions = await adapter.readDecisions();
  assert.equal(decisions.get('r1').action, 'to-a');
  const again = new JsonQueueAdapter({ queueFile: file });
  await again.init();
  assert.deepEqual((await again.list()).map((i) => i.id), ['r2']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('undo removes the decision line', async () => {
  const { dir, file } = makeQueue(DOC);
  const adapter = new JsonQueueAdapter({ queueFile: file });
  await adapter.init();
  const [first] = await adapter.list();
  const rec = await adapter.applyAction(first, 'keep');
  await adapter.undo(rec);
  assert.equal((await adapter.readDecisions()).size, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hideDecided:false keeps decided items in the queue', async () => {
  const { dir, file } = makeQueue(DOC);
  const adapter = new JsonQueueAdapter({ queueFile: file, hideDecided: false });
  await adapter.init();
  const [first] = await adapter.list();
  await adapter.applyAction(first, 'keep');
  assert.equal((await adapter.list()).length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('streamPreview sends the card text; getDetails returns fields', async () => {
  const { dir, file } = makeQueue(DOC);
  const adapter = new JsonQueueAdapter({ queueFile: file });
  await adapter.init();
  await adapter.list();
  let sent = null;
  const res = { set() { return this; }, type() { return this; }, send(body) { sent = body; return this; } };
  assert.equal(await adapter.streamPreview('r1', res), true);
  assert.equal(sent, 'body one');
  assert.equal(await adapter.streamPreview('r2', res), false);
  const details = await adapter.getDetails('r1');
  assert.deepEqual(details.fields, [{ label: 'Note', value: 'x' }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('init() rejects reserved or duplicate keys and missing items', async () => {
  const reserved = makeQueue({ actions: [{ id: 'a', label: 'A', key: 'i' }], items: [] });
  await assert.rejects(new JsonQueueAdapter({ queueFile: reserved.file }).init(), /reserved/);
  const dup = makeQueue({ actions: [{ id: 'a', label: 'A', key: '1' }, { id: 'b', label: 'B', key: '1' }], items: [] });
  await assert.rejects(new JsonQueueAdapter({ queueFile: dup.file }).init(), /Duplicate action key/);
  const noItems = makeQueue({ actions: [] });
  await assert.rejects(new JsonQueueAdapter({ queueFile: noItems.file }).init(), /items/);
  for (const d of [reserved, dup, noItems]) fs.rmSync(d.dir, { recursive: true, force: true });
});

test('filter: words, key:value on meta, and -exclude', async () => {
  const doc = {
    actions: [],
    filters: [{ label: 'Tier 1', query: 'tier:1' }],
    items: [
      { id: 'a', title: '2024-01-02 · ExampleStore cereal', meta: { tier: 1, now: 'Other', Category: 'Pantry' }, text: 'groceries' },
      { id: 'b', title: '2025-03-04 · CleanCo', meta: { tier: 2, now: 'AcmeCo', Category: 'Office' } },
      { id: 'c', title: '2024-05-06 · Coffee', meta: { tier: 3, now: 'General-Expenses' } },
    ],
  };
  const { dir, file } = makeQueue(doc);
  const run = async (filter) => {
    const adapter = new JsonQueueAdapter({ queueFile: file, filter });
    await adapter.init();
    return (await adapter.list()).map((i) => i.id);
  };
  assert.deepEqual(await run('tier:1'), ['a']);
  assert.deepEqual(await run('now:acmeco'), ['b']);
  assert.deepEqual(await run('category:office'), ['b']);
  assert.deepEqual(await run('2024'), ['a', 'c']);
  assert.deepEqual(await run('2024 -examplestore'), ['c']);
  assert.deepEqual(await run('title:cleanco'), ['b']);
  assert.deepEqual(await run(''), ['a', 'b', 'c']);
  const adapter = new JsonQueueAdapter({ queueFile: file, filter: 'tier:1' });
  await adapter.init();
  const hints = adapter.uiHints();
  assert.equal(hints.supportsFilter, true);
  assert.equal(hints.filter, 'tier:1');
  assert.deepEqual(hints.filterPresets, [{ label: 'Tier 1', query: 'tier:1' }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('image-text previewType and streamThumbnail serve images inside queue dir only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-jq-img-'));
  const imgDir = path.join(dir, 'images');
  fs.mkdirSync(imgDir);
  const imgPath = path.join(imgDir, 'cover.jpg');
  fs.writeFileSync(imgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const outsidePath = path.join(os.tmpdir(), `outside-${Date.now()}.jpg`);
  fs.writeFileSync(outsidePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const file = path.join(dir, 'queue.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      items: [
        { id: 'both', title: 'Book', text: 'Blurb', image: 'images/cover.jpg' },
        { id: 'imgonly', title: 'Photo', image: imgPath },
        { id: 'escape', title: 'Escape', text: 'Nope', image: outsidePath },
      ],
    })
  );

  const adapter = new JsonQueueAdapter({ queueFile: file });
  await adapter.init();
  const items = await adapter.list();
  assert.equal(items.find((i) => i.id === 'both').previewType, 'image-text');
  assert.equal(items.find((i) => i.id === 'imgonly').previewType, 'image');

  const { PassThrough } = require('node:stream');
  const makeRes = () => {
    const out = new PassThrough();
    const chunks = [];
    out.on('data', (c) => chunks.push(c));
    out.headers = {};
    out.set = (k, v) => { out.headers[k] = v; return out; };
    out.type = (m) => { out.mime = m; return out; };
    out.body = () => Buffer.concat(chunks);
    return out;
  };

  const resOk = makeRes();
  assert.equal(await adapter.streamThumbnail('both', resOk), true);
  assert.equal(resOk.mime, 'image/jpeg');
  assert.deepEqual(resOk.body(), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const resAbs = makeRes();
  assert.equal(await adapter.streamThumbnail('imgonly', resAbs), true);

  const resEscape = makeRes();
  assert.equal(await adapter.streamThumbnail('escape', resEscape), false);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outsidePath, { force: true });
});

test('excludeDecisionsFile hides only partner-claimed actions while keeping partner passes visible', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-jq-pair-'));
  const file = path.join(dir, 'books.json');
  const aliceDec = path.join(dir, 'alice.decisions.jsonl');
  const bobDec = path.join(dir, 'bob.decisions.jsonl');
  fs.writeFileSync(
    file,
    JSON.stringify({
      title: 'Shared Books',
      items: [
        { id: 'b1', title: 'Claimed by Alice', text: 'x' },
        { id: 'b2', title: 'Passed by Alice', text: 'y' },
        { id: 'b3', title: 'Untouched', text: 'z' },
      ],
    })
  );

  const alice = new JsonQueueAdapter({
    queueFile: file,
    decisionsFile: aliceDec,
    excludeDecisionsFile: bobDec,
    excludeActions: ['claim'],
    titleOverride: 'Books → Alice',
  });
  const bob = new JsonQueueAdapter({
    queueFile: file,
    decisionsFile: bobDec,
    excludeDecisionsFile: aliceDec,
    excludeActions: ['claim'],
    titleOverride: 'Books → Bob',
  });
  await alice.init();
  await bob.init();

  assert.equal(bob.describeSource(), 'Books → Bob (JSON queue)');

  const recClaim = await alice.applyAction({ id: 'b1' }, 'claim');
  await alice.applyAction({ id: 'b2' }, 'pass');

  // Alice hid both b1 and b2; Bob sees b2 (Alice passed) and b3, NOT b1 (Alice claimed)
  assert.deepEqual((await alice.list()).map((i) => i.id), ['b3']);
  assert.deepEqual((await bob.list()).map((i) => i.id), ['b2', 'b3']);

  // If Alice undoes claiming b1, it reappears for both
  await alice.undo(recClaim);
  assert.deepEqual((await bob.list()).map((i) => i.id), ['b1', 'b2', 'b3']);

  // Notes are persisted in the JSONL decision record and uiHints enables note input
  assert.equal(alice.uiHints().supportsNotes, true);
  const recWithNote = await alice.applyAction({ id: 'b3' }, 'claim', { note: 'focus on ch 3' });
  assert.equal(recWithNote.note, 'focus on ch 3');
  const latest = await alice.readDecisions();
  assert.equal(latest.get('b3').note, 'focus on ch 3');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('links sanitization and streamSource containment serve books safely', async () => {
  const { PassThrough } = require('stream');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-jq-src-'));
  const booksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-books-'));
  const outsidePdf = path.join(os.tmpdir(), `outside-book-${Date.now()}.pdf`);
  const unicodePdf = 'Crème Brûlée — Chef’s Edition.pdf';
  fs.writeFileSync(path.join(booksRoot, 'demo.pdf'), Buffer.from('%PDF-1.4\n'));
  fs.writeFileSync(path.join(booksRoot, unicodePdf), Buffer.from('%PDF-1.4\n'));
  fs.writeFileSync(path.join(booksRoot, 'demo.epub'), Buffer.from('PK\x03\x04'));
  fs.writeFileSync(path.join(booksRoot, 'secret.env'), 'SECRET=1\n');
  fs.symlinkSync(path.join(booksRoot, 'secret.env'), path.join(booksRoot, 'fake.pdf'));
  fs.writeFileSync(outsidePdf, Buffer.from('%PDF-1.4\n'));

  const file = path.join(dir, 'recipes.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      title: 'Recipes',
      // Untrusted queue-file sourceRoot must NOT widen allowedRoots
      sourceRoot: '/',
      items: [
        {
          id: 'r1',
          title: 'Soup',
          text: 'Recipe text',
          sourceFile: 'demo.pdf',
          links: [
            { label: 'Books', url: 'https://books.example.com/item/123' },
            { label: 'PDF', url: '/api/source/r1#page=4' },
            { label: 'Bad', url: 'javascript:alert(1)' },
          ],
          details: [
            { label: 'Read', value: 'Open', url: 'https://books.example.com/item/123' },
            { label: 'Bad', value: 'XSS', url: 'javascript:alert(1)' },
          ],
        },
        { id: 'r2', title: 'Cake', text: 'Cake text', sourceFile: 'demo.epub' },
        { id: 'r3', title: 'Escape', text: 'No', sourceFile: outsidePdf },
        { id: 'r4', title: 'Unicode', text: 'U', sourceFile: unicodePdf },
        { id: 'r5', title: 'SymlinkSecret', text: 'S', sourceFile: 'fake.pdf' },
      ],
    })
  );

  const adapter = new JsonQueueAdapter({ queueFile: file, sourceRoot: booksRoot });
  await adapter.init();
  const items = await adapter.list();
  assert.deepEqual(items[0].links, [
    { label: 'Books', url: 'https://books.example.com/item/123' },
    { label: 'PDF', url: '/api/source/r1#page=4' },
  ]);

  const details = await adapter.getDetails('r1');
  assert.equal(details.fields[0].url, 'https://books.example.com/item/123');
  assert.equal(details.fields[1].url, undefined);

  const makeRes = () => {
    const out = new PassThrough();
    const chunks = [];
    out.on('data', (c) => chunks.push(c));
    out.headers = {};
    out.set = (k, v) => { out.headers[k] = v; return out; };
    out.type = (m) => { out.mime = m; return out; };
    out.body = () => Buffer.concat(chunks);
    return out;
  };

  const pdfRes = makeRes();
  assert.equal(await adapter.streamSource('r1', pdfRes), true);
  assert.equal(pdfRes.mime, 'application/pdf');
  assert.match(pdfRes.headers['Content-Disposition'], /^inline; filename="demo\.pdf"; filename\*=UTF-8''demo\.pdf$/);
  assert.equal(pdfRes.headers['Content-Security-Policy'], "default-src 'none'; object-src 'self'; frame-ancestors 'self'");

  const epubRes = makeRes();
  assert.equal(await adapter.streamSource('r2', epubRes), true);
  assert.equal(epubRes.mime, 'application/epub+zip');
  assert.match(epubRes.headers['Content-Disposition'], /^attachment; filename="demo\.epub"; filename\*=UTF-8''demo\.epub$/);

  // Untrusted _doc.sourceRoot: "/" must NOT allow reading outsidePdf
  const escRes = makeRes();
  assert.equal(await adapter.streamSource('r3', escRes), false);

  // Unicode filename uses ASCII fallback + RFC 5987 UTF-8 filename* without throwing ERR_INVALID_CHAR
  const uniRes = makeRes();
  assert.equal(await adapter.streamSource('r4', uniRes), true);
  assert.match(uniRes.headers['Content-Disposition'], /^inline; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);

  // Symlink ending in .pdf pointing to .env must be rejected after realpath extension check
  const symRes = makeRes();
  assert.equal(await adapter.streamSource('r5', symRes), false);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(booksRoot, { recursive: true, force: true });
  fs.rmSync(outsidePdf, { force: true });
});
