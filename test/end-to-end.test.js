import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { convertedPath } from '../src/convert.js';
import { probeWav, readRiff, readChunk } from '../src/wav.js';
import { wav, chunk, put, tree } from './fixtures.js';

const ffmpeg = process.env.FFMPEG_PATH;
const cli = path.resolve('wav-converter.js');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function rows(file) { return fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); }
function payload(file, id) { return readChunk(file, readRiff(file).chunks.find(c => c.id === id)); }
function invoke(root, args = [], environment = {}) {
  const result = spawnSync(process.execPath, [cli, root, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 60000,
    env: { ...process.env, ...environment },
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  const logPath = lines.find(line => line.startsWith('Log: '))?.slice(5);
  const listPath = lines.find(line => line.startsWith('Processed list: '))?.slice(16);
  assert.ok(logPath && fs.existsSync(logPath), result.stdout + result.stderr);
  return { ...result, logPath, listPath, counts: JSON.parse(lines.at(-1)), events: rows(logPath) };
}
function targetAudio(file, originalDuration) {
  const properties = probeWav(file);
  assert.equal(properties.encoding, 'integer PCM');
  assert.equal(properties.bitDepth, 24);
  assert.equal(properties.containerBits, 24);
  assert.equal(properties.sampleRate, 44100);
  assert.equal(properties.channels, 2);
  assert.ok(Math.abs(properties.duration - originalDuration) <= 2 / 44100 + 1e-12);
  const decoded = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror', '-err_detect', 'explode', '-i', file, '-map', '0:a:0', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(decoded.status, 0, decoded.stderr);
}
function artworkTag() {
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHhoAAAAASUVORK5CYII=', 'base64');
  const frames = [['TIT2', Buffer.from('\0A track title')], ['APIC', Buffer.concat([Buffer.from('\0image/png\0\x03\0'), picture])]];
  const body = Buffer.concat(frames.map(([id, data]) => {
    const header = Buffer.alloc(10); header.write(id); header.writeUInt32BE(data.length, 4);
    return Buffer.concat([header, data]);
  }));
  const size = Buffer.from([(body.length >>> 21) & 127, (body.length >>> 14) & 127, (body.length >>> 7) & 127, body.length & 127]);
  return Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0]), size, body]);
}
function metadataChunks() {
  const bext = Buffer.alloc(602); bext.write('Original take'); bext.write('Field recorder', 256);
  bext.writeBigUInt64LE(48000n, 338); bext.writeUInt16LE(1, 346);
  const cue = Buffer.alloc(28); cue.writeUInt32LE(1); cue.writeUInt32LE(11, 4);
  cue.writeUInt32LE(2400, 8); cue.write('data', 12); cue.writeUInt32LE(2400, 24);
  const label = Buffer.concat([Buffer.from([11, 0, 0, 0]), Buffer.from('Middle cue\0')]);
  const fact = Buffer.alloc(4); fact.writeUInt32LE(4800);
  return [
    chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('Title & artist\0')), chunk('IART', Buffer.from('An artist\0'))])),
    chunk('id3 ', artworkTag()),
    chunk('bext', Buffer.concat([bext, Buffer.from('A=PCM,F=48000,W=32,M=stereo\r\n')])),
    chunk('iXML', Buffer.from('<BWFXML><PROJECT>Música &amp; 音</PROJECT><SPEED><FILE_SAMPLE_RATE>48000</FILE_SAMPLE_RATE><AUDIO_BIT_DEPTH>32</AUDIO_BIT_DEPTH><TIMESTAMP_SAMPLE_RATE>48000</TIMESTAMP_SAMPLE_RATE><TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_HI>0</TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_HI><TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO>48000</TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO></SPEED></BWFXML>')),
    chunk('cue ', cue), chunk('LIST', Buffer.concat([Buffer.from('adtl'), chunk('labl', label)])), chunk('fact', fact),
  ];
}
function mixedLibrary(t) {
  const root = path.join(fixture(t), 'música library 音 & spaces');
  const successful = new Map([
    [path.join('converted', 'first', 'duplicate.wav'), { channels: 1, frames: 4410 }],
    [path.join('converted', 'mañana 音', 'duplicate.WaV'), { rate: 96000, bits: 32, encoding: 3, frames: 9600 }],
    [path.join('converted', 'deep', 'tags [live] & mix.WAV'), { rate: 48000, bits: 32, frames: 4800, chunks: metadataChunks() }],
    [path.join('converted', 'surround.wav'), { channels: 6, channelMask: 0x3f, frames: 4410 }],
  ]);
  for (const [name, options] of successful) put(root, name, wav(options));
  const compatible = [];
  for (const bits of [16, 24]) for (const rate of [44100, 48000]) {
    const name = path.join('compatible', `pcm-${bits}-${rate}.wav`);
    put(root, name, wav({ bits, rate, frames: 4800 })); compatible.push(name);
  }
  const unknown = path.join('failures', 'unknown metadata.wav');
  const corrupt = path.join('failures', 'corrupt.WAV');
  const collision = path.join('failures', 'collision.wav');
  const leftover = path.join('failures', 'collision - wav Converted.wav');
  put(root, unknown, wav({ channels: 1, frames: 4410, chunks: [chunk('Xtra', Buffer.from('private timing'))] }));
  put(root, corrupt, Buffer.from('not a WAV despite its extension'));
  put(root, collision, wav({ channels: 1, frames: 4410 }));
  put(root, leftover, wav({ bits: 24, frames: 4410 }));
  put(root, 'notes.txt', Buffer.from('Keep these notes unchanged.'));
  put(root, path.join('converted', 'ignore.mp3'), Buffer.from('This is outside WAV scope.'));
  for (const name of Object.keys(tree(root))) fs.utimesSync(path.join(root, name), 1600000000.125, 1600000001.25);
  return { root, successful, compatible, unknown, corrupt, collision, leftover, before: tree(root) };
}

