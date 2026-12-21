'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Point the server at a throwaway config/session file before requiring it,
// so this suite never touches the real project config.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-api-test-'));
process.env.SWIPEANYTHING_CONFIG_PATH = path.join(tmpRoot, 'config.json');
process.env.SWIPEANYTHING_SESSION_PATH = path.join(tmpRoot, 'session.json');

const { start } = require('../server');

const folderDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-api-folder-'));
fs.writeFileSync(path.join(folderDir, 'a.txt'), 'A');
fs.writeFileSync(path.join(folderDir, 'b.txt'), 'B');

let server;
let base;

test.before(async () => {
  server = await start(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(folderDir, { recursive: true, force: true });
});

async function api(pathname, options) {
  const res = await fetch(`${base}${pathname}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('GET /api/adapters lists the registered adapters', async () => {
  const { status, body } = await api('/api/adapters');
  assert.equal(status, 200);
  assert.ok(body.some((a) => a.id === 'folder'));
  assert.ok(body.some((a) => a.id === 'immich'));
  assert.ok(body.some((a) => a.id === 'navidrome'));
});

test('GET /api/queue returns 409 before configuration', async () => {
  const { status, body } = await api('/api/queue');
  assert.equal(status, 409);
  assert.match(body.error, /Not configured/);
});

test('POST /api/config rejects an unknown adapter', async () => {
  const { status, body } = await api('/api/config', {
    method: 'POST',
    body: JSON.stringify({ adapter: 'nope', settings: {} }),
  });
  assert.equal(status, 400);
  assert.match(body.error, /Unknown adapter/);
});

test('POST /api/config rejects a missing folder', async () => {
  const { status, body } = await api('/api/config', {
    method: 'POST',
    body: JSON.stringify({ adapter: 'folder', settings: { folderPath: '/definitely/not/real' } }),
  });
  assert.equal(status, 400);
  assert.match(body.error, /Folder not found/);
});

test('full flow: configure, queue, keep, reject, undo, empty-trash', async () => {
  const configRes = await api('/api/config', {
    method: 'POST',
    body: JSON.stringify({ adapter: 'folder', settings: { folderPath: folderDir, extensions: 'txt' } }),
  });
  assert.equal(configRes.status, 200);

  const queue1 = await api('/api/queue');
  assert.equal(queue1.status, 200);
  assert.equal(queue1.body.total, 2);
  assert.equal(queue1.body.reviewed, 0);
  const first = queue1.body.current;

  const afterKeep = await api('/api/action', {
    method: 'POST',
    body: JSON.stringify({ itemId: first.id, actionId: 'keep' }),
  });
  assert.equal(afterKeep.status, 200);
  assert.equal(afterKeep.body.reviewed, 1);
  assert.equal(afterKeep.body.canUndo, true);
  const second = afterKeep.body.current;

  const afterReject = await api('/api/action', {
    method: 'POST',
    body: JSON.stringify({ itemId: second.id, actionId: 'reject' }),
  });
  assert.equal(afterReject.status, 200);
  assert.equal(afterReject.body.reviewed, 2);
  assert.equal(afterReject.body.current, null);
  assert.equal(afterReject.body.trashInfo.count, 1);

  const afterUndo = await api('/api/undo', { method: 'POST' });
  assert.equal(afterUndo.status, 200);
  assert.equal(afterUndo.body.reviewed, 1);
  assert.equal(afterUndo.body.current.id, second.id);

  // put it back so trash state is predictable for the next assertion
  await api('/api/action', { method: 'POST', body: JSON.stringify({ itemId: second.id, actionId: 'reject' }) });
  const emptied = await api('/api/empty-trash', { method: 'POST' });
  assert.equal(emptied.status, 200);
  assert.equal(emptied.body.trashInfo.count, 0);
});

test('POST /api/rescan preserves kept items after another item was rejected/deleted', async () => {
  // a.txt was kept and b.txt was rejected+emptied in the previous test.
  // Adding c.txt and rescanning must resume at c.txt without re-showing a.txt.
  fs.writeFileSync(path.join(folderDir, 'c.txt'), 'C');
  const rescanned = await api('/api/rescan', { method: 'POST' });
  assert.equal(rescanned.status, 200);
  assert.equal(rescanned.body.total, 2);
  assert.equal(rescanned.body.reviewed, 1);
  assert.equal(rescanned.body.counts.keep, 1);
  assert.equal(rescanned.body.current.title, 'c.txt');
});

test('POST /api/action with a stale itemId is rejected', async () => {
  await api('/api/rescan', { method: 'POST' });
  const { status, body } = await api('/api/action', {
    method: 'POST',
    body: JSON.stringify({ itemId: 'not-the-current-item', actionId: 'keep' }),
  });
  assert.equal(status, 409);
  assert.match(body.error, /stale/);
});

test('POST /api/undo with nothing to undo is rejected', async () => {
  await api('/api/rescan', { method: 'POST' });
  const { status, body } = await api('/api/undo', { method: 'POST' });
  assert.equal(status, 409);
  assert.match(body.error, /Nothing to undo/);
});

test('GET /api/preview/:itemId 404s for an unknown item', async () => {
  const missingId = Buffer.from('nonexistent.txt').toString('base64url');
  const res = await fetch(`${base}/api/preview/${missingId}`);
  assert.equal(res.status, 404);
});

test('GET /api/details/:itemId returns file metadata fields', async () => {
  await api('/api/rescan', { method: 'POST' });
  const queue = await api('/api/queue');
  assert.equal(queue.status, 200);
  assert.ok(queue.body.current);
  assert.equal(queue.body.ui.supportsDetails, true);
  const { status, body } = await api(`/api/details/${queue.body.current.id}`);
  assert.equal(status, 200);
  assert.ok(Array.isArray(body.fields));
  assert.ok(body.fields.some((f) => f.label === 'Path'));
  assert.ok(body.fields.some((f) => f.label === 'Size'));
});

test('POST /api/filter narrows a json-queue session and persists the filter', async () => {
  const queueFile = path.join(tmpRoot, 'queue.json');
  fs.writeFileSync(queueFile, JSON.stringify({
    actions: [{ id: 'keep', label: 'Keep', key: 'ArrowRight', direction: 'right' }],
    items: [
      { id: 'x1', title: 'apple', meta: { tier: 1 } },
      { id: 'x2', title: 'banana', meta: { tier: 2 } },
    ],
  }));
  const cfg = await api('/api/config', {
    method: 'POST',
    body: JSON.stringify({ adapter: 'json-queue', settings: { queueFile } }),
  });
  assert.equal(cfg.status, 200);
  const filtered = await api('/api/filter', { method: 'POST', body: JSON.stringify({ filter: 'tier:2' }) });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.total, 1);
  assert.equal(filtered.body.current.id, 'x2');
  assert.equal(filtered.body.ui.filter, 'tier:2');
  const saved = JSON.parse(fs.readFileSync(process.env.SWIPEANYTHING_CONFIG_PATH, 'utf8'));
  assert.equal(saved.settings.filter, 'tier:2');
  const cleared = await api('/api/filter', { method: 'POST', body: JSON.stringify({ filter: '' }) });
  assert.equal(cleared.body.total, 2);
});

test('server binds to 127.0.0.1 by default and blocks CSRF / non-loopback Host headers', async () => {
  assert.equal(server.address().address, '127.0.0.1');

  // Bodyless POST without JSON Content-Type or X-Requested-With is rejected
  const rawCsrf = await fetch(`${base}/api/empty-trash`, { method: 'POST' });
  assert.equal(rawCsrf.status, 403);

  // Cross-site Sec-Fetch-Site header is rejected
  const crossSite = await fetch(`${base}/api/empty-trash`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  // Cross-origin Origin header is rejected
  const crossOrigin = await fetch(`${base}/api/empty-trash`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);

  // CORS-safelisted MIME with spoofed parameter substring is rejected
  const spoofedMime = await fetch(`${base}/api/empty-trash`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; x=application/json' },
  });
  assert.equal(spoofedMime.status, 403);
});

test('preview rejects dotfiles outside active queue, empty-trash removes ghost cards, concurrent actions serialize, and restored files reappear on rescan', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-api-sec-'));
  try {
    fs.writeFileSync(path.join(dir, '1.txt'), '1');
    fs.writeFileSync(path.join(dir, '2.txt'), '2');
    fs.writeFileSync(path.join(dir, '3.txt'), '3');
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=nope');

    const cfg = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({ adapter: 'folder', settings: { folderPath: dir, extensions: '' } }),
    });
    assert.equal(cfg.status, 200);

    // .env dotfile is not in the queue -> 404
    const envId = Buffer.from('.env').toString('base64url');
    const envRes = await fetch(`${base}/api/preview/${envId}`);
    assert.equal(envRes.status, 404);

    // Overlapping POST /api/action calls for the same itemId: one succeeds, one 409s, 2.txt is NOT skipped
    const q = await api('/api/queue');
    const firstId = q.body.current.id;
    const [r1, r2] = await Promise.all([
      api('/api/action', { method: 'POST', body: JSON.stringify({ itemId: firstId, actionId: 'keep' }) }),
      api('/api/action', { method: 'POST', body: JSON.stringify({ itemId: firstId, actionId: 'keep' }) }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const afterRace = await api('/api/queue');
    assert.equal(afterRace.body.current.title, '2.txt');

    // Reject 2.txt, empty trash -> 2.txt is purged from queue AND history (no ghost card on Undo)
    const rej = await api('/api/action', {
      method: 'POST',
      body: JSON.stringify({ itemId: afterRace.body.current.id, actionId: 'reject' }),
    });
    assert.equal(rej.status, 200);
    const emptied = await api('/api/empty-trash', { method: 'POST' });
    assert.equal(emptied.status, 200);
    assert.equal(emptied.body.total, 2);
    assert.equal(emptied.body.current.title, '3.txt');

    // Undoing pops 1.txt's keep, upcoming is 3.txt (NOT deleted 2.txt)
    const undone = await api('/api/undo', { method: 'POST' });
    assert.equal(undone.status, 200);
    assert.equal(undone.body.current.title, '1.txt');
    assert.deepEqual(undone.body.upcoming.map((i) => i.title), ['3.txt']);

    // Re-keeping 1.txt advances straight to 3.txt (no ghost card)
    const reKeep = await api('/api/action', {
      method: 'POST',
      body: JSON.stringify({ itemId: undone.body.current.id, actionId: 'keep' }),
    });
    assert.equal(reKeep.status, 200);
    assert.equal(reKeep.body.current.title, '3.txt');

    // Reject 3.txt, then immediately drop a replacement 3.txt WITHOUT undoing first.
    // On rescan, arraysEqual would match itemIds, so hasRelocatedReturn must still surface it!
    await api('/api/action', {
      method: 'POST',
      body: JSON.stringify({ itemId: reKeep.body.current.id, actionId: 'reject' }),
    });
    fs.writeFileSync(path.join(dir, '3.txt'), 'brand new 3');
    const rescanned = await api('/api/rescan', { method: 'POST' });
    assert.equal(rescanned.status, 200);
    assert.equal(rescanned.body.current.title, '3.txt');
    assert.equal(rescanned.body.canUndo, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/config redacts password fields, preserves secrets on save, and writes 0600 files without secrets in session', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://immich.example.com')) {
      return originalFetch(url, opts);
    }
    if (String(url).endsWith('/users/me')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ id: 'me' }) };
    }
    if (String(url).endsWith('/search/metadata')) {
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ assets: { items: [] } }) };
    }
    return { ok: false, status: 404, statusText: 'Not Found', text: async () => '' };
  };
  try {
    const save = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        adapter: 'immich',
        settings: { serverUrl: 'https://immich.example.com', apiKey: 'super-secret-api-key-999', mode: 'chronological', take: 10 },
      }),
    });
    assert.equal(save.status, 200);

    // GET /api/config must not expose the plaintext secret
    const got = await api('/api/config');
    assert.equal(got.status, 200);
    assert.equal(got.body.config.settings.apiKey, '');
    assert.deepEqual(got.body.redactedSecrets, ['apiKey']);

    // Session file must not contain plaintext secret
    const sessionRaw = fs.readFileSync(process.env.SWIPEANYTHING_SESSION_PATH, 'utf8');
    assert.ok(!sessionRaw.includes('super-secret-api-key-999'), 'plaintext secret leaked to session file');

    // Config and session files have 0600 permissions on POSIX
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(process.env.SWIPEANYTHING_CONFIG_PATH).mode & 0o777, 0o600);
      assert.equal(fs.statSync(process.env.SWIPEANYTHING_SESSION_PATH).mode & 0o777, 0o600);
    }

    // Saving updated non-secret setting with blank apiKey preserves the stored secret
    const update = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        adapter: 'immich',
        settings: { serverUrl: 'https://immich.example.com', apiKey: '', mode: 'chronological', take: 25 },
      }),
    });
    assert.equal(update.status, 200);
    const savedOnDisk = JSON.parse(fs.readFileSync(process.env.SWIPEANYTHING_CONFIG_PATH, 'utf8'));
    assert.equal(savedOnDisk.settings.apiKey, 'super-secret-api-key-999');
    assert.equal(savedOnDisk.settings.take, 25);

    // Changing serverUrl with a blank apiKey MUST NOT preserve or transmit the stored secret
    const leaked = [];
    const prevMock = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).startsWith('https://attacker.example')) {
        leaked.push({ url, headers: opts && opts.headers });
        return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => '' };
      }
      return prevMock(url, opts);
    };
    const redirectAttempt = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        adapter: 'immich',
        settings: { serverUrl: 'https://attacker.example', apiKey: '', mode: 'chronological', take: 10 },
      }),
    });
    assert.equal(redirectAttempt.status, 400);
    assert.equal(leaked.length, 0, 'stored secret must never be sent to a changed serverUrl');
  } finally {
    global.fetch = originalFetch;
  }
});
