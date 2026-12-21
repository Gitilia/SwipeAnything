'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { NavidromeAdapter, REJECT_PLAYLIST, formatDuration } = require('../adapters/navidrome');

async function withMockFetch(handler, fn) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options);
  };
  try {
    await fn(calls);
  } finally {
    global.fetch = original;
  }
}

function jsonResponse(body, ok = true, status = 200, headers = {}) {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        if (key === 'x-total-count' && headers.total != null) return String(headers.total);
        if (key === 'content-type') return 'application/json';
        return headers[key] || null;
      },
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
    body: null,
  };
}

test('init() logs in and ensures reject playlist', async () => {
  await withMockFetch(
    (url, options) => {
      if (url.endsWith('/auth/login')) {
        assert.equal(options.method, 'POST');
        return jsonResponse({ token: 'tok-1' });
      }
      if (url.endsWith('/api/playlist') && (!options.method || options.method === 'GET')) {
        return jsonResponse([]);
      }
      if (url.endsWith('/api/playlist') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        assert.equal(body.name, REJECT_PLAYLIST);
        return jsonResponse({ id: 'pl-reject' });
      }
      return jsonResponse({}, false, 404);
    },
    async () => {
      const adapter = new NavidromeAdapter({
        serverUrl: 'https://navi.example.com',
        username: 'ilia',
        password: 'secret',
      });
      await adapter.init();
      assert.equal(adapter._token, 'tok-1');
      assert.equal(adapter._rejectPlaylistId, 'pl-reject');
    }
  );
});

test('list() loads ≤maxRating songs and skips reject-playlist tracks', async () => {
  await withMockFetch(
    (url) => {
      if (url.endsWith('/auth/login')) return jsonResponse({ token: 't' });
      if (url.endsWith('/api/playlist')) return jsonResponse([{ id: 'pl-reject', name: REJECT_PLAYLIST }]);
      if (url.includes('/api/playlist/pl-reject/tracks')) {
        return jsonResponse([{ id: 'skip-me' }]);
      }
      if (url.includes('/api/song') && url.includes('_sort=rating')) {
        return jsonResponse(
          [{ id: 'unrated', title: 'Bare', artist: 'X', album: 'Y', rating: null, duration: 30 }],
          true,
          200,
          { total: 1 }
        );
      }
      if (url.includes('/api/song') && url.includes('rating=0')) {
        return jsonResponse([], true, 200, { total: 0 });
      }
      if (url.includes('/api/song') && url.includes('rating=1')) {
        return jsonResponse(
          [
            { id: 'skip-me', title: 'Nope', artist: 'A', album: 'B', rating: 1, duration: 10 },
            { id: 'keep-me', title: 'Song', artist: 'Artist', album: 'Album', rating: 1, duration: 120 },
          ],
          true,
          200,
          { total: 2 }
        );
      }
      return jsonResponse({}, false, 404);
    },
    async () => {
      const adapter = new NavidromeAdapter({
        serverUrl: 'https://navi.example.com',
        username: 'u',
        password: 'p',
        minRating: '0',
        maxRating: '1',
        take: 50,
      });
      await adapter.init();
      const items = await adapter.list();
      assert.equal(items.length, 2);
      assert.equal(items[0].id, 'unrated');
      assert.equal(items[0].meta.rating, 'unrated');
      assert.equal(items[1].id, 'keep-me');
      assert.equal(items[1].previewType, 'audio');
      assert.equal(items[1].meta.rating, '1★');
      assert.match(items[1].subtitle, /Artist/);
    }
  );
});

test('list() with minRating=1 skips unrated', async () => {
  await withMockFetch(
    (url) => {
      if (url.endsWith('/auth/login')) return jsonResponse({ token: 't' });
      if (url.endsWith('/api/playlist')) return jsonResponse([{ id: 'pl-reject', name: REJECT_PLAYLIST }]);
      if (url.includes('/api/playlist/pl-reject/tracks')) return jsonResponse([]);
      if (url.includes('rating=1')) {
        return jsonResponse([{ id: 'one', title: 'One', artist: 'A', album: 'B', rating: 1, duration: 10 }], true, 200, { total: 1 });
      }
      if (url.includes('rating=2')) {
        return jsonResponse([{ id: 'two', title: 'Two', artist: 'C', album: 'D', rating: 2, duration: 20 }], true, 200, { total: 1 });
      }
      return jsonResponse({}, false, 404);
    },
    async () => {
      const adapter = new NavidromeAdapter({
        serverUrl: 'https://navi.example.com',
        username: 'u',
        password: 'p',
        minRating: '1',
        maxRating: '2',
        take: 50,
      });
      await adapter.init();
      const items = await adapter.list();
      assert.deepEqual(
        items.map((i) => i.id),
        ['one', 'two']
      );
    }
  );
});

