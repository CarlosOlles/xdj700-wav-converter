import fs from 'node:fs';
import { readRiff } from './wav.js';

// ID3 envelopes: https://id3.org/id3v2.3.0
// Serato payloads: original format investigation, not an official vendor schema:
// https://github.com/Holzhaus/serato-tags/tree/main/docs
// Preserve time coordinates, user settings and coarse source-derived analysis
// only for a numerically verified float32 -> PCM24 representation change.
// This does not claim to run Serato's proprietary analysis on the new samples.
const OBJECTS = new Set(['Serato Overview', 'Serato Analysis', 'Serato Autotags', 'Serato Markers_', 'Serato Markers2', 'Serato BeatGrid']);
const OUTPUT_LSB = 2 ** -23;
const GAIN_TOLERANCE_DB = 0.0005;
function fail(message) { throw new Error(`Metadata preservation failed: ${message}`); }
function requireTimeline(source, target) {
  if (source?.encoding !== 'IEEE float' || source.bitDepth !== 32 || source.containerBits !== 32 ||
      target?.encoding !== 'integer PCM' || target.bitDepth !== 24 || target.containerBits !== 24 ||
      source.channels !== 2 || target.channels !== 2 || source.sampleRate !== target.sampleRate ||
      !Number.isSafeInteger(source.frames) || source.frames <= 0 || source.frames !== target.frames) {
    fail('Serato metadata requires float32 to PCM24 with unchanged sample rate, stereo channels and frame count');
  }
}
function text(body, name) {
  // The demonstrated producer profile uses Latin-1 (encoding 0), with optional
  // trailing NUL. Do not confuse UTF-16 terminators or binary content with text.
  if (body.length < 2 || body[0] !== 0) fail(`unsupported encoding or empty ID3 ${name}`);
  const result = body.subarray(1).toString('latin1').replace(/\0$/, '');
  if (/[\x00-\x1f\x7f-\xff]/.test(result)) fail(`malformed ID3 ${name}`);
  return result;
}
function geob(body) {
  const prefix = Buffer.from('\0application/octet-stream\0\0', 'latin1');
  if (body.length <= prefix.length || !body.subarray(0, prefix.length).equals(prefix)) fail('unsupported Serato GEOB envelope');
  const end = body.indexOf(0, prefix.length);
  if (end < 0) fail('unterminated Serato GEOB descriptor');
  const name = body.toString('latin1', prefix.length, end);
  if (!OBJECTS.has(name)) fail(`unsupported GEOB descriptor ${JSON.stringify(name)}`);
  return { name, data: body.subarray(end + 1) };
}
function position(value, source, scale = 1000) {
  // Millisecond coordinates are rounded by the producer. Allow half a stored
  // millisecond beyond the exact last frame, never a whole extra frame region.
  if (!Number.isFinite(value) || value < 0 || value > source.frames / source.sampleRate * scale + (scale === 1000 ? 0.5 : 0)) fail('Serato marker position is outside source audio');
}
function serato32(data) {
  if (data.length !== 4 || data[0] > 7 || data.some(b => b > 127)) fail('invalid Serato 7-bit integer');
  return data[0] * 0x200000 + data[1] * 0x4000 + data[2] * 0x80 + data[3];
}
function validateMarkers(data, source) {
  if (data.length !== 318 || data.readUInt16BE(0) !== 0x0205 || data.readUInt32BE(2) !== 14) fail('unsupported Serato Markers_ header');
  for (let i = 0; i < 14; i++) {
    const o = 6 + i * 22, type = data[o + 20];
    if (!(i < 5 ? [0, 1].includes(type) : type === 3) || data[o + 21] > 1 ||
        !data.subarray(o + 10, o + 16).equals(Buffer.from([0,127,127,127,127,127]))) fail('unsupported Serato Markers_ entry');
    const values = [];
    for (const start of [o, o + 5]) {
      const set = data[start];
      if (set === 127 && data.subarray(start + 1, start + 5).every(b => b === 127)) values.push(null);
      else if (set === 0) { const value = serato32(data.subarray(start + 1, start + 5)); position(value, source); values.push(value); }
      else fail('invalid Serato Markers_ position flag');
    }
    if ((type === 0 && values.some(v => v !== null)) || (i < 5 && values[1] !== null) ||
        (type === 3 && (values[0] === null) !== (values[1] === null)) ||
        (values[1] !== null && values[1] <= values[0])) fail('invalid Serato cue/loop relationship');
    serato32(data.subarray(o + 16, o + 20));
  }
  serato32(data.subarray(314));
}
function utf8Name(data, start) {
  if (data.length <= start || data.at(-1) !== 0 || data.subarray(start, -1).includes(0)) fail('invalid Serato marker name');
  try { new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(start, -1)); }
  catch { fail('invalid UTF-8 Serato marker name'); }
}
function validateMarkers2(data, source) {
  if (data.length < 470 || data.readUInt16BE(0) !== 0x0101) fail('unsupported Serato Markers2 header');
  const nul = data.indexOf(0, 2);
  if (nul < 0 || data.subarray(nul).some(b => b !== 0)) fail('invalid Serato Markers2 padding');
  const encoded = data.toString('latin1', 2, nul).replace(/\n/g, '');
  if (!encoded || !/^[A-Za-z0-9+/]+$/.test(encoded)) fail('invalid Serato Markers2 base64');
  // Serato replaces base64 padding with 'A'. The decoded tail may therefore
  // contain up to two extra zeros, all checked below rather than ignored.
  const decoded = Buffer.from(encoded + (encoded.length % 4 === 1 ? 'A' : ''), 'base64');
  if (decoded.length < 3 || decoded.readUInt16BE(0) !== 0x0101) fail('invalid Serato Markers2 payload version');
  const seen = new Set();
  let offset = 2;
  while (offset < decoded.length && decoded[offset]) {
    const end = decoded.indexOf(0, offset);
    if (end < 0 || end + 5 > decoded.length) fail('truncated Serato Markers2 entry');
    const name = decoded.toString('latin1', offset, end), size = decoded.readUInt32BE(end + 1);
    offset = end + 5;
    if (!size || size > decoded.length - offset) fail('invalid Serato Markers2 entry length');
    const body = decoded.subarray(offset, offset + size); offset += size;
    let identity = name;
    if (name === 'COLOR') {
      if (size !== 4 || body[0] !== 0) fail('unsupported Serato track color');
    } else if (name === 'BPMLOCK') {
      if (size !== 1 || body[0] > 1) fail('invalid Serato beatgrid lock');
    } else if (name === 'CUE') {
      if (size < 13 || size > 45 || body[0] || body[1] > 7 || body[6] || body[10] || body[11]) fail('unsupported Serato cue');
      position(body.readUInt32BE(2), source); utf8Name(body, 12); identity += body[1];
    } else if (name === 'LOOP') {
      if (size < 21 || body[0] || body[1] > 8 || !body.subarray(10, 14).equals(Buffer.alloc(4, 255)) || body[14] || body[18] || body[19] > 1) fail('unsupported Serato loop');
      const start = body.readUInt32BE(2), end = body.readUInt32BE(6);
      position(start, source); position(end, source);
      if (end <= start) fail('invalid Serato loop endpoints');
      utf8Name(body, 20); identity += body[1];
    } else fail(`unsupported Serato Markers2 entry ${JSON.stringify(name)}`);
    if (seen.has(identity)) fail(`duplicate Serato marker ${identity}`);
    seen.add(identity);
  }
  if (offset >= decoded.length || decoded.subarray(offset).some(b => b !== 0) || decoded.length - offset > 3) fail('invalid Serato Markers2 terminator');
}
function validateGrid(data, source) {
  if (data.length < 7 || data.readUInt16BE(0) !== 0x0100) fail('unsupported Serato BeatGrid header');
  const count = data.readUInt32BE(2);
  if (!count || data.length !== 7 + count * 8) fail('invalid Serato BeatGrid marker count');
  let previous = -1;
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 8, seconds = data.readFloatBE(o);
    position(seconds, source, 1);
    if (seconds <= previous) fail('unordered Serato beatgrid markers');
    previous = seconds;
    if (i === count - 1) { const bpm = data.readFloatBE(o + 4); if (!(bpm > 0 && bpm < 1000)) fail('invalid Serato beatgrid BPM'); }
    else if (!data.readUInt32BE(o + 4)) fail('invalid Serato beatgrid beat count');
  }
}

