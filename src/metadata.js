import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { readRiff, readChunk } from './wav.js';
import { stageConversion, validateAudio } from './convert.js';
import { fingerprint, assertFingerprint, statIdentity } from './processed-list.js';
import { validateFlSampler, validateFlTriggers } from './fl-metadata.js';
import { cubaseEdits } from './cubase-metadata.js';
import { validateDjId3Frame, hasDjAnalysis, verifyDjAudioFidelity } from './dj-id3.js';

// Metadata is deliberately fail-closed: an opaque chunk may contain sample
// offsets, checksums, or channel references. Byte copying cannot certify it.
// Supported field semantics: EBU Tech 3285 (bext), Microsoft RIFF/WAVE
// (cue/adtl/fact/INFO), Gallery iXML SPEED, and ID3.org v2.3/v2.4 frames.
// https://tech.ebu.ch/docs/tech/tech3285.pdf
// https://www.gallery.co.uk/ixml/object_Details.html
// https://id3.org/id3v2.3.0
const MAX_METADATA_BYTES = 64 * 1024 * 1024;
const INFO_FIELDS = new Set('IARL IART ICMS ICMT ICOP ICRD ICRP IDIM IDPI IENG IGNR IKEY ILGT IMED INAM IPLT IPRD ISBJ ISFT ISHP ISRC ISRF ITCH'.split(' '));
const ID3_FIELDS = new Set('TIT1 TIT2 TIT3 TALB TPE1 TPE2 TPE3 TPE4 TCOM TEXT TCON TRCK TPOS TYER TDAT TIME TDRC TDOR TORY TCOP TPUB TOAL TOPE TOLY TLAN TMED TSRC TENC TSSE TOWN APIC COMM USLT WCOP WOAR WOAS WORS WPAY WPUB'.split(' '));
const XML_PATHS = new Set([
  'BWFXML', ...'IXML_VERSION PROJECT SCENE TAKE TAPE NOTE CIRCLED WILD_TRACK NO_GOOD FILE_UID UBITS'.split(' ').map(k => `BWFXML/${k}`),
  'BWFXML/SPEED', ...'FILE_SAMPLE_RATE AUDIO_BIT_DEPTH DIGITIZER_SAMPLE_RATE TIMESTAMP_SAMPLE_RATE TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_HI TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO TIMECODE_RATE TIMECODE_FLAG MASTER_SPEED CURRENT_SPEED'.split(' ').map(k => `BWFXML/SPEED/${k}`),
  'BWFXML/BEXT', ...'BWF_ORIGINATION_DATE BWF_ORIGINATION_TIME BWF_TIME_REFERENCE_HIGH BWF_TIME_REFERENCE_LOW BWF_UMID'.split(' ').map(k => `BWFXML/BEXT/${k}`),
  'BWFXML/STEINBERG', 'BWFXML/STEINBERG/ATTR_LIST', 'BWFXML/STEINBERG/ATTR_LIST/ATTR', ...'FLAGS NAME TYPE VALUE'.split(' ').map(k => `BWFXML/STEINBERG/ATTR_LIST/ATTR/${k}`),
  'BWFXML/TRACK_LIST', 'BWFXML/TRACK_LIST/TRACK_COUNT', 'BWFXML/TRACK_LIST/TRACK', ...'CHANNEL_INDEX FUNCTION INTERLEAVE_INDEX'.split(' ').map(k => `BWFXML/TRACK_LIST/TRACK/${k}`),
]);

function fail(message) { throw new Error(`Metadata preservation failed: ${message}`); }
function scaled(value, fromRate, toRate, maximum = 0xffffffffn) {
  const result = (BigInt(value) * BigInt(toRate) + BigInt(fromRate) / 2n) / BigInt(fromRate);
  if (result > maximum) fail('sample timing overflow');
  return result;
}
function subchunks(data, start = 4) {
  const entries = [];
  for (let offset = start; offset < data.length;) {
    if (offset + 8 > data.length) fail('truncated LIST subchunk');
    const size = data.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    if (end + (size % 2) > data.length) fail('LIST subchunk exceeds its container');
    entries.push({ id: data.toString('latin1', offset, offset + 4), start: offset + 8, end, size });
    offset = end + (size % 2);
  }
  return entries;
}

