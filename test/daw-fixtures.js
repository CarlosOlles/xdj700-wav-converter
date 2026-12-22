export function flSampler(end = 1900) {
  const data = Buffer.alloc(60);
  for (const [offset, value] of [[8, 22676], [12, 60], [28, 1], [36, 131072], [40, 1024], [48, end]]) data.writeUInt32LE(value, offset);
  return data;
}
export function flTriggers() {
  const data = Buffer.alloc(76); data.writeUInt32LE(3);
  for (let i = 0; i < 3; i++) { const offset = 4 + i * 24; data.write('cue ', offset); data.writeUInt32LE(i, offset + 4); data.writeUInt32LE(1, offset + 8); data.writeUInt32LE(0x903cff + (i << 8), offset + 12); }
  return data;
}
export function flCues() {
  const data = Buffer.alloc(76); data.writeUInt32LE(3);
  for (let i = 0; i < 3; i++) { const offset = 4 + i * 24; data.writeUInt32LE(i + 1, offset); data.writeUInt32LE(i * 100, offset + 4); data.write('data', offset + 8); data.writeUInt32LE(i * 100, offset + 20); }
  return data;
}
export function cubaseXml() {
  const attrs = [ ['AudioSampleFormatSize', 'int', '5'], ['AudioSpeakerArrangement', 'int', '1'], ['AudioSyncpoint', 'int', '1230'], ['MediaDropFrames', 'int', '0'], ['MediaDuration', 'float', '600.0'], ['MediaPullFactor', 'float', '1.0'], ['MediaStartTime', 'float', '0.0'], ['MediaTrackTitle', 'string', 'Stereo Out'], ['ProgramName', 'string', 'Cubase'], ['ProgramVersion', 'string', 'Version 12.0.20'] ];
  return '<BWFXML><BEXT><BWF_ORIGINATION_DATE>2023-09-09</BWF_ORIGINATION_DATE><BWF_ORIGINATION_TIME>15:13:53</BWF_ORIGINATION_TIME><BWF_TIME_REFERENCE_HIGH>0</BWF_TIME_REFERENCE_HIGH><BWF_TIME_REFERENCE_LOW>2080868</BWF_TIME_REFERENCE_LOW><BWF_UMID>24DDD5AF0C834ABB98BC242BAC1E78A8</BWF_UMID></BEXT><PROJECT>Synthetic</PROJECT><SPEED><MASTER_SPEED>30/1</MASTER_SPEED></SPEED><STEINBERG><ATTR_LIST>'
    + attrs.map(([name, type, value]) => `<ATTR>${name === 'AudioSyncpoint' ? '' : '<FLAGS>2</FLAGS>'}<NAME>${name}</NAME><TYPE>${type}</TYPE><VALUE>${value}</VALUE></ATTR>`).join('')
    + '</ATTR_LIST></STEINBERG><TRACK_LIST>' + [1, 2].map(i => `<TRACK><CHANNEL_INDEX>${i}</CHANNEL_INDEX><FUNCTION>${i === 1 ? 'L' : 'R'}-MIX</FUNCTION><INTERLEAVE_INDEX>${i}</INTERLEAVE_INDEX></TRACK>`).join('') + '<TRACK_COUNT>2</TRACK_COUNT></TRACK_LIST></BWFXML>';
}

