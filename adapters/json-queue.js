'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Adapter } = require('./base');

const DEFAULT_ACTIONS = [
  { id: 'keep', label: 'Keep', key: 'ArrowRight', direction: 'right', group: 'primary' },
  { id: 'reject', label: 'Reject', key: 'ArrowLeft', direction: 'left', group: 'primary' },
  { id: 'skip', label: 'Skip', key: 'ArrowDown', direction: 'down', group: 'primary' },
];

// Keys the UI already uses for navigation/details; queue files may not rebind them.
const RESERVED_KEYS = new Set(['ArrowUp', 'i', 'I', ' ']);

/**
 * Review any list of records produced by another tool. A JSON file supplies
 * the cards and the available actions; every decision is appended to a JSONL
 * file next to it. Nothing else is touched, so a separate script decides what
 * the decisions mean (re-categorize ledger rows, label emails, ...).
 *
 * Queue file:
 *   {
 *     "title": "optional source label",
 *     "actions": [{ "id": "keep", "label": "Keep", "key": "ArrowRight", "direction": "right" }, ...],
 *     "items": [{ "id": "...", "title": "...", "subtitle": "...", "meta": {...},
 *                 "text": "card body", "details": [{ "label": "...", "value": "..." }] }]
 *   }
 *
 * Decisions file (one JSON object per line):
 *   { "ts": "2026-12-04T17:00:00.000Z", "id": "<item id>", "action": "<action id>" }
 */
class JsonQueueAdapter extends Adapter {
  static id = 'json-queue';
  static label = 'JSON queue';
  static description =
    'Review records from a JSON file (cards + actions defined in the file). Decisions are appended to a JSONL file for another script to apply.';

  static configSchema = [
    {
      key: 'queueFile',
      label: 'Queue file (.json)',
      type: 'text',
      required: true,
      placeholder: '/absolute/path/to/queue.json',
    },
    {
      key: 'decisionsFile',
      label: 'Decisions file (.jsonl, default: next to the queue file)',
      type: 'text',
      required: false,
      placeholder: '/absolute/path/to/queue.decisions.jsonl',
    },
    {
      key: 'hideDecided',
      label: 'Hide items that already have a decision',
      type: 'checkbox',
      default: true,
    },
    {
      key: 'filter',
      label: 'Filter (words, key:value on meta, -word to exclude)',
      type: 'text',
      required: false,
      placeholder: 'tier:1 now:Other -groceries',
    },
    {
      key: 'sourceRoot',
      label: 'Allowed source files root (optional folder for /api/source downloads)',
      type: 'text',
      required: false,
      placeholder: '/absolute/path/to/library',
    },
  ];

  static actions = DEFAULT_ACTIONS;

  constructor(settings) {
    super(settings);
    this.queueFile = settings.queueFile ? path.resolve(String(settings.queueFile)) : '';
    this.decisionsFile = settings.decisionsFile
      ? path.resolve(String(settings.decisionsFile))
      : this.queueFile.replace(/\.json$/i, '') + '.decisions.jsonl';
    this.excludeDecisionsFile = settings.excludeDecisionsFile
      ? path.resolve(String(settings.excludeDecisionsFile))
      : '';
    const rawExActions = settings.excludeActions;
    if (Array.isArray(rawExActions)) {
      this.excludeActions = new Set(rawExActions.map((a) => String(a).trim()).filter(Boolean));
    } else if (typeof rawExActions === 'string' && rawExActions.trim()) {
      this.excludeActions = new Set(rawExActions.split(',').map((a) => a.trim()).filter(Boolean));
    } else {
      this.excludeActions = new Set();
    }
    this.titleOverride = settings.titleOverride ? String(settings.titleOverride).trim() : '';
    this.sourceRoot = settings.sourceRoot ? path.resolve(String(settings.sourceRoot)) : '';
    this.hideDecided = settings.hideDecided !== false;
    this.filter = String(settings.filter || '').trim();
    this._doc = null;
    this._byId = new Map();
  }

