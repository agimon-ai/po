/** Prefix liveImport gives a retry of content that already failed; it says nothing about why. */
const SKIPPED_PREFIX = 'skipped:';

/** The reason to keep for a package failure: a retry's "skipped" keeps the earlier real cause when there is one. */
export function nextPackageFailureReason(previous: string | undefined, incoming: string): string {
  const reason = incoming.slice(0, 512);
  return reason.startsWith(SKIPPED_PREFIX) && previous !== undefined ? previous : reason;
}
