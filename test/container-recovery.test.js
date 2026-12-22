import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, RunLog } from '../src/run.js';
import { readRiff, probeWav, compatibility } from '../src/wav.js';
import { wav, put, tree } from './fixtures.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-container-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function appleDouble(size, resourceBytes = 0) {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32BE(0x00051607, 0); bytes.writeUInt32BE(0x00020000, 4);
  bytes.writeUInt16BE(2, 24);
  bytes.writeUInt32BE(9, 26); bytes.writeUInt32BE(50, 30); bytes.writeUInt32BE(size - 50 - resourceBytes, 34);
  bytes.writeUInt32BE(2, 38); bytes.writeUInt32BE(size - resourceBytes, 42); bytes.writeUInt32BE(resourceBytes, 46);
  return bytes;
}

function malformedSize(options) {
  const data = wav(options);
  data.writeUInt32LE(data.length, 4);
  return data;
}

test('eight AppleDouble variants are ignored by contents while genuine hidden WAVs remain audio', async t => {
  const root = fixture(t);
  const sizes = [1156, 2460, 368, 212, 2334, 1451630, 212, 719];
  sizes.forEach((size, i) => put(root, `__MACOSX/._sidecar-${i}.wav`, appleDouble(size, i === 5 ? 1451510 : 0)));
  put(root, '._genuine.wav', wav());
  put(root, '__MACOSX/genuine.wav', wav({ channels: 1 }));
  const before = tree(root);
  const result = await run({ root, dryRun: true });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.counts, { found: 10, incompatible: 1, converted: 0, failed: 0, skipped: 1, uninspectable: 0, wouldConvert: 1, leftovers: 0, ignoredNonAudio: 8, removedNonAudio: 0, wouldRemoveNonAudio: 8 });
  assert.deepEqual(tree(root), before);
  const log = fs.readFileSync(result.logPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.filter(e => e.event === 'WAV IGNORED NON-AUDIO').length, 8);
  assert.ok(log.filter(e => e.event === 'WAV IGNORED NON-AUDIO').every(e => /AppleDouble/.test(e.reason)));
  assert.doesNotMatch(fs.readFileSync(result.reportPath, 'utf8'), /sidecar-/);
  assert.doesNotMatch(fs.readFileSync(result.htmlPath, 'utf8'), /sidecar-/);
});

test('malformed sidecar tables are inspection failures, never silently ignored', async t => {
  const root = fixture(t);
  const cases = [appleDouble(212).subarray(0, 30), appleDouble(212), appleDouble(212), appleDouble(212), appleDouble(212)];
  cases[1].writeUInt32BE(5000, 34); // out of bounds
  cases[2].writeUInt32BE(1, 26); // data fork forbidden in AppleDouble
  cases[3].writeUInt32BE(9, 38); // duplicate entry
  cases[4].writeUInt32BE(60, 42); cases[4].writeUInt32BE(20, 46); // overlap
  cases.forEach((data, i) => put(root, `._bad-${i}.wav`, data));
  const result = await run({ root, dryRun: true });
  assert.equal(result.counts.ignoredNonAudio, 0);
  assert.equal(result.counts.uninspectable, cases.length);
  assert.equal(result.counts.failed, cases.length);
  assert.match(fs.readFileSync(result.logPath, 'utf8'), /Invalid AppleDouble/);
});

test('only the complete PCM stored-size-equals-file-size defect is recoverable', t => {
  const root = fixture(t);
  const file = put(root, 'repair.wav', malformedSize({ rate: 48000 }));
  assert.throws(() => readRiff(file), /RIFF size/);
  const properties = probeWav(file);
  assert.deepEqual(properties.containerAnomaly, { kind: 'RIFF_SIZE_INCLUDES_HEADER', storedRiffSize: fs.statSync(file).size, physicalFileSize: fs.statSync(file).size, correctedRiffSize: fs.statSync(file).size - 8 });
  assert.equal(compatibility(properties).compatible, false);
  assert.match(compatibility(properties).reasons.join(' '), /RIFF/);
  const badCases = [malformedSize(), malformedSize(), malformedSize(), malformedSize({ bits: 32, encoding: 3 })];
  badCases[0].writeUInt32LE(badCases[0].length + 1, 4);
  badCases[1] = badCases[1].subarray(0, badCases[1].length - 2); badCases[1].writeUInt32LE(badCases[1].length, 4);
  badCases[2].writeUInt32LE(399, 40); // incomplete frame and dangling byte
  for (const [i, data] of badCases.entries()) assert.throws(() => probeWav(put(root, `bad-${i}.wav`, data)));
});

test('repair dry run preserves bytes and reports original anomaly without staging', async t => {
  const root = fixture(t);
  put(root, 'repair.wav', malformedSize({ rate: 48000 }));
  const before = tree(root);
  const result = await run({ root, dryRun: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.counts.wouldConvert, 1);
  assert.equal(result.counts.uninspectable, 0);
  assert.equal(result.listPath, undefined);
  assert.deepEqual(tree(root), before);
  assert.match(fs.readFileSync(result.reportPath, 'utf8'), /RIFF_SIZE_INCLUDES_HEADER/);
  assert.match(fs.readFileSync(result.htmlPath, 'utf8'), /RIFF_SIZE_INCLUDES_HEADER/);
});

test('normal repair validates and replaces through original identity gates, then skips on rerun', { skip: !process.env.FFMPEG_PATH }, async t => {
  const root = fixture(t);
  const file = put(root, 'repair.wav', malformedSize({ rate: 48000, frames: 4800 }));
  const result = await run({ root });
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(result.counts.converted, 1);
  assert.equal(result.counts.incompatible, 1);
  const output = probeWav(file);
  assert.equal(output.containerAnomaly, undefined);
  assert.equal(output.bitDepth, 24); assert.equal(output.sampleRate, 44100);
  assert.deepEqual(fs.readdirSync(root), ['repair.wav']);
  assert.match(fs.readFileSync(result.logPath, 'utf8'), /RIFF INPUT NORMALIZED/);
  const rerun = await run({ root });
  assert.equal(rerun.counts.skipped, 1); assert.equal(rerun.counts.converted, 0);
});

test('normalization and converter failures retain original bytes and remove disposable normalized input', async t => {
  for (const failLog of [false, true]) {
    const root = fixture(t);
    const bytes = malformedSize({ rate: 48000, frames: 4800 });
    const file = put(root, 'repair.wav', bytes);
    const result = await run({ root, ffmpeg: path.join(root, 'missing-ffmpeg'), checkConverter: async () => {}, loggerFactory: directory => {
      const log = new RunLog(directory); const write = log.write.bind(log);
      log.write = (event, fields) => {
        if (failLog && event === 'RIFF INPUT NORMALIZED') throw new Error('injected normalization audit failure');
        write(event, fields);
      };
      return log;
    } });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.ok(fs.readdirSync(root).every(name => !name.includes('.normalized-')));
    assert.equal(result.counts.converted, 0);
  }
});