function transformBext(data, source, target) {
  if (data.length < 602) fail('bext is shorter than its fixed fields');
  const version = data.readUInt16LE(346);
  if (version > 2) fail(`unsupported bext version ${version}`);
  if (version === 2) {
    for (let offset = 412; offset < 422; offset += 2) {
      if (data.readUInt16LE(offset) !== 0x7fff) fail('bext contains loudness measurements requiring recalculation');
    }
  }
  const reservedStart = version === 0 ? 348 : version === 1 ? 412 : 422;
  if (data.subarray(reservedStart, 602).some(byte => byte !== 0)) fail('bext has nonzero reserved extension fields');
  const history = data.subarray(602);
  if (history.some(byte => byte > 127 || byte === 0)) fail('bext CodingHistory is not supported ASCII history');
  const output = Buffer.from(data);
  output.writeBigUInt64LE(scaled(data.readBigUInt64LE(338), source.sampleRate, target.sampleRate, 0xffffffffffffffffn), 338);
  // EBU Tech 3285 CodingHistory: retain the old history and append this operation.
  const separator = history.length && !history.toString('ascii').endsWith('\r\n') ? '\r\n' : '';
  return Buffer.concat([output, Buffer.from(`${separator}A=PCM,F=${target.sampleRate},W=${target.bitDepth},M=stereo,T=wav-converter\r\n`, 'ascii')]);
}

function transformCues(data, source, target, cues) {
  if (data.length < 4 || data.length !== 4 + data.readUInt32LE(0) * 24) fail('malformed cue chunk');
  const output = Buffer.from(data);
  for (let offset = 4; offset < data.length; offset += 24) {
    const id = data.readUInt32LE(offset);
    if (cues.has(id)) fail(`duplicate cue identifier ${id}`);
    if (data.toString('ascii', offset + 8, offset + 12) !== 'data' || data.readUInt32LE(offset + 12) || data.readUInt32LE(offset + 16)) {
      fail(`cue ${id} has unsupported data or block offsets`);
    }
    const sampleOffset = data.readUInt32LE(offset + 20);
    for (const field of [offset + 4, offset + 20]) {
      const value = data.readUInt32LE(field);
      if (value > source.frames) fail(`cue ${id} is outside source audio`);
      const result = Number(scaled(value, source.sampleRate, target.sampleRate));
      if (result > target.frames) fail(`cue ${id} is outside converted audio`);
      output.writeUInt32LE(result, field);
    }
    cues.set(id, { sourceOffset: sampleOffset, targetOffset: output.readUInt32LE(offset + 20) });
  }
  return output;
}

function transformList(data, source, target, cues) {
  if (data.length < 4) fail('truncated LIST type');
  const type = data.toString('ascii', 0, 4);
  const output = Buffer.from(data);
  for (const item of subchunks(data)) {
    if (type === 'INFO') {
      if (!INFO_FIELDS.has(item.id)) fail(`unsupported INFO field ${JSON.stringify(item.id)}`);
      if (!item.size || data[item.end - 1] !== 0) fail(`INFO ${item.id} must be terminated text`);
    } else if (type === 'adtl') {
      if (!['labl', 'note', 'ltxt'].includes(item.id)) fail(`unsupported adtl field ${JSON.stringify(item.id)}`);
      if (item.size < (item.id === 'ltxt' ? 20 : 5)) fail(`truncated adtl ${item.id}`);
      const id = data.readUInt32LE(item.start);
      const cue = cues.get(id);
      if (!cue) fail(`adtl ${item.id} references missing cue ${id}`);
      if (item.id === 'ltxt') {
        const length = data.readUInt32LE(item.start + 4);
        if (cue.sourceOffset + length > source.frames) fail(`cue ${id} region exceeds source audio`);
        // Scale the region's endpoint, not the length independently, to retain
        // its boundary despite fractional rounding of the starting cue.
        const end = Number(scaled(cue.sourceOffset + length, source.sampleRate, target.sampleRate));
        if (end > target.frames) fail(`cue ${id} region exceeds converted audio`);
        output.writeUInt32LE(end - cue.targetOffset, item.start + 4);
      } else if (data[item.end - 1] !== 0) fail(`adtl ${item.id} must be terminated text`);
    } else fail(`unsupported LIST type ${JSON.stringify(type)}`);
  }
  if (!['INFO', 'adtl'].includes(type)) fail(`unsupported LIST type ${JSON.stringify(type)}`);
  return output;
}

