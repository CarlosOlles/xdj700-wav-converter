import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run, RunLog } from '../src/run.js';
import { CompatibilityReport, PROJECT_DIRECTORY, serializeReport } from '../src/report.js';
import { convertedPath } from '../src/convert.js';
import { ProcessedList, fingerprint } from '../src/processed-list.js';
import { probeWav } from '../src/wav.js';
import { wav, chunk, put, tree } from './fixtures.js';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function options(t) {
  const base = fixture(t); const root = path.join(base, 'library'); fs.mkdirSync(root);
  return { root, logDirectory: path.join(base, 'logs'), reportDirectory: path.join(base, 'reports') };
}
// Independent CSV reader handles quoted CR/LF and doubled quotes, not line splitting.
function parse(text) {
  const records = []; let row = []; let field = ''; let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { field += '"'; index++; }
      else quoted = !quoted;
    } else if (!quoted && char === ',') { row.push(field); field = ''; }
    else if (!quoted && char === '\n') { row.push(field.replace(/\r$/, '')); records.push(row); row = []; field = ''; }
    else field += char;
  }
  assert.equal(quoted, false);
  const [header, ...body] = records;
  return body.map(record => Object.fromEntries(header.map((key, index) => [key, record[index]])));
}
function htmlData(file) {
  const html = fs.readFileSync(file, 'utf8');
  const script = html.match(/<script\b(?=[^>]*\bid="report-data")(?=[^>]*\btype="application\/json")[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(script, 'Self-contained structured data must be present');
  return JSON.parse(script[1]);
}
function rows(result) {
  const csv = parse(fs.readFileSync(result.reportPath, 'utf8'));
  const { rows: embedded, context } = htmlData(result.htmlPath);
  assert.equal(embedded.length, csv.length);
  assert.ok(Number.isInteger(context.snapshot_revision) && context.snapshot_revision > 0);
  assert.ok(Number.isFinite(Date.parse(context.snapshot_at)));
  for (let index = 0; index < csv.length; index++) {
    const values = { ...context, ...embedded[index] };
    for (const [key, value] of Object.entries(csv[index])) {
      const expected = values[key] == null ? 'null' : typeof values[key] === 'object' ? JSON.stringify(values[key]) : String(values[key]);
      assert.equal(value, expected, `HTML/CSV agreement for ${key} at row ${index}`);
    }
  }
  return csv;
}
async function fakeStage(entry) {
  const outputPath = convertedPath(entry.file);
  fs.writeFileSync(outputPath, wav({ bits: 24, frames: entry.properties.frames }), { flag: 'wx' });
  return { outputPath, audioValidated: true, metadataValidated: true, validatedFingerprint: fingerprint(outputPath) };
}
function injectReport(callback) {
  return file => {
    const report = new CompatibilityReport(file); const write = report.write.bind(report);
    report.write = (records, context) => { callback(records, context, report); write(records, context); };
    return report;
  };
}
function metadata() {
  const body = Buffer.from('\0image/png\0\x03Cover\0small image payload');
  const frame = Buffer.alloc(10); frame.write('APIC'); frame.writeUInt32BE(body.length, 4);
  const size = body.length + frame.length; const header = Buffer.from([73, 68, 51, 3, 0, 0, 0, 0, 0, size]);
  return [
    chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('Title, "quoted"\n音\0'))])),
    chunk('id3 ', Buffer.concat([header, frame, body])), chunk('Xtra', Buffer.from([0, 255, 34, 1])),
  ];
}

test('CSV quotes unusual paths and text, and distinguishes unavailable, false and zero', () => {
  const text = serializeReport([{ relative_path: 'folder/音, "track"\n.wav', conversion_attempted: false, frame_count: 0, duration_seconds: null, descriptive_tags: [{ value: 'quoted,"\r\ntext' }] }], { run_id: 'run' });
  const [row] = parse(text);
  assert.equal(row.relative_path, 'folder/音, "track"\n.wav');
  assert.equal(row.conversion_attempted, 'false'); assert.equal(row.frame_count, '0'); assert.equal(row.duration_seconds, 'null');
  assert.deepEqual(JSON.parse(row.descriptive_tags), [{ value: 'quoted,"\r\ntext' }]);
});

