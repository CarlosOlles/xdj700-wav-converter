import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/run.js';
import { CompatibilityReport } from '../src/report.js';
import { probeWav, readRiff, readChunk } from '../src/wav.js';
import { validateAudio, executeFFmpeg } from '../src/convert.js';
import { stageValidatedConversion } from '../src/metadata.js';
import { wav, chunk, put, tree } from './fixtures.js';
import { flSampler, flTriggers, flCues, cubaseXml } from './daw-fixtures.js';
import { djId3Tag } from './dj-id3-fixtures.js';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wav09-e2e-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'library'); fs.mkdirSync(root);
  return { root, reportDirectory: path.join(base, 'reports') };
}
function appleDouble(size, resourceBytes = 0) {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32BE(0x00051607); bytes.writeUInt32BE(0x00020000, 4); bytes.write('Mac OS X        ', 8);
  bytes.writeUInt16BE(2, 24);
  bytes.writeUInt32BE(9, 26); bytes.writeUInt32BE(50, 30); bytes.writeUInt32BE(size - 50 - resourceBytes, 34);
  bytes.writeUInt32BE(2, 38); bytes.writeUInt32BE(size - resourceBytes, 42); bytes.writeUInt32BE(resourceBytes, 46);
  return bytes;
}
function profiles() {
  const cues = flCues();
  const label = Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.from('Opening cue\0')]);
  return new Map([
    ['Chacha.wav', { bits: 32, encoding: 3, frames: 44100, chunks: [chunk('smpl', flSampler()), chunk('tlst', flTriggers()), chunk('cue ', cues), chunk('LIST', Buffer.concat([Buffer.from('adtl'), chunk('labl', label)]))] }],
    ['FREE EDM PACK.wav', { bits: 32, encoding: 3, frames: 44100, chunks: [chunk('smpl', flSampler())] }],
    ['Invincible.wav', { bits: 32, encoding: 3, frames: 44100, chunks: [chunk('Fake', Buffer.alloc(2)), chunk('iXML', Buffer.from(cubaseXml()))] }],
    ['size-defect.wav', { rate: 48000, frames: 48000 }],
    ['Pink Floyd.wav', { bits: 32, encoding: 3, frames: 44100, chunks: [chunk('smpl', flSampler()), chunk('id3 ', djId3Tag())] }],
    ['ROCKIN.wav', { rate: 88200, frames: 88200 }],
    ['SIMON SAYS.wav', { bits: 32, encoding: 3, frames: 44100 }],
  ]);
}
function populate(t) {
  const options = fixture(t); const candidates = profiles();
  for (let i = 0; i < 256; i++) put(options.root, `${i % 2 ? '._genuine' : '__MACOSX/genuine'}/compatible-${i}.wav`, wav({ bits: i % 2 ? 24 : 16, rate: i % 3 ? 44100 : 48000 }));
  for (const [name, settings] of candidates) {
    const data = wav(settings); if (name === 'size-defect.wav') data.writeUInt32LE(data.length, 4);
    if (name === 'Pink Floyd.wav') {
      const audioOffset = data.indexOf(Buffer.from('data')) + 8;
      for (let sample = 0; sample < settings.frames * 2; sample++) data.writeFloatLE(sample % 2 ? -.25 : .25, audioOffset + sample * 4);
    }
    put(options.root, name, data);
  }
  [1156, 2460, 368, 212, 2334, 1451630, 212, 719].forEach((size, i) => put(options.root, `__MACOSX/._sidecar-${i}.wav`, appleDouble(size, i === 5 ? 1451510 : 0)));
  for (const name of Object.keys(tree(options.root))) fs.utimesSync(path.join(options.root, name), 1600000000.125, 1600000001.25);
  return { ...options, candidates, before: tree(options.root) };
}
function jsonLines(file) { return fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); }
function htmlSnapshot(result) {
  const html = fs.readFileSync(result.htmlPath, 'utf8');
  return JSON.parse(html.match(/<script\b(?=[^>]*\bid="report-data")(?=[^>]*\btype="application\/json")[^>]*>([\s\S]*?)<\/script>/)[1]);
}
function csvRows(file) {
  const input = fs.readFileSync(file, 'utf8'); const records = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '"') { if (quoted && input[i + 1] === '"') { field += '"'; i++; } else quoted = !quoted; }
    else if (!quoted && c === ',') { row.push(field); field = ''; }
    else if (!quoted && c === '\n') { row.push(field.replace(/\r$/, '')); records.push(row); row = []; field = ''; }
    else field += c;
  }
  assert.equal(quoted, false);
  const [header, ...data] = records;
  return data.map(record => Object.fromEntries(header.map((key, index) => [key, record[index]])));
}
function assertReports(result, expectedCount) {
  const snapshot = htmlSnapshot(result); const csv = csvRows(result.reportPath);
  assert.equal(snapshot.rows.length, expectedCount); assert.equal(csv.length, expectedCount);
  for (let i = 0; i < csv.length; i++) {
    const row = { ...snapshot.context, ...snapshot.rows[i] };
    for (const [key, value] of Object.entries(csv[i])) assert.equal(value, row[key] == null ? 'null' : typeof row[key] === 'object' ? JSON.stringify(row[key]) : String(row[key]), key);
  }
  assert.ok(snapshot.rows.every(row => !row.relative_path.includes('sidecar-') && !row.relative_path.includes('compatible-')));
  return snapshot.rows;
}