function synchsafe(data, offset) {
  if (offset + 4 > data.length || data.subarray(offset, offset + 4).some(byte => byte & 128)) fail('invalid ID3 synchsafe size');
  return data[offset] * 0x200000 + data[offset + 1] * 0x4000 + data[offset + 2] * 0x80 + data[offset + 3];
}
function validateId3(data, source, target) {
  if (data.length < 10 || data.toString('ascii', 0, 3) !== 'ID3' || ![3, 4].includes(data[3]) || data[4] !== 0 || data[5] !== 0) {
    fail('only ID3v2.3/2.4 without tag flags/extensions is supported');
  }
  const end = 10 + synchsafe(data, 6);
  if (end !== data.length) fail('ID3 size does not match its RIFF chunk');
  for (let offset = 10; offset < end;) {
    if (data[offset] === 0) {
      if (data.subarray(offset).some(byte => byte !== 0)) fail('nonzero ID3 padding');
      break;
    }
    if (offset + 10 > end) fail('truncated ID3 frame');
    const id = data.toString('ascii', offset, offset + 4);
    const size = data[3] === 4 ? synchsafe(data, offset + 4) : data.readUInt32BE(offset + 4);
    if (data.readUInt16BE(offset + 8)) fail(`unsupported flags in ID3 frame ${id}`);
    if (!size || offset + 10 + size > end) fail(`invalid ID3 frame ${id} length`);
    const body = data.subarray(offset + 10, offset + 10 + size);
    if (validateDjId3Frame(id, body, data[3], source, target)) { offset += 10 + size; continue; }
    if (!ID3_FIELDS.has(id)) fail(`unsupported ID3 frame ${JSON.stringify(id)}`);
    if (!id.startsWith('W')) {
      const encoding = body[0];
      if (encoding > (data[3] === 3 ? 1 : 3)) fail(`invalid text encoding in ID3 ${id}`);
      const terminator = start => {
        const width = encoding === 1 || encoding === 2 ? 2 : 1;
        for (let index = start; index + width <= body.length; index += width) {
          if (body[index] === 0 && (width === 1 || body[index + 1] === 0)) return index + width;
        }
        fail(`missing text terminator in ID3 ${id}`);
      };
      if (id === 'APIC') {
        const mimeEnd = body.indexOf(0, 1);
        if (mimeEnd < 2 || mimeEnd + 2 >= body.length || body[mimeEnd + 1] > 20) fail('malformed ID3 APIC artwork');
        const mime = body.toString('ascii', 1, mimeEnd);
        if (!/^image\/[A-Za-z0-9.+-]+$/.test(mime)) fail('unsupported ID3 APIC MIME type or linked artwork');
        if (terminator(mimeEnd + 2) >= body.length) fail('empty ID3 APIC artwork');
      } else if (id === 'COMM' || id === 'USLT') {
        if (body.length < 5 || !/^[A-Za-z]{3}$/.test(body.toString('ascii', 1, 4))) fail(`malformed ID3 ${id}`);
        terminator(4);
      } else if (body.length < 2) fail(`empty ID3 ${id}`);
    }
    // Supported frames carry descriptive text, URLs, unsynchronised lyrics,
    // comments, or artwork; no sample/byte offsets or audio measurements.
    offset += 10 + size;
  }
}