test('initial full report is durable before staging and retains original properties after replacement', async t => {
  const settings = options(t);
  put(settings.root, 'one/duplicate.wav', wav({ channels: 1 }));
  put(settings.root, 'two/duplicate.wav', wav({ channels: 1, bits: 32 }));
  put(settings.root, 'compatible.wav', wav()); put(settings.root, 'corrupt.wav', Buffer.from('broken'));
  put(settings.root, 'ignored.mp3', Buffer.from('ignored'));
  const result = await run({ ...settings, onIncompatible: async entry => {
    const directory = path.join(settings.reportDirectory, fs.readdirSync(settings.reportDirectory)[0]);
    const current = rows({ reportPath: path.join(directory, 'compatibility.csv'), htmlPath: path.join(directory, 'report.html') });
    assert.equal(current.length, 3); assert.ok(current.every(row => row.inspection_complete === 'true'));
    assert.equal(current.filter(row => row.compatibility === 'INCOMPATIBLE').length, 2);
    return fakeStage(entry);
  } });
  assert.equal(result.counts.converted, 2); assert.equal(result.counts.uninspectable, 1);
  const report = rows(result); assert.equal(report.length, 3);
  const successful = report.filter(row => row.compatibility === 'INCOMPATIBLE');
  assert.deepEqual(successful.map(row => row.valid_bit_depth), ['16', '32']);
  for (const row of successful) {
    assert.equal(row.channels, '1'); assert.equal(row.outcome, 'REPLACED');
    assert.equal(row.conversion_attempted, 'true'); assert.equal(row.converted_correctly, 'true'); assert.equal(row.failed, 'false');
    assert.equal(row.audio_validation, 'PASSED'); assert.equal(row.metadata_validation, 'PASSED'); assert.equal(row.replacement, 'PASSED');
    assert.equal(probeWav(row.absolute_path).channels, 2); assert.equal(row.output_path, row.absolute_path);
    assert.equal(row.run_id, result.runId); assert.ok(row.started_at && row.ended_at);
  }
  const corrupt = report.find(row => row.compatibility === 'UNKNOWN');
  assert.equal(corrupt.file_size, '6'); assert.equal(corrupt.sample_rate, 'null');
  assert.equal(corrupt.failed, 'true'); assert.equal(corrupt.conversion_attempted, 'false'); assert.equal(corrupt.failure_phase, 'inspection');
});

test('dry report describes metadata/artwork and partial inspection without touching library contents or timestamps', async t => {
  const settings = options(t);
  put(settings.root, '音, track.wav', wav({ channels: 1, chunks: metadata() }));
  const malformed = wav({ channels: 1 }); malformed.writeUInt16LE(3, 32);
  put(settings.root, 'bad alignment.wav', malformed);
  const before = tree(settings.root);
  const result = await run({ ...settings, dryRun: true, onIncompatible: () => assert.fail('No dry conversion'), listFactory: () => assert.fail('No dry journal') });
  assert.deepEqual(tree(settings.root), before); assert.equal(result.listPath, undefined);
  assert.equal(fs.readdirSync(settings.reportDirectory).length, 1);
  assert.deepEqual(fs.readdirSync(result.runDirectory).sort(), ['compatibility.csv', 'execution.log', 'report.html']);
  assert.equal(fs.existsSync(settings.logDirectory), false);
  const report = rows(result); const row = report.find(row => row.compatibility === 'INCOMPATIBLE');
  assert.equal(row.outcome, 'WOULD CONVERT'); assert.equal(row.conversion_attempted, 'false'); assert.equal(row.converted_correctly, 'false');
  assert.equal(JSON.parse(row.descriptive_tags)[0].value, 'Title, "quoted"\n音');
  assert.deepEqual(JSON.parse(row.artwork), [{ source: 'ID3/APIC', mime_type: 'image/png', picture_type: 3, description: 'Cover', data_bytes: 19 }]);
  assert.ok(JSON.parse(row.chunk_inventory).some(item => item.id === 'Xtra' && item.size === 4));
  assert.match(row.unavailable_fields, /Xtra.*inventory only/); assert.ok(!row.artwork.includes('small image payload'));
  const bad = report.find(row => row.compatibility === 'UNKNOWN');
  assert.equal(bad.channels, '1'); assert.equal(bad.sample_rate, '44100'); assert.equal(bad.block_alignment, '3'); assert.match(bad.failure_reason, /alignment/);
});

