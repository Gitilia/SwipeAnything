'use strict';

// Thumbnail generation for the local preview endpoint. Uses macOS's built-in
// Quick Look generator (`qlmanage`) so we get resized previews, video poster
// frames, and HEIC/HEIF support for free -- no extra npm dependencies, no
// native binaries to compile. On non-macOS platforms this silently no-ops
// and callers fall back to serving the original file.

const os = require('os');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const CACHE_DIR = path.join(__dirname, '..', '.cache', 'thumbnails');
// qlmanage/quicklookd can hang indefinitely in some environments (headless
// sessions, SSH, sandboxes without WindowServer access). Keep this short and
// always hard-kill on timeout -- worse case is we fall back to the original
// file a little slower, never a hung request.
const GENERATE_TIMEOUT_MS = 3000;
const IS_MACOS = process.platform === 'darwin';

// ffmpeg grabs a real poster frame from video containers that Quick Look can't
// decode (wmv, flv, mpg, ...). Quick Look returns a generic file icon for those,
// which looks like a thumbnail but isn't one, so video never goes through qlmanage.
const FFMPEG_TIMEOUT_MS = 15000;
const VIDEO_THUMB_EXT = new Set([
  'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v',
  'wmv', 'flv', 'mpg', 'mpeg', '3gp', 'mts', 'm2ts', 'vob',
]);
const FFMPEG_CANDIDATES = [process.env.FFMPEG_PATH, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'];

let cacheDirReady = null;
const inFlight = new Map();

function isVideoPath(absPath) {
  return VIDEO_THUMB_EXT.has(path.extname(absPath).slice(1).toLowerCase());
}

function findFfmpeg() {
  for (const candidate of FFMPEG_CANDIDATES) {
    if (!candidate) continue;
    if (candidate === 'ffmpeg' || fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function ensureCacheDir(cacheDir = CACHE_DIR) {
  if (cacheDir === CACHE_DIR) {
    if (!cacheDirReady) {
      cacheDirReady = fsp.mkdir(CACHE_DIR, { recursive: true });
    }
    return cacheDirReady;
  }
  return fsp.mkdir(cacheDir, { recursive: true });
}

function cacheKeyFor(absPath, mtimeMs, size = 480) {
  return crypto.createHash('sha1').update(`${absPath}:${mtimeMs}:${size}`).digest('hex');
}

async function generateWithQlmanage(absPath, size, cachedPath) {
  // Keep temp dir inside the cache directory so fsp.rename stays on the same
  // filesystem (avoiding EXDEV when os.tmpdir() is on another mount).
  const tmpDir = await fsp.mkdtemp(path.join(path.dirname(cachedPath), '.ql-'));
  try {
    await new Promise((resolve, reject) => {
      const child = execFile(
        'qlmanage',
        ['-t', '-s', String(size), '-o', tmpDir, absPath],
        { timeout: GENERATE_TIMEOUT_MS, killSignal: 'SIGKILL' },
        (err) => (err ? reject(err) : resolve())
      );
      // Belt-and-suspenders: qlmanage/quicklookd have been observed to hang
      // past Node's own `timeout` option in some sandboxed environments.
      const hardKill = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('qlmanage timed out'));
      }, GENERATE_TIMEOUT_MS + 500);
      child.once('exit', () => clearTimeout(hardKill));
    });

    const base = path.basename(absPath);
    const generated = path.join(tmpDir, `${base}.png`);
    if (!fs.existsSync(generated)) return null;

    await fsp.rename(generated, cachedPath);
    return cachedPath;
  } catch {
    return null;
  } finally {
    fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Grabs one frame near the start of a video. Tries 1s in first (skips black
 * leader frames), then 0s for clips shorter than 1s. Writes to a temporary file
 * inside the cache dir and renames atomically so concurrent callers never read
 * a 0-byte or truncated PNG.
 */
async function generateWithFfmpeg(absPath, size, cachedPath) {
  const bin = findFfmpeg();
  if (!bin) return null;
  const vf = `scale=w=${size}:h=${size}:force_original_aspect_ratio=decrease`;
  const tmpPath = `${cachedPath}.${process.pid}.${Date.now()}.tmp.png`;
  try {
    for (const seek of ['1', '0']) {
      const ok = await new Promise((resolve) => {
        execFile(
          bin,
          ['-y', '-hide_banner', '-loglevel', 'error', '-ss', seek, '-i', absPath,
            '-frames:v', '1', '-vf', vf, tmpPath],
          { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' },
          (err) => resolve(!err)
        );
      });
      if (ok) {
        const st = await fsp.stat(tmpPath).catch(() => null);
        if (st && st.size > 0) {
          await fsp.rename(tmpPath, cachedPath);
          return cachedPath;
        }
      }
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
    }
    return null;
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

/** Videos: ffmpeg only. Everything else: Quick Look on macOS. */
async function generateDefault(absPath, size, cachedPath) {
  if (isVideoPath(absPath)) return generateWithFfmpeg(absPath, size, cachedPath);
  if (!IS_MACOS) return null;
  return generateWithQlmanage(absPath, size, cachedPath);
}

/**
 * Returns an absolute path to a cached thumbnail PNG for `absPath`, or null
 * if thumbnails aren't supported on this platform / generation failed.
 * Safe to call for any file type; unsupported types just fail fast.
 * Concurrent calls for the same file share a single in-flight generation.
 */
async function getThumbnail(absPath, { size = 480, cacheDir = CACHE_DIR, generator } = {}) {
  if (!generator && !IS_MACOS && !isVideoPath(absPath)) return null;

  const stat = await fsp.stat(absPath).catch(() => null);
  if (!stat) return null;

  await ensureCacheDir(cacheDir);
  const key = cacheKeyFor(absPath, stat.mtimeMs, size);
  const cachedPath = path.join(cacheDir, `${key}.png`);
  const flightKey = `${cacheDir}:${key}`;

  // Check in-flight before disk cache so concurrent readers always wait for
  // an active generator to finish publishing the final atomic PNG.
  if (inFlight.has(flightKey)) return inFlight.get(flightKey);
  if (fs.existsSync(cachedPath)) return cachedPath;

  const run = generator || generateDefault;
  const promise = Promise.resolve()
    .then(() => run(absPath, size, cachedPath))
    .catch(() => null)
    .finally(() => {
      inFlight.delete(flightKey);
    });

  inFlight.set(flightKey, promise);
  return promise;
}

module.exports = { getThumbnail, CACHE_DIR };