test('actual CLI converts a mixed nested library, preserves rich metadata, and accounts for every outcome', { skip: !ffmpeg }, t => {
  const library = mixedLibrary(t);
  const { root, successful, compatible, unknown, corrupt, collision, leftover, before } = library;
  const result = invoke(root);
  assert.equal(result.status, 1, 'Mixed-library failures must produce a nonzero CLI status');
  assert.deepEqual(result.counts, { found: 12, incompatible: 6, converted: 4, failed: 4, skipped: 5, uninspectable: 1, wouldConvert: 0, leftovers: 1, ignoredNonAudio: 0, removedNonAudio: 0, wouldRemoveNonAudio: 0 });
  assert.equal(result.events[0].mode, 'NORMAL');
  assert.equal(result.events.at(-1).status, 'COMPLETED WITH ERRORS');
  assert.deepEqual(result.events.at(-1).counts, result.counts);
  const namesFor = event => result.events.filter(row => row.event === event).map(row => row.path).sort();
  assert.deepEqual(namesFor('WAV FOUND'), Object.keys(before).filter(name => /\.wav$/i.test(name)).sort());
  assert.deepEqual(namesFor('WAV NOT COMPATIBLE'), [...successful.keys(), unknown, collision].sort());
  assert.deepEqual(namesFor('WAV CONVERTED'), [...successful.keys()].sort());
  assert.deepEqual(namesFor('WAV FAILED'), [unknown, corrupt, collision, leftover].sort());
  assert.deepEqual(namesFor('WAV SKIPPED'), [...compatible, leftover].sort());
  assert.ok(result.events.some(row => row.event === 'AUDIO VALIDATED' && row.path === unknown), 'Metadata failure occurs after a real audio conversion');
  assert.ok(result.events.some(row => row.event === 'WAV FAILED' && row.path === unknown && row.phase === 'metadata' && /Xtra/.test(row.error)));
  assert.ok(result.events.some(row => row.event === 'WAV FAILED' && row.path === collision && /already exists/.test(row.error)));

  const after = tree(root);
  for (const [name, original] of Object.entries(before)) {
    assert.ok(Object.hasOwn(after, name), `Original pathname missing: ${name}`);
    if (!successful.has(name)) assert.deepEqual(after[name], original, `Unexpected modification of ${name}`);
    else {
      assert.equal(after[name].mtime, original.mtime, `Modification time changed: ${name}`);
      assert.notEqual(after[name].data, original.data, `Incompatible audio was not replaced: ${name}`);
      const options = successful.get(name);
      targetAudio(path.join(root, name), options.frames / (options.rate || 44100));
      assert.equal(fs.existsSync(convertedPath(path.join(root, name))), false, `Successful intermediate remains: ${name}`);
    }
  }
  const richName = [...successful.keys()].find(name => name.includes('tags [live]'));
  const rich = path.join(root, richName);
  const originalRich = put(fixture(t), 'reference.wav', Buffer.from(before[richName].data, 'hex'));
  assert.deepEqual(readRiff(rich).chunks.map(c => c.id), readRiff(originalRich).chunks.map(c => c.id));
  assert.deepEqual(payload(rich, 'LIST'), payload(originalRich, 'LIST'));
  assert.deepEqual(payload(rich, 'id3 '), payload(originalRich, 'id3 '));
  assert.equal(payload(rich, 'bext').readBigUInt64LE(338), 44100n);
  assert.deepEqual(payload(rich, 'bext').subarray(0, 338), payload(originalRich, 'bext').subarray(0, 338));
  assert.match(payload(rich, 'bext').subarray(602).toString(), /^A=PCM,F=48000,W=32,M=stereo\r\nA=PCM,F=44100,W=24,M=stereo/);
  assert.equal(payload(rich, 'cue ').readUInt32LE(8), 2205);
  assert.equal(payload(rich, 'cue ').readUInt32LE(24), 2205);
  const xml = payload(rich, 'iXML').toString();
  assert.match(xml, /<PROJECT>Música &amp; 音<\/PROJECT>/);
  assert.match(xml, /<FILE_SAMPLE_RATE>44100<\/FILE_SAMPLE_RATE>/);
  assert.match(xml, /<AUDIO_BIT_DEPTH>24<\/AUDIO_BIT_DEPTH>/);
  assert.match(xml, /<TIMESTAMP_SAMPLE_RATE>44100<\/TIMESTAMP_SAMPLE_RATE>/);
  assert.match(xml, /<TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO>44100</);
  assert.equal(payload(rich, 'fact').readUInt32LE(), 4410);

  assert.ok(result.listPath && fs.existsSync(result.listPath));
  const journal = rows(result.listPath);
  const latest = new Map(journal.map(row => [row.path, row]));
  assert.deepEqual([...latest.keys()].sort(), [...successful.keys(), unknown, collision].sort());
  for (const [name, row] of latest) {
    assert.equal(row.originalFilename, path.basename(name));
    assert.equal(row.convertedPath, path.relative(root, convertedPath(path.join(root, name))));
    if (successful.has(name)) {
      assert.equal(row.outcome, 'REPLACED');
      assert.equal(row.audioValidated, true); assert.equal(row.metadataValidated, true);
      assert.match(row.sourceFingerprint.sha256, /^[\da-f]{64}$/); assert.match(row.outputFingerprint.sha256, /^[\da-f]{64}$/);
      assert.deepEqual(journal.filter(entry => entry.path === name).map(entry => entry.outcome), ['ATTEMPTED', 'VALIDATED', 'REPLACING', 'REPLACED']);
    } else assert.equal(row.outcome, 'FAILED');
  }
  assert.deepEqual(Object.keys(after).filter(name => !Object.hasOwn(before, name)).sort(), [
    path.relative(root, convertedPath(path.join(root, unknown))),
  ].sort(), 'Only the failed metadata stage should remain in the library');

  const convertedRoot = path.join(root, 'converted');
  const beforeRerun = tree(convertedRoot);
  const rerun = invoke(convertedRoot);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(rerun.counts, { found: 4, incompatible: 0, converted: 0, failed: 0, skipped: 4, uninspectable: 0, wouldConvert: 0, leftovers: 0, ignoredNonAudio: 0, removedNonAudio: 0, wouldRemoveNonAudio: 0 });
  assert.equal(rerun.listPath, undefined);
  const afterRerun = tree(convertedRoot); delete afterRerun[path.relative(convertedRoot, rerun.logPath)];
  assert.deepEqual(afterRerun, beforeRerun);
});

