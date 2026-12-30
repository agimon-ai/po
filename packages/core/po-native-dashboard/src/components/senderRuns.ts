import { SENDER_RUN_WINDOW_MS } from '@agimon-ai/po-web-dashboard/core';

import type { TimelineEntry } from './TimelineItem';

/** Who wrote a phone timeline row, as a comparable key; undefined for rows that are not a sender's message. */
export function nativeSenderKey(entry: TimelineEntry): string | undefined {
  switch (entry.role) {
    case 'user':
      return entry.author || entry.senderProfileId
        ? `user:${entry.senderProfileId ?? ''}:${entry.author?.name ?? ''}`
        : 'user:self';
    case 'assistant':
    case 'initiative':
      return `assistant:${entry.author?.name ?? ''}`;
    case 'intercom':
      return `intercom:${entry.author?.name ?? ''}:${entry.senderRole ?? ''}`;
    default:
      return undefined;
  }
}

/** True when entry directly follows prev from the same sender, in the same turn, within the cockpit's run window. */
export function isNativeContinuation(prev: TimelineEntry | undefined, entry: TimelineEntry): boolean {
  if (!prev || entry.pending) return false;
  const key = nativeSenderKey(entry);
  if (key === undefined || key !== nativeSenderKey(prev)) return false;
  if (prev.turnId !== entry.turnId) return false;
  if (prev.timestamp === undefined || entry.timestamp === undefined) return false;
  const gap = entry.timestamp - prev.timestamp;
  return gap >= 0 && gap <= SENDER_RUN_WINDOW_MS;
}

/**
 * The ids of rows that continue their sender's run and so leave out the sender header. Ids in keepHeader always
 * keep theirs, such as the row anchored while an older page is prepended.
 */
export function nativeContinuations(
  entries: readonly TimelineEntry[],
  keepHeader: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const ids = new Set<string>();
  entries.forEach((entry, index) => {
    if (!keepHeader.has(entry.id) && isNativeContinuation(entries[index - 1], entry)) ids.add(entry.id);
  });
  return ids;
}