test('project defaults create distinct UTC run folders from another working directory and print the entry point', t => {
  const directory = fixture(t); const library = path.join(directory, 'songs'); put(library, 'mono.wav', wav({ channels: 1 }));
  const cli = path.join(PROJECT_DIRECTORY, 'wav-converter.js'); const folders = []; let previous;
  for (let index = 0; index < 2; index++) {
    const result = spawnSync(process.execPath, [cli, library, '--dry-run'], { cwd: directory, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split(/\r?\n/); const log = lines.find(line => line.startsWith('Log: ')).slice(5); const report = lines.find(line => line.startsWith('Report: ')).slice(8);
    const runDirectory = path.dirname(report); const htmlPath = path.join(runDirectory, 'report.html');
    assert.equal(path.dirname(runDirectory), path.join(PROJECT_DIRECTORY, 'target', 'reports'));
    assert.match(path.basename(runDirectory), /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}Z_[a-f0-9-]+$/);
    assert.equal(log, path.join(runDirectory, 'execution.log')); assert.equal(path.basename(report), 'compatibility.csv');
    assert.ok(lines.some(line => line.endsWith(runDirectory)), 'CLI prints the run folder');
    assert.ok(lines.some(line => line.endsWith(htmlPath)), 'CLI prints the HTML entry point');
    assert.deepEqual(fs.readdirSync(runDirectory).sort(), ['compatibility.csv', 'execution.log', 'report.html']);
    assert.equal(rows({ reportPath: report, htmlPath })[0].mode, 'DRY RUN');
    if (previous) assert.deepEqual(tree(folders[0]), previous, 'Earlier run remains untouched');
    folders.push(runDirectory); previous = tree(runDirectory);
    t.after(() => fs.rmSync(runDirectory, { recursive: true, force: true }));
  }
  assert.equal(new Set(folders).size, 2); assert.deepEqual(fs.readdirSync(library), ['mono.wav']);
});

test('report outcomes distinguish conversion, audio, metadata and replacement failures', async t => {
  for (const phase of ['conversion', 'audio-validation', 'metadata', 'replacement']) {
    const settings = options(t); const file = put(settings.root, 'mono.wav', wav({ channels: 1 })); const before = fs.readFileSync(file);
    const failure = () => { throw Object.assign(new Error(`Simulated ${phase} error`), { phase }); };
    const result = await run({ ...settings, onIncompatible: phase === 'replacement' ? fakeStage : failure, ...(phase === 'replacement' ? { replaceFile: failure } : {}) });
    const [row] = rows(result);
    assert.equal(result.exitCode, 1); assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(row.conversion_attempted, 'true'); assert.equal(row.converted_correctly, 'false'); assert.equal(row.failed, 'true');
    assert.equal(row.failure_phase, phase); assert.equal(row.outcome, 'FAILED');
    if (phase === 'audio-validation') assert.equal(row.audio_validation, 'FAILED');
    if (phase === 'metadata') assert.equal(row.metadata_validation, 'FAILED');
    if (phase === 'replacement') assert.equal(row.replacement, 'FAILED');
  }
});

test('report failure during initial inspection blocks conversion and preserves partial completeness', async t => {
  const settings = options(t); put(settings.root, 'a.wav', wav({ channels: 1 })); put(settings.root, 'b.wav', wav({ channels: 1 }));
  let fail = true;
  const result = await run({ ...settings, onIncompatible: () => assert.fail('Must not stage'), reportFactory: injectReport(records => {
    if (records.length && fail) { fail = false; throw new Error('Initial report disk-full'); }
  }) });
  assert.equal(result.exitCode, 1); assert.equal(result.listPath, undefined); assert.match(result.error, /report.*disk-full/);
  const [row] = rows(result); assert.equal(row.inspection_complete, 'false'); assert.equal(row.conversion_attempted, 'false'); assert.equal(row.failed, 'false');
  assert.equal(row.outcome, 'NOT ATTEMPTED - AUDIT STOP'); assert.equal(probeWav(path.join(settings.root, 'a.wav')).channels, 1);
});

test('report failures at attempted, validated and replacing gates stop further work and retain originals', async t => {
  for (const outcome of ['ATTEMPTED', 'VALIDATED', 'VALIDATED - REPLACING']) {
    const settings = options(t); put(settings.root, 'a.wav', wav({ channels: 1 })); put(settings.root, 'b.wav', wav({ channels: 1 }));
    let fail = true; let stages = 0;
    const result = await run({ ...settings, onIncompatible: entry => { stages++; return fakeStage(entry); }, reportFactory: injectReport(records => {
      if (fail && records.some(row => row.outcome === outcome)) { fail = false; throw new Error(`Report ${outcome} failure`); }
    }) });
    assert.equal(result.exitCode, 1); assert.equal(result.counts.converted, 0);
    if (outcome === 'ATTEMPTED') assert.equal(stages, 0);
    for (const name of ['a.wav', 'b.wav']) assert.equal(probeWav(path.join(settings.root, name)).channels, 1);
    assert.ok(rows(result).every(row => row.converted_correctly === 'false'));
  }
});

test('post-replacement and final report errors retain actual success and mark audit failure', async t => {
  for (const when of ['replacement', 'final']) {
    const settings = options(t); put(settings.root, 'a.wav', wav({ channels: 1 })); put(settings.root, 'b.wav', wav({ channels: 1 }));
    let fail = true;
    const result = await run({ ...settings, onIncompatible: fakeStage, reportFactory: injectReport((records, context) => {
      if (fail && (when === 'replacement' ? records.some(row => row.outcome === 'REPLACED') : context.ended_at)) {
        fail = false; throw new Error('Post-replacement report error');
      }
    }) });
    assert.equal(result.exitCode, 1); assert.equal(result.counts.converted, when === 'replacement' ? 1 : 2);
    const replaced = rows(result).filter(row => row.converted_correctly === 'true'); assert.equal(replaced.length, result.counts.converted);
    for (const row of replaced) { assert.equal(row.failed, 'true'); assert.equal(row.outcome, 'REPLACED WITH AUDIT ERROR'); assert.equal(row.replacement, 'PASSED'); }
  }
});

test('interruption separates unattempted rows from validated stages and marks partial inspection', async t => {
  for (const when of ['inspection', 'conversion']) {
    const settings = options(t); put(settings.root, 'a.wav', wav({ channels: 1 })); put(settings.root, 'b.wav', wav({ channels: 1 }));
    const controller = new AbortController();
    const result = await run({ ...settings, signal: controller.signal,
      reportFactory: injectReport(records => { if (when === 'inspection' && records.length === 1) controller.abort(); }),
      onIncompatible: async entry => { const staged = await fakeStage(entry); controller.abort(); return staged; },
    });
    assert.equal(result.exitCode, 130); assert.equal(result.counts.converted, 0);
    const report = rows(result); assert.ok(report.every(row => row.run_status === 'INTERRUPTED'));
    assert.equal(report[0].inspection_complete, when === 'inspection' ? 'false' : 'true');
    if (when === 'inspection') { assert.equal(report.length, 1); assert.equal(report[0].failed, 'false'); assert.equal(report[0].conversion_attempted, 'false'); }
    else { assert.equal(report[0].outcome, 'INTERRUPTED'); assert.equal(report[0].conversion_attempted, 'true'); assert.equal(report[1].conversion_attempted, 'false'); assert.equal(report[1].failed, 'false'); }
  }
});

test('atomic report update preserves its previous usable CSV when the rename fails', t => {
  const directory = fixture(t); const file = path.join(directory, 'report.csv'); const report = new CompatibilityReport(file);
  report.write([{ relative_path: 'original.wav' }], { run_id: 'run' }); const before = fs.readFileSync(file);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === file) throw new Error('Disk error'); return rename(from, to); });
  assert.throws(() => report.write([{ relative_path: 'changed.wav' }], { run_id: 'run' }), /Disk error/);
  assert.deepEqual(fs.readFileSync(file), before); assert.deepEqual(fs.readdirSync(directory).sort(), ['report.csv', 'report.html']);
});

