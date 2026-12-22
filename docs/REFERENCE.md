# Technical reference

Detailed behavior, formats, and limits. For setup and everyday use, see the [README](../README.md).

A command-line tool that recursively inspects WAV files and converts incompatible audio to **24-bit, 44.1 kHz, stereo, uncompressed integer PCM WAV**. Normal mode replaces originals only after audio and metadata verification, retaining their folder locations and filenames. Compatible files are skipped without modification.

## Requirements and commands

Use **Node.js 22 or newer** and an FFmpeg executable with the native `aresample` and `pan` filters and `pcm_s24le` support. There are no npm package dependencies or build steps. FFmpeg is needed for normal conversion and full audio validation; dry-run inspection uses Node only.

Run commands from this project folder. In PowerShell, point `FFMPEG_PATH` at your executable if FFmpeg is not on `PATH`:

```powershell
$env:FFMPEG_PATH = 'C:\Tools\ffmpeg\bin\ffmpeg.exe'
node .\wav-converter.js 'D:\Music' --dry-run
node .\wav-converter.js 'D:\Music'
```

`node .\wav-converter.js --help` prints the command syntax. FFmpeg is an external prerequisite; the ignored `.tools/` directory is local development tooling.

**Dry run writes only its run directory, execution log, compatibility CSV, offline HTML report, and transient files needed for atomic report updates**, plus missing parent audit directories. It creates no processed list, staged audio, temporary audio, or backups and does not change song contents or modification timestamps. Filesystem-managed access-time updates caused by reading are outside the script's control. `WOULD CONVERT` reports an audio incompatibility or supported container-repair proposal; it does not promise that conversion or metadata preservation will succeed.

## Compatibility and conversion

The scanner snapshots all regular `.wav` files, regardless of extension case, before processing. It includes nested folders and skips file symlinks, directory symlinks, and junctions. Other file types are untouched.

Content-validated AppleDouble v2 metadata sidecars found among the `.wav` candidates are **automatically deleted in normal mode**. Dry run leaves them untouched and logs `WOULD REMOVE SIDECAR`. The supported profile has bounded Finder-information and resource-fork entries, no data fork, and may contain a nonempty resource fork. Filenames alone never determine this classification: genuine WAVs named `._song.wav` or stored under `__MACOSX` are inspected normally. Invalid or truncated AppleDouble lookalikes remain inspection failures and are not deleted. Other file extensions are outside the scanner's scope.

Sidecar cleanup runs after inspection and the initial report have been saved, before audio conversion. Each removal requires a flushed `SIDECAR REMOVAL START` log entry, checks that the file still has its inspected identity/content inside the selected root, and revalidates its AppleDouble structure. Successful deletions log `SIDECAR REMOVED`. Deletion is permanent and discards the sidecar's macOS metadata/resource fork; the corresponding audio file is not deleted. Changed files are retained, removal failures are logged with phase `sidecar-removal`, and the run exits nonzero while continuing independent files. Required audit failures stop subsequent cleanup and conversion. Cancellation leaves pending sidecars untouched. These checks do not lock out concurrent filesystem writers. A sidecar-only run creates no processed journal; cleanup outcomes are in the log and console counts rather than the audio-only CSV/HTML song rows.

A WAV is compatible when its inspected audio is integer PCM, stereo, 44,100 or 48,000 Hz, with both its valid bit depth and container width at 16 or 24 bits, **and its `fmt ` chunk uses the classic `WAVE_FORMAT_PCM` (`0x0001`) header**. For example, a 16-bit/48 kHz stereo PCM file with a classic header is skipped. A file whose header is `WAVE_FORMAT_EXTENSIBLE` (`0xFFFE`) is converted even when its audio is otherwise supported, because an XDJ-700 refused a file whose only identified difference was that header (the cause is inferred, not confirmed on the device); for 24-bit/44.1 kHz stereo sources this rewrites only the header and leaves the samples bit-identical. Converted output always uses the 16-byte classic PCM header, and audio validation rejects any other header. Files outside these rules require conversion; corrupt or unreadable files fail inspection.

One narrowly defined RIFF size defect is recoverable: the stored RIFF size equals the physical file length, so its declared total is eight bytes too large. Inspection must traverse complete chunks exactly to physical EOF, find one valid `fmt ` and one complete `data` chunk, and verify consistent integer PCM fields and complete sample frames. Such a file becomes a repair/conversion candidate even when its audio format is already compatible. Normal mode corrects only an exclusive disposable input copy, then performs the usual target conversion and all validations before replacement. Other size mismatches, truncation, partial frames, and unsupported containers fail safely. Dry run records the proposal without creating the normalized copy.

