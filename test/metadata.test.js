import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../src/run.js';
import { createMetadataPlan, verifyMetadata, stageValidatedConversion } from '../src/metadata.js';
import { probeWav, readRiff, readChunk } from '../src/wav.js';
import { wav, chunk, put, tree } from './fixtures.js';

const ffmpeg = process.env.FFMPEG_PATH;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-metadata-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function entry(file) { const sourceStat = fs.statSync(file); return { file, relativePath: path.basename(file), sourceStat, properties: probeWav(file) }; }
function payload(file, id) { return readChunk(file, readRiff(file).chunks.find(c => c.id === id)); }
function syncsafe(value) { return Buffer.from([(value >>> 21) & 127, (value >>> 14) & 127, (value >>> 7) & 127, value & 127]); }
function id3(frames) {
  const body = Buffer.concat(frames.map(([id, data]) => {
    const header = Buffer.alloc(10); header.write(id); header.writeUInt32BE(data.length, 4);
    return Buffer.concat([header, data]);
  }));
  return Buffer.concat([Buffer.from([73, 68, 51, 3, 0, 0]), syncsafe(body.length), body]);
}
function bext(reference = 48001n, version = 1) {
  const data = Buffer.alloc(602); data.write('Original description'); data.write('Recorder', 256);
  data.writeBigUInt64LE(reference, 338); data.writeUInt16LE(version, 346);
  if (version === 2) for (let offset = 412; offset < 422; offset += 2) data.writeUInt16LE(0x7fff, offset);
  return data;
}
function cue(offset = 1201) {
  const data = Buffer.alloc(28); data.writeUInt32LE(1); data.writeUInt32LE(7, 4);
  data.writeUInt32LE(offset, 8); data.write('data', 12); data.writeUInt32LE(offset, 24);
  return data;
}
function richChunks() {
  const ltxt = Buffer.alloc(20); ltxt.writeUInt32LE(7); ltxt.writeUInt32LE(1201, 4); ltxt.write('rgn ', 8);
  const label = Buffer.concat([Buffer.from([7, 0, 0, 0]), Buffer.from('Cue label\0')]);
  return [
    chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('A title\0')), chunk('IART', Buffer.from('An artist\0'))])),
    chunk('id3 ', id3([['TIT2', Buffer.from('\0Song title')], ['APIC', Buffer.concat([Buffer.from('\0image/png\0\x03\0'), Buffer.from('89504e470d0a1a0a', 'hex')])]])),
    chunk('bext', bext()), chunk('cue ', cue()),
    chunk('LIST', Buffer.concat([Buffer.from('adtl'), chunk('labl', label), chunk('ltxt', ltxt)])),
    chunk('iXML', Buffer.from('<?xml version="1.0" encoding="UTF-8"?><BWFXML><IXML_VERSION>1.5</IXML_VERSION><PROJECT>Music &amp; sound</PROJECT><SPEED><FILE_SAMPLE_RATE>48000</FILE_SAMPLE_RATE><AUDIO_BIT_DEPTH>32</AUDIO_BIT_DEPTH><DIGITIZER_SAMPLE_RATE>96000</DIGITIZER_SAMPLE_RATE><TIMESTAMP_SAMPLE_RATE>48000</TIMESTAMP_SAMPLE_RATE><TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_HI>0</TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_HI><TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO>48001</TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO><TIMECODE_RATE>25/1</TIMECODE_RATE></SPEED></BWFXML>\0')),
    chunk('fact', Buffer.from([192, 18, 0, 0])),
  ];
}

