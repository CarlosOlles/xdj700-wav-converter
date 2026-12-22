import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readRiff, readChunk } from './wav.js';
import { renderHtmlReport } from './html-report.js';

export const PROJECT_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));
export const REPORT_COLUMNS = [
  'run_id', 'mode', 'started_at', 'ended_at', 'root', 'run_status', 'inspection_complete',
  'snapshot_revision', 'snapshot_at', 'audit_complete', 'audit_error',
  'original_filename', 'relative_path', 'absolute_path', 'file_size', 'accessed_at', 'modified_at', 'changed_at', 'created_at',
  'encoding', 'format_tag', 'container_format_tag', 'valid_bit_depth', 'container_bits', 'sample_rate', 'channels', 'channel_mask',
  'block_alignment', 'audio_data_size', 'frame_count', 'duration_seconds', 'container_anomaly', 'compatibility', 'incompatibility_reasons',
  'descriptive_tags', 'chunk_inventory', 'artwork', 'unavailable_fields',
  'conversion_attempted', 'converted_correctly', 'failed', 'outcome', 'failure_phase', 'failure_reason',
  'staged_path', 'output_path', 'audio_validation', 'metadata_validation', 'replacement',
];

// Every field is quoted; JSON values distinguish null/unknown from false, 0 and [].
export function csvCell(value) {
  const text = value === undefined || value === null ? 'null' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}