Staging inserts ` - wav Converted` before the original extension: `Artist/Track.WAV` becomes `Artist/Track - wav Converted.WAV`. Existing destinations are never overwritten. Staged output must have the exact target format, decode completely, and differ from the source duration by no more than **two output sample frames** (about 45.4 microseconds at 44.1 kHz).

Resampling uses FFmpeg's native windowed-sinc resampler with a 128-sample filter, 1,024 phases, and cutoff 0.95. Triangular dither at 24-bit precision is enabled for floating-point input, bit depths above 24, rate changes, and multichannel downmixing. There is no loudness normalization, time stretching, or lossy compression. Resampling, downmixing, and precision reduction change audio samples. Processing options follow the [FFmpeg resampler documentation](https://ffmpeg.org/ffmpeg-resampler.html).

Mono is duplicated into left and right. Multichannel conversion requires one of these explicit WAV speaker masks:

| Layout | Mask | Speakers |
| --- | --- | --- |
| 3.0 | `0x7` | FL, FR, FC |
| Quad | `0x33` | FL, FR, BL, BR |
| 5.0 back | `0x37` | FL, FR, FC, BL, BR |
| 5.1 back | `0x3f` | FL, FR, FC, LFE, BL, BR |
| 5.0 side | `0x607` | FL, FR, FC, SL, SR |
| 5.1 side | `0x60f` | FL, FR, FC, LFE, SL, SR |
| 7.1 | `0x63f` | FL, FR, FC, LFE, BL, BR, SL, SR |

