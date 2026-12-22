import fs from 'node:fs';
import path from 'node:path';

export function chunk(id, data) {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, 'ascii');
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, ...(data.length % 2 ? [Buffer.alloc(1)] : [])]);
}

export function wav({ bits = 16, rate = 44100, channels = 2, encoding = 1, frames = 100, chunks = [], channelMask } = {}) {
  const fmt = Buffer.alloc(channelMask === undefined ? 16 : 40);
  const align = channels * bits / 8;
  fmt.writeUInt16LE(channelMask === undefined ? encoding : 0xfffe, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * align, 8);
  fmt.writeUInt16LE(align, 12);
  fmt.writeUInt16LE(bits, 14);
  if (channelMask !== undefined) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(bits, 18);
    fmt.writeUInt32LE(channelMask, 20);
    fmt.writeUInt16LE(encoding, 24);
    Buffer.from('000000001000800000aa00389b71', 'hex').copy(fmt, 26);
  }
  const body = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', fmt), ...chunks, chunk('data', Buffer.alloc(frames * align))]);
  const header = Buffer.alloc(8);
  header.write('RIFF');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

export function put(root, name, content) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

export function tree(root) {
  const result = {};
  function visit(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) visit(file);
      else result[path.relative(root, file)] = { data: fs.readFileSync(file).toString('hex'), mtime: fs.statSync(file).mtimeMs };
    }
  }
  visit(root);
  return result;
}