export function serializeReport(rows, context) {
  return `${REPORT_COLUMNS.map(csvCell).join(',')}\r\n${rows.map(row => REPORT_COLUMNS.map(key => csvCell({ ...context, ...row }[key])).join(',')).join('\r\n')}${rows.length ? '\r\n' : ''}`;
}
function writeAll(fd, text) {
  const data = Buffer.from(text, 'utf8');
  for (let offset = 0; offset < data.length;) {
    const count = fs.writeSync(fd, data, offset, data.length - offset);
    if (!count) throw new Error('Report write made no progress');
    offset += count;
  }
  fs.fsyncSync(fd);
}
export class CompatibilityReport {
  constructor(file, htmlFile = path.join(path.dirname(file), 'report.html')) {
    this.path = file;
    this.htmlPath = htmlFile;
    this.revision = 0;
    if (fs.existsSync(htmlFile)) throw new Error(`HTML report already exists: ${htmlFile}`);
    const fd = fs.openSync(file, 'wx');
    try { writeAll(fd, serializeReport([], {})); } finally { fs.closeSync(fd); }
  }
  write(rows, context) {
    Object.assign(context, { snapshot_revision: ++this.revision, snapshot_at: new Date().toISOString() });
    // Serialize both views before writing either. Each file is atomic, but the pair
    // is not: a failed second write leaves explicitly distinguishable revisions.
    const csv = serializeReport(rows, context);
    const html = renderHtmlReport(rows, context);
    this.writeSnapshot(this.path, csv);
    this.writeSnapshot(this.htmlPath, html);
  }
  writeSnapshot(file, text) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    let fd;
    let ownsTemporary = false;
    try {
      fd = fs.openSync(temporary, 'wx');
      ownsTemporary = true;
      writeAll(fd, text);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(temporary, file);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (ownsTemporary) {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }
}

const MAX_METADATA = 64 * 1024 * 1024;
function decodeText(data, encoding = 3) {
  if (encoding === 0) return data.toString('latin1').replace(/\0+$/, '');
  if (encoding === 1) {
    if (data.length < 2 || !((data[0] === 255 && data[1] === 254) || (data[0] === 254 && data[1] === 255))) throw new Error('UTF-16 text has no byte-order mark');
    return new TextDecoder(data[0] === 255 ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(data.subarray(2)).replace(/\0+$/, '');
  }
  if (![2, 3].includes(encoding)) throw new Error('Unsupported text encoding');
  return new TextDecoder(encoding === 2 ? 'utf-16be' : 'utf-8', { fatal: true }).decode(data).replace(/\0+$/, '');
}
function terminated(data, offset, encoding) {
  const width = encoding === 1 || encoding === 2 ? 2 : 1;
  for (let end = offset; end + width <= data.length; end += width) {
    if (!data[end] && (width === 1 || !data[end + 1])) return { text: decodeText(data.subarray(offset, end), encoding), next: end + width };
  }
  throw new Error('Missing text terminator');
}
function syncsafe(data, offset) {
  if (offset + 4 > data.length || data.subarray(offset, offset + 4).some(byte => byte & 128)) throw new Error('Invalid ID3 size');
  return data[offset] * 0x200000 + data[offset + 1] * 0x4000 + data[offset + 2] * 128 + data[offset + 3];
}
function id3Details(data, tags, artwork, unavailable) {
  if (data.length < 10 || data.toString('ascii', 0, 3) !== 'ID3' || ![3, 4].includes(data[3]) || data[5]) throw new Error('Only unflagged ID3v2.3/v2.4 descriptions are decoded');
  const end = 10 + syncsafe(data, 6);
  if (end > data.length) throw new Error('Truncated ID3 tag');
  for (let offset = 10; offset < end && data[offset];) {
    if (offset + 10 > end) throw new Error('Truncated ID3 frame header');
    const id = data.toString('ascii', offset, offset + 4);
    const size = data[3] === 4 ? syncsafe(data, offset + 4) : data.readUInt32BE(offset + 4);
    if (!size || offset + 10 + size > end) throw new Error('Truncated ID3 frame');
    const body = data.subarray(offset + 10, offset + 10 + size);
    try {
      if (data.readUInt16BE(offset + 8)) throw new Error('Frame flags are unsupported');
      if (id === 'APIC') {
        const mime = terminated(body, 1, 0);
        if (mime.next >= body.length) throw new Error('Missing picture type');
        const description = terminated(body, mime.next + 1, body[0]);
        artwork.push({ source: 'ID3/APIC', mime_type: mime.text, picture_type: body[mime.next], description: description.text, data_bytes: body.length - description.next });
      } else if (/^T[A-Z0-9]{3}$/.test(id)) tags.push({ source: `ID3/${id}`, value: decodeText(body.subarray(1), body[0]) });
      else if (/^W[A-Z0-9]{3}$/.test(id) && id !== 'WXXX') tags.push({ source: `ID3/${id}`, value: decodeText(body, 0) });
      else if (['COMM', 'USLT'].includes(id)) {
        if (body.length < 4) throw new Error('Missing language');
        const description = terminated(body, 4, body[0]);
        // UTF-16 content in these frames may repeat its BOM as required by ID3.
        tags.push({ source: `ID3/${id}`, language: body.toString('ascii', 1, 4), description: description.text, value: decodeText(body.subarray(description.next), body[0]) });
      } else unavailable.push(`ID3/${id}: frame contents are not decoded`);
    } catch (error) { unavailable.push(`ID3/${id}: ${error.message}`); }
    offset += 10 + size;
  }
}

// Reporting is read-only and descriptive, not a metadata-preservation verdict.
// Unsupported/binary chunks are inventoried without embedding their payloads.
export function metadataDetails(file, options) {
  const result = { descriptive_tags: [], chunk_inventory: null, artwork: [], unavailable_fields: [] };
  let riff;
  try { riff = readRiff(file, options); }
  catch (error) {
    result.descriptive_tags = null; result.artwork = null;
    result.unavailable_fields.push(`metadata: ${error.message}`);
    return result;
  }
  result.chunk_inventory = riff.chunks.map(({ id, offset, size }) => ({ id, offset, size }));
  let remaining = MAX_METADATA;
  for (const chunk of riff.chunks) {
    if (['fmt ', 'data', 'JUNK', 'PAD '].includes(chunk.id)) continue;
    if (!['LIST', 'bext', 'iXML', 'id3 ', 'ID3 '].includes(chunk.id)) {
      result.unavailable_fields.push(`${chunk.id}: payload not decoded; inventory only`); continue;
    }
    if (chunk.size > remaining) { result.unavailable_fields.push(`${chunk.id}: 64 MiB metadata reading limit`); continue; }
    remaining -= chunk.size;
    try {
      const data = readChunk(file, chunk);
      if (chunk.id === 'LIST') {
        if (data.length < 4 || data.toString('ascii', 0, 4) !== 'INFO') throw new Error('Only LIST/INFO descriptions are decoded');
        for (let offset = 4; offset < data.length;) {
          if (offset + 8 > data.length) throw new Error('Truncated INFO header');
          const id = data.toString('latin1', offset, offset + 4); const size = data.readUInt32LE(offset + 4);
          if (offset + 8 + size > data.length) throw new Error('Truncated INFO text');
          const body = data.subarray(offset + 8, offset + 8 + size);
          let value; let encoding = 'UTF-8';
          try { value = decodeText(body); } catch { value = decodeText(body, 0); encoding = 'Latin-1 fallback (RIFF code page unspecified)'; }
          result.descriptive_tags.push({ source: `INFO/${id}`, value, encoding });
          offset += 8 + size + size % 2;
        }
      } else if (chunk.id === 'bext') {
        for (const [key, start, end] of [['description', 0, 256], ['originator', 256, 288], ['originator_reference', 288, 320], ['origination_date', 320, 330], ['origination_time', 330, 338]]) {
          if (data.length < end) throw new Error('Truncated BWF description');
          result.descriptive_tags.push({ source: `bext/${key}`, value: decodeText(data.subarray(start, end), 0) });
        }
        if (data.length > 602) result.descriptive_tags.push({ source: 'bext/coding_history', value: decodeText(data.subarray(602), 0) });
      } else if (chunk.id === 'iXML') {
        result.descriptive_tags.push({ source: 'iXML', value: decodeText(data), representation: 'raw UTF-8 XML; entities retained, not evaluated' });
      } else id3Details(data, result.descriptive_tags, result.artwork, result.unavailable_fields);
    } catch (error) { result.unavailable_fields.push(`${chunk.id}: ${error.message}`); }
  }
  return result;
}

export function inspectionRow({ file, relativePath, sourceStat, properties = {}, compatible, reasons = [] }) {
  const fields = {
    original_filename: path.basename(file), relative_path: relativePath, absolute_path: file,
    file_size: sourceStat?.size, accessed_at: sourceStat?.atime?.toISOString(), modified_at: sourceStat?.mtime?.toISOString(),
    changed_at: sourceStat?.ctime?.toISOString(), created_at: sourceStat?.birthtimeMs ? sourceStat.birthtime.toISOString() : null,
    encoding: properties.encoding, format_tag: properties.formatTag, container_format_tag: properties.containerFormatTag,
    valid_bit_depth: properties.bitDepth, container_bits: properties.containerBits, sample_rate: properties.sampleRate,
    channels: properties.channels, channel_mask: properties.channelMask, block_alignment: properties.blockAlign,
    audio_data_size: properties.dataBytes, frame_count: properties.frames, duration_seconds: properties.duration,
    container_anomaly: properties.containerAnomaly || null,
    compatibility: compatible === false ? 'INCOMPATIBLE' : 'UNKNOWN', incompatibility_reasons: reasons,
    ...(sourceStat ? metadataDetails(file, { allowRecoverableSize: Boolean(properties.containerAnomaly) }) : { descriptive_tags: null, chunk_inventory: null, artwork: null, unavailable_fields: ['metadata: file was not safely accessible during inspection'] }),
    conversion_attempted: false, converted_correctly: false, failed: false,
    outcome: 'NOT ATTEMPTED', failure_phase: null, failure_reason: null,
    staged_path: null, output_path: null, audio_validation: 'NOT RUN', metadata_validation: 'NOT RUN', replacement: 'NOT RUN',
  };
  fields.unavailable_fields.push(...Object.entries(fields).filter(([key, value]) => value == null && !['container_anomaly', 'failure_phase', 'failure_reason', 'staged_path', 'output_path'].includes(key)).map(([key]) => `${key}: unavailable`));
  return fields;
}