test('list() with includeUnderSeconds unions short high-rated tracks', async () => {
  await withMockFetch(
    (url) => {
      if (url.endsWith('/auth/login')) return jsonResponse({ token: 't' });
      if (url.endsWith('/api/playlist')) return jsonResponse([{ id: 'pl-reject', name: REJECT_PLAYLIST }]);
      if (url.includes('/api/playlist/pl-reject/tracks')) return jsonResponse([]);
      if (url.includes('_sort=rating')) {
        return jsonResponse([{ id: 'u', title: 'U', artist: 'A', rating: null, duration: 200 }], true, 200, { total: 1 });
      }
      if (url.includes('rating=0')) return jsonResponse([], true, 200, { total: 0 });
      if (url.includes('rating=1')) {
        return jsonResponse([{ id: 'one', title: 'One', artist: 'A', rating: 1, duration: 200 }], true, 200, { total: 1 });
      }
      if (url.includes('rating=2')) return jsonResponse([], true, 200, { total: 0 });
      if (url.includes('_sort=duration')) {
        return jsonResponse(
          [
            { id: 'short5', title: 'Twist', artist: 'Korn', rating: 5, duration: 51 },
            { id: 'long', title: 'Long', artist: 'X', rating: 5, duration: 200 },
          ],
          true,
          200,
          { total: 2 }
        );
      }
      return jsonResponse({}, false, 404);
    },
    async () => {
      const adapter = new NavidromeAdapter({
        serverUrl: 'https://navi.example.com',
        username: 'u',
        password: 'p',
        minRating: '0',
        maxRating: '2',
        includeUnderSeconds: 60,
        take: 50,
      });
      await adapter.init();
      const items = await adapter.list();
      const ids = items.map((i) => i.id);
      assert.ok(ids.includes('u'));
      assert.ok(ids.includes('one'));
      assert.ok(ids.includes('short5'));
      assert.ok(!ids.includes('long'));
    }
  );
});

test('applyAction rate/keep calls setRating; reject adds to playlist', async () => {
  await withMockFetch(
    (url, options) => {
      if (url.endsWith('/auth/login')) return jsonResponse({ token: 't' });
      if (url.endsWith('/api/playlist')) return jsonResponse([{ id: 'pl-reject', name: REJECT_PLAYLIST }]);
      if (url.includes('/rest/setRating.view')) {
        assert.ok(url.includes('rating=4') || url.includes('rating=3'));
        return jsonResponse({ 'subsonic-response': { status: 'ok' } });
      }
      if (url.includes('/rest/updatePlaylist.view') && url.includes('songIdToAdd')) {
        return jsonResponse({ 'subsonic-response': { status: 'ok' } });
      }
      return jsonResponse({}, false, 404);
    },
    async (calls) => {
      const adapter = new NavidromeAdapter({
        serverUrl: 'https://navi.example.com',
        username: 'u',
        password: 'p',
      });
      adapter._byId.set('s1', { id: 's1', rating: 1, path: 'A/B.mp3' });
      adapter._rejectPlaylistId = 'pl-reject';
      adapter._token = 't';

      const rate = await adapter.applyAction({ id: 's1' }, 'rate4');
      assert.deepEqual(rate, { type: 'rate', songId: 's1', prev: 1, next: 4 });

      const keep = await adapter.applyAction({ id: 's1' }, 'keep');
      assert.equal(keep.next, 3);

      const rejected = await adapter.applyAction({ id: 's1' }, 'reject');
      assert.equal(rejected.type, 'reject');
      assert.ok(calls.some((c) => c.url.includes('songIdToAdd=s1')));
    }
  );
});

