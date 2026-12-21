'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Adapter } = require('./base');
const { getThumbnail } = require('../lib/thumbnails');
const { collectFileDetails } = require('../lib/file-details');
const { listZipEntries, formatZipListing } = require('../lib/zip-list');
const { OFFICE_EXT, extractOfficePreview } = require('../lib/office-preview');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const IMAGE_EXT = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'svg', 'tiff', 'tif', 'avif', 'ico',
]);
const RAW_EXT = new Set([
  'dng',
  'cr2',
  'cr3',
  'nef',
  'nrw',
  'arw',
  'srf',
  'sr2',
  'orf',
  'rw2',
  'raf',
  'pef',
  'ptx',
  'x3f',
  'raw',
  'rwl',
  'srw',
]);
// Formats browsers can't render natively, but macOS Quick Look generates PNG
// thumbnails for (Apple iWork, ODF spreadsheets/decks, design files, ebooks).
const QL_PREVIEW_EXT = new Set([
  'pages', 'numbers', 'key', 'ods', 'odp',
  'psd', 'ai', 'eps', 'jp2', 'jxl',
  'epub',
]);
const AUDIO_EXT = new Set([
  'mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac',
  'opus', 'aiff', 'aif', 'wma', 'amr',
]);
const BROWSER_AUDIO_EXT = new Set(['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac', 'opus', 'aiff', 'aif']);
const VIDEO_EXT = new Set([
  'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v',
  'wmv', 'flv', 'mpg', 'mpeg', '3gp', 'mts', 'm2ts', 'vob',
]);
// Containers a stock browser <video> element can usually play. Everything else
// in VIDEO_EXT gets a poster frame plus a "reveal in Finder" note instead of a
// Play button that would just fail.
const BROWSER_VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'mov']);
const PDF_EXT = new Set(['pdf']);
const ZIP_EXT = new Set(['zip']);
const TEXT_EXT = new Set([
  'txt', 'md', 'json', 'csv', 'tsv', 'log', 'yaml', 'yml',
  'eml', 'ics', 'vcf',
  'html', 'htm', 'xml', 'ini', 'conf', 'toml', 'sh', 'py', 'js', 'ts', 'css', 'sql',
]);
const DEST_KEYS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

function extOf(filePath) {
  return path.extname(filePath).slice(1).toLowerCase();
}

/** Return dir with a single trailing path separator for prefix containment checks. */
function withTrailingSep(dir) {
  return dir.endsWith(path.sep) ? dir : dir + path.sep;
}

/** Validate and normalize a single-segment trash directory name. */
function normalizeTrashDirName(raw) {
  const trimmed = raw == null ? '' : String(raw).trim();
  if (!trimmed) return '.swipeanything-trash';
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    /[/\\\0]/.test(trimmed) ||
    path.basename(trimmed) !== trimmed
  ) {
    throw new Error(`Invalid trash folder name: ${trimmed}`);
  }
  return trimmed;
}

function setHeaderSafe(res, name, value) {
  if (typeof res.setHeader === 'function') res.setHeader(name, value);
  else if (typeof res.set === 'function') res.set(name, value);
}