test('rich metadata survives resampling with verified timing, artwork and timestamps', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const file = put(root, 'rich.wav', wav({ rate: 48000, bits: 32, frames: 4800, chunks: richChunks() }));
  fs.utimesSync(file, 1600000000.125, 1600000001.25);
  const source = entry(file); const original = fs.readFileSync(file);
  const result = await stageValidatedConversion(source, { ffmpeg });
  assert.equal(result.audioValidated, true); assert.equal(result.metadataValidated, true);
  assert.deepEqual(fs.readFileSync(file), original);
  const output = result.outputPath;
  const outputStat = fs.statSync(output);
  assert.ok(Math.abs(outputStat.mtimeMs - source.sourceStat.mtimeMs) <= 1);
  assert.ok(Math.abs(outputStat.atimeMs - source.sourceStat.atimeMs) <= 1);
  const originalChunks = readRiff(file).chunks.map(c => c.id);
  assert.deepEqual(readRiff(output).chunks.map(c => c.id), originalChunks);
  assert.deepEqual(payload(output, 'id3 '), payload(file, 'id3 '));
  assert.deepEqual(payload(output, 'LIST'), payload(file, 'LIST'));
  const broadcast = payload(output, 'bext');
  assert.equal(broadcast.readBigUInt64LE(338), 44101n);
  assert.deepEqual(broadcast.subarray(0, 338), payload(file, 'bext').subarray(0, 338));
  assert.match(broadcast.subarray(602).toString(), /A=PCM,F=44100,W=24,M=stereo/);
  assert.equal(payload(output, 'cue ').readUInt32LE(8), 1103);
  assert.equal(payload(output, 'cue ').readUInt32LE(24), 1103);
  const adtl = readRiff(output).chunks.filter(c => c.id === 'LIST')[1];
  // The source region ends at frame 2402 -> 2207; 2207 - cue 1103 = 1104.
  assert.equal(readChunk(output, adtl).readUInt32LE(4 + chunk('labl', Buffer.concat([Buffer.from([7, 0, 0, 0]), Buffer.from('Cue label\0')])).length + 8 + 4), 1104);
  const xml = payload(output, 'iXML').toString();
  assert.match(xml, /<FILE_SAMPLE_RATE>44100<\/FILE_SAMPLE_RATE>/);
  assert.match(xml, /<AUDIO_BIT_DEPTH>24<\/AUDIO_BIT_DEPTH>/);
  assert.match(xml, /<DIGITIZER_SAMPLE_RATE>96000<\/DIGITIZER_SAMPLE_RATE>/);
  assert.match(xml, /<TIMESTAMP_SAMPLE_RATE>44100<\/TIMESTAMP_SAMPLE_RATE>/);
  assert.match(xml, /<TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO>44101</);
  assert.equal(payload(output, 'fact').readUInt32LE(), probeWav(output).frames);
  assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
});

test('unknown chunks fail closed, retain originals, log their identity, and permit independent files', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const unknown = put(root, 'unknown.wav', wav({ channels: 1, chunks: [chunk('Xtra', Buffer.from('private offsets'))] }));
  const original = fs.readFileSync(unknown);
  put(root, 'good.wav', wav({ channels: 1 }));
  const result = await run({ root, ffmpeg });
  assert.equal(result.exitCode, 1); assert.equal(result.counts.failed, 1); assert.equal(result.counts.converted, 1);
  assert.equal(result.staged.length, 1); assert.equal(result.staged[0].metadataValidated, true);
  assert.deepEqual(fs.readFileSync(unknown), original);
  assert.match(fs.readFileSync(result.logPath, 'utf8'), /Xtra/);
});

test('unsupported or malformed metadata blocks eligibility, including private ID3 and channel-bound iXML', t => {
  const root = fixture(t);
  const invalid = [
    ['duplicate', [chunk('bext', bext()), chunk('bext', bext())], /duplicate.*bext/i],
    ['private-id3', [chunk('id3 ', id3([['PRIV', Buffer.from('private\0data')]]))], /PRIV/],
    ['malformed-art', [chunk('id3 ', id3([['APIC', Buffer.from('\0image/png')]]))], /APIC/],
    ['bad-cue', [chunk('cue ', Buffer.alloc(4, 255))], /cue/i],
    ['tracklist', [chunk('iXML', Buffer.from('<BWFXML><TRACK_LIST><TRACK_COUNT>6</TRACK_COUNT></TRACK_LIST></BWFXML>'))], /TRACK_LIST/],
    ['bad-xml', [chunk('iXML', Buffer.from('<BWFXML><PROJECT>broken</BWFXML>'))], /iXML/],
    ['entity', [chunk('iXML', Buffer.from('<!DOCTYPE BWFXML [<!ENTITY x SYSTEM "file:///secret">]><BWFXML/>'))], /iXML/],
    ['unknown-info', [chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('Xtra', Buffer.from('unknown\0'))]))], /Xtra/],
  ];
  const populated = bext(0n, 2); populated.writeInt16LE(-2300, 412);
  invalid.push(['loudness', [chunk('bext', populated)], /loudness/i]);
  for (const [name, chunks, error] of invalid) {
    const file = put(root, `${name}.wav`, wav({ bits: 32, rate: 48000, frames: 4800, chunks }));
    assert.throws(() => createMetadataPlan(entry(file), { frames: 4410, sampleRate: 44100, bitDepth: 24, channels: 2 }), error, name);
  }
});

