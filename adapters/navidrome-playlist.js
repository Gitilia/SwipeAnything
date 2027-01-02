'use strict';

const crypto = require('crypto');
const fsp = require('fs').promises;
const path = require('path');
const { Readable } = require('stream');
const { Adapter } = require('./base');
const { compileFilter } = require('./json-queue');
const { formatDuration } = require('./navidrome');

const ACTIONS_EN = [
  { id: 'add', label: 'Add', key: 'ArrowRight', direction: 'right', group: 'primary' },
  { id: 'reject', label: 'No', key: 'ArrowLeft', direction: 'left', isDestructive: true, group: 'primary' },
  { id: 'skip', label: 'Skip', key: 'ArrowDown', direction: 'down', group: 'primary' },
];

const ACTIONS_RU = [
  { id: 'add', label: 'Добавить', key: 'ArrowRight', direction: 'right', group: 'primary' },
  { id: 'reject', label: 'Нет', key: 'ArrowLeft', direction: 'left', isDestructive: true, group: 'primary' },
  { id: 'skip', label: 'Пропустить', key: 'ArrowDown', direction: 'down', group: 'primary' },
];

/**
 * Curate a Navidrome playlist from a pre-built JSON track catalog.
 *
 * Right swipe ("add") appends the song directly to a dedicated Navidrome
 * playlist and records the decision in a local JSONL file.
 * Left swipe ("reject") records the decision locally only — it never deletes
 * files, never alters star ratings, and never touches other playlists.
 * Undo reverses both the JSONL record and the Navidrome playlist insertion.
 */
class NavidromePlaylistAdapter extends Adapter {
  static id = 'navidrome-playlist';
  static label = 'Navidrome Playlist';
  static description =
    'Swipe through a curated catalog of Navidrome songs and build a separate Navidrome playlist without touching ratings or files.';

  static configSchema = [
    {
      key: 'serverUrl',
      label: 'Navidrome server URL',
      type: 'text',
      required: true,
      placeholder: 'http://navidrome.local:4533',
    },
    { key: 'username', label: 'Username', type: 'text', required: true },
    { key: 'password', label: 'Password', type: 'password', required: true },
    {
      key: 'targetPlaylistName',
      label: 'Target Navidrome playlist name',
      type: 'text',
      required: true,
      default: 'Плейлист родителей',
    },
    {
      key: 'queueFile',
      label: 'Catalog JSON file',
      type: 'text',
      required: true,
      placeholder: '/data/russian-queue.json',
    },
    {
      key: 'decisionsFile',
      label: 'Decisions JSONL file (default: next to queue file)',
      type: 'text',
      required: false,
      placeholder: '/data/russian-queue.decisions.jsonl',
    },
    {
      key: 'locale',
      label: 'UI language',
      type: 'select',
      default: 'ru',
      options: [
        { value: 'ru', label: 'Russian (Русский)' },
        { value: 'en', label: 'English' },
      ],
    },
    {
      key: 'transcodeBitrate',
      label: 'MP3 stream bitrate (kbps, 0 = raw)',
      type: 'number',
      default: 192,
    },
    {
      key: 'publicNavidromeUrl',
      label: 'Public Navidrome URL (optional link in playlist modal)',
      type: 'text',
      required: false,
      placeholder: 'https://music.example.com',
    },
    {
      key: 'filter',
      label: 'Filter',
      type: 'text',
      required: false,
      placeholder: '',
    },
  ];

  static actions = ACTIONS_EN;