test('actual CLI dry run leaves the library unchanged, even with conflicts and a missing converter', t => {
  const { root, before, successful, unknown, collision } = mixedLibrary(t);
  const result = invoke(root, ['--dry-run'], { FFMPEG_PATH: path.join(root, 'does-not-exist.exe') });
  assert.equal(result.status, 1, 'Corrupt and leftover files still fail during a dry run');
  assert.deepEqual(result.counts, { found: 12, incompatible: 6, converted: 0, failed: 2, skipped: 5, uninspectable: 1, wouldConvert: 6, leftovers: 1, ignoredNonAudio: 0, removedNonAudio: 0, wouldRemoveNonAudio: 0 });
  assert.equal(result.listPath, undefined);
  assert.equal(result.events[0].mode, 'DRY RUN');
  assert.deepEqual(result.events.at(-1).counts, result.counts);
  assert.deepEqual(result.events.filter(row => row.event === 'WOULD CONVERT').map(row => row.path).sort(), [...successful.keys(), unknown, collision].sort());
  assert.equal(result.events.some(row => ['CONVERSION START', 'WAV CONVERTED', 'REPLACEMENT START', 'METADATA VALIDATED'].includes(row.event)), false);
  const after = tree(root); delete after[path.relative(root, result.logPath)];
  assert.deepEqual(after, before, 'Dry run must preserve every filename, content byte and modification time');
});

