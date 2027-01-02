'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { NavidromePlaylistAdapter } = require('../adapters/navidrome-playlist');

function makeMockNavidrome(initialTracks = []) {
  const playlists = [];
  let playlistTracks = [...initialTracks];
  let nextPid = 1;
  const calls = [];

  const mockFetch = async (url, options = {}) => {
    const u = new URL(url);
    calls.push({ method: options.method || 'GET', path: u.pathname, query: u.search });

    if (u.pathname === '/auth/login') {
      return new Response(JSON.stringify({ token: 'tok-123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/api/playlist' && (options.method || 'GET') === 'GET') {
      return new Response(JSON.stringify(playlists), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/api/playlist' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      const pl = { id: `pl-${nextPid++}`, name: body.name, public: Boolean(body.public) };
      playlists.push(pl);
      return new Response(JSON.stringify(pl), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (/^\/api\/playlist\/[^/]+\/tracks$/.test(u.pathname)) {
      return new Response(JSON.stringify(playlistTracks), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/rest/updatePlaylist.view') {
      const addId = u.searchParams.get('songIdToAdd');
      const rmIdx = u.searchParams.get('songIndexToRemove');
      if (addId) {
        playlistTracks.push({ id: `pt-${addId}`, mediaFileId: addId, title: `Track ${addId}`, duration: 180 });
      }
      if (rmIdx != null) {
        playlistTracks.splice(Number(rmIdx), 1);
      }
      return new Response(JSON.stringify({ 'subsonic-response': { status: 'ok' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.pathname === '/rest/stream.view') {
      return new Response(Buffer.from('ID3-fake-mp3'), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': '12' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  return { mockFetch, playlists, getTracks: () => playlistTracks, calls };
}

test('NavidromePlaylistAdapter adds, rejects without touching Navidrome, undoes, filters, and exposes playlist', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-navi-pl-'));
  const queueFile = path.join(tmpDir, 'russian.json');
  await fsp.writeFile(
    queueFile,
    JSON.stringify({
      title: 'Русские песни',
      filters: [{ label: 'Кино', query: 'Кино' }],
      items: [
        { id: 's1', title: 'Группа крови', artist: 'Кино', album: 'Группа крови', year: 1988, duration: 285, meta: { decade: '80-е' } },
        { id: 's2', title: 'Красиво', artist: 'Валерий Меладзе', album: 'Всё так и было', year: 1999, duration: 250, meta: { decade: '90-е' } },
        { id: 's3', title: 'Миллион алых роз', artist: 'Алла Пугачёва', album: 'Хиты', year: 1982, duration: 350, meta: { decade: '80-е' } },
      ],
    })
  );

  const origFetch = global.fetch;
  const mock = makeMockNavidrome([{ id: 'pt-s3', mediaFileId: 's3', title: 'Миллион алых роз', duration: 350 }]);
  global.fetch = mock.mockFetch;

  try {
    const adapter = new NavidromePlaylistAdapter({
      serverUrl: 'http://127.0.0.1:4533',
      username: 'demo',
      password: 'secret',
      targetPlaylistName: 'Плейлист родителей',
      queueFile,
      locale: 'ru',
      publicNavidromeUrl: 'https://music.example.com',
    });

    await adapter.init();
    assert.equal(mock.playlists.length, 1);
    assert.equal(mock.playlists[0].name, 'Плейлист родителей');
    assert.equal(mock.playlists[0].public, true);

    // s3 is already in playlist, so only s1 and s2 appear in queue
    const items = await adapter.list();
    assert.deepEqual(items.map((i) => i.id), ['s1', 's2']);
    assert.equal(adapter.getActions()[0].label, 'Добавить');

    // Add s1 -> added to Navidrome playlist
    const rec1 = await adapter.applyAction(items[0], 'add');
    assert.equal(mock.getTracks().length, 2);
    assert.equal(adapter.hasTrack('s1'), true);

    // Reject s2 -> NOT added to Navidrome playlist
    await adapter.applyAction(items[1], 'reject');
    assert.equal(mock.getTracks().length, 2);

    // Undo add s1 -> removed from Navidrome playlist
    await adapter.undo(rec1);
    assert.equal(mock.getTracks().length, 1);

    // Re-add s1 and inspect playlist view
    await adapter.applyAction(items[0], 'add');
    const pl = await adapter.getPlaylist();
    assert.equal(pl.name, 'Плейлист родителей');
    assert.equal(pl.count, 2);
    assert.equal(pl.tracks[1].title, 'Группа крови');
    assert.equal(pl.tracks[1].artist, 'Кино');

    // Remove s1 via playlist view
    await adapter.removeFromPlaylist('s1');
    const plAfter = await adapter.getPlaylist();
    assert.equal(plAfter.count, 1);

    // Filter by Кино
    const filtered = new NavidromePlaylistAdapter({
      serverUrl: 'http://127.0.0.1:4533',
      username: 'demo',
      password: 'secret',
      targetPlaylistName: 'Плейлист родителей',
      queueFile,
      filter: 'Кино',
    });
    await filtered.init();
    const fItems = await filtered.list();
    assert.deepEqual(fItems.map((i) => i.id), ['s1']);
  } finally {
    global.fetch = origFetch;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Server passcode gate, locked mode, and /api/health', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-kiosk-'));
  const queueFile = path.join(tmpDir, 'queue.json');
  const configFile = path.join(tmpDir, 'config.json');
  const sessionFile = path.join(tmpDir, 'session.json');
  await fsp.writeFile(
    queueFile,
    JSON.stringify({
      title: 'Test',
      items: [{ id: '1', title: 'Song 1', text: 'hello' }],
    })
  );
  await fsp.writeFile(
    configFile,
    JSON.stringify({ adapter: 'json-queue', settings: { queueFile } })
  );

  const port = 5890 + Math.floor(Math.random() * 100);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      SWIPEANYTHING_CONFIG_PATH: configFile,
      SWIPEANYTHING_SESSION_PATH: sessionFile,
      SWIPEANYTHING_LOCKED: '1',
      SWIPEANYTHING_PASSCODE: '2468',
      SWIPEANYTHING_LOCALE: 'ru',
      SWIPEANYTHING_TITLE: 'Русские песни',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timeout')), 5000);
    child.stdout.on('data', (d) => {
      if (String(d).includes('SwipeAnything running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with ${code}`));
    });
  });

  try {
    // Health check is public
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    // Unauthenticated API returns 401; / redirects to /login
    const unauthApi = await fetch(`${base}/api/queue`);
    assert.equal(unauthApi.status, 401);
    const unauthRoot = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(unauthRoot.status, 302);
    assert.equal(unauthRoot.headers.get('location'), '/login');

    // Login page renders Russian prompt
    const loginPage = await fetch(`${base}/login`);
    assert.equal(loginPage.status, 200);
    const html = await loginPage.text();
    assert.match(html, /Русские песни/);

    // Wrong passcode -> 401
    const bad = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'SwipeAnything' },
      body: JSON.stringify({ passcode: '0000' }),
    });
    assert.equal(bad.status, 401);

    // Correct passcode -> 200 + Set-Cookie
    const ok = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'SwipeAnything' },
      body: JSON.stringify({ passcode: '2468' }),
    });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.get('set-cookie') || '';
    assert.match(setCookie, /sa_auth=v1\./);
    const cookie = setCookie.split(';')[0];

    // Authenticated /api/queue works and reports locked + locale + appTitle
    const q = await fetch(`${base}/api/queue`, { headers: { Cookie: cookie } });
    assert.equal(q.status, 200);
    const qBody = await q.json();
    assert.equal(qBody.ui.locked, true);
    assert.equal(qBody.ui.locale, 'ru');
    assert.equal(qBody.ui.appTitle, 'Русские песни');

    // Locked mode blocks settings & config changes
    const settingsRes = await fetch(`${base}/settings.html`, { headers: { Cookie: cookie } });
    assert.equal(settingsRes.status, 403);
    const cfgRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'SwipeAnything' },
      body: JSON.stringify({ adapter: 'folder', settings: {} }),
    });
    assert.equal(cfgRes.status, 403);
  } finally {
    child.kill('SIGTERM');
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
