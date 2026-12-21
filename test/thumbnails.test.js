'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { getThumbnail } = require('../lib/thumbnails');

function ffmpegAvailable() {
  const candidates = [process.env.FFMPEG_PATH, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'];
  for (const bin of candidates) {
    if (!bin) continue;
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore' });
      return true;
    } catch {
      // try next candidate
    }
  }
  return false;
}

test('getThumbnail deduplicates concurrent calls and serves from cache afterwards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-thumb-test-'));
  const cacheDir = path.join(dir, 'cache');
  const videoPath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(videoPath, 'fake-video');

  let calls = 0;
  const generator = async (_absPath, _size, cachedPath) => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 30));
    fs.writeFileSync(cachedPath, 'fake-png');
    return cachedPath;
  };

  try {
    const [a, b, c] = await Promise.all([
      getThumbnail(videoPath, { cacheDir, generator }),
      getThumbnail(videoPath, { cacheDir, generator }),
      getThumbnail(videoPath, { cacheDir, generator }),
    ]);

    assert.equal(calls, 1);
    assert.ok(a && a === b && b === c);
    assert.equal(fs.readFileSync(a, 'utf8'), 'fake-png');

    // Subsequent call hits the disk cache without invoking generator again.
    const cached = await getThumbnail(videoPath, { cacheDir, generator });
    assert.equal(cached, a);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getThumbnail returns null for a missing file', async () => {
  const result = await getThumbnail('/definitely/not/a/real/video.mp4', {
    generator: async () => {
      throw new Error('should not be called');
    },
  });
  assert.equal(result, null);
});

test(
  'getThumbnail extracts a PNG poster frame from a wmv that Quick Look cannot decode',
  { skip: !ffmpegAvailable() && 'ffmpeg not installed' },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-wmv-test-'));
    const cacheDir = path.join(dir, 'cache');
    const wmvPath = path.join(dir, 'old-clip.wmv');
    const bin = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg', process.env.FFMPEG_PATH]
      .filter(Boolean)
      .find((c) => c === 'ffmpeg' || fs.existsSync(c));
    execFileSync(bin, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
      '-c:v', 'wmv2', '-f', 'asf', wmvPath,
    ]);

    try {
      const thumb = await getThumbnail(wmvPath, { cacheDir });
      assert.ok(thumb, 'expected a poster frame');
      const magic = fs.readFileSync(thumb).subarray(0, 8);
      assert.deepEqual([...magic], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test('getThumbnail waits for in-flight generator instead of returning a half-written cache file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swipeanything-thumb-race-'));
  const cacheDir = path.join(dir, 'cache');
  const filePath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(filePath, 'fake-video');

  let finished = false;
  const generator = async (_absPath, _size, cachedPath) => {
    // Simulate a slow write that creates cachedPath early with 0 bytes
    fs.writeFileSync(cachedPath, '');
    await new Promise((r) => setTimeout(r, 40));
    fs.writeFileSync(cachedPath, 'complete-png');
    finished = true;
    return cachedPath;
  };

  try {
    const first = getThumbnail(filePath, { cacheDir, generator });
    await new Promise((r) => setTimeout(r, 10));
    const second = await getThumbnail(filePath, { cacheDir, generator });
    assert.equal(finished, true, 'second caller must wait for in-flight generator');
    assert.equal(fs.readFileSync(second, 'utf8'), 'complete-png');
    await first;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