  constructor(settings = {}) {
    super(settings);
    this.serverUrl = String(settings.serverUrl || '').replace(/\/+$/, '');
    this.username = settings.username || '';
    this.password = settings.password || '';
    this.targetPlaylistName = String(settings.targetPlaylistName || 'Плейлист родителей').trim();
    this.queueFile = settings.queueFile ? path.resolve(String(settings.queueFile)) : '';
    this.decisionsFile = settings.decisionsFile
      ? path.resolve(String(settings.decisionsFile))
      : this.queueFile.replace(/\.json$/i, '') + '.decisions.jsonl';
    this.locale = settings.locale === 'en' ? 'en' : 'ru';
    const rawRate = Number(settings.transcodeBitrate);
    this.transcodeBitrate = Number.isFinite(rawRate) && rawRate >= 0 ? Math.round(rawRate) : 192;
    this.publicNavidromeUrl = settings.publicNavidromeUrl ? String(settings.publicNavidromeUrl).trim() : '';
    this.hideDecided = settings.hideDecided !== false;
    this.filter = String(settings.filter || '').trim();
    this._token = null;
    this._playlistId = null;
    this._doc = null;
    this._byId = new Map();
    this._playlistTrackIds = new Set();
  }

  getActions() {
    return this.locale === 'ru' ? ACTIONS_RU : ACTIONS_EN;
  }

  _subsonicAuth() {
    const salt = crypto.randomBytes(6).toString('hex');
    const token = crypto.createHash('md5').update(this.password + salt).digest('hex');
    return { u: this.username, t: token, s: salt, v: '1.16.1', c: 'SwipeAnything', f: 'json' };
  }

  async _login() {
    if (!this.serverUrl) throw new Error('Navidrome server URL is required');
    if (!this.username || !this.password) throw new Error('Username and password are required');
    let res;
    try {
      res = await fetch(`${this.serverUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: this.username, password: this.password }),
      });
    } catch (err) {
      throw new Error(`Could not reach Navidrome at ${this.serverUrl}: ${err.message}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Navidrome login failed: ${res.status} ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    this._token = data.token;
    if (!this._token) throw new Error('Navidrome login returned no token');
    return this._token;
  }

  async _api(pathname, options = {}, _retried = false) {
    if (!this._token) await this._login();
    const url = `${this.serverUrl}${pathname}`;
    let res;
    try {
      res = await fetch(url, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          'x-nd-authorization': `Bearer ${this._token}`,
          ...(options.headers || {}),
        },
      });
    } catch (err) {
      throw new Error(`Navidrome request failed: ${err.message}`);
    }
    if (res.status === 401 && !_retried) {
      this._token = null;
      await this._login();
      return this._api(pathname, options, true);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Navidrome ${pathname} failed: ${res.status} ${body.slice(0, 200)}`);
    }
    return res;
  }

  async _subsonic(view, params = {}) {
    const auth = this._subsonicAuth();
    const qs = new URLSearchParams({ ...auth, ...params });
    const url = `${this.serverUrl}/rest/${view}?${qs}`;
    let res;
    try {
      res = await fetch(url);
    } catch (err) {
      throw new Error(`Navidrome Subsonic ${view} failed: ${err.message}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Navidrome Subsonic ${view} failed: ${res.status} ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const sub = data['subsonic-response'] || data;
    if (sub.status && sub.status !== 'ok') {
      throw new Error(`Navidrome Subsonic ${view}: ${sub.error?.message || sub.status}`);
    }
    return sub;
  }

  async _ensureTargetPlaylist() {
    if (this._playlistId) return this._playlistId;
    const res = await this._api('/api/playlist');
    const playlists = await res.json();
    const existing = (playlists || []).find((p) => p.name === this.targetPlaylistName);
    if (existing) {
      this._playlistId = existing.id;
      return existing.id;
    }
    const created = await this._api('/api/playlist', {
      method: 'POST',
      body: JSON.stringify({
        name: this.targetPlaylistName,
        comment: 'Curated in SwipeAnything.',
        public: true,
      }),
    });
    const body = await created.json();
    this._playlistId = body.id;
    return body.id;
  }

  async _fetchPlaylistTracks() {
    const pid = await this._ensureTargetPlaylist();
    const res = await this._api(`/api/playlist/${pid}/tracks`);
    const tracks = (await res.json()) || [];
    this._playlistTrackIds = new Set(tracks.map((t) => String(t.mediaFileId || t.id)));
    return tracks;
  }

  async _readQueue() {
    if (!this.queueFile) throw new Error('Catalog JSON file is required');
    let raw;
    try {
      raw = await fsp.readFile(this.queueFile, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read catalog file ${this.queueFile}: ${err.message}`);
    }
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Catalog file is not valid JSON: ${err.message}`);
    }
    if (!doc || !Array.isArray(doc.items)) {
      throw new Error('Catalog file must contain an "items" array');
    }
    return doc;
  }

  async _readDecisions() {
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
      if (rec && rec.id) latest.set(String(rec.id), rec);
    }
    return latest;
  }