test('WAV09 equivalent 271-candidate dry run reconciles seven proposals, eight ignored sidecars and unchanged songs', async t => {
  const library = populate(t);
  const result = await run({ ...library, dryRun: true });
  assert.equal(result.exitCode, 0, result.error);
  assert.deepEqual(result.counts, { found: 271, incompatible: 7, converted: 0, failed: 0, skipped: 256, uninspectable: 0, wouldConvert: 7, leftovers: 0, ignoredNonAudio: 8, removedNonAudio: 0, wouldRemoveNonAudio: 8 });
  assert.deepEqual(tree(library.root), library.before);
  assert.equal(result.listPath, undefined);
  const rows = assertReports(result, 7);
  assert.ok(rows.every(row => !row.conversion_attempted && !row.converted_correctly && row.outcome === 'WOULD CONVERT'));
  assert.equal(rows.find(row => row.original_filename === 'size-defect.wav').container_anomaly.kind, 'RIFF_SIZE_INCLUDES_HEADER');
  const events = jsonLines(result.logPath);
  assert.equal(events.filter(row => row.event === 'WAV IGNORED NON-AUDIO').length, 8);
  assert.equal(events.filter(row => row.event === 'WOULD CONVERT').length, 7);
});

test('WAV09 complete profiles replace seven songs with verified metadata and exact target then rerun as compatible', { skip: !process.env.FFMPEG_PATH }, async t => {
  const library = populate(t); const originals = new Map();
  for (const name of library.candidates.keys()) originals.set(name, fs.readFileSync(path.join(library.root, name)));
  const result = await run(library);
  assert.equal(result.exitCode, 0, JSON.stringify(jsonLines(result.logPath).filter(row => row.event === 'WAV FAILED')));
  assert.deepEqual(result.counts, { found: 271, incompatible: 7, converted: 7, failed: 0, skipped: 256, uninspectable: 0, wouldConvert: 0, leftovers: 0, ignoredNonAudio: 8, removedNonAudio: 8, wouldRemoveNonAudio: 0 });
  const rows = assertReports(result, 7);
  assert.ok(rows.every(row => row.conversion_attempted && row.converted_correctly && !row.failed && row.audio_validation === 'PASSED' && row.metadata_validation === 'PASSED' && row.replacement === 'PASSED'));
  const records = jsonLines(result.listPath);
  assert.equal(records.filter(row => row.outcome === 'REPLACED').length, 7);
  const after = tree(library.root);
  for (const [name, snapshot] of Object.entries(library.before)) {
    if (name.includes('sidecar-')) { assert.equal(after[name], undefined); continue; }
    if (!library.candidates.has(name)) { assert.deepEqual(after[name], snapshot); continue; }
    const file = path.join(library.root, name); const settings = library.candidates.get(name);
    const properties = await validateAudio(file, { duration: settings.frames / (settings.rate || 44100) });
    assert.equal(properties.bitDepth, 24); assert.equal(properties.sampleRate, 44100); assert.equal(properties.channels, 2);
    assert.equal(after[name].mtime, snapshot.mtime);
    const original = originals.get(name); const sourceFile = path.join(path.dirname(library.root), `${name}.original`); fs.writeFileSync(sourceFile, original);
    for (const id of ['smpl', 'tlst', 'cue ', 'LIST', 'id3 ', 'Fake']) {
      const sourceChunks = readRiff(sourceFile, { allowRecoverableSize: name === 'size-defect.wav' }).chunks.filter(c => c.id === id);
      const outputChunks = readRiff(file).chunks.filter(c => c.id === id);
      assert.equal(outputChunks.length, sourceChunks.length, `${name} ${id}`);
      sourceChunks.forEach((c, index) => assert.deepEqual(readChunk(file, outputChunks[index]), readChunk(sourceFile, c), `${name} ${id}`));
    }
    if (name === 'Invincible.wav') {
      const payload = readChunk(file, readRiff(file).chunks.find(c => c.id === 'iXML')).toString();
      assert.equal(payload, cubaseXml().replace('<VALUE>5</VALUE>', '<VALUE>3</VALUE>'));
      assert.ok(!payload.includes('CURRENT_SPEED'));
    }
  }
  assert.deepEqual(Object.keys(after).sort(), Object.keys(library.before).filter(name => !name.includes('sidecar-')).sort());
  const rerun = await run(library);
  assert.equal(rerun.exitCode, 0);
  assert.equal(rerun.counts.skipped, 263); assert.equal(rerun.counts.ignoredNonAudio, 0); assert.equal(rerun.counts.removedNonAudio, 0); assert.equal(rerun.counts.found, 263); assert.equal(rerun.counts.incompatible, 0); assert.equal(rerun.counts.converted, 0);
});

