import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, RunLog } from '../src/run.js';
import { ProcessedList, fingerprint } from '../src/processed-list.js';
import { convertedPath, executeFFmpeg } from '../src/convert.js';
import { stageValidatedConversion } from '../src/metadata.js';
import { probeWav } from '../src/wav.js';
import { wav, put, tree } from './fixtures.js';

const ffmpeg = process.env.FFMPEG_PATH;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-replacement-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function rows(file) { return fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); }
function latest(file) { return [...new Map(rows(file).map(row => [row.path, row])).values()]; }
// A deterministic validated-stage test double isolates filesystem failure paths.
async function fakeStage(entry) {
  const outputPath = convertedPath(entry.file);
  fs.writeFileSync(outputPath, wav({ bits: 24, frames: entry.properties.frames }), { flag: 'wx' });
  return { ...entry, outputPath, validatedFingerprint: fingerprint(outputPath), audioValidated: true, metadataValidated: true };
}
function listWith(afterWrite) {
  return file => {
    const list = new ProcessedList(file);
    const append = list.append.bind(list);
    list.append = row => { append(row); afterWrite(row, list); };
    return list;
  };
}

test('real conversions replace original names from persisted records and a second run skips them', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  for (const name of ['folder one/duplicate.wav', '音/duplicate.WAV']) put(root, name, wav({ channels: 1, frames: 4410 }));
  const timestamp = 1600000000.125;
  for (const name of ['folder one/duplicate.wav', '音/duplicate.WAV']) fs.utimesSync(path.join(root, name), timestamp, timestamp);
  const result = await run({ root, ffmpeg });
  assert.equal(result.exitCode, 0, result.error);
  assert.equal(result.counts.converted, 2);
  const records = latest(result.listPath);
  assert.equal(records.length, 2);
  for (const row of records) {
    assert.equal(row.outcome, 'REPLACED');
    assert.equal(row.originalFilename, path.basename(row.path));
    const finalStat = fs.statSync(path.join(root, row.path));
    assert.ok(Math.abs(finalStat.atimeMs - timestamp * 1000) <= 1);
    assert.ok(Math.abs(finalStat.mtimeMs - timestamp * 1000) <= 1);
    assert.equal(probeWav(path.join(root, row.path)).bitDepth, 24);
    assert.equal(fs.existsSync(path.join(root, row.convertedPath)), false);
  }
  const again = await run({ root, ffmpeg });
  assert.equal(again.exitCode, 0);
  assert.equal(again.counts.skipped, 2);
  assert.equal(again.counts.converted, 0);
  assert.equal(again.listPath, undefined);
});

test('outputs missing either validation flag never replace originals', async t => {
  for (const flag of ['audioValidated', 'metadataValidated']) {
    const root = fixture(t);
    const file = put(root, 'source.wav', wav({ channels: 1 }));
    const original = fs.readFileSync(file);
    const result = await run({ root, onIncompatible: async entry => ({ ...await fakeStage(entry), [flag]: false }) });
    assert.equal(result.exitCode, 1);
    assert.equal(result.counts.failed, 1);
    assert.equal(result.counts.converted, 0);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.equal(latest(result.listPath)[0].outcome, 'FAILED');
  }
});

test('source changes during conversion and after validation are preserved, even with restored mtime', async t => {
  for (const when of ['during', 'after']) {
    const root = fixture(t);
    const file = put(root, 'source.wav', wav({ channels: 1 }));
    const sourceStat = fs.statSync(file);
    const changed = wav({ channels: 1 }); changed[44] = 23;
    const change = () => { fs.writeFileSync(file, changed); fs.utimesSync(file, sourceStat.atime, sourceStat.mtime); };
    const result = await run({ root, onIncompatible: async entry => {
      const staged = await fakeStage(entry);
      if (when === 'during') change();
      return staged;
    }, listFactory: listWith(row => { if (when === 'after' && row.outcome === 'VALIDATED') change(); }) });
    assert.equal(result.exitCode, 1);
    assert.equal(result.counts.converted, 0);
    assert.deepEqual(fs.readFileSync(file), changed);
    assert.match(fs.readFileSync(result.logPath, 'utf8'), /changed/i);
  }
});

test('changed staged content and replaced source identity block replacement', async t => {
  for (const target of ['staged', 'sourceIdentity']) {
    const root = fixture(t);
    const file = put(root, 'source.wav', wav({ channels: 1 }));
    const original = fs.readFileSync(file);
    const result = await run({ root, onIncompatible: fakeStage, listFactory: listWith(row => {
      if (row.outcome !== 'VALIDATED') return;
      if (target === 'staged') {
        const output = path.join(root, row.convertedPath);
        const content = fs.readFileSync(output); content[44] ^= 1; fs.writeFileSync(output, content);
      } else {
        const substitute = put(root, 'substitute.tmp', original);
        fs.renameSync(substitute, file);
      }
    }) });
    assert.equal(result.exitCode, 1);
    assert.equal(result.counts.converted, 0);
    assert.deepEqual(fs.readFileSync(file), original);
  }
});