function transformIxml(data, source, target) {
  let xml;
  try { xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
  catch { fail('iXML must be valid UTF-8'); }
  const nullAt = xml.indexOf('\0');
  const suffix = nullAt < 0 ? '' : xml.slice(nullAt);
  if (suffix && /[^\0]/.test(suffix)) fail('iXML has embedded NUL bytes');
  if (nullAt >= 0) xml = xml.slice(0, nullAt);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(xml)) fail('iXML contains invalid XML characters');
  const stack = []; const nodes = new Map(); const replacements = [];
  let offset = xml.startsWith('\ufeff') ? 1 : 0;
  // XML names are case-sensitive; each attribute value must close with its
  // opening quote. Only the encoding-name value is case-insensitive. XML S is
  // exactly space, tab, CR or LF (JavaScript \s and trim() accept more).
  const declaration = xml.slice(offset).match(/^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])[Uu][Tt][Ff]-8\2)?[ \t\r\n]*\?>/);
  if (declaration) offset += declaration[0].length;
  while (offset < xml.length) {
    const next = xml.indexOf('<', offset);
    const textEnd = next < 0 ? xml.length : next;
    const text = xml.slice(offset, textEnd);
    if (!stack.length && /[^ \t\r\n]/.test(text)) fail('iXML text outside root');
    if (['BWFXML', 'SPEED', 'BEXT', 'STEINBERG', 'ATTR_LIST', 'ATTR', 'TRACK_LIST', 'TRACK'].includes(stack.at(-1)?.name) && /[^ \t\r\n]/.test(text)) fail('iXML container has unexpected text');
    if (text.includes(']]>') || /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)/.test(text)) fail('unsupported iXML entity');
    for (const reference of text.matchAll(/&#(x[\da-fA-F]+|\d+);/g)) {
      const numeric = reference[1];
      const codePoint = numeric.startsWith('x') ? Number.parseInt(numeric.slice(1), 16) : Number.parseInt(numeric, 10);
      // XML 1.0 Char production also applies to numeric references. Keep valid
      // spellings verbatim; reject controls, surrogates and out-of-range values.
      // https://www.w3.org/TR/xml/#charsets
      const valid = codePoint === 9 || codePoint === 10 || codePoint === 13
        || (codePoint >= 0x20 && codePoint <= 0xd7ff)
        || (codePoint >= 0xe000 && codePoint <= 0xfffd)
        || (codePoint >= 0x10000 && codePoint <= 0x10ffff);
      if (!valid) fail('iXML character reference is outside XML 1.0 Char');
    }
    if (next < 0) break;
    const token = xml.slice(next).match(/^<(\/?)([A-Z][A-Z0-9_]*)([ \t\r\n]*\/?)>/);
    if (!token) fail('unsupported or malformed iXML markup (attributes, DTDs and extensions are not supported)');
    const closing = Boolean(token[1]); const selfClosing = token[3].includes('/'); const name = token[2];
    if (closing) {
      const node = stack.pop();
      if (!node || node.name !== name || selfClosing) fail('mismatched iXML closing tag');
      node.end = next;
    } else {
      const key = [...stack.map(n => n.name), name].join('/');
      if (!XML_PATHS.has(key)) fail(`unsupported iXML element ${key}`);
      const parent = stack.at(-1);
      const repeated = ['BWFXML/STEINBERG/ATTR_LIST/ATTR', 'BWFXML/TRACK_LIST/TRACK'].includes(key);
      if ((!parent && nodes.has(key)) || (!repeated && parent?.children.some(node => node.name === name))) fail(`duplicate iXML element ${key}`);
      if (parent && !['BWFXML', 'SPEED', 'BEXT', 'STEINBERG', 'ATTR_LIST', 'ATTR', 'TRACK_LIST', 'TRACK'].includes(parent.name)) fail('iXML leaf contains nested markup');
      const node = { name, key, start: next + token[0].length, end: selfClosing ? next + token[0].length : undefined, selfClosing, children: [] };
      parent?.children.push(node);
      if (!nodes.has(key)) nodes.set(key, node);
      if (!selfClosing) stack.push(node);
    }
    offset = next + token[0].length;
  }
  if (stack.length || !nodes.has('BWFXML')) fail('incomplete iXML document');
  const cubase = nodes.has('BWFXML/STEINBERG');
  if (cubase) replacements.push(...cubaseEdits(nodes.get('BWFXML'), xml, source, target));
  else if (nodes.has('BWFXML/BEXT') || nodes.has('BWFXML/TRACK_LIST')) fail('unsupported iXML BEXT/TRACK_LIST without verified Cubase profile');
  const get = name => nodes.get(`BWFXML/SPEED/${name}`);
  const value = node => xml.slice(node.start, node.end).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  const number = name => {
    const node = get(name); if (!node) return undefined;
    if (!/^\d+$/.test(value(node))) fail(`iXML ${name} must be an unsigned integer`);
    return BigInt(value(node));
  };
  const replace = (name, replacement) => {
    const node = get(name);
    if (node) {
      if (node.selfClosing) fail(`iXML ${name} cannot be empty`);
      replacements.push({ start: node.start, end: node.end, text: String(replacement) });
    }
  };
  const fileRate = number('FILE_SAMPLE_RATE'); const bitDepth = number('AUDIO_BIT_DEPTH');
  if (fileRate !== undefined && fileRate !== BigInt(source.sampleRate)) fail('iXML FILE_SAMPLE_RATE disagrees with audio');
  if (bitDepth !== undefined && bitDepth !== BigInt(source.bitDepth)) fail('iXML AUDIO_BIT_DEPTH disagrees with audio');
  replace('FILE_SAMPLE_RATE', target.sampleRate); replace('AUDIO_BIT_DEPTH', target.bitDepth);
  const hi = number('TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_HI'); const lo = number('TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO');
  const stampRate = number('TIMESTAMP_SAMPLE_RATE');
  if ([hi, lo, stampRate].some(v => v !== undefined)) {
    if ([hi, lo, stampRate].some(v => v === undefined) || hi > 0xffffffffn || lo > 0xffffffffn || stampRate <= 0n || stampRate > 0xffffffffn) fail('incomplete or invalid iXML timestamp');
    const reference = scaled((hi << 32n) | lo, stampRate, target.sampleRate, 0xffffffffffffffffn);
    replace('TIMESTAMP_SAMPLE_RATE', target.sampleRate);
    replace('TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_HI', reference >> 32n);
    replace('TIMESTAMP_SAMPLES_SINCE_MIDNIGHT_LO', reference & 0xffffffffn);
  }
  const speed = name => {
    const node = get(name); if (!node) return undefined;
    const match = value(node).match(/^(\d+)(?:\/(\d+))?$/);
    if (!match || !BigInt(match[1]) || (match[2] && !BigInt(match[2]))) fail(`unsupported iXML ${name}`);
    return [BigInt(match[1]), BigInt(match[2] || 1)];
  };
  const master = speed('MASTER_SPEED'); const current = speed('CURRENT_SPEED'); speed('TIMECODE_RATE');
  if ((!cubase && Boolean(master) !== Boolean(current)) || (master && current && master[0] * current[1] !== current[0] * master[1])) fail('iXML pull-up/pull-down speeds are not supported');
  for (const edit of replacements.sort((a, b) => b.start - a.start)) xml = xml.slice(0, edit.start) + edit.text + xml.slice(edit.end);
  return Buffer.from(xml + suffix, 'utf8');
}

