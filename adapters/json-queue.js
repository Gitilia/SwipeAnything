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
  ];

  static actions = DEFAULT_ACTIONS;

  constructor(settings) {
    super(settings);
    this.queueFile = settings.queueFile ? path.resolve(String(settings.queueFile)) : '';
    this.decisionsFile = settings.decisionsFile
      ? path.resolve(String(settings.decisionsFile))
      : this.queueFile.replace(/\.json$/i, '') + '.decisions.jsonl';
    this.hideDecided = settings.hideDecided !== false;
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

  /** Latest live decision per item id (undo lines cancel the decision they reference). */
  async readDecisions() {
    let raw = '';
    try {
      raw = await fsp.readFile(this.decisionsFile, 'utf8');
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
      if (rec && rec.id) latest.set(rec.id, rec);
    }
    return latest;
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
    const items = [];
    for (const raw of this._doc.items) {
      if (!raw || raw.id == null) continue;
      const id = String(raw.id);
      this._byId.set(id, raw);
      if (decided.has(id)) continue;
      items.push({
        id,
        title: String(raw.title || id),
        subtitle: raw.subtitle ? String(raw.subtitle) : undefined,
        previewType: raw.text ? 'text' : 'none',
        meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : undefined,
      });
    }
    return items;
  }

  async applyAction(item, actionId) {
    const rec = { ts: new Date().toISOString(), id: item.id, action: actionId };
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

  async getDetails(itemId) {
    const raw = this._byId.get(itemId);
    if (!raw) return { fields: [], actions: [] };
    const fields = Array.isArray(raw.details)
      ? raw.details
          .filter((f) => f && f.label && f.value != null && f.value !== '')
          .map((f) => ({ label: String(f.label), value: String(f.value) }))
      : [];
    return { fields, actions: [] };
  }

  uiHints() {
    return { supportsDetails: true };
  }

  describeSource() {
    const label = this._doc && this._doc.title ? this._doc.title : path.basename(this.queueFile);
    return `${label} (JSON queue)`;
  }
}

module.exports = { JsonQueueAdapter, DEFAULT_ACTIONS };