test('timestamp-write failure prevents validated eligibility and preserves the original', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const file = put(root, 'source.wav', wav({ channels: 1 })); const original = fs.readFileSync(file);
  t.mock.method(fs, 'utimesSync', () => { throw new Error('Simulated timestamp permission error'); });
  await assert.rejects(stageValidatedConversion(entry(file), { ffmpeg }), /timestamp permission/);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
});

test('metadata verification detects removed, changed, and additional chunks', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const source = entry(put(root, 'tagged.wav', wav({ channels: 1, chunks: [chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('Title\0'))]))] })));
  const staged = await stageValidatedConversion(source, { ffmpeg });
  const plan = createMetadataPlan(source, staged.outputProperties);
  verifyMetadata(staged.outputPath, plan);
  const tag = readRiff(staged.outputPath).chunks.find(c => c.id === 'LIST');
  const bytes = fs.readFileSync(staged.outputPath); bytes[tag.dataOffset + 12] ^= 1; fs.writeFileSync(staged.outputPath, bytes);
  assert.throws(() => verifyMetadata(staged.outputPath, plan), /metadata.*LIST/i);
  const removed = put(root, 'removed.wav', wav({ bits: 24 }));
  assert.throws(() => verifyMetadata(removed, plan), /metadata.*inventory/i);
  const extra = put(root, 'extra.wav', wav({ bits: 24, chunks: [chunk('Xtra', Buffer.from('x'))] }));
  assert.throws(() => verifyMetadata(extra, plan), /metadata.*inventory/i);
});

test('timing overflow and unsupported cue offsets fail rather than wrap or guess', t => {
  const root = fixture(t);
  const overflow = entry(put(root, 'overflow.wav', wav({ rate: 22050, bits: 32, chunks: [chunk('bext', bext(0xffffffffffffffffn))] })));
  assert.throws(() => createMetadataPlan(overflow, { frames: 200, sampleRate: 44100, bitDepth: 24, channels: 2 }), /overflow/i);
  const unsupported = cue(1); unsupported.writeUInt32LE(4, 16);
  const file = put(root, 'offset.wav', wav({ bits: 32, chunks: [chunk('cue ', unsupported)] }));
  assert.throws(() => createMetadataPlan(entry(file), { frames: 100, sampleRate: 44100, bitDepth: 24, channels: 2 }), /offset/i);
});

test('BWF time references retain integer precision above Number safe range and undefined v2 loudness is supported', t => {
  const root = fixture(t);
  const seconds = 1099511627776n;
  for (const version of [0, 2]) {
    const file = put(root, `bwf-${version}.wav`, wav({ rate: 48000, bits: 32, frames: 4800, chunks: [chunk('bext', bext(48000n * seconds + 24000n, version))] }));
    const plan = createMetadataPlan(entry(file), { frames: 4410, sampleRate: 44100, bitDepth: 24, channels: 2 });
    assert.equal(plan.find(c => c.id === 'bext').data.readBigUInt64LE(338), 44100n * seconds + 22050n);
  }
});

test('iXML rejects references outside XML 1.0 Char and preserves valid references verbatim', t => {
  const root = fixture(t);
  const target = { frames: 100, sampleRate: 44100, bitDepth: 24, channels: 2 };
  const invalid = ['&#0;', '&#xD800;', '&#x110000;', '&#11;', '&#xFFFF;', '&#xDFFF;', '&#999999999999999999999999999999999999999;'];
  for (const [index, reference] of invalid.entries()) {
    const data = Buffer.from(`<BWFXML><PROJECT>${reference}</PROJECT></BWFXML>`);
    const file = put(root, `invalid-reference-${index}.wav`, wav({ channels: 1, chunks: [chunk('iXML', data)] }));
    assert.throws(() => createMetadataPlan(entry(file), target), /iXML.*character reference/i, reference);
  }
  const data = Buffer.from('<BWFXML><PROJECT>&#9;&#10;&#13;&#32;&#xD7FF;&#xE000;&#xFFFD;&#x10000;&#x10FFFF;&#00065;&#x00041;&amp;</PROJECT></BWFXML>');
  const file = put(root, 'valid-references.wav', wav({ channels: 1, chunks: [chunk('iXML', data)] }));
  const plan = createMetadataPlan(entry(file), target);
  assert.deepEqual(plan.find(c => c.id === 'iXML').data, data);
});

