import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/run.js';
import { stageConversion, validateAudio, convertedPath, audioFilters } from '../src/convert.js';
import { probeWav, readRiff, readChunk } from '../src/wav.js';
import { wav, put, tree } from './fixtures.js';

const ffmpeg = process.env.FFMPEG_PATH;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-conversion-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function entry(file) { return { file, relativePath: path.basename(file), properties: probeWav(file) }; }
const logger = { write() {} };

test('real FFmpeg converts all supported cases; compatible WAVs stay unchanged', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const cases = [
    ['rate.WaV', { rate: 96000 }], ['bits.wav', { bits: 32 }],
    ['float.wav', { bits: 32, encoding: 3 }], ['mono.wav', { channels: 1 }],
    ['float64.wav', { bits: 64, encoding: 3 }], ['8bit.wav', { bits: 8 }],
    ['low-rate.wav', { rate: 22050 }],
    ['front-three.wav', { channels: 3, channelMask: 0x7 }],
    ['quad.wav', { channels: 4, channelMask: 0x33 }],
    ['five-back.wav', { channels: 5, channelMask: 0x37 }],
    ['five-side.wav', { channels: 5, channelMask: 0x607 }],
    ['surround.wav', { channels: 6, channelMask: 0x3f }],
    ['surround-side.wav', { channels: 6, channelMask: 0x60f }],
    ['seven-one.wav', { channels: 8, channelMask: 0x63f }],
    ['extensible-24.wav', { bits: 24, channelMask: 3 }],
    ['extensible-16-48k.wav', { bits: 16, rate: 48000, channelMask: 3 }],
  ];
  for (const [name, options] of cases) put(root, name, wav({ frames: 9600, ...options }));
  for (const bits of [16, 24]) for (const rate of [44100, 48000]) put(root, `compatible-${bits}-${rate}.wav`, wav({ bits, rate }));
  const before = tree(root);
  const result = await run({ root, ffmpeg });
  assert.equal(result.exitCode, 0, fs.readFileSync(result.logPath, 'utf8'));
  assert.equal(result.counts.found, cases.length + 4);
  assert.equal(result.counts.incompatible, cases.length);
  assert.equal(result.counts.skipped, 4);
  assert.equal(result.counts.converted, cases.length);
  for (const [name] of cases) {
    const output = path.join(root, name);
    const properties = probeWav(output);
    assert.equal(properties.bitDepth, 24);
    assert.equal(properties.sampleRate, 44100);
    assert.equal(properties.channels, 2);
    assert.equal(properties.encoding, 'integer PCM');
    assert.equal(properties.containerFormatTag, 1, `${name} must use the classic WAVE_FORMAT_PCM header`);
  }
  for (const [name, original] of Object.entries(before).filter(([name]) => name.startsWith('compatible-'))) assert.deepEqual(tree(root)[name], original);
  assert.equal(result.staged.length, cases.length);
});

test('mono samples are duplicated exactly and downmix bounds do not amplify full scale', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const mono = wav({ channels: 1, frames: 1000 });
  for (let offset = 44; offset < mono.length; offset += 2) mono.writeInt16LE(12000, offset);
  const file = put(root, 'mono.wav', mono);
  const staged = await stageConversion(entry(file), { ffmpeg, logger });
  const samples = readChunk(staged.outputPath, readRiff(staged.outputPath).chunks.find(c => c.id === 'data'));
  for (let offset = 0; offset < samples.length; offset += 6) assert.equal(samples.readIntLE(offset, 3), samples.readIntLE(offset + 3, 3));
  assert.equal(samples.readIntLE(0, 3), 12000 * 256);
  const surround = wav({ channels: 6, channelMask: 0x3f, frames: 1000 });
  const surroundFile = put(root, 'surround.wav', surround);
  const data = readRiff(surroundFile).chunks.find(c => c.id === 'data');
  for (let offset = data.dataOffset; offset < surround.length; offset += 2) surround.writeInt16LE(30000, offset);
  fs.writeFileSync(surroundFile, surround);
  const mixed = await stageConversion(entry(surroundFile), { ffmpeg, logger });
  const mixedSamples = readChunk(mixed.outputPath, readRiff(mixed.outputPath).chunks.find(c => c.id === 'data'));
  assert.ok(mixedSamples.readIntLE(0, 3) <= 30000 * 256 + 1);
});

