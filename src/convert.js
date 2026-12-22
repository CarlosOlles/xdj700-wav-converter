import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { TARGET, probeWav, readRiff } from './wav.js';

export const RESAMPLING_TOLERANCE_FRAMES = 2;

export function convertedPath(file) {
  const extension = path.extname(file);
  return `${file.slice(0, -extension.length)} - wav Converted${extension}`;
}

// Explicit standard speaker masks only; never guess a multichannel recording's layout.
const layouts = new Map([
  [0x7, ['FL', 'FR', 'FC']],
  [0x33, ['FL', 'FR', 'BL', 'BR']],
  [0x37, ['FL', 'FR', 'FC', 'BL', 'BR']],
  [0x3f, ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']],
  [0x607, ['FL', 'FR', 'FC', 'SL', 'SR']],
  [0x60f, ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR']],
  [0x63f, ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR']],
]);

export function audioFilters(properties) {
  const filters = [];
  if (properties.channels === 1) {
    if (properties.channelMask && properties.channelMask !== 4) throw new Error('Unsupported mono channel layout');
    filters.push('pan=stereo|c0=c0|c1=c0');
  } else if (properties.channels === 2) {
    if (properties.channelMask && properties.channelMask !== 3) throw new Error('Unsupported stereo channel layout');
  } else {
    const speakers = layouts.get(properties.channelMask);
    if (!speakers || speakers.length !== properties.channels) throw new Error('Unknown or unsupported multichannel channel layout; an explicit standard WAV speaker mask is required');
    // Floating-point mixing avoids an intermediate integer quantization. Each output
    // row is normalized by pan's '<': FL/FR=1, center/surround=sqrt(.5), LFE=.5.
    // Thus the downmix cannot amplify bounded, full-scale input channels.
    const side = channel => speakers.filter(s => s === channel || s === 'FC' || s === 'LFE' || (channel === 'FL' ? ['BL', 'SL'] : ['BR', 'SR']).includes(s))
      .map(s => `${s === channel ? 1 : s === 'LFE' ? 0.5 : Math.SQRT1_2}*${s}`).join('+');
    filters.push('aformat=sample_fmts=dbl', `pan=stereo|FL<${side('FL')}|FR<${side('FR')}`);
  }
  const needsDither = properties.encoding !== 'integer PCM' || properties.bitDepth > 24 || properties.sampleRate !== TARGET.sampleRate || properties.channels > 2;
  // 128-tap Kaiser-windowed sinc with 1024 phases. Disable timestamp stretching.
  // Dither at the actual 24-bit precision, not FFmpeg's 32-bit storage precision.
  filters.push(`aresample=44100:resampler=swr:filter_size=128:phase_shift=10:cutoff=0.95:osf=s32:output_sample_bits=24:dither_method=${needsDither ? 'triangular' : '0'}:async=0`);
  return filters.join(',');
}

export function executeFFmpeg(args, { ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', outputFd, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Conversion interrupted')); return; }
    let stderr = '';
    let processError;
    const child = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      windowsHide: true, shell: false, stdio: ['ignore', outputFd ?? 'ignore', 'pipe'],
    });
    const abort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stderr.on('data', data => { stderr = (stderr + data.toString('utf8')).slice(-32768); });
    child.on('error', error => { processError = error; });
    child.on('close', (code, killedBy) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(new Error('Conversion interrupted'));
      else if (processError) reject(new Error(`Cannot execute FFmpeg (${ffmpeg}): ${processError.message}. Install FFmpeg or set FFMPEG_PATH.`));
      else if (code !== 0) reject(new Error(`FFmpeg failed (${code ?? killedBy}): ${stderr.trim() || 'no diagnostic output'}`));
      else resolve();
    });
  });
}

// Launch the selected executable once, so a setup problem is reported before any
// file is touched. An invalid explicit setting never falls back to another one.
export async function checkFFmpeg({ ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg', signal, execute = executeFFmpeg, timeoutMs = 15000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    await execute(['-version'], { ffmpeg, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    if (signal?.aborted) throw error;
    const reason = timeout.aborted ? `it did not respond within ${timeoutMs / 1000} seconds` : error.message;
    throw new Error(`FFmpeg is not ready (${ffmpeg}): ${reason} No songs were changed. Install FFmpeg, or set FFMPEG_PATH to the full path of its executable, then run again.`);
  }
}

function header(dataBytes) {
  if (dataBytes > 0xffffffff - 36) throw new Error('Converted WAV exceeds the supported RIFF size limit');
  const data = Buffer.alloc(44);
  data.write('RIFF'); data.writeUInt32LE(36 + dataBytes, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22);
  data.writeUInt32LE(44100, 24); data.writeUInt32LE(44100 * 6, 28);
  data.writeUInt16LE(6, 32); data.writeUInt16LE(24, 34); data.write('data', 36); data.writeUInt32LE(dataBytes, 40);
  return data;
}

function writeAll(fd, data, position) {
  let offset = 0;
  while (offset < data.length) {
    const count = fs.writeSync(fd, data, offset, data.length - offset, position === undefined ? undefined : position + offset);
    if (!count) throw new Error('Audio write made no progress');
    offset += count;
  }
}

