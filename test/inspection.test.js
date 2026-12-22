import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, RunLog } from '../src/run.js';
import { spawnSync } from 'node:child_process';
import { probeWav, compatibility } from '../src/wav.js';
import { wav, put, tree } from './fixtures.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-inspection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('dry run classifies every nested WAV while keeping audit writes outside the library', async t => {
  const root = fixture(t);
  for (const [name, options] of [
    ['top.WaV', {}], ['nested/duplicate.wav', { bits: 24, rate: 48000 }],
    ['other/duplicate.wav', { rate: 96000 }], ['deep/mañana 音 track.WAV', { channels: 1 }],
    ['float.wav', { encoding: 3, bits: 32 }],
  ]) put(root, name, wav(options));
  put(root, 'broken.wav', Buffer.from('corrupt'));
  put(root, 'ignore.mp3', Buffer.from('untouched'));
  const before = tree(root);
  const result = await run({ root, dryRun: true });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.counts, { found: 6, incompatible: 3, converted: 0, failed: 1, skipped: 2, uninspectable: 1, wouldConvert: 3, leftovers: 0, ignoredNonAudio: 0, removedNonAudio: 0, wouldRemoveNonAudio: 0 });
  const after = tree(root);
  delete after[path.relative(root, result.logPath)];
  assert.deepEqual(after, before);
  const events = fs.readFileSync(result.logPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events[0].mode, 'DRY RUN');
  assert.equal(events.at(-1).event, 'RUN END');
  assert.equal(events.at(-1).status, 'COMPLETED WITH ERRORS');
  assert.equal(events.filter(e => e.event === 'WAV FOUND').length, 6);
  assert.equal(events.filter(e => e.event === 'WOULD CONVERT').length, 3);
  assert.ok(events.some(e => e.path === path.join('deep', 'mañana 音 track.WAV')));
});

test('all supported bit depths and rates are compatible; malformed PCM is uninspectable', t => {
  const root = fixture(t);
  for (const bits of [16, 24]) for (const rate of [44100, 48000]) {
    const file = put(root, `${bits}-${rate}.wav`, wav({ bits, rate }));
    assert.equal(compatibility(probeWav(file)).compatible, true);
  }
  const bad = wav();
  bad.writeUInt16LE(3, 32);
  assert.throws(() => probeWav(put(root, 'bad.wav', bad)), /block alignment/i);
});

test('normal mode leaves incompatible originals intact if conversion fails', async t => {
  const root = fixture(t);
  put(root, 'mono.wav', wav({ channels: 1 }));
  const before = fs.readFileSync(path.join(root, 'mono.wav'));
  const result = await run({ root, ffmpeg: path.join(root, 'missing-ffmpeg'), checkConverter: async () => {} });
  assert.equal(result.counts.converted, 0);
  assert.equal(result.counts.failed, 1);
  assert.deepEqual(fs.readFileSync(path.join(root, 'mono.wav')), before);
});

test('directory junction loops and external directories are not traversed', async t => {
  const root = fixture(t);
  const outside = fixture(t);
  put(root, 'one.wav', wav());
  put(outside, 'external.wav', wav());
  fs.symlinkSync(root, path.join(root, 'loop'), 'junction');
  fs.symlinkSync(outside, path.join(root, 'external'), 'junction');
  const result = await run({ root, dryRun: true });
  assert.equal(result.counts.found, 1);
  assert.equal(result.exitCode, 0);
});

test('required log failure returns nonzero and does not touch songs', async t => {
  const root = fixture(t);
  put(root, 'a.wav', wav());
  put(root, 'blocked-directory', Buffer.from('not a directory'));
  const result = await run({ root, dryRun: true, logDirectory: path.join(root, 'blocked-directory', 'logs') });
  assert.equal(result.exitCode, 1);
  assert.match(result.error, /ENOTDIR|EEXIST|ENOENT/);
});

test('each execution uses a separate log and aborted runs record interruption', async t => {
  const root = fixture(t);
  put(root, 'a.wav', wav());
  const first = await run({ root, dryRun: true });
  const signal = AbortSignal.abort();
  const second = await run({ root, dryRun: true, signal });
  assert.notEqual(first.logPath, second.logPath);
  assert.equal(second.exitCode, 130);
  assert.match(fs.readFileSync(second.logPath, 'utf8'), /INTERRUPTED/);
});

test('mid-run required log write failure stops work and returns nonzero', async t => {
  const root = fixture(t);
  put(root, 'one.wav', wav({ channels: 1 }));
  let invoked = false;
  const result = await run({ root, onIncompatible: () => { invoked = true; }, loggerFactory: directory => {
    const logger = new RunLog(directory);
    const write = logger.write.bind(logger);
    logger.write = (event, fields) => {
      if (event === 'WAV FOUND') throw new Error('Simulated disk-full log failure');
      write(event, fields);
    };
    return logger;
  } });
  assert.equal(result.exitCode, 1);
  assert.equal(invoked, false);
  assert.match(result.error, /disk-full/);
});

test('CLI accepts Unicode/spaced root and reports usage errors distinctly', t => {
  const root = fixture(t);
  const library = path.join(root, 'música collection');
  put(library, 'song.wav', wav());
  const cli = path.resolve('wav-converter.js');
  const result = spawnSync(process.execPath, [cli, library, '--dry-run'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"found":1/);
  assert.equal(spawnSync(process.execPath, [cli, '--invalid']).status, 2);
});

test('WAVE_FORMAT_EXTENSIBLE headers are incompatible even with supported PCM audio', t => {
  const root = fixture(t);
  for (const bits of [16, 24]) for (const rate of [44100, 48000]) {
    const properties = probeWav(put(root, `ext-${bits}-${rate}.wav`, wav({ bits, rate, channelMask: 3 })));
    assert.equal(properties.encoding, 'integer PCM');
    assert.equal(properties.containerFormatTag, 0xfffe);
    const result = compatibility(properties);
    assert.equal(result.compatible, false);
    assert.deepEqual(result.reasons, ['WAV header uses WAVE_FORMAT_EXTENSIBLE (0xFFFE); XDJ-700 requires the classic WAVE_FORMAT_PCM (0x0001) header']);
  }
});
