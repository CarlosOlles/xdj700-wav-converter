// Synthesized schema fixtures. No user's audio or metadata payload is embedded.
export function djId3Tag() {
  const geob = (name, data) => Buffer.concat([Buffer.from(`\0application/octet-stream\0\0${name}\0`, 'latin1'), data]);
  const overview = Buffer.alloc(3842, 1); overview[1] = 5;
  const markers = Buffer.alloc(318); markers.writeUInt16BE(0x0205); markers.writeUInt32BE(14, 2);
  for (let i = 0; i < 14; i++) {
    const offset = 6 + i * 22;
    markers.fill(127, offset, offset + 10);
    markers.set([0, 127, 127, 127, 127, 127], offset + 10);
    markers[offset + 20] = i < 5 ? 0 : 3;
  }
  markers[6] = 0; markers.fill(0, 7, 11); markers[26] = 1;
  markers.set([7,127,127,127], 314);
  const cue = Buffer.alloc(13); cue.set([204, 0, 0], 7);
  const entries = [['COLOR', Buffer.from([0,255,255,255])], ['CUE', cue], ['BPMLOCK', Buffer.from([0])]];
  const inner = Buffer.concat([Buffer.from([1,1]), ...entries.map(([name, data]) => {
    const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
    return Buffer.concat([Buffer.from(`${name}\0`), size, data]);
  }), Buffer.from([0])]);
  const encoded = Buffer.from(inner.toString('base64').replace(/=/g, 'A'));
  const markers2 = Buffer.concat([Buffer.from([1,1]), encoded, Buffer.alloc(468 - encoded.length)]);
  const grid = Buffer.alloc(15); grid.writeUInt16BE(0x0100); grid.writeUInt32BE(1, 2); grid.writeFloatBE(126, 10);
  const frames = [
    ['TIT2', Buffer.from('\0Synthetic DJ profile')], ['TKEY', Buffer.from('\0Dm')], ['TBPM', Buffer.from('\x00126')],
    ['TXXX', Buffer.from('\0SERATO_PLAYCOUNT\x001\0')], ['RVAD', Buffer.from('00100000000000000000','hex')],
    ['GEOB', geob('Serato Overview', overview)], ['GEOB', geob('Serato Analysis', Buffer.from([2,1]))],
    ['GEOB', geob('Serato Autotags', Buffer.from('\x01\x01126.00\0-1.039\x000.000\0'))],
    ['GEOB', geob('Serato Markers_', markers)], ['GEOB', geob('Serato Markers2', markers2)], ['GEOB', geob('Serato BeatGrid', grid)],
  ].map(([id, body]) => { const h = Buffer.alloc(10); h.write(id); h.writeUInt32BE(body.length, 4); return Buffer.concat([h, body]); });
  const body = Buffer.concat(frames), header = Buffer.from('49443303000000000000', 'hex');
  for (let i = 0; i < 4; i++) header[9-i] = (body.length >>> (i*7)) & 127;
  return Buffer.concat([header, body]);
}