test('tampered persisted list is rejected rather than using in-memory staged entries', async t => {
  const root = fixture(t);
  const file = put(root, 'source.wav', wav({ channels: 1 }));
  const result = await run({ root, onIncompatible: fakeStage, listFactory: listWith((row, list) => {
    if (row.outcome === 'VALIDATED') fs.appendFileSync(list.path, `${JSON.stringify({ ...row, path: '../outside.wav' })}\n`);
  }) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.counts.converted, 0);
  assert.equal(probeWav(file).channels, 1);
  assert.match(result.error, /list.*changed|journal.*changed/i);
});

test('rename failure preserves originals and independent replacements continue', async t => {
  const root = fixture(t);
  put(root, 'a.wav', wav({ channels: 1 })); put(root, 'b.wav', wav({ channels: 1 }));
  const result = await run({ root, onIncompatible: fakeStage, replaceFile: (from, to) => {
    if (path.basename(to) === 'a.wav') throw new Error('Simulated replacement permission failure');
    fs.renameSync(from, to);
  } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.counts.failed, 1);
  assert.equal(result.counts.converted, 1);
  assert.equal(probeWav(path.join(root, 'a.wav')).channels, 1);
  assert.equal(probeWav(path.join(root, 'b.wav')).channels, 2);
  assert.deepEqual(latest(result.listPath).map(row => row.outcome), ['REPLACEMENT FAILED', 'REPLACED']);
});

test('required list write failure before replacement prevents every replacement', async t => {
  for (const failureOutcome of ['ATTEMPTED', 'VALIDATED', 'REPLACING']) {
    const root = fixture(t);
    put(root, 'a.wav', wav({ channels: 1 })); put(root, 'b.wav', wav({ channels: 1 }));
    const result = await run({ root, onIncompatible: fakeStage, listFactory: file => {
      const list = new ProcessedList(file); const append = list.append.bind(list);
      list.append = row => { if (row.outcome === failureOutcome) throw new Error('Simulated disk-full list write'); append(row); };
      return list;
    } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.counts.converted, 0);
    assert.equal(probeWav(path.join(root, 'a.wav')).channels, 1);
    assert.equal(probeWav(path.join(root, 'b.wav')).channels, 1);
  }
});

test('required log write failure at replacement intent prevents replacement', async t => {
  const root = fixture(t);
  put(root, 'a.wav', wav({ channels: 1 }));
  const result = await run({ root, onIncompatible: fakeStage, loggerFactory: directory => {
    const logger = new RunLog(directory); const write = logger.write.bind(logger);
    logger.write = (event, fields) => { if (event === 'REPLACEMENT START') throw new Error('Simulated log failure'); write(event, fields); };
    return logger;
  } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.counts.converted, 0);
  assert.equal(probeWav(path.join(root, 'a.wav')).channels, 1);
});

test('a later conversion log failure latches globally even when the converter catches it', async t => {
  const root = fixture(t);
  put(root, 'a.wav', wav({ channels: 1 })); put(root, 'b.wav', wav({ channels: 1 }));
  const result = await run({ root, onIncompatible: async (entry, { logger }) => {
    const output = await fakeStage(entry);
    if (entry.relativePath === 'b.wav') {
      try { logger.write('METADATA VALIDATED', { path: entry.relativePath }); }
      catch { /* Simulate a third-party stage swallowing a logging exception. */ }
    }
    return output;
  }, loggerFactory: directory => {
    const logger = new RunLog(directory); const write = logger.write.bind(logger);
    logger.write = (event, fields) => {
      if (event === 'METADATA VALIDATED') throw new Error('Simulated conversion log disk failure');
      write(event, fields);
    };
    return logger;
  } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.counts.converted, 0);
  assert.equal(result.counts.failed, 2);
  for (const name of ['a.wav', 'b.wav']) assert.equal(probeWav(path.join(root, name)).channels, 1);
});

test('processed-list creation failure prevents conversion and names the affected song', async t => {
  const root = fixture(t);
  put(root, 'source.wav', wav({ channels: 1 }));
  let conversionInvoked = false;
  const result = await run({ root, onIncompatible: () => { conversionInvoked = true; }, listFactory: () => { throw new Error('List creation permission denied'); } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.counts.failed, 1);
  assert.equal(conversionInvoked, false);
  assert.ok(rows(result.logPath).some(row => row.event === 'WAV FAILED' && row.path === 'source.wav'));
  assert.equal(result.listPath, undefined);
});

test('audit failures after rename preserve usable converted audio and actual counts', async t => {
  for (const failedAudit of ['list', 'log']) {
    const root = fixture(t);
    put(root, 'a.wav', wav({ channels: 1 })); put(root, 'b.wav', wav({ channels: 1 }));
    const options = failedAudit === 'list' ? { listFactory: file => {
      const list = new ProcessedList(file); const append = list.append.bind(list);
      list.append = row => { if (row.outcome === 'REPLACED') throw new Error('Post-rename list failure'); append(row); };
      return list;
    } } : { loggerFactory: directory => {
      const logger = new RunLog(directory); const write = logger.write.bind(logger);
      logger.write = (event, fields) => { if (event === 'WAV CONVERTED') throw new Error('Post-rename log failure'); write(event, fields); };
      return logger;
    } };
    const result = await run({ root, onIncompatible: fakeStage, ...options });
    assert.equal(result.exitCode, 1);
    assert.equal(result.counts.converted, 1);
    assert.equal(probeWav(path.join(root, 'a.wav')).channels, 2);
    assert.equal(probeWav(path.join(root, 'b.wav')).channels, 1);
    assert.equal(fs.existsSync(convertedPath(path.join(root, 'a.wav'))), false);
  }
});

test('interrupted runs keep originals and stages; later runs report leftovers without processing them', async t => {
  const root = fixture(t);
  put(root, 'source.wav', wav({ channels: 1 }));
  const controller = new AbortController();
  const interrupted = await run({ root, signal: controller.signal, onIncompatible: async entry => {
    const staged = await fakeStage(entry); controller.abort(); return staged;
  } });
  assert.equal(interrupted.exitCode, 130);
  assert.equal(interrupted.counts.converted, 0);
  assert.equal(probeWav(path.join(root, 'source.wav')).channels, 1);
  assert.ok(fs.existsSync(interrupted.listPath));
  const later = await run({ root, dryRun: true });
  assert.equal(later.counts.found, 2);
  assert.equal(later.counts.leftovers, 1);
  assert.equal(later.counts.failed, 1);
  assert.equal(later.counts.wouldConvert, 1);
  assert.equal(later.listPath, undefined);
  const events = rows(later.logPath);
  assert.ok(events.some(event => event.event === 'WAV LEFTOVER' && event.properties));
  assert.equal(events.filter(event => event.event === 'WAV FOUND').length, 2);
});

test('dry run never constructs a processed list or writes timestamps', async t => {
  const root = fixture(t);
  put(root, 'source.wav', wav({ channels: 1 }));
  const before = tree(root);
  const result = await run({ root, dryRun: true, listFactory: () => { throw new Error('Must not create list'); } });
  const after = tree(root); delete after[path.relative(root, result.logPath)];
  assert.equal(result.exitCode, 0);
  assert.equal(result.listPath, undefined);
  assert.deepEqual(after, before);
});

test('real interruption during FFmpeg keeps the original and records failure', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const file = put(root, 'source.wav', wav({ rate: 96000, frames: 96000 }));
  const original = fs.readFileSync(file);
  const controller = new AbortController();
  const result = await run({ root, ffmpeg, signal: controller.signal, onIncompatible: async (entry, options) => {
    const pending = stageValidatedConversion(entry, options);
    controller.abort();
    return pending;
  } });
  assert.equal(result.exitCode, 130);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(result.counts.converted, 0);
  assert.equal(latest(result.listPath)[0].outcome, 'FAILED');
});

function alterStagedRate(file) {
  const bytes = fs.readFileSync(file);
  bytes.writeUInt32LE(48000, 24);
  bytes.writeUInt32LE(48000 * 6, 28);
  fs.writeFileSync(file, bytes);
}

test('changes during final audio validation cannot become the replacement baseline', { skip: !ffmpeg }, async t => {
  const root = fixture(t);
  const file = put(root, 'source.wav', wav({ channels: 1, frames: 4410 }));
  const original = fs.readFileSync(file);
  let modified = false;
  const result = await run({ root, ffmpeg, onIncompatible: (entry, options) => stageValidatedConversion(entry, {
    ...options,
    execute: async (args, executeOptions) => {
      await executeFFmpeg(args, executeOptions);
      const input = args[args.indexOf('-i') + 1];
      if (input.endsWith('.tmp')) { alterStagedRate(input); modified = true; }
    },
  }) });
  assert.equal(modified, true);
  assert.equal(result.exitCode, 1);
  assert.equal(result.counts.converted, 0);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.match(fs.readFileSync(result.logPath, 'utf8'), /changed/i);
});

test('changes at the metadata success event or before stage return block replacement', { skip: !ffmpeg }, async t => {
  for (const when of ['event', 'return']) {
    const root = fixture(t);
    const file = put(root, 'source.wav', wav({ channels: 1, frames: 4410 }));
    const original = fs.readFileSync(file);
    const result = await run({ root, ffmpeg,
      loggerFactory: directory => {
        const logger = new RunLog(directory); const write = logger.write.bind(logger);
        logger.write = (event, fields) => {
          write(event, fields);
          if (when === 'event' && event === 'METADATA VALIDATED') alterStagedRate(fields.convertedPath);
        };
        return logger;
      },
      onIncompatible: async (entry, options) => {
        const staged = await stageValidatedConversion(entry, options);
        if (when === 'return') alterStagedRate(staged.outputPath);
        return staged;
      },
    });
    assert.equal(result.exitCode, 1, when);
    assert.equal(result.counts.converted, 0, when);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.match(fs.readFileSync(result.logPath, 'utf8'), /changed/i);
  }
});