/** Move a file, falling back to atomic copy+rename+unlink across filesystems (EXDEV). */
async function moveFile(from, to) {
  try {
    await fsp.rename(from, to);
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err;
    const tmp = `${to}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fsp.copyFile(from, tmp);
      await fsp.rename(tmp, to);
      await fsp.unlink(from);
    } catch (copyErr) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw copyErr;
    }
  }
}

// Express/`send`'s bundled mime database doesn't know some of these, and
// browsers need the right Content-Type to render/play a streamed preview.
const MIME_OVERRIDES = {
  heic: 'image/heic',
  heif: 'image/heif',
  flac: 'audio/flac',
  dng: 'image/x-adobe-dng',
  opus: 'audio/ogg',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
  ico: 'image/x-icon',
};

function previewTypeFor(filePath) {
  const ext = extOf(filePath);
  if (IMAGE_EXT.has(ext) || RAW_EXT.has(ext) || QL_PREVIEW_EXT.has(ext)) return 'image';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (PDF_EXT.has(ext)) return 'pdf';
  if (ZIP_EXT.has(ext)) return 'archive';
  if (TEXT_EXT.has(ext) || OFFICE_EXT.has(ext)) return 'text';
  return 'none';
}

/** Exts whose original bytes don't render in most browsers — serve QL thumb as preview when possible. */
function needsThumbnailPreview(filePath) {
  const ext = extOf(filePath);
  return RAW_EXT.has(ext) || QL_PREVIEW_EXT.has(ext) || ext === 'heic' || ext === 'heif';
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function idFor(relativePath) {
  return Buffer.from(relativePath).toString('base64url');
}

function pathForId(id) {
  return Buffer.from(id, 'base64url').toString('utf8');
}

function parseDestinations(raw) {
  const destinations = {};
  if (!raw || typeof raw !== 'object') return destinations;
  for (const key of DEST_KEYS) {
    const entry = raw[key];
    if (!entry) continue;
    const folderPath = typeof entry === 'string' ? entry : entry.path;
    if (!folderPath || !String(folderPath).trim()) continue;
    const resolved = path.resolve(String(folderPath).trim());
    const label =
      (typeof entry === 'object' && entry.label && String(entry.label).trim()) ||
      path.basename(resolved) ||
      `Folder ${key}`;
    destinations[key] = { key, path: resolved, label };
  }
  return destinations;
}

/**
 * Reference adapter: point at any local folder and swipe through its files.
 * "Reject" never deletes -- it moves the file into a trash folder alongside
 * the source, and "Undo" moves it right back. Number keys 0–9 can move a
 * file into configured destination folders (organize, not just triage).
 * "Empty trash" (a separate, confirm-guarded action) is the only place this
 * adapter permanently deletes anything.
 */
class FolderAdapter extends Adapter {
  static id = 'folder';
  static label = 'Local folder';
  static description =
    'Point at any local folder and swipe through its files. Rejected files move to a trash folder; keys 0–9 can organize into other folders.';

  static configSchema = [
    {
      key: 'folderPath',
      label: 'Folder path',
      type: 'folder',
      required: true,
      placeholder: '/Users/you/Pictures/to-sort',
    },
    { key: 'recursive', label: 'Include subfolders', type: 'checkbox', default: false },
    {
      key: 'extensions',
      label: 'File extensions (comma separated, blank = all files)',
      type: 'text',
      default: 'jpg,jpeg,png,gif,webp,heic,bmp,pdf,dng,cr2,nef,arw,mp4,mov',
      placeholder: 'jpg,jpeg,png,heic,pdf,dng,mp4,mov',
    },
    { key: 'trashDirName', label: 'Trash folder name', type: 'text', default: '.swipeanything-trash' },
    {
      key: 'showDetailsByDefault',
      label: 'Show file details on each card by default',
      type: 'checkbox',
      default: false,
    },
    {
      key: 'destinations',
      label: 'Organize folders (keys 0–9)',
      type: 'folderMap',
      default: {},
    },
  ];

  static actions = [
    { id: 'keep', label: 'Keep', key: 'ArrowRight', direction: 'right', group: 'primary' },
    { id: 'reject', label: 'Reject', key: 'ArrowLeft', direction: 'left', isDestructive: true, group: 'primary' },
    { id: 'skip', label: 'Skip', key: 'ArrowDown', direction: 'down', group: 'primary' },
  ];

  constructor(settings) {
    super(settings);
    this.folderPath = path.resolve(settings.folderPath || '.');
    this.trashDirName = normalizeTrashDirName(settings.trashDirName);
    this.trashDir = path.resolve(this.folderPath, this.trashDirName);
    this._realRoot = null;
    this.recursive = Boolean(settings.recursive);
    const extList = String(settings.extensions || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    this.extensions = extList.length ? new Set(extList) : null; // null = allow all
    this.destinations = parseDestinations(settings.destinations);
    this.showDetailsByDefault = Boolean(settings.showDetailsByDefault);
  }

  getActions() {
    const actions = this.constructor.actions.map((a) => ({ ...a }));
    for (const key of DEST_KEYS) {
      const dest = this.destinations[key];
      if (!dest) continue;
      actions.push({
        id: `move-${key}`,
        label: dest.label,
        key,
        group: 'organize',
        destPath: dest.path,
      });
    }
    return actions;
  }

  async _ensureRealRoot() {
    if (!this._realRoot) {
      this._realRoot = await fsp.realpath(this.folderPath);
    }
    return this._realRoot;
  }

  async init() {
    const stat = await fsp.stat(this.folderPath).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`Folder not found: ${this.folderPath}`);
    }
    this._realRoot = await fsp.realpath(this.folderPath);

    const rootPrefix = withTrailingSep(this.folderPath);
    if (this.trashDir === this.folderPath || !this.trashDir.startsWith(rootPrefix)) {
      throw new Error(`Refusing to use trash folder outside source folder: ${this.trashDirName}`);
    }
    const trashLstat = await fsp.lstat(this.trashDir).catch(() => null);
    if (trashLstat && trashLstat.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked trash folder: ${this.trashDirName}`);
    }
    await fsp.mkdir(this.trashDir, { recursive: true });

    for (const dest of Object.values(this.destinations)) {
      if (dest.path === this.folderPath) {
        throw new Error(`Destination ${dest.key} cannot be the same as the source folder`);
      }
      await fsp.mkdir(dest.path, { recursive: true });
      const destStat = await fsp.stat(dest.path).catch(() => null);
      if (!destStat || !destStat.isDirectory()) {
        throw new Error(`Destination ${dest.key} is not a folder: ${dest.path}`);
      }
    }
  }

  _isExcludedDir(absPath) {
    const trashPrefix = withTrailingSep(this.trashDir);
    if (absPath === this.trashDir || absPath.startsWith(trashPrefix)) return true;
    const rootPrefix = withTrailingSep(this.folderPath);
    for (const dest of Object.values(this.destinations)) {
      // Only exclude destinations that actually sit inside this.folderPath;
      // an ancestor destination (e.g. sorting Photos/inbox into Photos) must
      // not hide every subfolder of the inbox.
      if (!dest.path.startsWith(rootPrefix)) continue;
      if (absPath === dest.path || absPath.startsWith(withTrailingSep(dest.path))) return true;
    }
    return false;
  }

  async _walk(dir, relativeBase = '') {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    let files = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue; // skips dotfiles and our own trash dir
      const abs = path.join(dir, entry.name);
      const rel = relativeBase ? path.join(relativeBase, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (this._isExcludedDir(abs)) continue;
        if (this.recursive) files = files.concat(await this._walk(abs, rel));
        continue;
      }
      if (entry.isSymbolicLink()) {
        const realRoot = await this._ensureRealRoot();
        const realTarget = await fsp.realpath(abs).catch(() => null);
        if (!realTarget || !realTarget.startsWith(withTrailingSep(realRoot))) continue;
        const targetStat = await fsp.stat(realTarget).catch(() => null);
        if (!targetStat || !targetStat.isFile()) continue;
      }
      const ext = extOf(entry.name);
      if (this.extensions && !this.extensions.has(ext)) continue;
      files.push(rel);
    }
    return files;
  }

  async list() {
    const realRoot = await this._ensureRealRoot();
    const realRootPrefix = withTrailingSep(realRoot);
    const relativePaths = await this._walk(this.folderPath);
    relativePaths.sort((a, b) => a.localeCompare(b));
    const items = [];
    for (const rel of relativePaths) {
      const abs = path.join(this.folderPath, rel);
      const realAbs = await fsp.realpath(abs).catch(() => null);
      if (!realAbs || !realAbs.startsWith(realRootPrefix)) continue;
      const stat = await fsp.stat(realAbs).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      const dir = path.dirname(rel);
      items.push({
        id: idFor(rel),
        title: path.basename(rel),
        subtitle: dir === '.' ? undefined : dir,
        previewType: previewTypeFor(rel),
        browserPlayable:
          previewTypeFor(rel) === 'video'
            ? BROWSER_VIDEO_EXT.has(extOf(rel))
            : previewTypeFor(rel) === 'audio'
              ? BROWSER_AUDIO_EXT.has(extOf(rel))
              : true,
        meta: {
          size: formatSize(stat.size),
          modified: stat.mtime.toISOString().slice(0, 10),
        },
      });
    }
    return items;
  }

  _absoluteFor(itemId) {
    const rel = pathForId(itemId);
    const abs = path.resolve(this.folderPath, rel);
    if (abs === this.folderPath || !abs.startsWith(withTrailingSep(this.folderPath))) {
      throw new Error('Invalid item id');
    }
    return abs;
  }

  async _resolveInsideRoot(itemId) {
    const abs = this._absoluteFor(itemId);
    if (!fs.existsSync(abs)) return null;
    const realRoot = await this._ensureRealRoot();
    const realAbs = await fsp.realpath(abs).catch(() => null);
    if (!realAbs || realAbs === realRoot || !realAbs.startsWith(withTrailingSep(realRoot))) {
      throw new Error('Invalid item id');
    }
    return abs;
  }

  async streamPreview(itemId, res) {
    const abs = await this._resolveInsideRoot(itemId);
    if (!abs) return false;

    const ext = extOf(abs);
    setHeaderSafe(res, 'X-Content-Type-Options', 'nosniff');

    if (ZIP_EXT.has(ext)) {
      setHeaderSafe(res, 'Content-Security-Policy', "default-src 'none'; sandbox");
      try {
        const listing = await listZipEntries(abs);
        res.type('text/plain; charset=utf-8');
        res.send(formatZipListing(listing));
        return true;
      } catch (err) {
        res.type('text/plain; charset=utf-8');
        res.status(200).send(`(could not list zip: ${err.message})`);
        return true;
      }
    }

    if (OFFICE_EXT.has(ext)) {
      setHeaderSafe(res, 'Content-Security-Policy', "default-src 'none'; sandbox");
      try {
        const text = await extractOfficePreview(abs);
        res.type('text/plain; charset=utf-8');
        res.send(text || `(no readable text found in .${ext} file)`);
        return true;
      } catch (err) {
        res.type('text/plain; charset=utf-8');
        res.status(200).send(`(could not preview .${ext}: ${err.message})`);
        return true;
      }
    }

    // Serve all text/markup/script files as plain text in a sandboxed CSP so
    // .html/.xml/.js can never execute active scripts on the app's origin.
    if (TEXT_EXT.has(ext)) {
      setHeaderSafe(res, 'Content-Security-Policy', "default-src 'none'; sandbox");
      res.type('text/plain; charset=utf-8');
      res.sendFile(abs);
      return true;
    }

    // RAW / HEIC / Quick Look docs: browsers usually can't decode the original.
    if (needsThumbnailPreview(abs)) {
      const thumbPath = await getThumbnail(abs);
      if (thumbPath) {
        setHeaderSafe(res, 'Content-Security-Policy', "default-src 'none'; sandbox");
        res.type('image/png');
        res.sendFile(thumbPath);
        return true;
      }
    }

    if (PDF_EXT.has(ext)) {
      setHeaderSafe(res, 'Content-Security-Policy', "default-src 'none'; object-src 'self'; frame-ancestors 'self'");
    } else {
      setHeaderSafe(res, 'Content-Security-Policy', "default-src 'none'; sandbox");
    }

    const override = MIME_OVERRIDES[ext];
    if (override) res.type(override);
    res.sendFile(abs);
    return true;
  }

  async streamThumbnail(itemId, res) {
    const abs = await this._resolveInsideRoot(itemId);
    if (!abs) return false;
    const thumbPath = await getThumbnail(abs);
    if (!thumbPath) return false;
    setHeaderSafe(res, 'X-Content-Type-Options', 'nosniff');
    setHeaderSafe(res, 'Content-Security-Policy', "default-src 'none'; sandbox");
    res.sendFile(thumbPath);
    return true;
  }

  async getDetails(itemId) {
    const abs = await this._resolveInsideRoot(itemId);
    if (!abs) throw new Error('File not found');
    const details = await collectFileDetails(abs);
    if (ZIP_EXT.has(extOf(abs))) {
      try {
        const listing = await listZipEntries(abs);
        const files = listing.entries.filter((e) => !e.isDir).length;
        details.fields.push({
          label: 'Zip entries',
          value: `${listing.totalEntries}${listing.truncated ? '+' : ''} (${files} files)`,
        });
        const sample = listing.entries
          .slice(0, 8)
          .map((e) => e.name)
          .join(', ');
        if (sample) details.fields.push({ label: 'Contains', value: sample + (listing.entries.length > 8 ? '…' : '') });
      } catch {
        // ignore listing failures in details
      }
    }
    details.actions = process.platform === 'darwin' ? [{ id: 'reveal', label: 'Reveal in Finder' }] : [];
    return details;
  }

  async reveal(itemId) {
    if (process.platform !== 'darwin') return false;
    const abs = await this._resolveInsideRoot(itemId);
    if (!abs) throw new Error('File not found');
    await execFileAsync('open', ['-R', abs], { timeout: 5000 });
    return true;
  }

  uiHints() {
    return { showDetailsByDefault: this.showDetailsByDefault, supportsDetails: true };
  }

  async _uniqueTarget(destDir, basename) {
    let candidate = path.join(destDir, basename);
    if (!fs.existsSync(candidate)) return candidate;
    const ext = path.extname(basename);
    const stem = path.basename(basename, ext);
    let i = 1;
    while (fs.existsSync(candidate)) {
      candidate = path.join(destDir, `${stem}-${i}${ext}`);
      i += 1;
    }
    return candidate;
  }

  async applyAction(item, actionId) {
    if (actionId === 'reject') {
      const from = await this._resolveInsideRoot(item.id);
      if (!from) throw new Error('File not found');
      const to = path.join(this.trashDir, `${Date.now()}__${path.basename(from)}`);
      await moveFile(from, to);
      return { type: 'move', from, to };
    }

    const moveMatch = /^move-([0-9])$/.exec(actionId);
    if (moveMatch) {
      const dest = this.destinations[moveMatch[1]];
      if (!dest) throw new Error(`No destination configured for key ${moveMatch[1]}`);
      const from = await this._resolveInsideRoot(item.id);
      if (!from) throw new Error('File not found');
      await fsp.mkdir(dest.path, { recursive: true });
      const to = await this._uniqueTarget(dest.path, path.basename(from));
      await moveFile(from, to);
      return { type: 'move', from, to, destKey: dest.key, destLabel: dest.label };
    }

    // 'keep' and 'skip' have no filesystem effect.
    return null;
  }

  async undo(record) {
    if (record && record.type === 'move') {
      await fsp.mkdir(path.dirname(record.from), { recursive: true });
      await moveFile(record.to, record.from);
    }
  }

  async describeTrash() {
    const entries = await fsp.readdir(this.trashDir).catch(() => []);
    const count = entries.filter((name) => !name.startsWith('.')).length;
    return { count, label: `${this.trashDirName} (permanent delete)` };
  }

  async emptyTrash() {
    const trashResolved = path.resolve(this.folderPath, this.trashDirName);
    if (trashResolved === this.folderPath || !trashResolved.startsWith(withTrailingSep(this.folderPath))) {
      throw new Error('Refusing to empty trash outside source folder');
    }
    const trashLstat = await fsp.lstat(trashResolved).catch(() => null);
    if (!trashLstat) return;
    if (trashLstat.isSymbolicLink() || !trashLstat.isDirectory()) {
      throw new Error('Refusing to empty non-directory or symlinked trash folder');
    }
    const realRoot = await this._ensureRealRoot();
    const realTrash = await fsp.realpath(trashResolved);
    if (realTrash === realRoot || !realTrash.startsWith(withTrailingSep(realRoot))) {
      throw new Error('Refusing to empty trash resolving outside source folder');
    }
    const entries = await fsp.readdir(trashResolved).catch(() => []);
    await Promise.all(
      entries
        .filter((name) => !name.startsWith('.'))
        .map((name) => fsp.rm(path.join(trashResolved, name), { recursive: true, force: true }))
    );
  }

  describeSource() {
    const n = Object.keys(this.destinations).length;
    return n ? `${this.folderPath} · ${n} organize folder${n === 1 ? '' : 's'}` : this.folderPath;
  }
}

module.exports = { FolderAdapter, parseDestinations, DEST_KEYS };
