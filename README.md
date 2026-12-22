# XDJ-700 WAV converter

Finds the WAV files in your music library that a Pioneer DJ XDJ-700 is likely to refuse, and converts them to **24-bit, 44.1 kHz stereo PCM WAV** while keeping their tags, cue points, filenames, and folders.

> **Warning: normal mode replaces your original files and keeps no backup.** Each original is replaced only after the new audio and metadata pass verification, but resampling and bit-depth reduction cannot be undone. Copy your library first, and start with `--dry-run`.

This is an unofficial project, not affiliated with or endorsed by Pioneer DJ or AlphaTheta.

## Quick start

You need [Node.js](https://nodejs.org/) 22 or newer and [FFmpeg](https://ffmpeg.org/download.html). There is nothing to install with npm. The examples use Windows PowerShell; run them from this project's folder.

1. **Tell the converter where FFmpeg is.** Skip this if `ffmpeg -version` already works. Otherwise save the full path to your `ffmpeg.exe` once, then open a new terminal:

   ```powershell
   [Environment]::SetEnvironmentVariable('FFMPEG_PATH', 'C:\Tools\ffmpeg\bin\ffmpeg.exe', 'User')
   ```

   Check it with `& $env:FFMPEG_PATH -version`.

2. **See what would change.** This does not modify any song, and it does not check FFmpeg:

   ```powershell
   node .\wav-converter.js 'D:\Music' --dry-run
   ```

3. **Convert.** This replaces the incompatible originals:

   ```powershell
   node .\wav-converter.js 'D:\Music'
   ```

Each run prints the path of an HTML report that you can open in a browser to see every incompatible song and its result.

## What gets converted

| WAV file | Result |
| --- | --- |
| 16 or 24-bit integer PCM, 44.1 or 48 kHz, stereo, classic header | Left untouched |
| Other bit depths or sample rates, floating point, mono, supported multichannel layouts | Converted |
| `WAVE_FORMAT_EXTENSIBLE` header, even with supported audio | Converted; the audio stays bit-identical when it is already 24-bit/44.1 kHz stereo |
| Corrupt files, or metadata that cannot be verified | Reported as failed; the original is kept |

Converting `WAVE_FORMAT_EXTENSIBLE` files is based on one song that an XDJ-700 refused, where that header was the only difference found. It has not been confirmed on the device.

Subfolders are included. Only `.wav` files are considered; MP3 and other formats are ignored.

**Normal mode also permanently deletes verified AppleDouble files** (`._song.wav`), the metadata files macOS creates beside songs on some drives. They contain no audio. A dry run logs them without deleting them.

## If something goes wrong

- **"FFmpeg is not ready"**: no song was changed. Check `FFMPEG_PATH` and open a new terminal after setting it.
- **A file named `... - wav Converted.wav` was left behind**: a run was interrupted, or that song failed after its audio was converted. The converter never overwrites this file, so move it out of your library before trying again.
- **A song failed**: the report gives the reason. A common one is metadata the converter does not recognize; it keeps the original rather than losing data.

## Reports and privacy

Reports are saved in `target/reports/` inside this project. They contain file paths, song names, and tags from your library. Git ignores that folder; check a report before sharing it.

## Tests

```powershell
node --test
```

Tests that use real audio need `FFMPEG_PATH` and are skipped without it. All tests use generated files, never a music library.

## More information

[Technical reference](docs/REFERENCE.md): conversion rules, supported metadata (including Serato, FL Studio, and Cubase), report columns, and exit codes.

## License

[MIT](LICENSE)
