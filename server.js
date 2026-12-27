'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { getAdapter, listAdapters } = require('./adapters/registry');

const app = express();
const PORT = process.env.PORT || 5757;
const HOST = process.env.HOST || '127.0.0.1';
// Overridable so the test suite (and anyone running multiple instances) can
// point at an isolated config/session file instead of the project's own.
const CONFIG_PATH = process.env.SWIPEANYTHING_CONFIG_PATH || path.join(__dirname, 'swipeanything.config.json');
const SESSION_PATH = process.env.SWIPEANYTHING_SESSION_PATH || path.join(__dirname, '.swipeanything-session.json');

let boundHost = HOST;

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function hostnameFromHostHeader(headerValue) {
  const raw = String(headerValue || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(0, end + 1) : '';
  }
  const idx = raw.indexOf(':');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

// Global security headers + DNS-rebinding Host validation when bound locally.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");

  if (isLoopbackHost(boundHost)) {
    const reqHost = hostnameFromHostHeader(req.headers.host);
    if (!isLoopbackHost(reqHost)) {
      return res.status(403).json({ error: 'Forbidden Host header' });
    }
  }
  next();
});

// CSRF protection for mutating API routes: reject cross-site browser requests
// and require either application/json or X-Requested-With: SwipeAnything so
// simple cross-origin forms / no-cors fetches cannot trigger bodyless POSTs.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin') {
    return res.status(403).json({ error: 'Cross-site request blocked' });
  }
  const origin = req.headers.origin;
  if (origin) {
    const host = String(req.headers.host || '').toLowerCase();
    const normOrigin = String(origin).toLowerCase();
    if (normOrigin !== `http://${host}` && normOrigin !== `https://${host}`) {
      return res.status(403).json({ error: 'Cross-origin request blocked' });
    }
  }
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const mime = ct.split(';')[0].trim();
  const xrw = String(req.headers['x-requested-with'] || '');
  if (mime !== 'application/json' && xrw !== 'SwipeAnything') {
    return res.status(403).json({ error: 'Missing required CSRF header (Content-Type: application/json or X-Requested-With)' });
  }
  next();
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/** @type {{ adapterId: string, adapter: import('./adapters/base').Adapter, queue: any[], queueIds: Set<string>, index: number, history: any[], decisions: Record<string, string>, configSignature: string, sessionKey: string } | null} */
let session = null;

// Serialize session-mutating routes so rapid/overlapping requests cannot race
// on session.index, session.history, or adapter mutations.
let sessionOp = Promise.resolve();
function withSessionLock(fn) {
  const run = sessionOp.then(fn, fn);
  sessionOp = run.catch(() => {});
  return run;
}

function secretKeysForAdapter(adapterId) {
  const AdapterClass = getAdapter(adapterId);
  if (!AdapterClass || !Array.isArray(AdapterClass.configSchema)) return new Set();
  return new Set(
    AdapterClass.configSchema.filter((f) => f && f.type === 'password').map((f) => f.key)
  );
}

function stripSecrets(config) {
  if (!config || typeof config !== 'object') return config;
  const secretKeys = secretKeysForAdapter(config.adapter);
  const settings = { ...(config.settings || {}) };
  for (const key of secretKeys) {
    delete settings[key];
  }
  return { adapter: config.adapter, settings };
}

function redactConfigForClient(config) {
  if (!config || typeof config !== 'object') return { config: null, redactedSecrets: [] };
  const secretKeys = secretKeysForAdapter(config.adapter);
  const settings = { ...(config.settings || {}) };
  const redactedSecrets = [];
  for (const key of secretKeys) {
    if (settings[key]) {
      redactedSecrets.push(key);
      settings[key] = '';
    }
  }
  return { config: { adapter: config.adapter, settings }, redactedSecrets };
}