test('individual speaker impulses follow the documented normalized stereo downmix in every supported layout', { skip: !ffmpeg }, t => {
  const root = fixture(t); const s = Math.SQRT1_2;
  // Independent expected matrices in WAV speaker-bit order. Each fixture has
  // one separated impulse per input speaker, making swapped/missing routes visible.
  const cases = [
    [0x7, [[1, 0, s], [0, 1, s]]],
    [0x33, [[1, 0, s, 0], [0, 1, 0, s]]],
    [0x37, [[1, 0, s, s, 0], [0, 1, s, 0, s]]],
    [0x3f, [[1, 0, s, 0.5, s, 0], [0, 1, s, 0.5, 0, s]]],
    [0x607, [[1, 0, s, s, 0], [0, 1, s, 0, s]]],
    [0x60f, [[1, 0, s, 0.5, s, 0], [0, 1, s, 0.5, 0, s]]],
    [0x63f, [[1, 0, s, 0.5, s, 0, s, 0], [0, 1, s, 0.5, 0, s, 0, s]]],
  ];
  const inputAmplitude = 16384;
  for (const [mask, matrix] of cases) {
    const channels = matrix[0].length;
    const file = put(root, `${mask.toString(16)}.wav`, wav({ channels, channelMask: mask, frames: 1024 }));
    const data = readRiff(file).chunks.find(c => c.id === 'data');
    const bytes = fs.readFileSync(file);
    for (let channel = 0; channel < channels; channel++) bytes.writeInt16LE(inputAmplitude, data.dataOffset + ((32 + 64 * channel) * channels + channel) * 2);
    fs.writeFileSync(file, bytes);
  }
  const result = invoke(root);
  assert.equal(result.status, 0, fs.readFileSync(result.logPath, 'utf8'));
  assert.equal(result.counts.converted, cases.length);
  for (const [mask, matrix] of cases) {
    const samples = payload(path.join(root, `${mask.toString(16)}.wav`), 'data');
    for (let outputChannel = 0; outputChannel < 2; outputChannel++) {
      const weights = matrix[outputChannel]; const total = weights.reduce((sum, weight) => sum + weight, 0);
      for (let inputChannel = 0; inputChannel < weights.length; inputChannel++) {
        const expected = inputAmplitude * 256 * weights[inputChannel] / total;
        const actual = samples.readIntLE(((32 + 64 * inputChannel) * 2 + outputChannel) * 3, 3);
        assert.ok(Math.abs(actual - expected) <= 2, `mask ${mask.toString(16)}, input ${inputChannel}, output ${outputChannel}: ${actual} instead of ${expected}`);
      }
    }
  }
});