export function createMetadataPlan(entry, target) {
  const riff = readRiff(entry.file, { allowRecoverableSize: Boolean(entry.properties.containerAnomaly) });
  const metadata = riff.chunks.filter(c => !['fmt ', 'data'].includes(c.id));
  if (metadata.reduce((total, c) => total + c.size, 0) > MAX_METADATA_BYTES) fail('metadata exceeds the supported 64 MiB inspection limit');
  const counts = new Map();
  const buffers = new Map();
  for (const c of metadata) {
    counts.set(c.id, (counts.get(c.id) || 0) + 1);
    if (['bext', 'cue ', 'fact', 'iXML', 'id3 ', 'ID3 ', 'smpl', 'tlst', 'Fake'].includes(c.id) && counts.get(c.id) > 1) fail(`duplicate ${c.id} chunk`);
    buffers.set(c, readChunk(entry.file, c));
  }
  if (counts.has('id3 ') && counts.has('ID3 ')) fail('duplicate ID3 chunks');
  const cues = new Map();
  const cueChunk = metadata.find(c => c.id === 'cue ');
  if (cueChunk) buffers.set(cueChunk, transformCues(buffers.get(cueChunk), entry.properties, target, cues));
  const ixmlChunk = metadata.find(c => c.id === 'iXML');
  const isCubase = ixmlChunk && buffers.get(ixmlChunk).includes(Buffer.from('<STEINBERG>'));
  if (ixmlChunk) buffers.set(ixmlChunk, transformIxml(buffers.get(ixmlChunk), entry.properties, target));
  return riff.chunks.map(c => {
    if (['fmt ', 'data'].includes(c.id)) return { id: c.id };
    let data = buffers.get(c);
    switch (c.id) {
      case 'bext': data = transformBext(data, entry.properties, target); break;
      case 'LIST': data = transformList(data, entry.properties, target, cues); break;
      case 'iXML': break;
      case 'Fake':
        if (!isCubase || data.length !== 2 || data[0] || data[1]) fail('unsupported Fake chunk; only the verified Cubase two-zero-byte placeholder is supported');
        break;
      case 'id3 ': case 'ID3 ': validateId3(data, entry.properties, target); break;
      case 'smpl': validateFlSampler(data, entry.properties, target); break;
      case 'tlst': validateFlTriggers(data, entry.properties, target, cues); break;
      case 'fact':
        if (data.length !== 4) fail('unsupported fact extension');
        data = Buffer.alloc(4); data.writeUInt32LE(target.frames); break;
      case 'cue ': case 'JUNK': case 'PAD ': break;
      default: fail(`unsupported RIFF chunk ${JSON.stringify(c.id)}; its semantics cannot be verified`);
    }
    let padding = 0;
    if (c.size % 2) {
      const fd = fs.openSync(entry.file, 'r');
      try { const byte = Buffer.alloc(1); if (fs.readSync(fd, byte, 0, 1, c.dataOffset + c.size) !== 1) fail('truncated metadata padding'); padding = byte[0]; }
      finally { fs.closeSync(fd); }
    }
    return { id: c.id, data, padding };
  });
}