  async _readQueue() {
    let raw;
    try {
      raw = await fsp.readFile(this.queueFile, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read queue file ${this.queueFile}: ${err.message}`);
    }
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Queue file is not valid JSON: ${err.message}`);
    }
    if (!doc || !Array.isArray(doc.items)) throw new Error('Queue file must contain an "items" array');
    const actions = Array.isArray(doc.actions) && doc.actions.length ? doc.actions : DEFAULT_ACTIONS;
    const seenIds = new Set();
    const seenKeys = new Set();
    for (const a of actions) {
      if (!a || !a.id || !a.label || !a.key) throw new Error('Each action needs id, label and key');
      if (seenIds.has(a.id)) throw new Error(`Duplicate action id: ${a.id}`);
      if (seenKeys.has(a.key)) throw new Error(`Duplicate action key: ${a.key}`);
      if (RESERVED_KEYS.has(a.key)) throw new Error(`Action key "${a.key}" is reserved by the UI`);
      seenIds.add(a.id);
      seenKeys.add(a.key);
    }
    doc.actions = actions;
    return doc;
  }

  /** Latest live decision per item id from a JSONL decisions file. */
  async _readDecisionsFile(filePath) {
    if (!filePath) return new Map();
    let raw = '';
    try {
      raw = await fsp.readFile(filePath, 'utf8');
    } catch {
      return new Map();
    }
    const latest = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec && rec.id) latest.set(String(rec.id), rec);
    }
    return latest;
  }

  /** Latest live decision per item id (undo lines cancel the decision they reference). */
  async readDecisions() {
    return this._readDecisionsFile(this.decisionsFile);
  }

  async init() {
    if (!this.queueFile) throw new Error('Queue file is required');
    this._doc = await this._readQueue();
    await fsp.mkdir(path.dirname(this.decisionsFile), { recursive: true });
  }

  getActions() {
    return this._doc ? this._doc.actions : DEFAULT_ACTIONS;
  }

  async list() {
    const decided = this.hideDecided ? await this.readDecisions() : new Map();
    const partnerDecided = this.excludeDecisionsFile
      ? await this._readDecisionsFile(this.excludeDecisionsFile)
      : new Map();
    const match = compileFilter(this.filter);
    const items = [];
    for (const raw of this._doc.items) {
      if (!raw || raw.id == null) continue;
      const id = String(raw.id);
      this._byId.set(id, raw);
      if (decided.has(id)) continue;
      const partnerRec = partnerDecided.get(id);
      if (partnerRec && (this.excludeActions.size === 0 || this.excludeActions.has(String(partnerRec.action)))) {
        continue;
      }
      if (!match(raw)) continue;
      const hasImage = typeof raw.image === 'string' && raw.image.trim().length > 0;
      const hasText = Boolean(raw.text);
      const previewType = hasImage && hasText ? 'image-text' : hasImage ? 'image' : hasText ? 'text' : 'none';
      const safeLinks = Array.isArray(raw.links)
        ? raw.links
            .filter((l) => l && l.label && isSafeLinkUrl(l.url))
            .map((l) => ({ label: String(l.label), url: String(l.url).trim() }))
        : [];
      items.push({
        id,
        title: String(raw.title || id),
        subtitle: raw.subtitle ? String(raw.subtitle) : undefined,
        previewType,
        meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : undefined,
        links: safeLinks.length ? safeLinks : undefined,
      });
    }
    return items;
  }

  async applyAction(item, actionId, meta) {
    const rec = { ts: new Date().toISOString(), id: item.id, action: actionId };
    if (meta && typeof meta.note === 'string' && meta.note.trim()) {
      rec.note = meta.note.trim();
    }
    await fsp.appendFile(this.decisionsFile, JSON.stringify(rec) + '\n');
    return rec;
  }

  async undo(record) {
    if (!record) return;
    let raw = '';
    try {
      raw = await fsp.readFile(this.decisionsFile, 'utf8');
    } catch {
      return;
    }
    const lines = raw.split('\n').filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let rec;
      try {
        rec = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (rec.id === record.id && rec.ts === record.ts && rec.action === record.action) {
        lines.splice(i, 1);
        break;
      }
    }
    await fsp.writeFile(this.decisionsFile, lines.length ? lines.join('\n') + '\n' : '');
  }

  async streamPreview(itemId, res) {
    const raw = this._byId.get(itemId);
    if (!raw || !raw.text) return false;
    res.set('Cache-Control', 'no-store');
    res.type('text/plain; charset=utf-8').send(String(raw.text));
    return true;
  }

  async _pipeFile(realTarget, res) {
    return new Promise((resolve, reject) => {
      const stream = fs.createReadStream(realTarget);
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        res.off('finish', onFinish);
        res.off('close', onClose);
        if (err) {
          stream.destroy();
          if (res.headersSent) {
            if (!res.destroyed) res.destroy(err);
            resolve(true);
          } else {
            reject(err);
          }
        } else {
          resolve(true);
        }
      };
      const onFinish = () => finish();
      const onClose = () => {
        if (!stream.destroyed) stream.destroy();
        finish();
      };
      stream.on('error', finish);
      res.on('finish', onFinish);
      res.on('close', onClose);
      stream.pipe(res);
    });
  }

  async streamThumbnail(itemId, res) {
    const raw = this._byId.get(itemId);
    if (!raw || typeof raw.image !== 'string' || !raw.image.trim()) return false;
    const queueDir = path.resolve(path.dirname(this.queueFile));
    const resolved = path.isAbsolute(raw.image)
      ? path.resolve(raw.image)
      : path.resolve(queueDir, raw.image);
    const rel = path.relative(queueDir, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const mimeMap = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
    };
    try {
      const realQueueDir = await fsp.realpath(queueDir);
      const realTarget = await fsp.realpath(resolved);
      const realRel = path.relative(realQueueDir, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) return false;
      const ext = path.extname(realTarget).toLowerCase();
      const mime = mimeMap[ext];
      if (!mime) return false;
      const st = await fsp.stat(realTarget);
      if (!st.isFile()) return false;
      res.set('Cache-Control', 'public, max-age=86400');
      res.type(mime);
      return await this._pipeFile(realTarget, res);
    } catch {
      return false;
    }
  }

  async streamSource(itemId, res) {
    const raw = this._byId.get(itemId);
    if (!raw || typeof raw.sourceFile !== 'string' || !raw.sourceFile.trim()) return false;
    const queueDir = path.resolve(path.dirname(this.queueFile));
    // Only trust server-configured roots (queueDir and settings.sourceRoot), never _doc.sourceRoot.
    const allowedRoots = [queueDir];
    if (this.sourceRoot) allowedRoots.push(this.sourceRoot);
    const baseDir = this.sourceRoot || queueDir;
    const resolved = path.isAbsolute(raw.sourceFile)
      ? path.resolve(raw.sourceFile)
      : path.resolve(baseDir, raw.sourceFile);
    const mimeMap = {
      '.pdf': { mime: 'application/pdf', inline: true },
      '.epub': { mime: 'application/epub+zip', inline: false },
      '.cbz': { mime: 'application/vnd.comicbook+zip', inline: false },
      '.mobi': { mime: 'application/x-mobipocket-ebook', inline: false },
      '.azw3': { mime: 'application/vnd.amazon.ebook', inline: false },
    };
    try {
      const realTarget = await fsp.realpath(resolved);
      let insideAllowed = false;
      for (const root of allowedRoots) {
        try {
          const realRoot = await fsp.realpath(root);
          const rel = path.relative(realRoot, realTarget);
          if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
            insideAllowed = true;
            break;
          }
        } catch {
          // root may not exist
        }
      }
      if (!insideAllowed) return false;
      // Validate extension after realpath so symlinks cannot bypass the allowlist
      const ext = path.extname(realTarget).toLowerCase();
      const spec = mimeMap[ext];
      if (!spec) return false;
      const st = await fsp.stat(realTarget);
      if (!st.isFile()) return false;
      const rawBase = path.basename(realTarget);
      const asciiBase = rawBase.replace(/[^\x20-\x7e]|["\\]/g, '_');
      const utf8Base = encodeURIComponent(rawBase);
      const disp = spec.inline ? 'inline' : 'attachment';
      res.set('Cache-Control', 'private, max-age=3600');
      res.set('Content-Disposition', `${disp}; filename="${asciiBase}"; filename*=UTF-8''${utf8Base}`);
      if (spec.inline && spec.mime === 'application/pdf') {
        res.set('Content-Security-Policy', "default-src 'none'; object-src 'self'; frame-ancestors 'self'");
      }
      res.type(spec.mime);
      return await this._pipeFile(realTarget, res);
    } catch {
      return false;
    }
  }

  async getDetails(itemId) {
    const raw = this._byId.get(itemId);
    if (!raw) return { fields: [], actions: [] };
    const fields = Array.isArray(raw.details)
      ? raw.details
          .filter((f) => f && f.label && f.value != null && f.value !== '')
          .map((f) => ({
            label: String(f.label),
            value: String(f.value),
            ...(isSafeLinkUrl(f.url) ? { url: String(f.url).trim() } : {}),
          }))
      : [];
    return { fields, actions: [] };
  }

  uiHints() {
    const presets = this._doc && Array.isArray(this._doc.filters) ? this._doc.filters : [];
    return {
      supportsDetails: true,
      supportsFilter: true,
      supportsNotes: true,
      filter: this.filter,
      filterPresets: presets.filter((f) => f && f.label && typeof f.query === 'string'),
    };
  }

  describeSource() {
    const label = this.titleOverride || (this._doc && this._doc.title ? this._doc.title : path.basename(this.queueFile));
    return `${label} (JSON queue)${this.filter ? ` · filter: ${this.filter}` : ''}`;
  }
}