export function validateDjId3Frame(id, body, version, source, target) {
  if (!['TKEY', 'TBPM', 'TXXX', 'RVAD', 'GEOB'].includes(id)) return false;
  if (![3, 4].includes(version)) fail('unsupported DJ ID3 version');
  if (id === 'TKEY') {
    if (!/^(?:[A-G](?:b|#)?m?|o)$/.test(text(body, id))) fail('invalid musical key in ID3 TKEY');
  } else if (id === 'TBPM') {
    const value = text(body, id);
    if (!/^\d{1,3}$/.test(value) || Number(value) <= 0) fail('invalid BPM in ID3 TBPM');
  } else if (id === 'TXXX') {
    if (body[0] !== 0 || !/^SERATO_PLAYCOUNT\0(?:0|[1-9]\d*)\0?$/.test(body.subarray(1).toString('latin1'))) fail('unsupported ID3 TXXX descriptor or play count');
    const value = Number(body.subarray(1).toString('latin1').split('\0')[1]);
    if (!Number.isSafeInteger(value)) fail('Serato play count overflow');
  } else if (id === 'RVAD') {
    if (version !== 3 || !body.equals(Buffer.from('00100000000000000000', 'hex'))) fail('only the observed zero-adjustment, zero-peak ID3 RVAD is supported');
  } else {
    requireTimeline(source, target);
    const { name, data } = geob(body);
    if (name === 'Serato Overview') {
      if (data.length !== 3842 || data.readUInt16BE(0) !== 0x0105) fail('unsupported Serato Overview version or 240 by 16 bucket extent');
    } else if (name === 'Serato Analysis') {
      if (!data.equals(Buffer.from([2, 1]))) fail('unsupported Serato analysis version');
    } else if (name === 'Serato Autotags') {
      const value = data.subarray(2).toString('latin1');
      const match = value.match(/^(\d{1,3}\.\d{2})\0(-?\d{1,3}\.\d{3})\0(-?\d{1,3}\.\d{3})\0$/);
      if (data.length < 2 || data.readUInt16BE(0) !== 0x0101 || !match || Number(match[1]) <= 0 || Math.abs(Number(match[2])) > 120 || Math.abs(Number(match[3])) > 120) fail('unsupported Serato Autotags values');
    } else if (name === 'Serato Markers_') validateMarkers(data, source);
    else if (name === 'Serato Markers2') validateMarkers2(data, source);
    else validateGrid(data, source);
  }
  return true;
}

export function hasDjAnalysis(plan) {
  for (const item of plan) {
    if (!['id3 ', 'ID3 '].includes(item.id) || !item.data) continue;
    const data = item.data;
    for (let o = 10; o + 10 <= data.length && data[o];) {
      const id = data.toString('ascii', o, o + 4);
      const size = data[3] === 3 ? data.readUInt32BE(o + 4) : data[o + 4] * 0x200000 + data[o + 5] * 0x4000 + data[o + 6] * 0x80 + data[o + 7];
      if (o + 10 + size > data.length) fail('truncated DJ analysis frame');
      if (id === 'GEOB') { const { name } = geob(data.subarray(o + 10, o + 10 + size)); if (['Serato Overview', 'Serato Autotags'].includes(name)) return true; }
      o += 10 + size;
    }
  }
  return false;
}

function readExact(fd, data, size, position) {
  let offset = 0;
  while (offset < size) {
    const count = fs.readSync(fd, data, offset, size - offset, position + offset);
    if (!count) fail('truncated audio during Serato fidelity verification');
    offset += count;
  }
}
export function verifyDjAudioFidelity(sourceFile, outputFile, source, target) {
  requireTimeline(source, target);
  const a = readRiff(sourceFile).chunks.find(c => c.id === 'data'), b = readRiff(outputFile).chunks.find(c => c.id === 'data');
  const samples = source.frames * 2;
  if (!a || !b || a.size !== samples * 4 || b.size !== samples * 3) fail('Serato fidelity audio extent differs from the verified timeline');
  const input = fs.openSync(sourceFile, 'r');
  let output;
  try {
    output = fs.openSync(outputFile, 'r');
    const left = Buffer.alloc(65536 * 4), right = Buffer.alloc(65536 * 3);
    let sourceEnergy = 0, outputEnergy = 0, sourcePeak = 0, outputPeak = 0, maximumError = 0;
    for (let offset = 0; offset < samples;) {
      const count = Math.min(65536, samples - offset);
      readExact(input, left, count * 4, a.dataOffset + offset * 4);
      readExact(output, right, count * 3, b.dataOffset + offset * 3);
      for (let i = 0; i < count; i++) {
        const x = left.readFloatLE(i * 4), y = right.readIntLE(i * 3, 3) * OUTPUT_LSB;
        if (!Number.isFinite(x) || x < -1 || x > 1) fail('Serato source contains nonfinite or clipping samples');
        const error = Math.abs(x - y);
        if (error > 2 * OUTPUT_LSB) fail('Serato cached analysis cannot survive processing beyond two PCM24 quantization LSBs');
        maximumError = Math.max(maximumError, error);
        sourceEnergy += x * x; outputEnergy += y * y;
        sourcePeak = Math.max(sourcePeak, Math.abs(x)); outputPeak = Math.max(outputPeak, Math.abs(y));
      }
      offset += count;
    }
    // Existing source analysis cannot certify a silent or extremely quiet
    // signal's gain after added dither. Fail closed instead of dividing by zero
    // or treating an arbitrary noise floor as equivalent measured loudness.
    if (sourcePeak <= 2 * OUTPUT_LSB || outputPeak <= 2 * OUTPUT_LSB || sourceEnergy <= 0 || outputEnergy <= 0) fail('Serato cached gain cannot be verified for silent audio');
    const rmsChangeDb = Math.abs(10 * Math.log10(outputEnergy / sourceEnergy));
    const peakChangeDb = Math.abs(20 * Math.log10(outputPeak / sourcePeak));
    if (rmsChangeDb >= GAIN_TOLERANCE_DB || peakChangeDb >= GAIN_TOLERANCE_DB) fail('Serato cached gain changed by at least half its 0.001 dB precision');
    return { samples, maximumError, rmsChangeDb, peakChangeDb, analysis: 'source-derived cache; no Serato reanalysis' };
  } finally { fs.closeSync(input); if (output !== undefined) fs.closeSync(output); }
}
