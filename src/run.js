import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { TARGET, probeWav, compatibility, classifyNonAudio } from './wav.js';
import { stageValidatedConversion } from './metadata.js';
import { checkFFmpeg, convertedPath } from './convert.js';
import { ProcessedList, fingerprint, statIdentity, assertIdentity, assertInsideRoot, assertFingerprint } from './processed-list.js';
import { replaceValidated } from './replace.js';
import { CompatibilityReport, PROJECT_DIRECTORY, inspectionRow } from './report.js';

export function snapshotWavs(root) {
  const files = [];
  const errors = [];
  function visit(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { errors.push({ path: path.relative(root, dir) || '.', error: error.message }); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      // Junctions are symbolic links in Node. Skip file links as well as directory links.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.wav') files.push(file);
    }
  }
  visit(root);
  return { files, errors };
}

export class RunLog {
  constructor(directory, basename = 'execution') {
    this.path = path.join(directory, `${basename}.log`);
    this.fd = fs.openSync(this.path, 'wx');
  }
  write(event, fields = {}) {
    const data = Buffer.from(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`, 'utf8');
    let offset = 0;
    while (offset < data.length) {
      const count = fs.writeSync(this.fd, data, offset, data.length - offset);
      if (!count) throw new Error('Log write made no progress');
      offset += count;
    }
    fs.fsyncSync(this.fd);
  }
  close() { fs.closeSync(this.fd); }
}

export async function run({ root, dryRun = false, logDirectory, reportDirectory, signal, ffmpeg, onIncompatible = stageValidatedConversion,
  checkConverter = onIncompatible === stageValidatedConversion ? checkFFmpeg : async () => {},
  loggerFactory = directory => new RunLog(directory), reportFactory = file => new CompatibilityReport(file),
  listFactory = file => new ProcessedList(file), replaceFile = fs.renameSync, removeFile = fs.unlinkSync }) {
  const counts = { found: 0, incompatible: 0, converted: 0, failed: 0, skipped: 0, uninspectable: 0, wouldConvert: 0, leftovers: 0, ignoredNonAudio: 0, removedNonAudio: 0, wouldRemoveNonAudio: 0 };
  let rawLogger;
  let logger;
  let list;
  let auditFailure;
  let fatalError;
  let converterError;
  let interrupted = false;
  let scanErrors = 0;
  let report;
  let runId;
  let runDirectory;
  let reportPath;
  let htmlPath;
  const reportRows = new Map();
  const context = { mode: dryRun ? 'DRY RUN' : 'NORMAL', started_at: new Date().toISOString(), ended_at: null, run_status: 'IN PROGRESS', inspection_complete: false, audit_complete: true, audit_error: null };
  const inspected = [];
  const sidecars = [];
  const staged = [];
  const attempts = new Map();
  const failedPaths = new Set();
  const replacedPaths = new Set();
  function required(kind, operation) {
    try { return operation(); }
    catch (cause) {
      const error = new Error(`Required ${kind} failed: ${cause.message}`);
      error.phase = 'audit';
      auditFailure ||= error;
      context.audit_complete = false;
      context.audit_error ||= error.message;
      throw error;
    }
  }
  function persist(row) {
    required('processed-list write', () => list.append(row));
    attempts.set(row.path, row);
  }
  function flushReport() {
    if (report) required('report write', () => report.write([...reportRows.values()], context));
  }
  function updateReport(relativePath, fields) {
    if (reportRows.has(relativePath)) {
      Object.assign(reportRows.get(relativePath), fields);
      flushReport();
    }
  }
  function failed(relativePath, error, phase, row) {
    failedPaths.add(relativePath); counts.failed = failedPaths.size;
    if (row && list) {
      try {
        persist({ ...row, outcome: replacedPaths.has(relativePath) ? 'REPLACED WITH AUDIT ERROR' : phase === 'replacement' ? 'REPLACEMENT FAILED' : 'FAILED', phase, error: error.message });
      } catch { /* The available log remains a second audit channel. */ }
    }
    try { logger.write('WAV FAILED', { path: relativePath, phase, error: error.message, replaced: replacedPaths.has(relativePath) }); }
    catch { /* A required-write failure already stops subsequent replacement. */ }
    const previous = reportRows.get(relativePath);
    if (previous) {
      const replaced = replacedPaths.has(relativePath);
      try {
        updateReport(relativePath, { failed: true, converted_correctly: replaced,
          outcome: replaced ? 'REPLACED WITH AUDIT ERROR' : phase === 'interruption' || signal?.aborted ? 'INTERRUPTED' : previous.conversion_attempted ? 'FAILED' : 'NOT ATTEMPTED - FAILED',
          failure_phase: phase, failure_reason: error.message,
          ...(phase === 'audio-validation' ? { audio_validation: 'FAILED' } : {}),
          ...(phase === 'metadata' ? { metadata_validation: 'FAILED' } : {}),
          ...(phase === 'replacement' ? { replacement: replaced ? 'PASSED' : 'FAILED' } : {}),
          ...(replaced ? { output_path: path.join(root, relativePath), replacement: 'PASSED' } : {}),
        });
      } catch { /* Preserve the last atomic report and use the other audit channels. */ }
    }
  }
  try {
    root = fs.realpathSync(path.resolve(root));
    if (!fs.statSync(root).isDirectory()) throw new Error('Root must be a directory');
    // The legacy programmatic logDirectory option is a fallback audit parent;
    // all artifacts still stay together in one exclusively created run folder.
    reportDirectory = path.resolve(reportDirectory || logDirectory || path.join(PROJECT_DIRECTORY, 'target', 'reports'));
    required('audit directory creation', () => {
      fs.mkdirSync(reportDirectory, { recursive: true });
      for (;;) {
        runId = `${context.started_at.replace('T', '_').replace(/[:.]/g, '-')}_${randomUUID()}`;
        runDirectory = path.join(reportDirectory, runId);
        try { fs.mkdirSync(runDirectory); break; }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
    });
    rawLogger = required('log creation', () => loggerFactory(runDirectory));
    reportPath = path.join(runDirectory, 'compatibility.csv');
    htmlPath = path.join(runDirectory, 'report.html');
    Object.assign(context, { run_id: runId, root });
    logger = { path: rawLogger.path, write: (event, fields) => {
      required('log write', () => rawLogger.write(event, fields));
      if (event === 'AUDIO VALIDATED') updateReport(fields.path, { audio_validation: 'PASSED' });
      if (event === 'METADATA VALIDATED') updateReport(fields.path, { metadata_validation: 'PASSED' });
    } };
    logger.write('RUN START', { runId, mode: context.mode, root, target: TARGET, runDirectory, reportPath, htmlPath });
    report = required('report creation', () => reportFactory(reportPath, htmlPath));
    flushReport();
    const snapshot = snapshotWavs(root);
    counts.found = snapshot.files.length;
    for (const file of snapshot.files) logger.write('WAV FOUND', { path: path.relative(root, file) });
    for (const error of snapshot.errors) { logger.write('SCAN FAILED', error); scanErrors++; }
    for (const file of snapshot.files) {
      await setImmediate(); // Let the CLI receive SIGINT between read-only inspections.
      if (signal?.aborted) { interrupted = true; break; }
      const relativePath = path.relative(root, file);
      const leftover = / - wav Converted\.wav$/i.test(path.basename(file));
      if (leftover) counts.leftovers++;
      let properties = {};
      let sourceStat;
      let inspectionIdentity;
      try {
        assertInsideRoot(file, root);
        sourceStat = fs.statSync(file);
        inspectionIdentity = statIdentity(fs.lstatSync(file, { bigint: true }));
        const nonAudio = classifyNonAudio(file);
        if (nonAudio) {
          const sourceFingerprint = fingerprint(file, root);
          assertIdentity(file, inspectionIdentity, 'Original');
          counts.ignoredNonAudio++;
          if (leftover) counts.leftovers--;
          logger.write('WAV IGNORED NON-AUDIO', { path: relativePath, ...nonAudio, action: 'Excluded from audio conversion; queued for sidecar removal' });
          if (dryRun) {
            logger.write('WOULD REMOVE SIDECAR', { path: relativePath, reason: nonAudio.reason });
            counts.wouldRemoveNonAudio++;
          } else sidecars.push({ file, relativePath, sourceFingerprint });
          continue;
        }
        properties = probeWav(file, properties);
        assertIdentity(file, inspectionIdentity, 'Original');
      }
      catch (error) {
        if (auditFailure) throw auditFailure;
        counts.uninspectable++;
        reportRows.set(relativePath, inspectionRow({ file, relativePath, sourceStat, properties }));
        failed(relativePath, error, 'inspection');
        if (leftover) logger.write('WAV LEFTOVER', { path: relativePath, properties: null, compatible: null, error: error.message, action: 'Preserved; inspect manually before retrying' });
        if (auditFailure) throw auditFailure;
        continue;
      }
      const decision = compatibility(properties);
      if (properties.containerAnomaly) logger.write('WAV CONTAINER REPAIR REQUIRED', { path: relativePath, anomaly: properties.containerAnomaly, action: 'Normalize a disposable input only; original remains unchanged until verified replacement' });
      const entry = { file, relativePath, properties, sourceStat, inspectionIdentity, leftover, ...decision };
      inspected.push(entry);
      if (decision.compatible) {
        counts.skipped++;
        logger.write('WAV SKIPPED', { path: relativePath, properties, compatible: true, reasons: [] });
      } else {
        counts.incompatible++;
        reportRows.set(relativePath, inspectionRow(entry));
        flushReport();
        logger.write('WAV NOT COMPATIBLE', { path: relativePath, properties, compatible: false, reasons: decision.reasons });
      }
      if (leftover) {
        logger.write('WAV LEFTOVER', { path: relativePath, properties, ...decision, action: 'Preserved; inspect manually before retrying' });
        failed(relativePath, new Error('Leftover converted filename is reserved; inspect it manually before retrying'), 'leftover');
        if (auditFailure) throw auditFailure;
        continue;
      }
      if (decision.compatible) continue;
      if (dryRun) {
        counts.wouldConvert++;
        updateReport(relativePath, { outcome: 'WOULD CONVERT' });
        logger.write('WOULD CONVERT', { path: relativePath, target: TARGET });
      }
    }
    interrupted ||= Boolean(signal?.aborted);
    context.inspection_complete = !interrupted && scanErrors === 0;
    // Persist the complete original inspection before deleting sidecars or converting audio.
    flushReport();
    if (!dryRun && !interrupted && inspected.some(item => !item.compatible && !item.leftover)) {
      try { await checkConverter({ ffmpeg, signal }); }
      catch (error) {
        if (signal?.aborted) interrupted = true;
        else {
          converterError = error;
          logger.write('FFMPEG NOT READY', { error: error.message, action: 'Stopped before sidecar removal and conversion' });
          throw error;
        }
      }
    }
    if (!dryRun && !interrupted) {
      for (const { file, relativePath, sourceFingerprint } of sidecars) {
        await setImmediate();
        if (signal?.aborted) { interrupted = true; break; }
        try {
          logger.write('SIDECAR REMOVAL START', { path: relativePath });
          // Bind deletion to the classified bytes and identity, inside this root.
          // These immediate checks do not lock out concurrent filesystem writers.
          assertFingerprint(file, sourceFingerprint, root, 'Sidecar');
          if (!classifyNonAudio(file)) throw new Error('File is no longer a verified AppleDouble sidecar');
          assertIdentity(file, sourceFingerprint, 'Sidecar');
          if (signal?.aborted) { interrupted = true; break; }
          removeFile(file);
          counts.removedNonAudio++;
          logger.write('SIDECAR REMOVED', { path: relativePath, kind: 'APPLEDOUBLE_V2' });
        } catch (error) {
          failed(relativePath, error, error.phase || 'sidecar-removal');
          if (auditFailure) throw auditFailure;
        }
      }
    }
    if (!dryRun && !interrupted) {
      for (const entry of inspected.filter(item => !item.compatible && !item.leftover)) {
        await setImmediate();
        if (signal?.aborted) { interrupted = true; break; }
        const { file, relativePath, sourceStat, inspectionIdentity } = entry;
        let row;
        try {
          if (auditFailure) throw auditFailure;
          if (!list) list = required('processed-list creation', () => listFactory(path.join(runDirectory, 'processed.jsonl')));
          row = { path: relativePath, originalFilename: path.basename(file), convertedPath: path.relative(root, convertedPath(file)), outcome: 'ATTEMPTED' };
          persist(row);
          // The attempt starts with persisted journal intent, before source checks/staging.
          updateReport(relativePath, { conversion_attempted: true, outcome: 'ATTEMPTED', staged_path: convertedPath(file) });
          entry.sourceFingerprint = fingerprint(file, root);
          assertIdentity(file, inspectionIdentity, 'Original');
          const output = await onIncompatible(entry, { logger, signal, root, ffmpeg });
          if (auditFailure) throw auditFailure;
          if (output?.audioValidated !== true || output?.metadataValidated !== true || !output.validatedFingerprint || output.outputPath !== convertedPath(file)) throw new Error('Both audio and metadata validation bound to a fingerprint are required for the expected staged output');
          assertFingerprint(file, entry.sourceFingerprint, root, 'Original');
          assertFingerprint(output.outputPath, output.validatedFingerprint, root, 'Staged output');
          const outputFingerprint = output.validatedFingerprint;
          row = { ...row, outcome: 'VALIDATED', audioValidated: true, metadataValidated: true,
            sourceFingerprint: entry.sourceFingerprint, outputFingerprint,
            timestamps: { atimeMs: sourceStat.atimeMs, mtimeMs: sourceStat.mtimeMs } };
          persist(row);
          updateReport(relativePath, { outcome: 'VALIDATED', audio_validation: 'PASSED', metadata_validation: 'PASSED' });
          staged.push(output);
        } catch (error) {
          failed(relativePath, error, error.phase || 'conversion', row);
          if (auditFailure) throw auditFailure;
        }
      }
    }
    interrupted ||= Boolean(signal?.aborted);
    if (!dryRun && list && !interrupted) {
      // The persisted list, not the in-memory staged array, selects replacements.
      const records = required('processed-list read', () => list.readLatest());
      for (const row of records.filter(record => record.outcome === 'VALIDATED')) {
        await setImmediate();
        if (signal?.aborted) { interrupted = true; break; }
        try {
          if (auditFailure) throw auditFailure;
          persist({ ...row, outcome: 'REPLACING' });
          updateReport(row.path, { outcome: 'VALIDATED - REPLACING', replacement: 'IN PROGRESS' });
          logger.write('REPLACEMENT START', { path: row.path, convertedPath: row.convertedPath });
          replaceValidated(row, { root, signal, replaceFile });
          replacedPaths.add(row.path); counts.converted = replacedPaths.size;
          // Capture reality in memory before any subsequent audit operation can fail.
          Object.assign(reportRows.get(row.path), { converted_correctly: true, outcome: 'REPLACED', replacement: 'PASSED', output_path: path.join(root, row.path) });
          persist({ ...row, outcome: 'REPLACED' });
          flushReport();
          logger.write('WAV CONVERTED', { path: row.path, convertedPath: row.convertedPath, audioValidated: true, metadataValidated: true, replacement: 'atomic same-directory rename' });
        } catch (error) {
          failed(row.path, error, error.phase || 'replacement', row);
          if (auditFailure) throw auditFailure;
        }
      }
    }
  } catch (error) { fatalError = error.message; }
  interrupted ||= Boolean(signal?.aborted);
  for (const row of reportRows.values()) {
    if (!row.conversion_attempted && !row.failed && (interrupted || fatalError || auditFailure)) {
      if (interrupted) row.outcome = 'INTERRUPTED - NOT ATTEMPTED';
      else if (converterError && !auditFailure) Object.assign(row, { outcome: 'NOT ATTEMPTED - FFMPEG NOT READY', failure_reason: converterError.message });
      else row.outcome = 'NOT ATTEMPTED - AUDIT STOP';
    }
  }
  for (const [relativePath, row] of attempts) {
    if (!replacedPaths.has(relativePath) && !failedPaths.has(relativePath)) {
      failed(relativePath, new Error(interrupted ? 'Interrupted before replacement; original and staged output retained' : 'Required audit failure prevented replacement; original and staged output retained'), interrupted ? 'interruption' : 'audit', row);
    }
  }
  function endingAuditFailure(error) {
    fatalError ||= error.message;
    context.audit_complete = false;
    context.audit_error ||= error.message;
    context.run_status = interrupted ? 'INTERRUPTED' : 'COMPLETED WITH ERRORS';
    for (const relativePath of replacedPaths) {
      if (!failedPaths.has(relativePath)) {
        failedPaths.add(relativePath);
        Object.assign(reportRows.get(relativePath), { failed: true, outcome: 'REPLACED WITH AUDIT ERROR', failure_phase: 'audit', failure_reason: error.message });
        try { logger.write('WAV FAILED', { path: relativePath, phase: 'audit', error: error.message, replaced: true }); } catch { /* Best effort after audit failure. */ }
      }
    }
    counts.failed = failedPaths.size;
  }
  if (list) {
    try { required('processed-list close', () => list.close()); }
    catch (error) { endingAuditFailure(error); }
  }
  fatalError ||= auditFailure?.message;
  Object.assign(context, { ended_at: new Date().toISOString(), run_status: interrupted ? 'INTERRUPTED' : fatalError || counts.failed || scanErrors ? 'COMPLETED WITH ERRORS' : 'COMPLETED' });
  try { flushReport(); }
  catch (error) {
    endingAuditFailure(error);
    // A one-off final write failure may recover; persistent failures leave the prior snapshot.
    try { flushReport(); } catch { /* Caller receives the audit error and a nonzero exit. */ }
  }
  if (logger) {
    let endingLogFailed = false;
    try {
      logger.write('RUN END', { status: interrupted ? 'INTERRUPTED' : fatalError || counts.failed || scanErrors ? 'COMPLETED WITH ERRORS' : 'COMPLETED', counts, scanErrors, inspectionComplete: context.inspection_complete, snapshotRevision: context.snapshot_revision, snapshotAt: context.snapshot_at, auditComplete: context.audit_complete, ...(fatalError ? { error: fatalError } : {}) });
    } catch (error) { endingLogFailed = true; endingAuditFailure(error); }
    try { rawLogger.close(); } catch (error) { endingLogFailed = true; endingAuditFailure(error); }
    if (endingLogFailed) {
      try { flushReport(); } catch { /* Preserve the last usable report if auditing is unavailable. */ }
    }
  }
  return { exitCode: interrupted ? 130 : fatalError || counts.failed || scanErrors ? 1 : 0, counts, runId, runDirectory, htmlPath: report?.htmlPath, logPath: logger?.path, reportPath: report?.path, listPath: list?.path, error: fatalError, inspected, staged };
}