export function verifyMetadata(file, plan) {
  const actual = readRiff(file).chunks;
  if (actual.length !== plan.length || actual.some((c, index) => c.id !== plan[index].id)) fail('metadata chunk inventory differs from the source plan');
  for (let index = 0; index < actual.length; index++) {
    const expected = plan[index];
    if (expected.data && !readChunk(file, actual[index]).equals(expected.data)) fail(`metadata ${expected.id} differs from its verified preservation rule`);
    if (expected.data?.length % 2) {
      const fd = fs.openSync(file, 'r');
      try {
        const byte = Buffer.alloc(1);
        if (fs.readSync(fd, byte, 0, 1, actual[index].dataOffset + actual[index].size) !== 1 || byte[0] !== expected.padding) fail(`metadata ${expected.id} padding differs`);
      } finally { fs.closeSync(fd); }
    }
  }
}

function writeAll(fd, data) {
  let offset = 0;
  while (offset < data.length) {
    const count = fs.writeSync(fd, data, offset, data.length - offset);
    if (!count) throw new Error('Metadata write made no progress');
    offset += count;
  }
}
function rebuild(outputPath, tempPath, plan, onCreated) {
  const chunks = readRiff(outputPath).chunks;
  const source = fs.openSync(outputPath, 'r');
  let destination;
  try {
    destination = fs.openSync(tempPath, 'wx');
    onCreated();
    const size = 4 + plan.reduce((total, item) => total + (item.data ? 8 + item.data.length + item.data.length % 2 : (() => { const c = chunks.find(c => c.id === item.id); return 8 + c.size + c.size % 2; })()), 0);
    if (size > 0xffffffff) fail('metadata would exceed RIFF size limit');
    const header = Buffer.alloc(12); header.write('RIFF'); header.writeUInt32LE(size, 4); header.write('WAVE', 8); writeAll(destination, header);
    const buffer = Buffer.alloc(1024 * 1024);
    for (const item of plan) {
      if (item.data) {
        const header = Buffer.alloc(8); header.write(item.id, 0, 4, 'latin1'); header.writeUInt32LE(item.data.length, 4);
        writeAll(destination, header); writeAll(destination, item.data);
        if (item.data.length % 2) writeAll(destination, Buffer.from([item.padding]));
      } else {
        const c = chunks.find(c => c.id === item.id);
        let offset = c.offset; let remaining = 8 + c.size + c.size % 2;
        while (remaining) {
          const count = fs.readSync(source, buffer, 0, Math.min(buffer.length, remaining), offset);
          if (!count) throw new Error('Staged audio changed or was truncated during metadata reconstruction');
          writeAll(destination, buffer.subarray(0, count)); offset += count; remaining -= count;
        }
      }
    }
    fs.fsyncSync(destination);
  } finally { fs.closeSync(source); if (destination !== undefined) fs.closeSync(destination); }
}

