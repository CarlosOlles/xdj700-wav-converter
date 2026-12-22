import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, RunLog } from '../src/run.js';
import { wav, put, tree } from './fixtures.js';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-sidecar-removal-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'library'); fs.mkdirSync(root);
  return { root, reportDirectory: path.join(base, 'reports') };
}
function sidecar(size = 212, resourceBytes = 0) {
  const data = Buffer.alloc(size);
  data.writeUInt32BE(0x00051607); data.writeUInt32BE(0x00020000, 4); data.writeUInt16BE(2, 24);
  data.writeUInt32BE(9, 26); data.writeUInt32BE(50, 30); data.writeUInt32BE(size - 50 - resourceBytes, 34);
  data.writeUInt32BE(2, 38); data.writeUInt32BE(size - resourceBytes, 42); data.writeUInt32BE(resourceBytes, 46);
  return data;
}
const events = result => fs.readFileSync(result.logPath, 'utf8').trim().split('\n').map(JSON.parse);
function loggerHook(hook) {
  return directory => {
    const logger = new RunLog(directory); const write = logger.write.bind(logger);
    logger.write = (event, fields) => { hook(event, fields); write(event, fields); };
    return logger;
  };
}

test('normal runs remove all verified sidecar variants without touching audio or other formats', async t => {
  const options = fixture(t);
  const audio = put(options.root, '._genuine.wav', wav());
  put(options.root, '__MACOSX/song.WAV', wav());
  put(options.root, '._notes.txt', sidecar());
  const retained = tree(options.root);
  [1156, 2460, 368, 212, 2334, 1451630, 212, 719].forEach((size, i) => {
    put(options.root, `__MACOSX/${i}.WAV`, sidecar(size, i === 5 ? 1451510 : 0));
  });
  const result = await run(options);
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(result.counts.removedNonAudio, 8);
  assert.equal(result.counts.wouldRemoveNonAudio, 0);
  assert.equal(result.counts.ignoredNonAudio, 8);
  assert.equal(result.counts.skipped, 2);
  assert.equal(result.counts.converted, 0);
  assert.equal(result.listPath, undefined);
  assert.deepEqual(tree(options.root), retained);
  assert.ok(fs.existsSync(audio));
  const log = events(result);
  assert.equal(log.filter(e => e.event === 'SIDECAR REMOVAL START').length, 8);
  assert.equal(log.filter(e => e.event === 'SIDECAR REMOVED').length, 8);
  assert.equal(log.at(-1).counts.removedNonAudio, 8);
  const rerun = await run(options);
  assert.equal(rerun.counts.found, 2); assert.equal(rerun.counts.removedNonAudio, 0);
});

test('dry run logs proposed removals and leaves every file and timestamp unchanged', async t => {
  const options = fixture(t);
  put(options.root, '._song.wav', sidecar());
  put(options.root, 'song.wav', wav());
  const before = tree(options.root);
  const result = await run({ ...options, dryRun: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.counts.removedNonAudio, 0);
  assert.equal(result.counts.wouldRemoveNonAudio, 1);
  assert.equal(result.listPath, undefined);
  assert.deepEqual(tree(options.root), before);
  assert.equal(events(result).filter(e => e.event === 'WOULD REMOVE SIDECAR').length, 1);
  assert.ok(!events(result).some(e => e.event === 'SIDECAR REMOVED'));
});

test('malformed AppleDouble lookalikes remain failed inspections and are never deleted', async t => {
  const options = fixture(t); const invalid = sidecar(); invalid.writeUInt32BE(9999, 34);
  put(options.root, '._invalid.wav', invalid);
  const before = tree(options.root);
  const result = await run(options);
  assert.equal(result.exitCode, 1); assert.equal(result.counts.failed, 1);
  assert.equal(result.counts.uninspectable, 1); assert.equal(result.counts.removedNonAudio, 0);
  assert.deepEqual(tree(options.root), before);
});

test('removal failures preserve the file, fail the run and allow independent sidecar cleanup', async t => {
  const options = fixture(t);
  const denied = put(options.root, 'a.wav', sidecar());
  put(options.root, 'b.wav', sidecar());
  const result = await run({ ...options, removeFile: file => {
    if (file === denied) throw new Error('injected permission denied');
    fs.unlinkSync(file);
  } });
  assert.equal(result.exitCode, 1); assert.equal(result.counts.failed, 1);
  assert.equal(result.counts.uninspectable, 0); assert.equal(result.counts.removedNonAudio, 1);
  assert.deepEqual(fs.readFileSync(denied), sidecar());
  assert.ok(!fs.existsSync(path.join(options.root, 'b.wav')));
  assert.ok(events(result).some(e => e.event === 'WAV FAILED' && e.phase === 'sidecar-removal' && /permission denied/.test(e.error)));
});

test('a sidecar replaced by genuine audio after inspection is retained', async t => {
  const options = fixture(t); const file = put(options.root, '._changed.wav', sidecar()); const audio = wav();
  const result = await run({ ...options, loggerFactory: loggerHook(event => {
    if (event === 'SIDECAR REMOVAL START') fs.writeFileSync(file, audio);
  }) });
  assert.equal(result.exitCode, 1); assert.equal(result.counts.removedNonAudio, 0);
  assert.equal(result.counts.failed, 1); assert.deepEqual(fs.readFileSync(file), audio);
});

test('required audit failure before removal blocks deletion and further cleanup', async t => {
  const options = fixture(t); put(options.root, 'a.wav', sidecar()); put(options.root, 'b.wav', sidecar());
  const before = tree(options.root);
  const result = await run({ ...options, loggerFactory: loggerHook(event => {
    if (event === 'SIDECAR REMOVAL START') throw new Error('injected intent log failure');
  }) });
  assert.equal(result.exitCode, 1); assert.match(result.error, /intent log failure/);
  assert.equal(result.counts.removedNonAudio, 0); assert.deepEqual(tree(options.root), before);
});

test('audit failure after removal retains actual removal count and stops later deletions', async t => {
  const options = fixture(t); put(options.root, 'a.wav', sidecar()); const remaining = put(options.root, 'b.wav', sidecar());
  const result = await run({ ...options, loggerFactory: loggerHook(event => {
    if (event === 'SIDECAR REMOVED') throw new Error('injected completion log failure');
  }) });
  assert.equal(result.exitCode, 1); assert.match(result.error, /completion log failure/);
  assert.equal(result.counts.removedNonAudio, 1); assert.equal(result.counts.failed, 1);
  assert.ok(!fs.existsSync(path.join(options.root, 'a.wav'))); assert.ok(fs.existsSync(remaining));
});

test('interruption at removal intent preserves the sidecar', async t => {
  const options = fixture(t); const file = put(options.root, 'a.wav', sidecar()); const controller = new AbortController();
  const result = await run({ ...options, signal: controller.signal, loggerFactory: loggerHook(event => {
    if (event === 'SIDECAR REMOVAL START') controller.abort();
  }) });
  assert.equal(result.exitCode, 130); assert.equal(result.counts.removedNonAudio, 0);
  assert.deepEqual(fs.readFileSync(file), sidecar());
});