test('final log failure is reflected in the report without losing successful replacement', async t => {
  const settings = options(t); put(settings.root, 'a.wav', wav({ channels: 1 }));
  const result = await run({ ...settings, onIncompatible: fakeStage, loggerFactory: directory => {
    const logger = new RunLog(directory); const write = logger.write.bind(logger);
    logger.write = (event, fields) => { if (event === 'RUN END') throw new Error('Final log failure'); write(event, fields); };
    return logger;
  } });
  const [row] = rows(result); assert.equal(result.exitCode, 1); assert.equal(result.counts.converted, 1);
  assert.equal(row.converted_correctly, 'true'); assert.equal(row.failed, 'true'); assert.equal(row.failure_phase, 'audit');
});

test('source changes after initial inspection cannot become the conversion baseline', async t => {
  const settings = options(t); const file = put(settings.root, 'a.wav', wav({ channels: 1 }));
  const changed = wav({ channels: 1 }); changed[44] = 12; let modified = false;
  const result = await run({ ...settings, onIncompatible: () => assert.fail('Changed original must not reach staging'), reportFactory: injectReport((records, context) => {
    if (context.inspection_complete && !modified) { fs.writeFileSync(file, changed); modified = true; }
  }) });
  assert.equal(result.exitCode, 1); assert.equal(result.counts.converted, 0); assert.deepEqual(fs.readFileSync(file), changed);
  assert.match(rows(result)[0].failure_reason, /changed/);
});