/**
 * Filter syntax: space-separated terms, all must match.
 *   word        anywhere in title, subtitle, text or meta values
 *   key:value   meta[key] contains value (title/subtitle/text also work as keys)
 *   -term       excludes cards matching term (either form)
 * Matching is case-insensitive.
 */
function compileFilter(query) {
  const terms = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => {
      const negate = t.startsWith('-') && t.length > 1;
      const body = negate ? t.slice(1) : t;
      const idx = body.indexOf(':');
      return idx > 0 ? { negate, key: body.slice(0, idx), value: body.slice(idx + 1) } : { negate, value: body };
    });
  if (!terms.length) return () => true;
  return (raw) => {
    const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
    const metaLower = {};
    for (const [k, v] of Object.entries(meta)) {
      metaLower[k.toLowerCase()] = v;
    }
    const fields = { title: raw.title, subtitle: raw.subtitle, text: raw.text };
    const hay = [raw.title, raw.subtitle, raw.text, ...Object.values(meta)].map((v) => String(v ?? '')).join('\n').toLowerCase();
    return terms.every((t) => {
      let hit;
      if (t.key) {
        const source = Object.prototype.hasOwnProperty.call(metaLower, t.key) ? metaLower[t.key] : fields[t.key];
        hit = source != null ? String(source).toLowerCase().includes(t.value) : hay.includes(`${t.key}:${t.value}`);
      } else {
        hit = hay.includes(t.value);
      }
      return t.negate ? !hit : hit;
    });
  };
}

function isSafeLinkUrl(url) {
  if (typeof url !== 'string') return false;
  const s = url.trim();
  return s.startsWith('https://') || s.startsWith('http://') || s.startsWith('/api/source/');
}

module.exports = { JsonQueueAdapter, DEFAULT_ACTIONS, compileFilter, isSafeLinkUrl };
