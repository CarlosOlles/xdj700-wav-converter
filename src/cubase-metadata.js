import { requireUnchangedFloatTimeline } from './fl-metadata.js';

function fail(message) { throw new Error(`Metadata preservation failed: Cubase iXML ${message}`); }

// Bounded producer schema observed in Cubase 12.0.20 exports. PCM24 enum 3 is
// corroborated by an actual Nuendo 12.0.51 PCM24 stereo file (wavinfo corpus):
// https://github.com/iluvcapra/wavinfo/tree/master/tests/test_files/nuendo
// No assumption is made about other vendor properties or arbitrary XML.
export function cubaseEdits(root, xml, source, target) {
  requireUnchangedFloatTimeline(source, target, 'Cubase');
  const children = node => node?.children || [];
  const value = node => xml.slice(node.start, node.end).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  const child = (node, name) => children(node).find(c => c.name === name);
  const required = (node, name) => { const found = child(node, name); if (!found) fail(`requires ${name}`); return found; };
  const text = (node, name) => value(required(node, name));
  const schema = (node, allowed, mandatory = allowed) => {
    if (children(node).some(c => !allowed.includes(c.name)) || mandatory.some(name => !child(node, name))) fail(`unsupported ${node.name} fields`);
  };
  schema(root, ['BEXT', 'PROJECT', 'SPEED', 'STEINBERG', 'TRACK_LIST']);
  const bext = required(root, 'BEXT');
  schema(bext, ['BWF_ORIGINATION_DATE', 'BWF_ORIGINATION_TIME', 'BWF_TIME_REFERENCE_HIGH', 'BWF_TIME_REFERENCE_LOW', 'BWF_UMID']);
  const date = text(bext, 'BWF_ORIGINATION_DATE');
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : undefined;
  if (!parsedDate || !Number.isFinite(parsedDate.valueOf()) || parsedDate.toISOString().slice(0, 10) !== date || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(text(bext, 'BWF_ORIGINATION_TIME'))
    || !/^[0-9a-fA-F]{32}$/.test(text(bext, 'BWF_UMID'))) fail('unsupported BEXT date/time/UMID');
  for (const name of ['BWF_TIME_REFERENCE_HIGH', 'BWF_TIME_REFERENCE_LOW']) {
    const v = text(bext, name); if (!/^\d+$/.test(v) || BigInt(v) > 0xffffffffn) fail('invalid BEXT time reference');
  }
  const speed = required(root, 'SPEED'); schema(speed, ['MASTER_SPEED']);
  if (text(speed, 'MASTER_SPEED') !== '30/1') fail('unsupported MASTER_SPEED');
  const vendor = required(root, 'STEINBERG'); schema(vendor, ['ATTR_LIST']);
  const attrs = required(vendor, 'ATTR_LIST'); schema(attrs, ['ATTR']);
  const types = new Map([
    ['AudioSampleFormatSize', 'int'], ['AudioSpeakerArrangement', 'int'], ['AudioSyncpoint', 'int'], ['MediaDropFrames', 'int'],
    ['MediaDuration', 'float'], ['MediaPullFactor', 'float'], ['MediaStartTime', 'float'], ['MediaTrackTitle', 'string'], ['ProgramName', 'string'], ['ProgramVersion', 'string'],
  ]);
  const values = new Map(); const edits = [];
  for (const attr of children(attrs)) {
    schema(attr, ['FLAGS', 'NAME', 'TYPE', 'VALUE'], ['NAME', 'TYPE', 'VALUE']);
    const name = text(attr, 'NAME'); const type = text(attr, 'TYPE'); const v = text(attr, 'VALUE');
    if (!types.has(name) || types.get(name) !== type || values.has(name)) fail(`unsupported or duplicate attribute ${name}`);
    if (name === 'AudioSyncpoint' ? child(attr, 'FLAGS') !== undefined : text(attr, 'FLAGS') !== '2') fail(`unsupported ${name} flags`);
    if (type === 'int' && (!/^\d+$/.test(v) || BigInt(v) > BigInt(Number.MAX_SAFE_INTEGER))) fail(`invalid ${name}`);
    if (type === 'float' && (!/^\d+(?:\.\d+)?$/.test(v) || !Number.isFinite(Number(v)))) fail(`invalid ${name}`);
    values.set(name, v);
    if (name === 'AudioSampleFormatSize') {
      if (v !== '5') fail('AudioSampleFormatSize disagrees with float32 source');
      const node = required(attr, 'VALUE'); edits.push({ start: node.start, end: node.end, text: '3' });
    }
  }
  if (values.size !== types.size || [...types.keys()].some(name => !values.has(name))) fail('incomplete vendor attribute profile');
  if (values.get('AudioSpeakerArrangement') !== '1' || values.get('MediaDropFrames') !== '0' || Number(values.get('MediaPullFactor')) !== 1
    || Number(values.get('MediaStartTime')) !== 0 || values.get('ProgramName') !== 'Cubase' || values.get('ProgramVersion') !== 'Version 12.0.20') fail('unsupported speaker, speed or producer profile');
  if (Number(values.get('AudioSyncpoint')) >= source.frames) fail('AudioSyncpoint is outside audio');
  // MediaDuration is the preserved producer media/project context (the observed
  // 600.0 differs from actual file duration). It is not regenerated as duration.
  const tracks = required(root, 'TRACK_LIST'); schema(tracks, ['TRACK', 'TRACK_COUNT']);
  if (text(tracks, 'TRACK_COUNT') !== '2' || children(tracks).filter(n => n.name === 'TRACK').length !== 2) fail('requires two stereo tracks');
  for (const [index, track] of children(tracks).filter(n => n.name === 'TRACK').entries()) {
    schema(track, ['CHANNEL_INDEX', 'FUNCTION', 'INTERLEAVE_INDEX']);
    if (text(track, 'CHANNEL_INDEX') !== String(index + 1) || text(track, 'INTERLEAVE_INDEX') !== String(index + 1)
      || text(track, 'FUNCTION') !== (index ? 'R-MIX' : 'L-MIX')) fail('invalid stereo track relationship');
  }
  return edits;
}