test('real conversion preserves initial CSV properties and descriptive metadata', { skip: !process.env.FFMPEG_PATH }, async t => {
  const settings = options(t);
  const chunks = [chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from('Initial title\0'))]))];
  const file = put(settings.root, 'source.wav', wav({ bits: 32, rate: 48000, frames: 4800, channels: 1, chunks }));
  const originalSize = fs.statSync(file).size;
  const result = await run({ ...settings, ffmpeg: process.env.FFMPEG_PATH });
  assert.equal(result.exitCode, 0, result.error); const [row] = rows(result);
  assert.equal(row.valid_bit_depth, '32'); assert.equal(row.sample_rate, '48000'); assert.equal(row.channels, '1'); assert.equal(row.file_size, String(originalSize));
  assert.equal(row.outcome, 'REPLACED'); assert.equal(row.converted_correctly, 'true');
  assert.equal(JSON.parse(row.descriptive_tags)[0].value, 'Initial title');
  assert.equal(probeWav(file).sampleRate, 44100); assert.equal(probeWav(file).bitDepth, 24);
});

test('simultaneous executions create independent run folders and preserve prior files', async t => {
  const settings = options(t); put(settings.root, 'mono.wav', wav({ channels: 1 }));
  const results = await Promise.all(Array.from({ length: 4 }, () => run({ ...settings, dryRun: true })));
  assert.equal(new Set(results.map(result => result.runDirectory)).size, 4);
  for (const result of results) {
    assert.equal(result.exitCode, 0); assert.equal(rows(result)[0].outcome, 'WOULD CONVERT');
    assert.deepEqual(fs.readdirSync(result.runDirectory).sort(), ['compatibility.csv', 'execution.log', 'report.html']);
    assert.equal(path.basename(result.runDirectory), result.runId);
  }
});

test('zero relevant songs still produce complete offline run context and no journal', async t => {
  for (const dryRun of [false, true]) {
    const settings = options(t); put(settings.root, 'compatible.wav', wav()); put(settings.root, 'ignored.mp3', Buffer.from('ignored'));
    const before = tree(settings.root); const result = await run({ ...settings, dryRun });
    assert.equal(result.exitCode, 0); assert.deepEqual(rows(result), []); assert.deepEqual(tree(settings.root), before);
    const { context } = htmlData(result.htmlPath);
    assert.equal(context.run_status, 'COMPLETED'); assert.equal(context.inspection_complete, true); assert.equal(context.audit_complete, true);
    assert.equal(context.mode, dryRun ? 'DRY RUN' : 'NORMAL'); assert.ok(context.ended_at);
    assert.deepEqual(fs.readdirSync(result.runDirectory).sort(), ['compatibility.csv', 'execution.log', 'report.html']);
  }
});