function normalizeEndpointIdentity(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(String(rawUrl).trim());
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${u.origin.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

function mergePreservedSecrets(incoming, existing) {
  if (!existing || existing.adapter !== incoming.adapter) return incoming;
  const secretKeys = secretKeysForAdapter(incoming.adapter);
  if (!secretKeys.size) return incoming;
  const merged = { ...(incoming.settings || {}) };
  const prevSettings = existing.settings || {};

  // Only preserve stored credentials when the connection identity (endpoint
  // origin + normalized path, and username when used) is unchanged, preventing
  // redacted secrets from being redirected to a different host or scheme.
  if (prevSettings.serverUrl) {
    const prevId = normalizeEndpointIdentity(prevSettings.serverUrl);
    const nextId = normalizeEndpointIdentity(merged.serverUrl);
    if (!prevId || !nextId || prevId !== nextId) return incoming;
  }
  if (prevSettings.username !== undefined && merged.username !== prevSettings.username) {
    return incoming;
  }

  for (const key of secretKeys) {
    if ((merged[key] === undefined || merged[key] === '') && prevSettings[key]) {
      merged[key] = prevSettings[key];
    }
  }
  return { adapter: incoming.adapter, settings: merged };
}

function writePrivateFileSync(targetPath, data) {
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, data, { mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  fs.renameSync(tmpPath, targetPath);
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveConfig(config) {
  writePrivateFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

function hashSafeConfig(config) {
  const safe = stripSecrets(config);
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(safe)).digest('hex')}`;
}

function sessionKeyFor(config) {
  if (config && config.adapter === 'folder') {
    const s = config.settings || {};
    return JSON.stringify({
      adapter: 'folder',
      folderPath: path.resolve(s.folderPath || '.'),
      recursive: Boolean(s.recursive),
      extensions: String(s.extensions || '')
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
        .sort(),
    });
  }
  return hashSafeConfig(config);
}

function readSessionStore() {
  if (!fs.existsSync(SESSION_PATH)) return { version: 2, sessions: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
    if (raw && raw.version === 2 && raw.sessions && typeof raw.sessions === 'object') {
      return raw;
    }
    if (raw && typeof raw.configSignature === 'string') {
      return { version: 2, sessions: { [raw.configSignature]: raw } };
    }
  } catch {
    // ignore corrupt session file
  }
  return { version: 2, sessions: {} };
}

function loadSavedSession(sessionKey, configSignature) {
  const store = readSessionStore();
  return store.sessions[sessionKey] || store.sessions[configSignature] || null;
}

function persistSession(s) {
  try {
    const store = readSessionStore();
    store.sessions[s.sessionKey] = {
      configSignature: s.configSignature,
      itemIds: s.queue.map((item) => item.id),
      index: s.index,
      history: s.history,
      decisions: s.decisions,
    };
    writePrivateFileSync(SESSION_PATH, JSON.stringify(store));
  } catch {
    // best-effort; a failed write just means we won't resume after a restart
  }
}

function arraysEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function collectSavedDecisions(saved) {
  const decisions = {};
  if (saved && saved.decisions && typeof saved.decisions === 'object') {
    for (const [id, actionId] of Object.entries(saved.decisions)) {
      if (typeof actionId === 'string') decisions[id] = actionId;
    }
  }
  if (saved && Array.isArray(saved.history)) {
    for (const entry of saved.history) {
      if (entry && entry.item && entry.item.id && typeof entry.actionId === 'string') {
        decisions[entry.item.id] = entry.actionId;
      }
    }
  }
  return decisions;
}

async function startSession(config) {
  const AdapterClass = getAdapter(config.adapter);
  if (!AdapterClass) throw new Error(`Unknown adapter: ${config.adapter}`);
  const adapter = new AdapterClass(config.settings || {});
  await adapter.init();
  const queue = await adapter.list();
  const configSignature = hashSafeConfig(config);
  const sessionKey = sessionKeyFor(config);

  session = {
    adapterId: config.adapter,
    adapter,
    queue,
    queueIds: new Set(queue.map((item) => item.id)),
    index: 0,
    history: [],
    decisions: {},
    configSignature,
    sessionKey,
  };

  // Resume progress for this source across restarts and rescans. When the
  // item list is unchanged, restore the exact cursor and undo stack. When
  // items disappeared (e.g. rejected to trash or moved to organize folders)
  // or new items appeared, keep every prior non-skip decision ahead of the
  // cursor so already-kept items are never re-shown.
  const saved = loadSavedSession(sessionKey, configSignature);
  if (saved) {
    const savedDecisions = collectSavedDecisions(saved);
    const currentIds = queue.map((i) => i.id);
    const hasRelocatedReturn =
      config.adapter === 'folder' &&
      currentIds.some((id) => {
        const d = savedDecisions[id];
        return typeof d === 'string' && (d === 'reject' || d.startsWith('move-'));
      });
    if (arraysEqual(saved.itemIds, currentIds) && !hasRelocatedReturn) {
      session.index = Math.min(Math.max(0, Number(saved.index) || 0), queue.length);
      session.history = Array.isArray(saved.history) ? saved.history : [];
      session.decisions = savedDecisions;
    } else if (Object.keys(savedDecisions).length > 0) {
      const reviewed = [];
      const unreviewed = [];
      const nextDecisions = { ...savedDecisions };
      for (const item of queue) {
        const decision = savedDecisions[item.id];
        // For folder adapter, reject and move-N relocate the file off disk; if an
        // item with the same relative path reappears on rescan, it was restored
        // or replaced by a new file and should be reviewed rather than skipped.
        const isRelocatedReturn =
          config.adapter === 'folder' &&
          typeof decision === 'string' &&
          (decision === 'reject' || decision.startsWith('move-'));
        if (decision && decision !== 'skip' && !isRelocatedReturn) {
          reviewed.push(item);
        } else {
          if (isRelocatedReturn) delete nextDecisions[item.id];
          unreviewed.push(item);
        }
      }
      session.queue = [...reviewed, ...unreviewed];
      session.queueIds = new Set(session.queue.map((item) => item.id));
      session.index = reviewed.length;
      session.history = [];
      session.decisions = nextDecisions;
    }
  }

  persistSession(session);
  return session;
}

async function ensureSessionUnlocked() {
  if (session) return session;
  const config = loadConfig();
  if (!config) return null;
  return startSession(config);
}

async function ensureSession() {
  if (session) return session;
  return withSessionLock(ensureSessionUnlocked);
}

async function queuePayload(s) {
  const remaining = s.queue.slice(s.index);
  const counts = {};
  const historyIds = new Set();
  for (const entry of s.history) {
    counts[entry.actionId] = (counts[entry.actionId] || 0) + 1;
    if (entry.item && entry.item.id) historyIds.add(entry.item.id);
  }
  for (let i = 0; i < s.index; i += 1) {
    const item = s.queue[i];
    if (!item || historyIds.has(item.id)) continue;
    const actionId = s.decisions && s.decisions[item.id];
    if (actionId) counts[actionId] = (counts[actionId] || 0) + 1;
  }
  const trashInfo = await s.adapter.describeTrash().catch(() => null);
  return {
    adapterId: s.adapterId,
    sourceLabel: s.adapter.describeSource(),
    actions: typeof s.adapter.getActions === 'function' ? s.adapter.getActions() : s.adapter.constructor.actions,
    total: s.queue.length,
    reviewed: s.index,
    counts,
    current: remaining[0] || null,
    upcoming: remaining.slice(1, 4),
    canUndo: s.history.length > 0,
    trashInfo,
    ui: typeof s.adapter.uiHints === 'function' ? s.adapter.uiHints() : {},
  };
}

app.get('/api/adapters', (req, res) => {
  res.json(listAdapters());
});

app.get('/api/config', (req, res) => {
  res.json(redactConfigForClient(loadConfig()));
});

app.post('/api/config', (req, res) =>
  withSessionLock(async () => {
    const { adapter, settings } = req.body || {};
    const AdapterClass = getAdapter(adapter);
    if (!AdapterClass) {
      return res.status(400).json({ error: `Unknown adapter: ${adapter}` });
    }
    const config = mergePreservedSecrets({ adapter, settings: settings || {} }, loadConfig());
    try {
      await startSession(config); // validates settings before persisting
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    saveConfig(config);
    res.json({ ok: true });
  })
);

app.post('/api/browse-folder', (req, res) => {
  if (process.platform !== 'darwin') {
    return res.status(501).json({ error: 'Native folder picker is only available on macOS. Enter the path manually.' });
  }
  const script = 'POSIX path of (choose folder with prompt "Select a folder for SwipeAnything")';
  execFile('osascript', ['-e', script], { timeout: 120000 }, (err, stdout) => {
    if (err) {
      const message = /user canceled/i.test(err.message || '') ? 'Cancelled' : err.message;
      return res.status(400).json({ error: message });
    }
    res.json({ path: stdout.trim() });
  });
});

app.get('/api/queue', async (req, res) => {
  const s = await ensureSession().catch((err) => ({ __error: err }));
  if (!s) return res.status(409).json({ error: 'Not configured yet' });
  if (s.__error) return res.status(400).json({ error: s.__error.message });
  res.json(await queuePayload(s));
});

app.post('/api/rescan', (req, res) =>
  withSessionLock(async () => {
    const config = loadConfig();
    if (!config) return res.status(409).json({ error: 'Not configured yet' });
    try {
      const s = await startSession(config);
      res.json(await queuePayload(s));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  })
);

// Adapters that report uiHints().supportsFilter read settings.filter in list().
app.post('/api/filter', (req, res) =>
  withSessionLock(async () => {
    const config = loadConfig();
    if (!config) return res.status(409).json({ error: 'Not configured yet' });
    const next = { ...config, settings: { ...(config.settings || {}), filter: String((req.body || {}).filter || '') } };
    try {
      const s = await startSession(next);
      saveConfig(next);
      res.json(await queuePayload(s));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  })
);

app.get('/api/preview/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).end();
  if (!s.queueIds.has(req.params.itemId)) return res.status(404).end();
  try {
    const handled = await s.adapter.streamPreview(req.params.itemId, res, req);
    if (!handled) res.status(404).end();
  } catch (err) {
    if (!res.headersSent) res.status(400).json({ error: err.message });
  }
});

app.get('/api/thumbnail/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).end();
  if (!s.queueIds.has(req.params.itemId)) return res.status(404).end();
  try {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    const handled = await s.adapter.streamThumbnail(req.params.itemId, res);
    if (!handled && !res.headersSent) res.status(404).end();
  } catch (err) {
    if (!res.headersSent) res.status(400).json({ error: err.message });
  }
});

app.get('/api/source/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).end();
  if (!s.queueIds.has(req.params.itemId)) return res.status(404).end();
  if (typeof s.adapter.streamSource !== 'function') return res.status(404).end();
  try {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    const handled = await s.adapter.streamSource(req.params.itemId, res, req);
    if (!handled && !res.headersSent) res.status(404).end();
  } catch (err) {
    if (!res.headersSent) res.status(400).json({ error: err.message });
  }
});

app.get('/api/details/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).json({ error: 'Not configured yet' });
  if (!s.queueIds.has(req.params.itemId)) return res.status(404).json({ error: 'Item not found in current queue' });
  if (typeof s.adapter.getDetails !== 'function') {
    return res.status(501).json({ error: 'Details not supported by this adapter' });
  }
  try {
    const details = await s.adapter.getDetails(req.params.itemId);
    if (!details) return res.status(404).json({ error: 'No details available' });
    res.json(details);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/reveal/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).json({ error: 'Not configured yet' });
  if (!s.queueIds.has(req.params.itemId)) return res.status(404).json({ error: 'Item not found in current queue' });
  if (typeof s.adapter.reveal !== 'function') {
    return res.status(501).json({ error: 'Reveal not supported by this adapter' });
  }
  try {
    const handled = await s.adapter.reveal(req.params.itemId);
    if (!handled) return res.status(501).json({ error: 'Reveal not available on this platform' });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/action', (req, res) =>
  withSessionLock(async () => {
    const s = await ensureSessionUnlocked().catch(() => null);
    if (!s) return res.status(409).json({ error: 'Not configured yet' });
    const { itemId, actionId } = req.body || {};
    const note = typeof (req.body && req.body.note) === 'string' ? req.body.note.trim().slice(0, 2000) : '';
    const item = s.queue[s.index];
    if (!item || item.id !== itemId) {
      return res.status(409).json({ error: 'Item is stale, refresh the queue' });
    }
    const actions =
      typeof s.adapter.getActions === 'function' ? s.adapter.getActions() : s.adapter.constructor.actions;
    const validAction = actions.some((a) => a.id === actionId);
    if (!validAction) {
      return res.status(400).json({ error: `Unknown action: ${actionId}` });
    }
    let record;
    try {
      record = await s.adapter.applyAction(item, actionId, note ? { note } : undefined);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    s.history.push({ index: s.index, item, actionId, note: note || undefined, record: record || null });
    s.decisions[item.id] = actionId;
    s.index += 1;
    persistSession(s);
    res.json(await queuePayload(s));
  })
);

app.post('/api/undo', (req, res) =>
  withSessionLock(async () => {
    const s = await ensureSessionUnlocked().catch(() => null);
    if (!s) return res.status(409).json({ error: 'Not configured yet' });
    const entry = s.history.pop();
    if (!entry) return res.status(409).json({ error: 'Nothing to undo' });
    try {
      if (entry.record) await s.adapter.undo(entry.record);
    } catch (err) {
      // put the history entry back so the user doesn't lose track of it
      s.history.push(entry);
      return res.status(400).json({ error: err.message });
    }
    const prev = [...s.history].reverse().find((h) => h.item && h.item.id === entry.item.id);
    if (prev) {
      s.decisions[entry.item.id] = prev.actionId;
    } else {
      delete s.decisions[entry.item.id];
    }
    s.index = entry.index;
    persistSession(s);
    const payload = await queuePayload(s);
    if (entry.note) payload.restoredNote = entry.note;
    res.json(payload);
  })
);

app.post('/api/empty-trash', (req, res) =>
  withSessionLock(async () => {
    const s = await ensureSessionUnlocked().catch(() => null);
    if (!s) return res.status(409).json({ error: 'Not configured yet' });
    try {
      await s.adapter.emptyTrash();
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    // Permanently deleted items must be removed from s.queue as well as
    // s.history so Undo never resurfaces deleted files as broken ghost cards.
    const purgedIndices = [];
    for (let i = 0; i < s.index && i < s.queue.length; i += 1) {
      if (s.decisions[s.queue[i].id] === 'reject') purgedIndices.push(i);
    }
    if (purgedIndices.length > 0) {
      const purgedSet = new Set(purgedIndices);
      const removedBefore = (pos) => purgedIndices.filter((idx) => idx < pos).length;
      s.queue = s.queue.filter((_, idx) => !purgedSet.has(idx));
      s.queueIds = new Set(s.queue.map((item) => item.id));
      s.index -= removedBefore(s.index);
      s.history = s.history
        .filter((entry) => entry.actionId !== 'reject' && !purgedSet.has(entry.index))
        .map((entry) => ({ ...entry, index: entry.index - removedBefore(entry.index) }));
    } else {
      s.history = s.history.filter((entry) => entry.actionId !== 'reject');
    }
    persistSession(s);
    res.json(await queuePayload(s));
  })
);

function start(port = PORT, host = HOST) {
  boundHost = host;
  return new Promise((resolve) => {
    const server = app.listen(port, host, () => resolve(server));
  });
}

if (require.main === module) {
  start().then((server) => {
    const addr = server.address();
    console.log(`SwipeAnything running at http://${boundHost === '127.0.0.1' ? 'localhost' : boundHost}:${addr.port}`);
  });
}

module.exports = { app, start };
