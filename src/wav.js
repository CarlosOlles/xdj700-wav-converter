import fs from 'node:fs';

export const TARGET = Object.freeze({ encoding: 'integer PCM', bitDepth: 24, sampleRate: 44100, channels: 2 });

function readExact(fd, length, position) {
  const data = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, data, read, length - read, position + read);
    if (!count) throw new Error('Truncated WAV file');
    read += count;
  }
  return data;
}

// Chunk offsets permit later metadata preservation without loading audio into memory.
export function readRiff(file, { allowRecoverableSize = false } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const header = readExact(fd, 12, 0);
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('Expected a little-endian RIFF/WAVE file; RF64 and other containers are unsupported');
    }
    const storedRiffSize = header.readUInt32LE(4);
    const containerAnomaly = allowRecoverableSize && storedRiffSize === stat.size
      ? { kind: 'RIFF_SIZE_INCLUDES_HEADER', storedRiffSize, physicalFileSize: stat.size, correctedRiffSize: stat.size - 8 } : undefined;
    const end = containerAnomaly ? stat.size : storedRiffSize + 8;
    if (end !== stat.size || end < 12) throw new Error('RIFF size does not match file length');
    const chunks = [];
    for (let offset = 12; offset < end;) {
      if (end - offset < 8) throw new Error('Truncated RIFF chunk header');
      const chunk = readExact(fd, 8, offset);
      const size = chunk.readUInt32LE(4);
      const next = offset + 8 + size + (size % 2);
      if (next > end) throw new Error('RIFF chunk extends beyond file length');
      chunks.push({ id: chunk.toString('latin1', 0, 4), offset, dataOffset: offset + 8, size });
      offset = next;
    }
    return { chunks, size: stat.size, stat, ...(containerAnomaly ? { containerAnomaly } : {}) };
  } finally {
    fs.closeSync(fd);
  }
}

export function readChunk(file, chunk) {
  const fd = fs.openSync(file, 'r');
  try { return readExact(fd, chunk.size, chunk.dataOffset); }
  finally { fs.closeSync(fd); }
}

// RFC 1740 AppleDouble v2 contains metadata/resource forks, never audio data.
// Recognize the bounded two-entry profile observed in this library by contents,
// irrespective of filename. Invalid lookalikes must remain inspection errors.
export function classifyNonAudio(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 4) return null;
    if (readExact(fd, 4, 0).readUInt32BE(0) !== 0x00051607) return null;
    const invalid = reason => { throw new Error(`Invalid AppleDouble metadata sidecar: ${reason}`); };
    if (size < 50) invalid('truncated v2 header or entry table');
    const header = readExact(fd, 50, 0);
    if (header.readUInt32BE(4) !== 0x00020000 || header.readUInt16BE(24) !== 2) invalid('expected v2 Finder information and resource-fork entries');
    const entries = [26, 38].map(offset => ({ id: header.readUInt32BE(offset), offset: header.readUInt32BE(offset + 4), length: header.readUInt32BE(offset + 8) }));
    const finder = entries.find(entry => entry.id === 9);
    const resource = entries.find(entry => entry.id === 2);
    if (!finder || !resource) invalid('missing unique Finder information/resource fork, or unexpected data fork');
    if (finder.offset !== 50 || finder.length < 32 || resource.offset !== finder.offset + finder.length || resource.offset + resource.length !== size) invalid('entry bounds overlap, extend beyond EOF, or do not cover the observed metadata layout');
    return { kind: 'APPLEDOUBLE_V2', reason: 'AppleDouble v2 metadata sidecar has Finder information and a resource fork, with no audio data fork', entries };
  } finally { fs.closeSync(fd); }
}