async function validateAudioUnchecked(outputPath, sourceProperties, options = {}) {
  const properties = probeWav(outputPath);
  if (properties.containerAnomaly || properties.containerFormatTag !== 1 || properties.encoding !== TARGET.encoding || properties.bitDepth !== 24 || properties.containerBits !== 24 || properties.channels !== 2 || properties.sampleRate !== 44100) {
    throw new Error('Audio validation failed: output is not the exact target format');
  }
  if (!Number.isFinite(sourceProperties.duration) || sourceProperties.duration <= 0) throw new Error('Cannot verify source duration safely');
  // Resampling may round endpoints. Permit at most two output sample frames
  // (~45.4 microseconds at 44.1 kHz); never a percentage of track duration.
  const durationError = Math.abs(properties.duration - sourceProperties.duration);
  if (durationError > RESAMPLING_TOLERANCE_FRAMES / 44100 + Number.EPSILON * sourceProperties.duration) {
    throw new Error(`Audio duration validation failed: difference ${durationError}s exceeds ${RESAMPLING_TOLERANCE_FRAMES} output frames`);
  }
  await (options.execute || executeFFmpeg)(['-xerror', '-err_detect', 'explode', '-i', outputPath, '-map', '0:a:0', '-f', 'null', '-'], options);
  return properties;
}

function normalizeInput(entry, temporary) {
  const anomaly = entry.properties.containerAnomaly;
  const current = probeWav(entry.file);
  if (!anomaly || JSON.stringify(current) !== JSON.stringify(entry.properties)) throw new Error('Source container changed before normalization');
  const source = fs.openSync(entry.file, 'r');
  let destination;
  let ownsTemporary = false;
  try {
    destination = fs.openSync(temporary, 'wx');
    ownsTemporary = true;
    const buffer = Buffer.alloc(1024 * 1024);
    let offset = 0;
    while (offset < anomaly.physicalFileSize) {
      const count = fs.readSync(source, buffer, 0, Math.min(buffer.length, anomaly.physicalFileSize - offset), offset);
      if (!count) throw new Error('Source was truncated during container normalization');
      writeAll(destination, buffer.subarray(0, count)); offset += count;
    }
    const size = Buffer.alloc(4); size.writeUInt32LE(anomaly.correctedRiffSize);
    writeAll(destination, size, 4);
    fs.fsyncSync(destination);
    // The normalized copy must pass the ordinary strict structural reader.
    readRiff(temporary);
    const normalized = probeWav(temporary);
    const { containerAnomaly, ...originalAudio } = entry.properties;
    if (JSON.stringify(normalized) !== JSON.stringify(originalAudio)) throw new Error('Normalized input changed the original audio properties');
  } catch (error) {
    if (destination !== undefined) { fs.closeSync(destination); destination = undefined; }
    if (ownsTemporary) fs.unlinkSync(temporary);
    throw error;
  } finally { fs.closeSync(source); if (destination !== undefined) fs.closeSync(destination); }
}

export async function validateAudio(outputPath, sourceProperties, options = {}) {
  try { return await validateAudioUnchecked(outputPath, sourceProperties, options); }
  catch (error) { error.phase ||= 'audio-validation'; throw error; }
}

// A failed conversion must not leave a file that blocks the next attempt. Delete
// only the exact file this conversion created, never one that took its name.
function removeOwnStage(outputPath, owned) {
  try {
    const current = fs.lstatSync(outputPath, { bigint: true });
    if (owned && current.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(outputPath);
  } catch { /* Report the conversion error; a remaining file is reported as a leftover. */ }
}

export async function stageConversion(entry, { logger, signal, ffmpeg, execute = executeFFmpeg } = {}) {
  const outputPath = convertedPath(entry.file);
  const filter = audioFilters(entry.properties);
  if (!Number.isFinite(entry.properties.duration) || entry.properties.duration <= 0) throw new Error('Cannot establish source duration; refusing unverifiable conversion');
  logger?.write('CONVERSION START', { path: entry.relativePath, convertedPath: outputPath, filter });
  let fd;
  const normalizedPath = entry.properties.containerAnomaly ? `${outputPath}.normalized-${randomUUID()}.tmp` : undefined;
  let ownsNormalized = false;
  let owned;
  let properties;
  try { fd = fs.openSync(outputPath, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Converted destination already exists: ${outputPath}. Inspect the leftover file before retrying.`);
    throw error;
  }
  try {
    owned = fs.fstatSync(fd, { bigint: true });
    if (normalizedPath) {
      normalizeInput(entry, normalizedPath);
      ownsNormalized = true;
      logger?.write('RIFF INPUT NORMALIZED', { path: entry.relativePath, anomaly: entry.properties.containerAnomaly, action: 'Corrected size in disposable input; original header unchanged' });
    }
    writeAll(fd, header(0));
    // Send raw PCM into our exclusively-created handle. FFmpeg never opens a
    // destination path and therefore cannot overwrite an existing user's file.
    await execute(['-xerror', '-err_detect', 'explode', '-i', normalizedPath || entry.file, '-map', '0:a:0', '-vn', '-sn', '-dn',
      '-map_metadata', '-1', '-af', filter, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s24le', '-f', 's24le', 'pipe:1'],
    { ffmpeg, outputFd: fd, signal });
    const bytes = fs.fstatSync(fd).size - 44;
    if (!bytes || bytes % 6) throw new Error('Converter produced empty or incomplete audio frames');
    writeAll(fd, header(bytes), 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    properties = await validateAudio(outputPath, entry.properties, { ffmpeg, signal, execute });
  } catch (error) {
    if (fd !== undefined) { fs.closeSync(fd); fd = undefined; }
    removeOwnStage(outputPath, owned);
    throw error;
  } finally {
    if (ownsNormalized) fs.unlinkSync(normalizedPath);
  }
  logger?.write('AUDIO VALIDATED', { path: entry.relativePath, convertedPath: outputPath, properties, toleranceFrames: RESAMPLING_TOLERANCE_FRAMES });
  logger?.write('WAV STAGED', { path: entry.relativePath, convertedPath: outputPath, replacementEligible: false });
  return { ...entry, outputPath, outputProperties: properties, audioValidated: true, metadataValidated: false };
}
