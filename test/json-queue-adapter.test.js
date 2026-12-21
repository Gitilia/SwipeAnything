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