export function probeWav(file, partial = {}) {
  const riff = readRiff(file, { allowRecoverableSize: true });
  if (riff.containerAnomaly) partial.containerAnomaly = riff.containerAnomaly;
  const formats = riff.chunks.filter(c => c.id === 'fmt ');
  const audio = riff.chunks.filter(c => c.id === 'data');
  if (audio.length === 1) partial.dataBytes = audio[0].size;
  if (formats.length !== 1 || audio.length !== 1) throw new Error('WAV requires exactly one fmt and one data chunk');
  const format = formats[0];
  if (format.size > 65536) throw new Error('Invalid WAV format chunk length');
  const fmt = readChunk(file, format);
  for (const [key, offset, width] of [['formatTag', 0, 2], ['channels', 2, 2], ['sampleRate', 4, 4], ['blockAlign', 12, 2], ['containerBits', 14, 2]]) {
    if (fmt.length >= offset + width) partial[key] = fmt.readUIntLE(offset, width);
  }
  partial.containerFormatTag = partial.formatTag;
  if (format.size < 16) throw new Error('Invalid WAV format chunk length');
  let formatTag = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2);
  const sampleRate = fmt.readUInt32LE(4);
  const byteRate = fmt.readUInt32LE(8);
  const blockAlign = fmt.readUInt16LE(12);
  const containerBits = fmt.readUInt16LE(14);
  let bitDepth = containerBits;
  let channelMask = null;
  Object.assign(partial, { formatTag, containerFormatTag: formatTag, channels, sampleRate, bitDepth, containerBits, channelMask, blockAlign });
  if (formatTag === 0xfffe) {
    if (fmt.length < 40 || fmt.readUInt16LE(16) < 22) throw new Error('Truncated extensible WAV format');
    bitDepth = fmt.readUInt16LE(18) || containerBits;
    channelMask = fmt.readUInt32LE(20);
    Object.assign(partial, { bitDepth, channelMask });
    const guidTail = fmt.subarray(26, 40).toString('hex');
    if (guidTail !== '000000001000800000aa00389b71') throw new Error('Unsupported extensible WAV subformat GUID');
    formatTag = fmt.readUInt16LE(24);
  }
  const encoding = formatTag === 1 ? 'integer PCM' : formatTag === 3 ? 'IEEE float' : `format ${formatTag}`;
  Object.assign(partial, { encoding, formatTag });
  if (!channels || !sampleRate || !blockAlign || !audio[0].size) throw new Error('Invalid or empty WAV audio');
  let frames = null;
  if (formatTag === 1 || formatTag === 3) {
    if (!containerBits || containerBits % 8 || bitDepth > containerBits || blockAlign !== channels * containerBits / 8) {
      throw new Error('Invalid PCM bit depth or block alignment');
    }
    if (byteRate !== sampleRate * blockAlign || audio[0].size % blockAlign) throw new Error('Invalid PCM byte rate or partial sample frame');
    frames = audio[0].size / blockAlign;
  } else {
    const fact = riff.chunks.find(c => c.id === 'fact');
    if (fact && fact.size >= 4 && fact.size <= 65536) frames = readChunk(file, fact).readUInt32LE(0);
  }
  if (riff.containerAnomaly && (formatTag !== 1 || !bitDepth)) throw new Error('Recoverable RIFF size defect requires complete, consistent integer PCM audio');
  return { encoding, formatTag, containerFormatTag: partial.containerFormatTag, channels, sampleRate, bitDepth, containerBits, channelMask, blockAlign,
    frames, duration: frames === null ? null : frames / sampleRate, dataBytes: audio[0].size, ...(riff.containerAnomaly ? { containerAnomaly: riff.containerAnomaly } : {}) };
}

export function compatibility(properties) {
  const reasons = [];
  if (properties.containerAnomaly) reasons.push('RIFF size includes the eight-byte header; requires verified staged container repair');
  // The XDJ-700 rejects extensible headers even when the audio itself is supported PCM.
  if (properties.containerFormatTag === 0xfffe) reasons.push('WAV header uses WAVE_FORMAT_EXTENSIBLE (0xFFFE); XDJ-700 requires the classic WAVE_FORMAT_PCM (0x0001) header');
  if (properties.encoding !== 'integer PCM') reasons.push(`Encoding is ${properties.encoding}, not uncompressed integer PCM`);
  if (![16, 24].includes(properties.bitDepth) || ![16, 24].includes(properties.containerBits)) reasons.push(`Bit depth is ${properties.bitDepth} in a ${properties.containerBits}-bit container; expected 16 or 24`);
  if (![44100, 48000].includes(properties.sampleRate)) reasons.push(`Sample rate is ${properties.sampleRate} Hz; expected 44100 or 48000`);
  if (properties.channels !== 2) reasons.push(`Channel count is ${properties.channels}; expected stereo`);
  return { compatible: reasons.length === 0, reasons };
}