test('repaired-input validation, audit and replacement failures preserve usable original bytes', { skip: !process.env.FFMPEG_PATH }, async t => {
  for (const kind of ['validation', 'audit', 'replacement']) {
    const options = fixture(t); const bytes = wav({ rate: 48000, frames: 4800 }); bytes.writeUInt32LE(bytes.length, 4);
    const file = put(options.root, 'repair.wav', bytes); let injected = false;
    const result = await run({ ...options,
      onIncompatible: (entry, options) => stageValidatedConversion(entry, { ...options, execute: (args, execution) => {
        if (kind === 'validation' && args.includes('null')) { injected = true; throw new Error('injected full-decode validation failure'); }
        return executeFFmpeg(args, execution);
      } }),
      reportFactory: (file, html) => {
        const report = new CompatibilityReport(file, html); const write = report.write.bind(report);
        report.write = (rows, context) => { if (kind === 'audit' && rows.some(row => row.outcome === 'VALIDATED - REPLACING')) { injected = true; throw new Error('injected repair audit failure'); } write(rows, context); }; return report;
      },
      replaceFile: (source, destination) => { if (kind === 'replacement') { injected = true; throw new Error('injected repair replacement failure'); } fs.renameSync(source, destination); },
    });
    assert.equal(injected, true); assert.equal(result.exitCode, 1); assert.equal(result.counts.converted, 0);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.ok(fs.readdirSync(options.root).every(name => !name.includes('.normalized-')));
    const [row] = assertReports(result, 1); assert.equal(row.converted_correctly, false); assert.equal(row.failed, true);
  }
});