test('invalid iXML numeric references fail real staging and preserve the source', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const file = put(root, 'invalid-xml.wav', wav({ channels: 1, chunks: [chunk('iXML', Buffer.from('<BWFXML><PROJECT>&#0;</PROJECT></BWFXML>'))] }));
  const original = fs.readFileSync(file);
  await assert.rejects(stageValidatedConversion(entry(file), { ffmpeg }), /iXML.*character reference/i);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
});

test('iXML declaration and markup require exact XML casing, matching quotes and XML S whitespace', t => {
  const root = fixture(t);
  const target = { frames: 100, sampleRate: 44100, bitDepth: 24, channels: 2 };
  const invalid = [
    '<?xml version=\'1.0"?><BWFXML/>', '<?xml version="1.0\'?><BWFXML/>',
    '<?xml version="1.0" encoding=\'UTF-8"?><BWFXML/>',
    '<?xml version="1.0" encoding="UTF-8\'?><BWFXML/>',
    '<?XML version="1.0"?><BWFXML/>', '<?xml VERSION="1.0"?><BWFXML/>',
    '<?xml version="1.0" ENCODING="UTF-8"?><BWFXML/>',
    '<?xml version="1.1"?><BWFXML/>', ' <?xml version="1.0"?><BWFXML/>',
    '<?xml version="1.0"?><?xml version="1.0"?><BWFXML/>',
    '<BWFXML/><BWFXML/>', '<BWFXML><PROJECT>Title</PROJECT/>',
    ...['\u00a0', '\u0085', '\u2003', '\ufeff'].flatMap(space => [
      `<BWFXML${space}/>`, `${space === '\ufeff' ? ' ' : ''}${space}<BWFXML/>`, `<BWFXML/>${space}`,
      `<BWFXML>${space}</BWFXML>`, `<BWFXML><SPEED>${space}</SPEED></BWFXML>`,
      `<?xml${space}version="1.0"?><BWFXML/>`, `<?xml version="1.0"${space}?><BWFXML/>`,
      `<BWFXML><SPEED><FILE_SAMPLE_RATE>${space}44100${space}</FILE_SAMPLE_RATE></SPEED></BWFXML>`,
      `<BWFXML><SPEED><TIMECODE_RATE>${space}25/1${space}</TIMECODE_RATE></SPEED></BWFXML>`,
    ]),
  ];
  for (const [index, xml] of invalid.entries()) {
    const file = put(root, `bad-grammar-${index}.wav`, wav({ channels: 1, chunks: [chunk('iXML', Buffer.from(xml))] }));
    assert.throws(() => createMetadataPlan(entry(file), target), /iXML/i, JSON.stringify(xml));
  }
  const valid = [
    '<?xml version=\'1.0\' encoding="UTF-8"?><BWFXML/>',
    '<?xml version="1.0" encoding=\'UTF-8\'?><BWFXML/>',
    '<?xml\tversion \r=\n\'1.0\'\tencoding = "utf-8" \r\n?><BWFXML \t\r\n/>',
    '\ufeff<?xml version="1.0"?><BWFXML/>',
    ' \t\r\n<BWFXML \t\r\n> \t\r\n<PROJECT>música 音\u00a0\u2003</PROJECT \t>\n</BWFXML \r\n>\t\r\n ',
    '<BWFXML><SPEED><FILE_SAMPLE_RATE> \t\r\n44100 \t\r\n</FILE_SAMPLE_RATE><TIMECODE_RATE> \t\r\n25/1 \t\r\n</TIMECODE_RATE></SPEED></BWFXML>',
  ];
  for (const [index, xml] of valid.entries()) {
    const file = put(root, `good-grammar-${index}.wav`, wav({ channels: 1, chunks: [chunk('iXML', Buffer.from(xml))] }));
    const actual = createMetadataPlan(entry(file), target).find(c => c.id === 'iXML').data.toString();
    assert.equal(actual, index === valid.length - 1 ? xml.replace(' \t\r\n44100 \t\r\n', '44100') : xml);
  }
});

test('dry-run never rewrites metadata or timestamps and keeps audit output outside the library', async t => {
  const root = fixture(t);
  put(root, 'rich.wav', wav({ rate: 48000, bits: 32, frames: 4800, chunks: richChunks() }));
  put(root, 'unknown.wav', wav({ channels: 1, chunks: [chunk('Xtra', Buffer.from('private'))] }));
  const before = tree(root); const result = await run({ root, dryRun: true, ffmpeg: 'missing' });
  const after = tree(root); delete after[path.relative(root, result.logPath)];
  assert.deepEqual(after, before); assert.equal(result.counts.converted, 0); assert.equal(result.counts.wouldConvert, 2);
});