  async _removeDecisionLine(matchFn) {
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
      if (matchFn(rec)) {
        lines.splice(i, 1);
        break;
      }
    }
    await fsp.writeFile(this.decisionsFile, lines.length ? lines.join('\n') + '\n' : '');
  }

  async init() {
    await this._login();
    this._doc = await this._readQueue();
    await fsp.mkdir(path.dirname(this.decisionsFile), { recursive: true });
    await this._ensureTargetPlaylist();
    await this._fetchPlaylistTracks();
    this._byId.clear();
    for (const raw of this._doc.items) {
      if (raw && raw.id != null) this._byId.set(String(raw.id), raw);
    }
  }

  hasTrack(itemId) {
    const id = String(itemId || '');
    return this._byId.has(id) || this._playlistTrackIds.has(id);
  }

  async list() {
    const decided = this.hideDecided ? await this._readDecisions() : new Map();
    await this._fetchPlaylistTracks();
    const match = compileFilter(this.filter);
    const items = [];
    for (const raw of this._doc.items) {
      if (!raw || raw.id == null) continue;
      const id = String(raw.id);
      this._byId.set(id, raw);
      if (this.hideDecided && (decided.has(id) || this._playlistTrackIds.has(id))) continue;
      const subtitle = raw.subtitle
        ? String(raw.subtitle)
        : [raw.artist, raw.album].filter(Boolean).join(' — ') || undefined;
      const durSec = Number(raw.duration) || 0;
      const dur = durSec > 0 ? formatDuration(durSec) : undefined;
      const meta = {
        ...(raw.meta && typeof raw.meta === 'object' ? raw.meta : {}),
        ...(dur ? { duration: dur } : {}),
        ...(raw.year ? { year: raw.year } : {}),
      };
      const searchable = {
        ...raw,
        subtitle,
        meta: {
          ...meta,
          ...(raw.artist ? { artist: raw.artist } : {}),
          ...(raw.album ? { album: raw.album } : {}),
        },
      };
      if (!match(searchable)) continue;
      items.push({
        id,
        title: String(raw.title || id),
        subtitle,
        previewType: 'audio',
        meta,
      });
    }
    return items;
  }

  async streamPreview(itemId, res, req) {
    const auth = this._subsonicAuth();
    const params = { ...auth, id: itemId };
    if (this.transcodeBitrate > 0) {
      params.format = 'mp3';
      params.maxBitRate = String(this.transcodeBitrate);
    }
    const qs = new URLSearchParams(params);
    const url = `${this.serverUrl}/rest/stream.view?${qs}`;
    const headers = {};
    const range = req && req.headers && req.headers.range;
    if (range) headers.Range = range;
    let upstream;
    try {
      upstream = await fetch(url, { headers });
    } catch {
      return false;
    }
    if (!(upstream.status === 200 || upstream.status === 206) || !upstream.body) return false;
    res.status(upstream.status);
    const rawType = String(upstream.headers.get('content-type') || '').toLowerCase();
    const mime = rawType.split(';')[0].trim();
    res.set('Content-Type', mime.startsWith('audio/') ? rawType : 'audio/mpeg');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    res.set('Cache-Control', 'no-store');
    const len = upstream.headers.get('content-length');
    if (len) res.set('Content-Length', len);
    const cr = upstream.headers.get('content-range');
    if (cr) res.set('Content-Range', cr);
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502);
      res.end();
    });
    res.on('close', () => {
      nodeStream.destroy();
    });
    nodeStream.pipe(res);
    return true;
  }

  async streamThumbnail() {
    return false;
  }

  async getDetails(itemId) {
    const raw = this._byId.get(String(itemId));
    if (!raw) return { fields: [], actions: [] };
    const isRu = this.locale === 'ru';
    const durSec = Number(raw.duration) || 0;
    const fields = [
      { label: isRu ? 'Исполнитель' : 'Artist', value: raw.artist },
      { label: isRu ? 'Песня' : 'Title', value: raw.title },
      { label: isRu ? 'Альбом' : 'Album', value: raw.album },
      { label: isRu ? 'Год' : 'Year', value: raw.year ? String(raw.year) : '' },
      { label: isRu ? 'Длительность' : 'Duration', value: durSec > 0 ? formatDuration(durSec) : '' },
    ];
    return { fields: fields.filter((f) => f.value != null && f.value !== ''), actions: [] };
  }

  async _addToTargetPlaylist(songId) {
    const pid = await this._ensureTargetPlaylist();
    await this._fetchPlaylistTracks();
    if (!this._playlistTrackIds.has(String(songId))) {
      await this._subsonic('updatePlaylist.view', { playlistId: pid, songIdToAdd: songId });
      this._playlistTrackIds.add(String(songId));
    }
  }

  async _removeFromTargetPlaylist(songId) {
    const pid = await this._ensureTargetPlaylist();
    const tracks = await this._fetchPlaylistTracks();
    const idx = tracks.findIndex((t) => String(t.mediaFileId || t.id) === String(songId));
    if (idx < 0) return false;
    await this._subsonic('updatePlaylist.view', {
      playlistId: pid,
      songIndexToRemove: String(idx),
    });
    this._playlistTrackIds.delete(String(songId));
    return true;
  }

  async applyAction(item, actionId) {
    if (actionId === 'skip') return null;
    if (actionId === 'add') {
      await this._addToTargetPlaylist(item.id);
    }
    const rec = { ts: new Date().toISOString(), id: item.id, action: actionId };
    await fsp.appendFile(this.decisionsFile, JSON.stringify(rec) + '\n');
    return rec;
  }

  async undo(record) {
    if (!record) return;
    if (record.action === 'add') {
      await this._removeFromTargetPlaylist(record.id);
    }
    await this._removeDecisionLine(
      (rec) => rec.id === record.id && rec.ts === record.ts && rec.action === record.action
    );
  }

  async getPlaylist() {
    const tracks = await this._fetchPlaylistTracks();
    return {
      name: this.targetPlaylistName,
      navidromeUrl: this.publicNavidromeUrl || '',
      count: tracks.length,
      tracks: tracks.map((t) => {
        const songId = String(t.mediaFileId || t.id);
        const cat = this._byId.get(songId);
        const durSec = Number((cat && cat.duration) || t.duration) || 0;
        return {
          id: songId,
          title: (cat && cat.title) || t.title || songId,
          artist: (cat && cat.artist) || t.artist || '',
          album: (cat && cat.album) || t.album || '',
          year: (cat && cat.year) || t.year || undefined,
          duration: durSec > 0 ? formatDuration(durSec) : '',
        };
      }),
    };
  }

  async removeFromPlaylist(songId) {
    const removed = await this._removeFromTargetPlaylist(songId);
    await this._removeDecisionLine((rec) => rec.id === String(songId) && rec.action === 'add');
    return removed;
  }

  uiHints() {
    const presets = this._doc && Array.isArray(this._doc.filters) ? this._doc.filters : [];
    return {
      showDetailsByDefault: false,
      supportsDetails: true,
      supportsFilter: true,
      supportsPlaylist: true,
      playlistName: this.targetPlaylistName,
      playlistCount: this._playlistTrackIds.size,
      navidromeUrl: this.publicNavidromeUrl || '',
      locale: this.locale,
      filter: this.filter,
      filterPresets: presets.filter((f) => f && f.label && typeof f.query === 'string'),
    };
  }

  describeSource() {
    const base =
      (this._doc && this._doc.title) ||
      (this.locale === 'ru' ? `Плейлист «${this.targetPlaylistName}»` : this.targetPlaylistName);
    return this.filter ? `${base} · ${this.filter}` : base;
  }
}

module.exports = { NavidromePlaylistAdapter, ACTIONS_EN, ACTIONS_RU };
