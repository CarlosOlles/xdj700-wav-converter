import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMetadataPlan, stageValidatedConversion, verifyMetadata } from '../src/metadata.js';
import { probeWav, readChunk, readRiff } from '../src/wav.js';
import { wav, chunk, put } from './fixtures.js';
import { flSampler, flTriggers, flCues, cubaseXml } from './daw-fixtures.js';

const target = { sampleRate: 44100, frames: 2000, channels: 2, bitDepth: 24 };
function fixture(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-daw-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; }
function entry(file) { return { file, relativePath: path.basename(file), sourceStat: fs.statSync(file), properties: probeWav(file) }; }

test('observed FL Studio sampler and trigger/cue profile preserves all bytes on unchanged timeline', t => {
  const root = fixture(t); const chunks = [chunk('smpl', flSampler()), chunk('cue ', flCues()), chunk('tlst', flTriggers())];
  const source = entry(put(root, 'fl.wav', wav({ bits: 32, encoding: 3, frames: 2000, chunks })));
  const plan = createMetadataPlan(source, target);
  for (const id of ['smpl', 'cue ', 'tlst']) assert.deepEqual(plan.find(c => c.id === id).data, readChunk(source.file, readRiff(source.file).chunks.find(c => c.id === id)));
});

test('FL profile rejects altered layout, malformed loops, invalid references and timeline changes', t => {
  const root = fixture(t);
  const variants = [ ['endpoint', 'smpl', d => d.writeUInt32LE(2000, 48)], ['type', 'smpl', d => d.writeUInt32LE(0, 40)], ['sampler-extension', 'smpl', d => d.writeUInt32LE(4, 32)], ['trigger-cue', 'tlst', d => d.writeUInt32LE(999, 8)], ['trigger-type', 'tlst', d => d.writeUInt32LE(2, 12)], ['trigger-reserved', 'tlst', d => d.writeUInt32LE(1, 20)] ];
  for (const [name, id, edit] of variants) {
    const sampler = flSampler(); const triggers = flTriggers(); edit(id === 'smpl' ? sampler : triggers);
    const source = entry(put(root, name + '.wav', wav({ bits: 32, encoding: 3, frames: 2000, chunks: [chunk('smpl', sampler), chunk('cue ', flCues()), chunk('tlst', triggers)] })));
    assert.throws(() => createMetadataPlan(source, target), /Metadata preservation failed/, name);
  }
  const source = entry(put(root, 'rate.wav', wav({ bits: 32, encoding: 3, frames: 2000, chunks: [chunk('smpl', flSampler())] })));
  for (const next of [{ ...target, sampleRate: 48000 }, { ...target, channels: 1 }, { ...target, frames: 1999 }]) assert.throws(() => createMetadataPlan(source, next), /unchanged|timeline|profile/i);
});

test('Cubase BEXT, repeated attributes, stereo tracks and MASTER_SPEED preserve timeline and update format', t => {
  const root = fixture(t); const xml = cubaseXml();
  const source = entry(put(root, 'cubase.wav', wav({ bits: 32, encoding: 3, frames: 2000, chunks: [chunk('Fake', Buffer.alloc(2)), chunk('iXML', Buffer.from(xml))] })));
  const plan = createMetadataPlan(source, target);
  assert.equal(plan.find(c => c.id === 'iXML').data.toString(), xml.replace('<VALUE>5</VALUE>', '<VALUE>3</VALUE>'));
  assert.deepEqual(plan.find(c => c.id === 'Fake').data, Buffer.alloc(2));
});

test('Cubase rejects unknown attrs, stale formats, bad tracks, timing, flags, malformed Fake and unsupported transforms', t => {
  const root = fixture(t); const xml = cubaseXml();
  const variants = [xml.replace('AudioSyncpoint', 'UnknownPrivateField'), xml.replace('<VALUE>5</VALUE>', '<VALUE>2</VALUE>'), xml.replace('<CHANNEL_INDEX>2</CHANNEL_INDEX>', '<CHANNEL_INDEX>1</CHANNEL_INDEX>'), xml.replace('<VALUE>1230</VALUE>', '<VALUE>2001</VALUE>'), xml.replace('<VALUE>1.0</VALUE>', '<VALUE>1.1</VALUE>'), xml.replace('<FLAGS>2</FLAGS>', '<FLAGS>3</FLAGS>'), xml.replace('<TYPE>int</TYPE>', '<TYPE>string</TYPE>'), xml.replace('<BWF_TIME_REFERENCE_HIGH>0', '<BWF_TIME_REFERENCE_HIGH>4294967296'), xml.replace('2023-09-09', '2023-02-29')];
  for (const [i, bad] of variants.entries()) {
    const source = entry(put(root, `invalid-${i}.wav`, wav({ bits: 32, encoding: 3, frames: 2000, chunks: [chunk('Fake', Buffer.alloc(2)), chunk('iXML', Buffer.from(bad))] })));
    assert.throws(() => createMetadataPlan(source, target), /Metadata preservation failed/, String(i));
  }
  for (const fake of [Buffer.from([0, 1]), Buffer.alloc(4)]) {
    const source = entry(put(root, `fake-${fake.length}.wav`, wav({ bits: 32, encoding: 3, frames: 2000, chunks: [chunk('Fake', fake), chunk('iXML', Buffer.from(xml))] })));
    assert.throws(() => createMetadataPlan(source, target), /Fake/);
  }
  const source = entry(put(root, 'rate.wav', wav({ bits: 32, encoding: 3, frames: 2000, chunks: [chunk('iXML', Buffer.from(xml))] })));
  assert.throws(() => createMetadataPlan(source, { ...target, sampleRate: 48000 }), /unchanged|timeline|profile/i);
});

test('FL and Cubase profiles survive real audio/metadata validation with original content untouched', { skip: !process.env.FFMPEG_PATH }, async t => {
  const root = fixture(t);
  for (const [name, chunks] of [['fl', [chunk('smpl', flSampler()), chunk('cue ', flCues()), chunk('tlst', flTriggers())]], ['cubase', [chunk('Fake', Buffer.alloc(2)), chunk('iXML', Buffer.from(cubaseXml()))]]]) {
    const source = entry(put(root, name + '.wav', wav({ bits: 32, encoding: 3, frames: 2000, chunks }))); const original = fs.readFileSync(source.file);
    const staged = await stageValidatedConversion(source, { ffmpeg: process.env.FFMPEG_PATH });
    assert.equal(staged.audioValidated, true); assert.equal(staged.metadataValidated, true); assert.equal(staged.outputProperties.bitDepth, 24);
    verifyMetadata(staged.outputPath, createMetadataPlan(source, staged.outputProperties));
    assert.deepEqual(fs.readFileSync(source.file), original);
  }
});

