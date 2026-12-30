// Fixed-size process-lifetime diagnostics only. Never retain tool inputs or file identities.
const nativeReads = {
  read: { count: 0, bytes: 0, refusals: 0 },
  edit: { count: 0, bytes: 0, refusals: 0 },
  grep: { count: 0, bytes: 0, refusals: 0 },
};
let ripgrepBytes = 0;
let ripgrepTruncations = 0;
let largestTranscriptEntryBytes = 0;

export function recordBoundedRead(bytes: number, family: 'read' | 'edit' | 'grep' = 'read', refused = false): void {
  // Check the enum at runtime too: an untyped caller must not introduce arbitrary keys.
  if (family !== 'read' && family !== 'edit' && family !== 'grep') return;
  const counters = nativeReads[family];
  counters.count++;
  if (Number.isSafeInteger(bytes) && bytes > 0) counters.bytes += bytes;
  if (refused) counters.refusals++;
}

/** Bytes retained from stdout and stderr, including failed or aborted searches. */
export function recordRipgrepOutput(bytes: number, truncated = false): void {
  if (Number.isSafeInteger(bytes) && bytes > 0) ripgrepBytes += bytes;
  if (truncated) ripgrepTruncations++;
}

/** Exact JSON bytes of a browser projection, not the durable source entry size. */
export function recordTranscriptProjection(bytes: number): void {
  if (Number.isSafeInteger(bytes) && bytes > 0)
    largestTranscriptEntryBytes = Math.max(largestTranscriptEntryBytes, bytes);
}

export function memoryDiagnosticAttributes(): Record<string, number> {
  return {
    native_read_count: nativeReads.read.count,
    native_read_bytes: nativeReads.read.bytes,
    native_read_refusals: nativeReads.read.refusals,
    native_edit_count: nativeReads.edit.count,
    native_edit_bytes: nativeReads.edit.bytes,
    native_edit_refusals: nativeReads.edit.refusals,
    native_grep_count: nativeReads.grep.count,
    native_grep_bytes: nativeReads.grep.bytes,
    native_grep_refusals: nativeReads.grep.refusals,
    ripgrep_collected_bytes: ripgrepBytes,
    ripgrep_truncations: ripgrepTruncations,
    largest_transcript_entry_projected_bytes: largestTranscriptEntryBytes,
  };
}
