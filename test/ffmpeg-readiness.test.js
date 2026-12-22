import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run } from '../src/run.js';
import { checkFFmpeg, convertedPath, stageConversion } from '../src/convert.js';
import { probeWav } from '../src/wav.js';
import { wav, put, tree } from './fixtures.js';

const ffmpeg = process.env.FFMPEG_PATH;
const cli = fileURLToPath(new URL('../wav-converter.js', import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav readiness '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function sidecar() {
  const data = Buffer.alloc(82 + 16);
  data.writeUInt32BE(0x00051607, 0); data.writeUInt32BE(0x00020000, 4); data.writeUInt16BE(2, 24);
  data.writeUInt32BE(9, 26); data.writeUInt32BE(50, 30); data.writeUInt32BE(32, 34);
  data.writeUInt32BE(2, 38); data.writeUInt32BE(82, 42); data.writeUInt32BE(16, 46);
  return data;
}

test('missing FFmpeg stops a normal run once, before any change to the library', async t => {
  const root = fixture(t);
  put(root, 'a.wav', wav({ channels: 1 }));
  put(root, 'nested/b.wav', wav({ rate: 96000 }));
  put(root, '._a.wav', sidecar());
  const before = tree(root);
  const result = await run({ root, reportDirectory: fixture(t), ffmpeg: path.join(root, 'missing-ffmpeg') });
  assert.equal(result.exitCode, 1);
  assert.match(result.error, /FFmpeg is not ready.*missing-ffmpeg.*FFMPEG_PATH/s);
  assert.deepEqual(tree(root), before);
  assert.equal(result.listPath, undefined);
  assert.equal(result.counts.failed, 0);
  assert.equal(result.counts.incompatible, 2);
  assert.equal(result.counts.removedNonAudio, 0);
  const events = fs.readFileSync(result.logPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(event => event.event === 'FFMPEG NOT READY').length, 1);
  assert.ok(!events.some(event => ['WAV FAILED', 'CONVERSION START', 'SIDECAR REMOVAL START'].includes(event.event)));
  assert.equal(events.at(-1).status, 'COMPLETED WITH ERRORS');
  for (const file of [result.reportPath, result.htmlPath]) {
    const report = fs.readFileSync(file, 'utf8');
    assert.match(report, /NOT ATTEMPTED - FFMPEG NOT READY/);
    assert.match(report, /FFmpeg is not ready/);
  }
});

test('CLI without FFmpeg on PATH or FFMPEG_PATH: dry run succeeds, normal run fails without leftovers', t => {
  const root = fixture(t);
  put(root, 'mono.wav', wav({ channels: 1 }));
  const before = tree(root);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['PATH', 'FFMPEG_PATH'].includes(key.toUpperCase())));
  env.PATH = root;
  const dry = spawnSync(process.execPath, [cli, root, '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /does not check FFmpeg/);
  const normal = spawnSync(process.execPath, [cli, root], { env, encoding: 'utf8' });
  assert.equal(normal.status, 1);
  assert.match(normal.stderr, /FFmpeg is not ready/);
  assert.deepEqual(tree(root), before);
});

test('compatible-only and sidecar-only runs do not require FFmpeg', async t => {
  const root = fixture(t);
  put(root, 'ok.wav', wav());
  put(root, '._ok.wav', sidecar());
  const result = await run({ root, reportDirectory: fixture(t), ffmpeg: 'missing-command' });
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(result.counts.removedNonAudio, 1);
});

test('readiness check is bounded and honours cancellation', async () => {
  const hang = (args, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Conversion interrupted')), { once: true });
  });
  // Keep the event loop alive: AbortSignal.timeout() timers are unreferenced.
  const alive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(checkFFmpeg({ ffmpeg: 'slow', execute: hang, timeoutMs: 20 }), /not ready.*did not respond/s);
    const controller = new AbortController();
    const pending = checkFFmpeg({ ffmpeg: 'slow', execute: hang, signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, /interrupted/);
  } finally { clearInterval(alive); }
});

test('cancellation during the readiness check reports an interrupted run and changes nothing', async t => {
  const root = fixture(t);
  put(root, 'mono.wav', wav({ channels: 1 }));
  const before = tree(root);
  const controller = new AbortController();
  const result = await run({ root, reportDirectory: fixture(t), signal: controller.signal, checkConverter: async () => { controller.abort(); throw new Error('Conversion interrupted'); } });
  assert.equal(result.exitCode, 130);
  assert.deepEqual(tree(root), before);
});

test('failed conversions remove their own staged file, so a retry is not blocked', async t => {
  const root = fixture(t);
  const file = put(root, 'mono.wav', wav({ channels: 1 }));
  const entry = { file, relativePath: 'mono.wav', properties: probeWav(file) };
  await assert.rejects(stageConversion(entry, { execute: async () => { throw new Error('converter crashed'); } }), /converter crashed/);
  assert.equal(fs.existsSync(convertedPath(file)), false);
  // Audio is written, but validation then fails on its duration.
  await assert.rejects(stageConversion(entry, { execute: async (args, { outputFd }) => { fs.writeSync(outputFd, Buffer.alloc(6000)); } }), /duration/i);
  assert.equal(fs.existsSync(convertedPath(file)), false);
});

test('a ready FFmpeg passes the check', { skip: !ffmpeg }, async () => {
  await checkFFmpeg({ ffmpeg });
});