test('collisions and unknown multichannel layouts fail without altering originals or destinations', async t => {
  const root = fixture(t);
  const file = put(root, 'source.wav', wav({ channels: 1 }));
  const output = put(root, 'source - wav Converted.wav', Buffer.from('existing destination'));
  const original = fs.readFileSync(file);
  await assert.rejects(stageConversion(entry(file), { logger }), /already exists/);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.readFileSync(output, 'utf8'), 'existing destination');
  const unknown = put(root, 'unknown.wav', wav({ channels: 4 }));
  await assert.rejects(stageConversion(entry(unknown), { logger }), /channel layout/);
  assert.equal(fs.existsSync(convertedPath(unknown)), false);
});

test('converter failure preserves original and reports failure while continuing other files', async t => {
  const root = fixture(t);
  put(root, 'a.wav', wav({ channels: 1 }));
  put(root, 'b.wav', wav({ channels: 1 }));
  const result = await run({ root, ffmpeg: path.join(root, 'missing-ffmpeg'), checkConverter: async () => {} });
  assert.equal(result.exitCode, 1);
  assert.equal(result.counts.failed, 2);
  assert.equal(result.counts.converted, 0);
  assert.equal(probeWav(path.join(root, 'a.wav')).channels, 1);
});

test('audio validation rejects duration loss, wrong format, and full-decode errors', async t => {
  const root = fixture(t);
  const source = { ...probeWav(put(root, 'input.wav', wav({ rate: 96000, frames: 96000 }))) };
  const tooShort = put(root, 'short.wav', wav({ bits: 24, frames: 1000 }));
  await assert.rejects(validateAudio(tooShort, source, { execute: async () => {} }), /duration/i);
  const wrong = put(root, 'wrong.wav', wav({ bits: 16, frames: 44100 }));
  await assert.rejects(validateAudio(wrong, source, { execute: async () => {} }), /target/i);
  const exact = put(root, 'exact.wav', wav({ bits: 24, frames: 44100 }));
  await assert.rejects(validateAudio(exact, source, { execute: async () => { throw new Error('full decode failed'); } }), /full decode/);
});

test('dry run never invokes conversion even with a missing FFmpeg executable', async t => {
  const root = fixture(t);
  put(root, 'mono.wav', wav({ channels: 1 }));
  const before = tree(root);
  const result = await run({ root, dryRun: true, ffmpeg: 'missing-command' });
  assert.equal(result.exitCode, 0);
  const after = tree(root);
  delete after[path.relative(root, result.logPath)];
  assert.deepEqual(after, before);
});

test('precision reduction and resampling use triangular dither; pure 16-bit mono duplication does not', () => {
  assert.match(audioFilters({ channels: 2, sampleRate: 96000, bitDepth: 16, encoding: 'integer PCM' }), /dither_method=triangular/);
  assert.match(audioFilters({ channels: 2, sampleRate: 44100, bitDepth: 32, encoding: 'IEEE float' }), /output_sample_bits=24/);
  assert.match(audioFilters({ channels: 1, sampleRate: 44100, bitDepth: 16, encoding: 'integer PCM' }), /dither_method=0/);
});

test('extensible 24-bit/44.1 kHz stereo PCM is rewritten with a classic header and identical samples', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const frames = 4410;
  const source = wav({ bits: 24, channelMask: 3, frames });
  const dataOffset = source.length - frames * 6;
  for (let offset = dataOffset, n = 0; offset < source.length; offset += 3, n++) source.writeIntLE(((n * 7919) % 16777216) - 8388608, offset, 3);
  const file = put(root, 'ext.wav', source);
  const result = await run({ root, ffmpeg });
  assert.equal(result.exitCode, 0, fs.readFileSync(result.logPath, 'utf8'));
  assert.equal(result.counts.converted, 1);
  const properties = probeWav(file);
  assert.equal(properties.containerFormatTag, 1);
  assert.equal(properties.frames, frames);
  const data = readRiff(file).chunks.find(c => c.id === 'data');
  assert.ok(readChunk(file, data).equals(source.subarray(dataOffset)), 'samples must be bit-identical');
});
