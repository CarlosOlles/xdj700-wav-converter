#!/usr/bin/env node
import { run } from './src/run.js';

const args = process.argv.slice(2);
const help = `Usage: node wav-converter.js <root-folder> [--dry-run]
Converts incompatible WAVs and replaces originals after audio and metadata verification.
Requires FFmpeg on PATH or FFMPEG_PATH; normal mode checks it before changing anything.
Originals are replaced without a backup: run --dry-run first and keep your own copy.
Each run creates target/reports/<UTC date-time>_<unique ID>/ relative to the script.
Open report.html directly from disk for an offline, searchable report. The folder also
contains compatibility.csv, execution.log, and processed.jsonl only for normal-mode attempts.
Dry run writes only this audit folder, HTML/CSV/log, and transient atomic-update files.
Attempts begin with durable journal intent. Success requires audio/metadata validation
and replacement; a later audit error may also mark that success as failed.
Reports retain original incompatible/unknown properties. Compare snapshot revisions/times
after audit errors: files update individually, so incomplete or stale snapshots may differ.
Normal mode permanently removes content-verified AppleDouble sidecars among WAV candidates.
Dry run logs WOULD REMOVE SIDECAR without deleting them. Genuine WAVs remain audio.
ignoredNonAudio counts classifications; removedNonAudio counts successful deletions;
wouldRemoveNonAudio counts dry-run proposals. Removal failures are logged and exit nonzero.
Complete PCM files with the demonstrated eight-byte RIFF size defect are queued for
verified repair through a disposable input; original anomaly evidence stays in reports.
Keep completed run folders as history (not audio backups); never delete active run files.`;
if (args.includes('--help') || args.includes('-h')) {
  console.log(help);
} else {
  const roots = args.filter(arg => !arg.startsWith('--'));
  const unknown = args.filter(arg => arg.startsWith('--') && arg !== '--dry-run');
  if (roots.length !== 1 || unknown.length || args.filter(arg => arg === '--dry-run').length > 1) {
    console.error(help);
    process.exitCode = 2;
  } else {
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      const result = await run({ root: roots[0], dryRun: args.includes('--dry-run'), signal: controller.signal });
      if (result.runDirectory) console.log(`Run folder: ${result.runDirectory}`);
      if (result.htmlPath) console.log(`HTML report: ${result.htmlPath}`);
      if (result.logPath) console.log(`Log: ${result.logPath}`);
      if (result.reportPath) console.log(`Report: ${result.reportPath}`);
      if (result.listPath) console.log(`Processed list: ${result.listPath}`);
      if (args.includes('--dry-run')) console.log('Dry run: no songs were changed. It does not check FFmpeg, which normal mode requires.');
      console.log(JSON.stringify(result.counts));
      if (result.error) console.error(result.error);
      process.exitCode = result.exitCode;
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  }
}