FL/FR are front left/right, FC is front center, BL/BR are back left/right, SL/SR are side left/right, and LFE is the low-frequency channel. Each output mixes its front channel at weight 1, center and same-side surrounds at weight √0.5, and LFE at weight 0.5. Each row is divided by the sum of its weights, so summing bounded full-scale channels does not amplify them beyond full scale. Mixing uses floating-point samples. Unknown layouts fail instead of being guessed. See [FFmpeg's pan filter](https://ffmpeg.org/ffmpeg-filters.html#pan-1).

## Metadata and timestamps

Metadata is reconstructed from the original RIFF chunks, then independently checked against the preservation plan. The reconstructed audio is decoded and validated again. The converter does not rely on FFmpeg to copy tags.

**Unsupported metadata encountered during conversion makes that file fail and retains the original.** Copying an opaque chunk cannot establish whether its offsets, checksums, or channel references are still meaningful. This means some otherwise convertible files will be refused, including files with unknown/private RIFF chunks.

| Metadata | Supported behavior |
| --- | --- |
| RIFF `LIST/INFO` | Copies supported descriptive text fields unchanged. |
| ID3v2.3/v2.4 | Copies allowlisted descriptive text, URLs, comments, unsynchronized lyrics, and embedded `APIC` artwork unchanged. Also supports validated key/BPM and the bounded Serato profile below. Tag/frame flags, extensions, and other unsupported frames fail. |
| BWF `bext` | Preserves descriptive fields and UMID, rescales the time reference, and appends conversion history. Versions 0–2 are supported; populated version-2 loudness measurements fail because they would require recalculation. |
| `cue ` and `LIST/adtl` | Supports simple cues into the single data chunk with zero chunk/block offsets; rescales positions and region endpoints while retaining labels and notes. |
| iXML | Supports a constrained UTF-8 `BWFXML` descriptive/SPEED subset. Updates file sample rate, bit depth, and timestamp/rate together; retains digitizer sample rate and timecode rate. Also supports the bounded Cubase profile below. Other track lists, sync points, unknown extensions, pull-up/down configurations, and unsupported XML markup fail. |
| FL Studio `smpl`, `tlst` | Preserves the observed sampler loop and MIDI trigger/cue profile only for unchanged 44.1 kHz stereo float32-to-PCM24 timelines; validates endpoints and cue references. |
| Cubase `Fake`, vendor iXML | Supports the observed Cubase 12.0.20 profile, preserving its two-zero-byte placeholder and descriptive/timing/track fields while updating the sample-format value. |
| `fact`, `JUNK`, `PAD ` | Updates `fact` to the actual output frame count; retains padding chunks. |

Sample-based timing uses exact integer ratios and rounding to the nearest sample, with half samples rounded up. Region lengths are calculated from the rescaled end and start positions. Metadata limits and supported field lists are implemented in [`src/metadata.js`](../src/metadata.js), using the [EBU BWF specification](https://tech.ebu.ch/docs/tech/tech3285.pdf), [Gallery iXML specification](https://www.gallery.co.uk/ixml/object_Details.html), and [ID3 specifications](https://id3.org/).

The additional DAW/DJ support is limited to validated producer profiles found in the affected library:

- **FL Studio:** the 60-byte `smpl` profile has one loop, vendor type `1024`, identifier `131072`, no sampler extension, and an inclusive endpoint inside the audio. The 76-byte `tlst` profile references three ordered cues by zero-based ordinal and retains the observed MIDI commands. Loop, cue, label, and trigger data remain unchanged only when sample rate, stereo channels, and frame count remain unchanged during 44.1 kHz float32-to-PCM24 conversion. Other profiles or timeline transformations fail.
- **Cubase:** the observed BEXT date/time, UMID, time reference, project text, `MASTER_SPEED=30/1`, vendor attributes, sync point, and two stereo track relationships are validated and preserved. `AudioSampleFormatSize` changes from float32 value `5` to PCM24 value `3`; no missing `CURRENT_SPEED` is fabricated. Producer `MediaDuration` is retained as media/project context, not substituted for the actual audio duration. The same unchanged 44.1 kHz stereo timeline is required. Unknown attributes, altered speed/layouts, and malformed placeholders fail.
- **DJ/Serato:** validated Latin-1 `TKEY`, `TBPM`, `TXXX/SERATO_PLAYCOUNT`, the observed zero-adjustment `RVAD`, and six bounded `GEOB` descriptors are copied unchanged: `Serato Overview`, `Serato Analysis`, `Serato Autotags`, `Serato Markers_`, `Serato Markers2`, and `Serato BeatGrid`. Cue/loop endpoints, names, versions, grid ordering, and payload bounds are checked. Objects require float32-to-PCM24 conversion with unchanged rate, stereo channels, and frame count. Retaining cached overview/gain analysis additionally requires checking every sample: no clipping/nonfinite source values, at most two PCM24 LSBs of error, and less than 0.0005 dB change in both aggregate RMS and peak. Silent or extremely quiet baselines fail. This retains source-derived analysis at the supported precision; it does not run Serato reanalysis. Other descriptors and variants fail.

These rules are implemented in [`src/fl-metadata.js`](../src/fl-metadata.js), [`src/cubase-metadata.js`](../src/cubase-metadata.js), and [`src/dj-id3.js`](../src/dj-id3.js). Reconstruction is independently compared with the preservation plan before replacement; unsupported metadata is retained in the original when conversion fails.

Access and modification timestamps are captured before inspection, restored on the verified output, and checked within 1 ms of the original values. Creation time, permissions, ACLs, and extended attributes are not preserved by this guarantee. Failure to restore supported timestamps fails the file.

Only little-endian RIFF/WAVE with one `fmt ` and one `data` chunk is supported. RF64/RIFX and malformed containers other than the bounded size defect described above fail safely. Output must fit the 32-bit RIFF size limit (about 4 GiB), and embedded metadata is limited to 64 MiB. Non-PCM input must provide a usable duration for validation.

## Logs and compatibility reports

Each execution creates a new folder under project `target/reports/`, named from its UTC start time and a random UUID. For example, `2026-11-12_18-26-13-685Z_<unique-id>/` uses `Z` to identify UTC, including milliseconds. Exclusive folder creation keeps concurrent or same-millisecond runs separate. The folder contains these UTF-8 audit files:

| Artifact | Filename inside the run folder | Created in |
| --- | --- | --- |
| Offline HTML entry point | `report.html` | Normal and dry-run modes |
| Compatibility CSV | `compatibility.csv` | Normal and dry-run modes |
| JSON Lines execution log | `execution.log` | Normal and dry-run modes |
| Processed-list journal | `processed.jsonl` | Normal mode, when preparing the first conversion attempt |

These paths resolve from the project/script location, independently of the scanned music root and the caller's working directory. Missing audit directories are created; earlier runs are not overwritten. The console prints `Run folder:` and `HTML report:` with the actual paths, followed by the other artifact paths and final counts. The log records every found WAV, including compatible/skipped files, with mode (`NORMAL` or `DRY RUN`), run ID, root, target, start/end times, inspected properties, validation, replacement, and errors.

Open `report.html` directly in a browser with JavaScript enabled. It embeds its data, styles, and controls: no server, installation, network connection, or access to the music library is needed. A copied HTML file works on its own; keeping the whole run folder also preserves the CSV and technical audit trail. Search by filename or path, filter by attempted, successfully replaced, failed, not attempted, would convert, or inspection failure, and expand a song's original properties and metadata. Filenames, metadata, and errors are rendered as text. The page displays readable UTC execution times and snapshot information, with empty states when no songs match.

HTML and CSV are generated from the same captured records. They contain one row for each WAV confirmed **`INCOMPATIBLE` during initial inspection**, including supported container-repair candidates, plus a separate **`UNKNOWN`** row for each uninspectable WAV. Already-compatible WAVs, verified AppleDouble sidecars, MP3s, and other ignored formats are absent from their song rows and lists; compatible WAVs and sidecar ignore reasons remain in the log. Inspection finishes and the collected original report is flushed before any conversion starts. Original properties, container anomalies, and metadata descriptions remain unchanged in the report after replacement; processing outcomes are updated as work proceeds. Unknown rows retain available file information and partial probe fields, with the inspection error; they are displayed separately, do not count as confirmed incompatible, and never count as conversion attempts.

HTML counts use unique relative paths among these report rows. Its `Not attempted` count includes dry-run proposals and inspection failures; the `Would convert` and `Unknown compatibility` counts identify those subsets. Dry-run attempts and successful replacements are both zero. Report counts describe the saved snapshot and differ from scanner totals, which also include compatible WAVs.

Every CSV cell is quoted, with embedded quotes doubled, so commas, Unicode, spaces, quotes, and newlines survive parsing. Arrays and objects are JSON inside their CSV cells. The literal cell value `null` means unavailable or not applicable; it is distinct from `false`, numeric `0`, and an empty array `[]`. `unavailable_fields` explains missing or undecoded information. The exact columns, in order, are grouped below; their implementation is in [`src/report.js`](../src/report.js).

| Group | Columns and meaning |
| --- | --- |
| Run | `run_id`, `mode`, `started_at`, `ended_at`, `root`, `run_status`, `inspection_complete`: run-folder name, execution context, UTC timestamps, and inspection completeness. |
| Snapshot and auditing | `snapshot_revision`, `snapshot_at`, `audit_complete`, `audit_error`: increasing revision, UTC snapshot time, whether no required audit write failure is known, and the first recorded audit error or `null`. |
| Original file | `original_filename`, `relative_path`, `absolute_path`, `file_size`, `accessed_at`, `modified_at`, `changed_at`, `created_at`: paths distinguish duplicate basenames; size is bytes and available filesystem timestamps are UTC. `changed_at` is filesystem status-change time, not creation time. |
| Original audio format | `encoding`, `format_tag`, `container_format_tag`, `valid_bit_depth`, `container_bits`, `sample_rate`, `channels`, `channel_mask`: effective encoding/tag and outer WAV tag, precision/container widths, Hz, channel count, and numeric speaker mask. An unavailable mask is `null`; a stored zero mask remains `0`. |
| Original audio extent | `block_alignment`, `audio_data_size`, `frame_count`, `duration_seconds`: bytes per frame/block, data bytes, frames, and seconds where available. |
| Original container evidence | `container_anomaly`: `null` for an ordinary container, or JSON with `kind=RIFF_SIZE_INCLUDES_HEADER`, `storedRiffSize`, `physicalFileSize`, and `correctedRiffSize` for the supported repair. The original values remain after replacement. |
| Compatibility | `compatibility`, `incompatibility_reasons`: `INCOMPATIBLE` or `UNKNOWN`, and the JSON array of every incompatibility reason. Unknown compatibility has no inferred incompatibility reasons. |
| Original metadata | `descriptive_tags`, `chunk_inventory`, `artwork`, `unavailable_fields`: JSON descriptions, chunk ID/offset/size inventory, artwork descriptors, and limitations. Binary payloads are omitted. |
| Processing status | `conversion_attempted`, `converted_correctly`, `failed`, `outcome`, `failure_phase`, `failure_reason`: independent booleans, readable state, and any error. |
| Output and checks | `staged_path`, `output_path`, `audio_validation`, `metadata_validation`, `replacement`: absolute staged/final paths when applicable and recorded check results. |

Descriptive metadata reporting reads `LIST/INFO` text, unflagged ID3v2.3/v2.4 text/URLs/comments/lyrics and `APIC` descriptors, BWF descriptions/coding history, and raw UTF-8 iXML. INFO text uses UTF-8 when valid, otherwise an explicitly labeled Latin-1 fallback because its code page is unspecified. iXML entities are retained, not evaluated. Artwork descriptors include MIME type, picture type, description, and payload size. Unknown chunks remain in the inventory; unsupported frames, decoding failures, and the **64 MiB metadata-reading limit** are identified in `unavailable_fields`. These descriptions do not establish that metadata can be preserved during conversion; the separate metadata validation still applies.

An attempt begins when the journal's `ATTEMPTED` intent has been durably written, before source fingerprint checks or staging. `conversion_attempted=true` therefore does not imply FFmpeg ran. `converted_correctly=true` requires audio and metadata validation followed by actual successful replacement. A subsequent audit failure can also set `failed=true` without undoing that replacement.

| CSV outcome | Meaning |
| --- | --- |
| `NOT ATTEMPTED` | Inspected and awaiting processing. |
| `WOULD CONVERT` | Dry-run proposal; both attempt and successful-conversion flags remain false. |
| `ATTEMPTED` | Journal intent persisted; source checks or staging may be underway. |
| `VALIDATED` | Both validations passed; replacement is still pending. |
| `VALIDATED - REPLACING` | Replacement intent persisted; replacement has not yet been confirmed. |
| `REPLACED` | Validated output replaced the original successfully. |
| `FAILED` | An attempt failed; see the phase and reason. |
| `NOT ATTEMPTED - FAILED` | Inspection, a reserved leftover name, or preparation failed before an attempt began. This does not claim a conversion ran and failed. |
| `INTERRUPTED` | An attempted file did not complete replacement before interruption. |
| `INTERRUPTED - NOT ATTEMPTED` | Processing stopped before an attempt; `failed` remains false. |
| `NOT ATTEMPTED - FFMPEG NOT READY` | FFmpeg could not be started, so the run stopped before changing any file; `failed` remains false and `failure_reason` explains the problem. |
| `NOT ATTEMPTED - AUDIT STOP` | A required audit failure stopped processing before an attempt; `failed` remains false. |
| `REPLACED WITH AUDIT ERROR` | Replacement succeeded, but a subsequent required audit operation failed; both `converted_correctly` and `failed` are true. |

Failure phases are `inspection`, `leftover`, `conversion`, `audio-validation`, `metadata`, `replacement`, `interruption`, or `audit`. Audio and metadata validation use `NOT RUN`, `PASSED`, or `FAILED`; replacement also uses `IN PROGRESS`. `run_status` is `IN PROGRESS`, `COMPLETED`, `COMPLETED WITH ERRORS`, or `INTERRUPTED`. `inspection_complete=false` means inspection was interrupted, stopped early, or encountered a scan error; the report must not be treated as a complete inventory. `audit_complete=true` means no required audit write failure is known in that snapshot; it does not mean the run or inspection finished. Read it together with `run_status`, `inspection_complete`, and `ended_at`. If there are no reportable rows, the CSV contains only its header, so it has no row-level revision or context values; HTML and the log supply the run context and completion information.

Each update serializes CSV and HTML from the same records with a shared `snapshot_revision` and `snapshot_at`. Each file is written to a temporary file in the run folder, flushed, and atomically renamed over its prior snapshot. The pair is **not an atomic transaction**: CSV is updated before HTML, so a partial failure can leave different revisions. Compare the HTML footer with CSV row values to identify a stale copy. A failed write retains that file's last usable snapshot when one exists, returns a nonzero exit, and stops further conversion/replacement. Handled completion and interruption make a best effort to save the last known states; known audit failures set `audit_complete=false` and record `audit_error` in subsequent writable snapshots.

A saved page cannot detect a later failed write. Persistent failures can leave an old snapshot, an unset end time, or an in-progress state; even a previously completed-looking snapshot can become stale if a later final log write fails and the correction cannot be saved. Consult the console error, execution log, journal, and available snapshot revisions before treating an audit-error run as complete. Matching revisions establish which snapshot was saved, not that no later operation failed.

Keep completed run folders for as long as their diagnostics are useful. They are execution history, not audio backups or inputs to future runs; deleting a completed folder loses diagnostics and does not undo conversion. **Never delete an active run's files.** The converter does not clean up, migrate, move, or delete historical audit files automatically. Older flat reports and `target/logs/` files remain where they were written.

## Replacement and failures

The processed list is an append-only UTF-8 JSONL journal recording each attempted conversion's original filename, relative path, converted relative path, and outcome. The latest row for a path is its latest recorded state: for example, `ATTEMPTED`, `VALIDATED`, `REPLACING`, `REPLACED`, `FAILED`, `REPLACEMENT FAILED`, or `REPLACED WITH AUDIT ERROR`. Paths distinguish duplicate basenames and preserve unusual characters through JSON escaping.

After staging, a separate pass rereads the flushed processed list and selects validated entries. Both audio and metadata must pass. SHA-256 content hashes and file identities must still match the inspected original and validated output. Required journal, log, and report writes are flushed before replacement; an audit failure stops further conversion/replacement. The final step is one atomic same-directory rename over the original, with no delete-then-rename gap. Successful entries leave no staged file. A later run skips the now-compatible originals.

These are immediate checks, **not locks against concurrent writers**. Avoid editing the same files from another application while conversion runs. Normal mode does not retain an original backup.

Counts distinguish found, confirmed incompatible or repair-required, converted/replaced, failed, compatible/skipped, uninspectable, would-convert, leftovers, and non-audio sidecars. `found` includes every extension-matching candidate. `ignoredNonAudio` counts verified sidecars excluded from audio conversion, including those queued for deletion; `removedNonAudio` counts actual successful deletions, and `wouldRemoveNonAudio` counts dry-run removal proposals. Dry runs always have zero actual removals. Classification alone is not a failure; a failed removal increments `failed` without incrementing `uninspectable` or claiming a conversion attempt. A successful deletion still counts as removed if its completion log subsequently fails. The `WAV IGNORED NON-AUDIO` classification event is retained; removal intent/outcome events distinguish cleanup from conversion. Supported repair candidates have `WAV CONTAINER REPAIR REQUIRED` and normal-mode `RIFF INPUT NORMALIZED` diagnostics.

Each file is counted once per applicable category, but categories can overlap: a compatible leftover is skipped, failed, and a leftover; an uninspectable file is failed but not presumed compatible or incompatible. `converted` increases only after successful replacement, even if a subsequent audit write fails. Such a file can also count as failed, and the run exits nonzero. Dry runs always report zero actual conversions. Independent files continue after individual failures when required auditing remains available.

| Exit code | Meaning |
| --- | --- |
| `0` | Completed without reported failures, or displayed help. |
| `1` | FFmpeg was not ready, or a file, scan, conversion, validation, or required write failed. |
| `2` | Invalid command-line arguments. |
| `130` | Interrupted through the handled cancellation path. |

When a file fails, inspect its `WAV FAILED` log entry, CSV row when present, and latest processed-list row if an attempt was prepared. Handled interruption retains usable originals or completed replacements, available audit files, and any unfinished staged output. Audit writes can themselves fail, so the last persisted row may precede the actual outcome. Inspect the files when an audit error is reported.

When inspection finds files to convert, normal mode first launches FFmpeg once (15-second limit). If it cannot run, the log records `FFMPEG NOT READY` and the run exits with code 1 before sidecar removal, journal creation, or conversion. Runs with nothing to convert do not need FFmpeg.

If conversion or audio validation fails, the converter deletes the staged file it created, so a retry is not blocked. Staged files can still remain after a metadata or replacement failure, an interruption between steps, or a crash.

The suffix ` - wav Converted.wav` is reserved, case-insensitively. Later runs report matching files as `WAV LEFTOVER` and fail them without reprocessing, overwriting, or automatically reusing them. This includes songs already named with that suffix. Inspect the original and leftover, then move the leftover out of the selected tree before retrying. Do not assume it passed validation. There is no automatic recovery or resume mechanism.

## Development validation

```powershell
$env:FFMPEG_PATH = 'C:\Tools\ffmpeg\bin\ffmpeg.exe'
node --test
```

Tests generate disposable fixtures; they do not use a music library. Set `FFMPEG_PATH` explicitly for real-audio integration tests, even if FFmpeg is on `PATH`; those tests are skipped when the variable is absent. Inspection, conversion, metadata, CSV/HTML reporting, processed-list, and replacement code live in `src/`, with focused fixtures and tests in `test/`. Report tests cover original properties, quoting and safe HTML serialization, metadata descriptions, distinct run folders, matching HTML/CSV records, empty reports, dry-run isolation, interruption, and write failures before and after replacement, including stale snapshot revisions. Node's built-in APIs keep the runtime small; FFmpeg processes audio while the script verifies the WAV structure and metadata.
