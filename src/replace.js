import fs from 'node:fs';
import path from 'node:path';
import { convertedPath } from './convert.js';
import { restoreTimestamps } from './metadata.js';
import { assertInsideRoot, assertFingerprint, assertIdentity, statIdentity } from './processed-list.js';

export function replaceValidated(row, { root, signal, replaceFile = fs.renameSync }) {
  if (row.outcome !== 'VALIDATED' || row.audioValidated !== true || row.metadataValidated !== true) throw new Error('Both audio and metadata validation are required for replacement');
  const original = path.resolve(root, row.path);
  const staged = path.resolve(root, row.convertedPath);
  if (staged !== convertedPath(original) || row.originalFilename !== path.basename(original)) throw new Error('Processed-list paths do not match the original and staged filenames');
  assertInsideRoot(original, root);
  assertInsideRoot(staged, root);
  assertFingerprint(original, row.sourceFingerprint, root, 'Original');
  assertFingerprint(staged, row.outputFingerprint, root, 'Staged output');
  // Content reads can update access time. Restore the captured source timestamps
  // only on the staged file, after the last content read, then verify before rename.
  restoreTimestamps(staged, row.timestamps);
  const ready = statIdentity(fs.lstatSync(staged, { bigint: true }));
  // Windows FlushFileBuffers requires a writable handle.
  const fd = fs.openSync(staged, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (signal?.aborted) throw new Error('Replacement interrupted');
  assertIdentity(original, row.sourceFingerprint, 'Original');
  assertIdentity(staged, ready, 'Staged output');
  // One same-directory rename; never remove the original first. This is a final
  // immediate check, not a lock against other applications concurrently writing.
  replaceFile(staged, original);
}
