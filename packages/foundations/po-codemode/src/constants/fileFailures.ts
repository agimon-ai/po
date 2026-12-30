// Only these fixed pairs can cross from tool details into exec failures and telemetry.
const validation = [
  ['stale_hash', 'Stale file hash. Use files.read and rebuild the edit with the current hash and anchors.'],
  ['file_changed', 'File changed during editing. Use files.read and reconcile changes before editing.'],
  ['stale_anchor', 'Stale line anchor. Use files.read and take both anchors and the hash from the same snapshot.'],
  ['invalid_anchor', 'Invalid anchor. Copy both inclusive line#tag anchors from files.read.'],
  ['invalid_range', 'Invalid edit range. Check the inclusive start and end lines against files.read.'],
  ['overlapping_ranges', 'Overlapping edit ranges. Combine overlapping edits into one replacement.'],
  ['too_large', 'File too large. Check file size and use a tool that supports larger files.'],
  ['not_utf8', 'File is not valid UTF-8. Check the encoding before editing.'],
  ['line_endings', 'Unsupported line endings. Inspect the line endings before editing.'],
] as const;

export const FILE_FAILURES = [
  ...validation.map(([reason, message]) => ({ kind: 'validation', reason, message })),
  ...['ENOENT', 'not_found'].map((reason) => ({
    kind: 'not_found',
    reason,
    message: 'File not found. Check the path with files.ls or files.find.',
  })),
  ...['EACCES', 'EPERM', 'permission_denied'].map((reason) => ({
    kind: 'permission',
    reason,
    message: 'Permission denied. Check the path and authorized workspace access.',
  })),
  { kind: 'aborted', reason: 'aborted', message: 'File operation aborted. Verify the file state before continuing.' },
  {
    kind: 'unknown',
    reason: 'file_error',
    message: 'File operation failed. Check the path and current file state before continuing.',
  },
].map((failure) => ({ ...failure, code: 'files/' + failure.reason }));
