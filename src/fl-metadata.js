function fail(message) { throw new Error(`Metadata preservation failed: ${message}`); }

// This is the observed FL Studio profile, not generic support for proprietary
// sampler loop types. Its loop/cue timeline and MIDI triggers are representation
// independent only while rate, channel order and sample count stay unchanged.
export function requireUnchangedFloatTimeline(source, target, label) {
  if (source.formatTag !== 3 || source.bitDepth !== 32 || source.containerBits !== 32
    || source.sampleRate !== 44100 || source.channels !== 2 || target.sampleRate !== source.sampleRate
    || target.channels !== source.channels || target.frames !== source.frames || target.bitDepth !== 24
    || (target.formatTag !== undefined && target.formatTag !== 1) || (target.containerBits !== undefined && target.containerBits !== 24)) {
    fail(`${label} profile requires an unchanged 44.1 kHz stereo float32-to-PCM24 timeline`);
  }
}

export function validateFlSampler(data, source, target) {
  requireUnchangedFloatTimeline(source, target, 'FL Studio smpl');
  const constants = [[0, 0], [4, 0], [8, 22676], [12, 60], [16, 0], [20, 0], [24, 0], [28, 1], [32, 0], [36, 131072], [40, 1024], [44, 0], [52, 0], [56, 0]];
  if (data.length !== 60 || constants.some(([offset, value]) => data.readUInt32LE(offset) !== value)) fail('unsupported FL Studio smpl loop/header profile');
  // smpl loop end is inclusive. The vendor identifier is not a cue ID: these
  // real exports use 131072 even when the cue table has only IDs 1, 2 and 3.
  if (data.readUInt32LE(48) >= source.frames) fail('FL Studio smpl loop endpoint is outside audio');
}

export function validateFlTriggers(data, source, target, cues) {
  requireUnchangedFloatTimeline(source, target, 'FL Studio tlst');
  if (data.length !== 76 || data.readUInt32LE(0) !== 3 || cues.size !== 3) fail('unsupported FL Studio tlst trigger profile');
  // The observed trigger records use zero-based cue ordinals, while the cue
  // table names are 1, 2, 3. Do not interpret these as direct cue identifiers.
  const ids = [...cues.keys()];
  for (let index = 0; index < 3; index++) {
    const offset = 4 + index * 24;
    if (ids[index] !== index + 1 || data.toString('latin1', offset, offset + 4) !== 'cue '
      || data.readUInt32LE(offset + 4) !== index || data.readUInt32LE(offset + 8) !== 1
      || data.readUInt32LE(offset + 12) !== 0x903cff + (index << 8)
      || data.readUInt32LE(offset + 16) || data.readUInt32LE(offset + 20)) fail('unsupported FL Studio tlst cue reference, MIDI command or reserved fields');
    const cue = cues.get(ids[index]);
    if (!cue || cue.sourceOffset >= source.frames || cue.targetOffset !== cue.sourceOffset) fail('FL Studio tlst cue reference is outside unchanged audio');
  }
}