test('persistent CSV or HTML snapshot failures preserve the previous file and expose stale revisions', async t => {
  for (const artifact of ['compatibility.csv', 'report.html']) {
    for (const gate of ['ATTEMPTED', 'VALIDATED - REPLACING', 'REPLACED']) {
      const settings = options(t); put(settings.root, 'a.wav', wav({ channels: 1 })); put(settings.root, 'b.wav', wav({ channels: 1 }));
      let failed = false; let prior; let target; let stages = 0;
      const result = await run({ ...settings, onIncompatible: entry => { stages++; return fakeStage(entry); }, reportFactory: file => {
        const report = new CompatibilityReport(file); const write = report.write.bind(report); const snapshot = report.writeSnapshot.bind(report);
        report.write = (records, context) => {
          if (records.some(row => row.outcome === gate)) failed = true;
          return write(records, context);
        };
        report.writeSnapshot = (file, text) => {
          if (path.basename(file) === artifact && failed) {
            if (!prior) { prior = fs.readFileSync(file); target = file; }
            throw new Error(`Persistent ${artifact} failure`);
          }
          return snapshot(file, text);
        };
        return report;
      } });
      assert.equal(result.exitCode, 1); assert.match(result.error, /Persistent/);
      assert.deepEqual(fs.readFileSync(target), prior, 'The prior snapshot survives every failed update');
      assert.ok(!fs.readdirSync(result.runDirectory).some(name => name.endsWith('.tmp')));
      const csv = parse(fs.readFileSync(result.reportPath, 'utf8')); const html = htmlData(result.htmlPath);
      assert.equal(probeWav(path.join(settings.root, 'b.wav')).channels, 1, 'Further replacements stop');
      assert.equal(result.counts.converted, gate === 'REPLACED' ? 1 : 0);
      if (gate !== 'REPLACED') assert.equal(probeWav(path.join(settings.root, 'a.wav')).channels, 1);
      if (gate === 'ATTEMPTED') assert.equal(stages, 0, 'No converter starts after failed audit snapshot');
      assert.equal(html.context.run_status, 'IN PROGRESS', 'Last successful HTML must not claim a completed run');
      assert.equal(html.context.ended_at, null);
      if (artifact === 'report.html') {
        assert.ok(Number(csv[0].snapshot_revision) > html.context.snapshot_revision, 'Partial multi-file write exposes different revisions');
        assert.equal(csv[0].audit_complete, 'false');
        if (gate === 'REPLACED') { assert.equal(csv[0].converted_correctly, 'true'); assert.equal(csv[0].failed, 'true'); }
      } else {
        assert.equal(Number(csv[0].snapshot_revision), html.context.snapshot_revision);
      }
    }
  }
});

test('HTML rename failure is atomic and flushed transient snapshots are removed', t => {
  const directory = fixture(t); const file = path.join(directory, 'compatibility.csv'); const report = new CompatibilityReport(file);
  report.write([{ relative_path: 'original.wav' }], { run_id: 'run' }); const before = fs.readFileSync(report.htmlPath);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === report.htmlPath) throw new Error('HTML rename error'); return rename(from, to); });
  assert.throws(() => report.write([{ relative_path: 'changed.wav' }], { run_id: 'run' }), /HTML rename error/);
  assert.deepEqual(fs.readFileSync(report.htmlPath), before);
  const csv = parse(fs.readFileSync(file, 'utf8')); const html = htmlData(report.htmlPath);
  assert.ok(Number(csv[0].snapshot_revision) > html.context.snapshot_revision);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['compatibility.csv', 'report.html']);
});

test('journal intent failure never becomes an attempted conversion in either report', async t => {
  const settings = options(t); put(settings.root, 'a.wav', wav({ channels: 1 })); put(settings.root, 'b.wav', wav({ channels: 1 }));
  const before = tree(settings.root);
  const result = await run({ ...settings, onIncompatible: () => assert.fail('Failed intent cannot start conversion'), listFactory: file => {
    const list = new ProcessedList(file); list.append = () => { throw new Error('Journal intent disk-full'); }; return list;
  } });
  assert.equal(result.exitCode, 1); assert.deepEqual(tree(settings.root), before);
  const report = rows(result); assert.equal(report.length, 2);
  assert.ok(report.every(row => row.conversion_attempted === 'false' && row.converted_correctly === 'false'));
  assert.equal(report[0].failure_phase, 'audit'); assert.equal(report[1].outcome, 'NOT ATTEMPTED - AUDIT STOP');
  assert.equal(htmlData(result.htmlPath).context.audit_complete, false);
});

test('unsafe metadata survives CSV and HTML serialization exactly without a script breakout', async t => {
  const settings = options(t); const dangerous = '音, "quoted"\n</script><script>globalThis.reportAttack=true</script>&\u2028\u2029';
  put(settings.root, 'one/音, duplicate.wav', wav({ channels: 1, chunks: [chunk('LIST', Buffer.concat([Buffer.from('INFO'), chunk('INAM', Buffer.from(dangerous + '\0'))]))] }));
  put(settings.root, 'two/音, duplicate.wav', wav({ channels: 1 }));
  const result = await run({ ...settings, dryRun: true }); const report = rows(result);
  assert.equal(result.exitCode, 0); assert.equal(report.length, 2); assert.notEqual(report[0].relative_path, report[1].relative_path);
  assert.equal(JSON.parse(report[0].descriptive_tags)[0].value, dangerous);
  const html = fs.readFileSync(result.htmlPath, 'utf8');
  assert.ok(!html.includes('</script><script>globalThis.reportAttack=true</script>'));
  assert.equal(htmlData(result.htmlPath).rows[0].descriptive_tags[0].value, dangerous);
});