// Node exposes writable access/modification times; creation time, ACLs and xattrs
// are intentionally outside this guarantee. Tolerate filesystem rounding <=1ms.
export function restoreTimestamps(file, sourceStat) {
  fs.utimesSync(file, sourceStat.atimeMs / 1000, sourceStat.mtimeMs / 1000);
  const stat = fs.statSync(file);
  if (Math.abs(stat.atimeMs - sourceStat.atimeMs) > 1 || Math.abs(stat.mtimeMs - sourceStat.mtimeMs) > 1) fail('filesystem cannot retain access/modification timestamps within 1ms');
}

export async function stageValidatedConversion(entry, options = {}) {
  const sourceStat = entry.sourceStat || fs.statSync(entry.file);
  const staged = await stageConversion({ ...entry, sourceStat }, options);
  const tempPath = `${staged.outputPath}.metadata-${randomUUID()}.tmp`;
  let ownsTemp = false;
  try {
    const plan = createMetadataPlan(entry, staged.outputProperties);
    const before = fs.statSync(staged.outputPath);
    rebuild(staged.outputPath, tempPath, plan, () => { ownsTemp = true; });
    // Bind eligibility to the exact bytes the following verifications examine.
    // A new baseline captured only after verification could accept intervening edits.
    const validationFingerprint = fingerprint(tempPath);
    verifyMetadata(tempPath, plan);
    const outputProperties = await validateAudio(tempPath, entry.properties, options);
    if (hasDjAnalysis(plan)) {
      const sourceFingerprint = fingerprint(entry.file);
      const evidence = verifyDjAudioFidelity(entry.file, tempPath, entry.properties, outputProperties);
      assertFingerprint(entry.file, sourceFingerprint, undefined, 'Serato source under validation');
      options.logger?.write('DJ ANALYSIS VERIFIED', { path: entry.relativePath, ...evidence });
    }
    assertFingerprint(tempPath, validationFingerprint, undefined, 'Output under validation');
    if (options.signal?.aborted) throw new Error('Conversion interrupted');
    const current = fs.statSync(staged.outputPath);
    if (current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs) fail('staged audio changed during metadata reconstruction');
    restoreTimestamps(tempPath, sourceStat);
    fs.renameSync(tempPath, staged.outputPath);
    ownsTemp = false;
    const finalIdentity = statIdentity(fs.lstatSync(staged.outputPath, { bigint: true }));
    if (['dev', 'ino', 'size'].some(key => finalIdentity[key] !== validationFingerprint[key])) fail('validated file identity changed while staging');
    // Timestamp restoration/rename legitimately change mtime/ctime. Refresh only
    // that identity information; retain the digest checked across both validations.
    // This is prepared before notifying callers, so notification-time edits cannot
    // silently become the accepted content baseline in the replacement phase.
    const validatedFingerprint = { ...finalIdentity, sha256: validationFingerprint.sha256 };
    options.logger?.write('METADATA VALIDATED', { path: entry.relativePath, convertedPath: staged.outputPath, chunks: plan.map(c => c.id), timestamps: 'access and modification', replacementEligible: true });
    return { ...staged, outputProperties, validatedFingerprint, audioValidated: true, metadataValidated: true };
  } catch (error) {
    error.phase ||= 'metadata';
    throw error;
  } finally {
    if (ownsTemp) {
      try { fs.unlinkSync(tempPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}