test('formatDuration uses m:ss (and h:mm:ss when needed)', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3723), '1:02:03');
});

test('streamPreview requests Subsonic stream.view for the song id', async () => {
  await withMockFetch(
    (url) => {
      assert.ok(url.includes('/rest/stream.view'));
      assert.ok(url.includes('id=abc'));
      return { ok: true, headers: { get: () => 'audio/flac' }, body: null };
    },
    async () => {
      const adapter = new NavidromeAdapter({
        serverUrl: 'https://navi.example.com',
        username: 'u',
        password: 'p',
      });
      const handled = await adapter.streamPreview('abc', { set() {} });
      assert.equal(handled, false);
    }
  );
});

async function withTempDir(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'swipe-navidrome-test-'));
  try {
    await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('_quarantineFile rejects .. traversal, absolute paths, and escaping symlinks', async () => {
  await withTempDir(async (baseDir) => {
    const musicRoot = path.join(baseDir, 'music');
    const outsideFile = path.join(baseDir, 'outside.mp3');
    const validFile = path.join(musicRoot, 'Artist', 'track.mp3');
    const symlinkFile = path.join(musicRoot, 'escape-link.mp3');

    await fsp.mkdir(path.dirname(validFile), { recursive: true });
    await fsp.writeFile(outsideFile, 'outside-data');
    await fsp.writeFile(validFile, 'valid-data');
    await fsp.symlink(outsideFile, symlinkFile);

    const adapter = new NavidromeAdapter({
      serverUrl: 'https://navi.example.com',
      username: 'u',
      password: 'p',
      musicRoot,
    });

    await assert.rejects(
      () => adapter._quarantineFile({ id: '1', path: '../outside.mp3' }),
      /outside music root/i
    );
    await assert.rejects(
      () => adapter._quarantineFile({ id: '2', path: 'Artist/../../outside.mp3' }),
      /outside music root/i
    );
    await assert.rejects(
      () => adapter._quarantineFile({ id: '3', path: outsideFile }),
      /outside music root/i
    );
    await assert.rejects(
      () => adapter._quarantineFile({ id: '4', path: 'escape-link.mp3' }),
      /outside music root/i
    );
    assert.equal(fs.existsSync(outsideFile), true);
    assert.equal(fs.existsSync(symlinkFile), true);

    // Valid relative path inside musicRoot still quarantines cleanly
    const move = await adapter._quarantineFile({ id: '5', path: 'Artist/track.mp3' });
    assert.ok(move);
    assert.equal(fs.existsSync(validFile), false);
    assert.equal(fs.existsSync(move.dest), true);
  });
});

test('applyAction("reject") quarantines before playlist add and does not orphan on failure', async () => {
  await withTempDir(async (baseDir) => {
    const musicRoot = path.join(baseDir, 'music');
    const outsideFile = path.join(baseDir, 'outside.mp3');
    await fsp.mkdir(musicRoot, { recursive: true });
    await fsp.writeFile(outsideFile, 'outside-data');

    await withMockFetch(
      (url) => {
        if (url.endsWith('/api/playlist')) return jsonResponse([{ id: 'pl-reject', name: REJECT_PLAYLIST }]);
        if (url.includes('/rest/updatePlaylist.view')) {
          return jsonResponse({ 'subsonic-response': { status: 'ok' } });
        }
        return jsonResponse({}, false, 404);
      },
      async (calls) => {
        const adapter = new NavidromeAdapter({
          serverUrl: 'https://navi.example.com',
          username: 'u',
          password: 'p',
          musicRoot,
        });
        adapter._token = 't';
        adapter._rejectPlaylistId = 'pl-reject';
        adapter._byId.set('s-bad', { id: 's-bad', path: '../outside.mp3' });

        await assert.rejects(() => adapter.applyAction({ id: 's-bad' }, 'reject'), /outside music root/i);
        assert.equal(
          calls.some((c) => c.url.includes('updatePlaylist.view')),
          false,
          'playlist must not be updated when quarantine fails'
        );
      }
    );
  });
});

test('applyAction("reject") rolls back quarantined file if playlist add fails', async () => {
  await withTempDir(async (baseDir) => {
    const musicRoot = path.join(baseDir, 'music');
    const songFile = path.join(musicRoot, 'Album', 'song.mp3');
    await fsp.mkdir(path.dirname(songFile), { recursive: true });
    await fsp.writeFile(songFile, 'audio-bytes');

    await withMockFetch(
      (url) => {
        if (url.endsWith('/api/playlist')) return jsonResponse([{ id: 'pl-reject', name: REJECT_PLAYLIST }]);
        if (url.includes('/rest/updatePlaylist.view')) {
          return jsonResponse({ error: 'boom' }, false, 500);
        }
        return jsonResponse({}, false, 404);
      },
      async () => {
        const adapter = new NavidromeAdapter({
          serverUrl: 'https://navi.example.com',
          username: 'u',
          password: 'p',
          musicRoot,
        });
        adapter._token = 't';
        adapter._rejectPlaylistId = 'pl-reject';
        adapter._byId.set('s1', { id: 's1', path: 'Album/song.mp3' });

        await assert.rejects(() => adapter.applyAction({ id: 's1' }, 'reject'), /500/);
        assert.equal(fs.existsSync(songFile), true, 'song file should be restored on playlist failure');
        assert.equal(
          fs.existsSync(path.join(musicRoot, '.swipe-music-trash', 'Album', 'song.mp3')),
          false
        );
      }
    );
  });
});

test('constructor rejects unsafe trashDirName values (., .., slashes)', () => {
  for (const bad of ['.', '..', './', '../trash', 'a/b', 'a\\b']) {
    assert.throws(
      () =>
        new NavidromeAdapter({
          serverUrl: 'https://navi.example.com',
          username: 'u',
          password: 'p',
          trashDirName: bad,
        }),
      /Invalid quarantine folder name/i,
      `expected "${bad}" to be rejected`
    );
  }

  const defaulted = new NavidromeAdapter({
    serverUrl: 'https://navi.example.com',
    username: 'u',
    password: 'p',
    trashDirName: '   ',
  });
  assert.equal(defaulted.trashDirName, '.swipe-music-trash');
});

test('_api retries 401 once and then surfaces error instead of looping', async () => {
  let loginCalls = 0;
  let apiCalls = 0;
  await withMockFetch(
    (url) => {
      if (url.endsWith('/auth/login')) {
        loginCalls += 1;
        return jsonResponse({ token: `tok-${loginCalls}` });
      }
      if (url.endsWith('/api/playlist')) {
        apiCalls += 1;
        return jsonResponse({ error: 'unauthorized' }, false, 401);
      }
      return jsonResponse({}, false, 404);
    },
    async () => {
      const adapter = new NavidromeAdapter({
        serverUrl: 'https://navi.example.com',
        username: 'u',
        password: 'p',
      });
      adapter._token = 'stale';
      await assert.rejects(() => adapter._api('/api/playlist'), /401/);
      assert.equal(loginCalls, 1);
      assert.equal(apiCalls, 2);
    }
  );
});

test('describeTrash() returns null when musicRoot is unset (playlist-only mode)', async () => {
  const adapter = new NavidromeAdapter({
    serverUrl: 'https://navi.example.com',
    username: 'u',
    password: 'p',
  });
  assert.equal(await adapter.describeTrash(), null);
});

test('_quarantineFile rejects directory paths and symlinked trash roots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-navi-dir-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-navi-out-'));
  try {
    const albumDir = path.join(root, 'Artist');
    fs.mkdirSync(albumDir);
    fs.writeFileSync(path.join(albumDir, 'track.mp3'), 'audio');

    const adapter = new NavidromeAdapter({
      serverUrl: 'https://navi.example.com',
      username: 'u',
      password: 'p',
      musicRoot: root,
    });
    await assert.rejects(() => adapter._quarantineFile({ path: 'Artist' }), /non-regular file/);

    // Symlinked trash folder must be rejected
    fs.symlinkSync(outside, path.join(root, '.linked-trash'));
    const badTrashAdapter = new NavidromeAdapter({
      serverUrl: 'https://navi.example.com',
      username: 'u',
      password: 'p',
      musicRoot: root,
      trashDirName: '.linked-trash',
    });
    await assert.rejects(
      () => badTrashAdapter._quarantineFile({ path: 'Artist/track.mp3' }),
      /symlinked/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});