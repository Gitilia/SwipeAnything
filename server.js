'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { getAdapter, listAdapters } = require('./adapters/registry');

const app = express();
const PORT = process.env.PORT || 5757;
// Overridable so the test suite (and anyone running multiple instances) can
// point at an isolated config/session file instead of the project's own.
const CONFIG_PATH = process.env.SWIPEANYTHING_CONFIG_PATH || path.join(__dirname, 'swipeanything.config.json');
const SESSION_PATH = process.env.SWIPEANYTHING_SESSION_PATH || path.join(__dirname, '.swipeanything-session.json');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/** @type {{ adapterId: string, adapter: import('./adapters/base').Adapter, queue: any[], index: number, history: any[], decisions: Record<string, string>, configSignature: string, sessionKey: string } | null} */
let session = null;

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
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
  return JSON.stringify(config);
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
    const tmpPath = `${SESSION_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store));
    fs.renameSync(tmpPath, SESSION_PATH);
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
  const configSignature = JSON.stringify(config);
  const sessionKey = sessionKeyFor(config);

  session = {
    adapterId: config.adapter,
    adapter,
    queue,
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
    if (arraysEqual(saved.itemIds, currentIds)) {
      session.index = Math.min(Math.max(0, Number(saved.index) || 0), queue.length);
      session.history = Array.isArray(saved.history) ? saved.history : [];
      session.decisions = savedDecisions;
    } else if (Object.keys(savedDecisions).length > 0) {
      const reviewed = [];
      const unreviewed = [];
      for (const item of queue) {
        const decision = savedDecisions[item.id];
        if (decision && decision !== 'skip') {
          reviewed.push(item);
        } else {
          unreviewed.push(item);
        }
      }
      session.queue = [...reviewed, ...unreviewed];
      session.index = reviewed.length;
      session.history = [];
      session.decisions = savedDecisions;
    }
  }

  persistSession(session);
  return session;
}

async function ensureSession() {
  if (session) return session;
  const config = loadConfig();
  if (!config) return null;
  return startSession(config);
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
  res.json({ config: loadConfig() });
});

app.post('/api/config', async (req, res) => {
  const { adapter, settings } = req.body || {};
  const AdapterClass = getAdapter(adapter);
  if (!AdapterClass) {
    return res.status(400).json({ error: `Unknown adapter: ${adapter}` });
  }
  const config = { adapter, settings: settings || {} };
  try {
    await startSession(config); // validates settings before persisting
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  saveConfig(config);
  res.json({ ok: true });
});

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

app.post('/api/rescan', async (req, res) => {
  const config = loadConfig();
  if (!config) return res.status(409).json({ error: 'Not configured yet' });
  session = null;
  try {
    const s = await startSession(config);
    res.json(await queuePayload(s));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Adapters that report uiHints().supportsFilter read settings.filter in list().
app.post('/api/filter', async (req, res) => {
  const config = loadConfig();
  if (!config) return res.status(409).json({ error: 'Not configured yet' });
  const next = { ...config, settings: { ...(config.settings || {}), filter: String((req.body || {}).filter || '') } };
  session = null;
  try {
    const s = await startSession(next);
    saveConfig(next);
    res.json(await queuePayload(s));
  } catch (err) {
    session = null;
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/preview/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).end();
  try {
    const handled = await s.adapter.streamPreview(req.params.itemId, res, req);
    if (!handled) res.status(404).end();
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/thumbnail/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).end();
  try {
    const handled = await s.adapter.streamThumbnail(req.params.itemId, res);
    if (!handled) res.status(404).end();
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/details/:itemId', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).json({ error: 'Not configured yet' });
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

app.post('/api/action', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).json({ error: 'Not configured yet' });
  const { itemId, actionId } = req.body || {};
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
    record = await s.adapter.applyAction(item, actionId);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  s.history.push({ index: s.index, item, actionId, record: record || null });
  s.decisions[item.id] = actionId;
  s.index += 1;
  persistSession(s);
  res.json(await queuePayload(s));
});

app.post('/api/undo', async (req, res) => {
  const s = await ensureSession().catch(() => null);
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
  res.json(await queuePayload(s));
});

app.post('/api/empty-trash', async (req, res) => {
  const s = await ensureSession().catch(() => null);
  if (!s) return res.status(409).json({ error: 'Not configured yet' });
  try {
    await s.adapter.emptyTrash();
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  res.json(await queuePayload(s));
});

function start(port = PORT) {
  return new Promise((resolve) => {
    const server = app.listen(port, () => resolve(server));
  });
}

if (require.main === module) {
  start().then((server) => {
    console.log(`SwipeAnything running at http://localhost:${server.address().port}`);
  });
}

module.exports = { app, start };
