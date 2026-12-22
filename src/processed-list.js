import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function statIdentity(stat) {
  return Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));
}

function sameIdentity(a, b) {
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
}

export function assertInsideRoot(file, root) {
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('File path is outside the selected root');
  const real = fs.realpathSync(file);
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(real) !== normalize(path.resolve(file))) throw new Error('File path now traverses a symbolic link or junction');
}

export function fingerprint(file, root) {
  if (root) assertInsideRoot(file, root);
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('Expected a regular file, not a link');
  const identity = statIdentity(before);
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    if (!sameIdentity(identity, statIdentity(fs.fstatSync(fd, { bigint: true })))) throw new Error('File changed before hashing');
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
    if (!sameIdentity(identity, statIdentity(fs.fstatSync(fd, { bigint: true }))) || !sameIdentity(identity, statIdentity(fs.lstatSync(file, { bigint: true })))) {
      throw new Error('File changed while hashing');
    }
  } finally { fs.closeSync(fd); }
  return { ...identity, sha256: hash.digest('hex') };
}

export function assertIdentity(file, expected, label = 'File') {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || !sameIdentity(statIdentity(stat), expected)) throw new Error(`${label} changed since inspection or validation`);
}

export function assertFingerprint(file, expected, root, label = 'File') {
  const actual = fingerprint(file, root);
  if (!sameIdentity(actual, expected) || actual.sha256 !== expected.sha256) throw new Error(`${label} changed since inspection or validation`);
  return actual;
}

// Append-only JSONL audit list. Each state includes the paths needed to interpret
// it independently; the last record for a path gives the observed final outcome.
export class ProcessedList {
  constructor(file) {
    this.path = file;
    this.fd = fs.openSync(file, 'wx');
    this.identity = statIdentity(fs.fstatSync(this.fd, { bigint: true }));
    this.hash = createHash('sha256');
    this.bytes = 0;
  }
  append(row) {
    const data = Buffer.from(`${JSON.stringify({ time: new Date().toISOString(), ...row })}\n`, 'utf8');
    let offset = 0;
    while (offset < data.length) {
      const count = fs.writeSync(this.fd, data, offset, data.length - offset);
      if (!count) throw new Error('Processed-list write made no progress');
      offset += count;
    }
    fs.fsyncSync(this.fd);
    this.hash.update(data);
    this.bytes += data.length;
  }
  readLatest() {
    fs.fsyncSync(this.fd);
    const stat = fs.lstatSync(this.path, { bigint: true });
    if (!stat.isFile() || String(stat.dev) !== this.identity.dev || String(stat.ino) !== this.identity.ino || stat.size !== BigInt(this.bytes)) throw new Error('Processed list changed outside this execution');
    const content = fs.readFileSync(this.path);
    if (createHash('sha256').update(content).digest('hex') !== this.hash.copy().digest('hex')) throw new Error('Processed list changed outside this execution');
    const latest = new Map();
    for (const line of content.toString('utf8').trimEnd().split('\n')) {
      const row = JSON.parse(line);
      latest.set(row.path, row);
    }
    return [...latest.values()];
  }
  close() { fs.closeSync(this.fd); }
}
