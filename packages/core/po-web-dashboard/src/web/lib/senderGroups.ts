import type { TimelineEntry } from './sessionModel';

/** A run continues only while messages arrive this close together. */
export const SENDER_RUN_WINDOW_MS = 5 * 60 * 1000;

/** Who wrote a message, as a comparable key; undefined for rows that are not a sender's message. */
export function senderKey(entry: TimelineEntry): string | undefined {
  switch (entry.kind) {
    case 'user': {
      const sender = entry.sender;
      if (!sender) return 'user:self';
      return `user:${sender.kind}:${sender.id ?? ''}:${sender.name}`;
    }
    case 'assistant':
      return `assistant:${entry.identity?.profile ?? ''}:${entry.identity?.name ?? ''}`;
    case 'initiative':
      return 'assistant::';
    case 'intercom':
      return `intercom:${entry.seed}`;
    default:
      return undefined;
  }
}

/** True when entry follows prev directly from the same sender, in the same turn, within five minutes. */
export function isContinuation(prev: TimelineEntry | undefined, entry: TimelineEntry): boolean {
  if (!prev) return false;
  const key = senderKey(entry);
  if (key === undefined || key !== senderKey(prev)) return false;
  if (prev.turnId !== entry.turnId) return false;
  if (prev.timestamp === undefined || entry.timestamp === undefined) return false;
  const gap = entry.timestamp - prev.timestamp;
  return gap >= 0 && gap <= SENDER_RUN_WINDOW_MS;
}

/**
 * Whether each entry shows its sender header: the first of each run does, continuations do not.
 * Entries in keepHeader always show theirs, so the page-boundary row anchored while an older
 * page is prepended never shrinks during scroll restoration.
 */
export function senderHeaders(
  entries: readonly TimelineEntry[],
  keepHeader: ReadonlySet<string> = new Set(),
): boolean[] {
  return entries.map(
    (entry, index) =>
      senderKey(entry) !== undefined && (keepHeader.has(entry.id) || !isContinuation(entries[index - 1], entry)),
  );
}
