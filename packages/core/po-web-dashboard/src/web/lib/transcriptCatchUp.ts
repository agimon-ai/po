/**
 * Catch-up cues for one transcript viewport, from plain facts about it. DOM-free so the web
 * transcript and the native session screen derive the same state from their own scroll position.
 */

/** What a viewport tells a reader who is not at the live tail. */
export type TranscriptCatchUp =
  /** At the live tail: no cue. */
  | { kind: 'live' }
  /** New entries arrived below since the reader last saw the tail. */
  | { kind: 'unread'; count: number; firstUnreadEntryId: string }
  /** Nothing new has landed yet, but Po is working below the reader. */
  | { kind: 'streaming' }
  /** The window is a slice of history with newer pages not loaded. */
  | { kind: 'detached'; newerActivity: boolean }
  /** More than one viewport up in the live window, with nothing unread. */
  | { kind: 'away' };

export interface TranscriptCatchUpInput {
  /** Entry ids in transcript order, oldest first. */
  entryIds: readonly string[];
  /** The newest entry this viewport has shown at its tail, or null before its first layout. */
  lastSeenEntryId: string | null;
  /** Whether the viewport is pinned to the bottom of its window. */
  following: boolean;
  hasNewerHistory: boolean;
  newerActivityWhileDetached: boolean;
  streaming: boolean;
  /** Pixels between the bottom of the viewport and the end of the content. */
  distanceFromBottom: number;
  viewportHeight: number;
}

/** Entries after `lastSeenEntryId`. An unknown or missing baseline counts nothing, so a viewport never invents unread work. */
export function unreadAfter(
  entryIds: readonly string[],
  lastSeenEntryId: string | null,
): { count: number; firstUnreadEntryId: string | null } {
  if (lastSeenEntryId === null) return { count: 0, firstUnreadEntryId: null };
  const seen = entryIds.lastIndexOf(lastSeenEntryId);
  if (seen < 0) return { count: 0, firstUnreadEntryId: null };
  const count = entryIds.length - seen - 1;
  return { count, firstUnreadEntryId: count > 0 ? entryIds[seen + 1]! : null };
}

export function transcriptCatchUp(input: TranscriptCatchUpInput): TranscriptCatchUp {
  if (input.hasNewerHistory) return { kind: 'detached', newerActivity: input.newerActivityWhileDetached };
  if (input.following) return { kind: 'live' };
  const { count, firstUnreadEntryId } = unreadAfter(input.entryIds, input.lastSeenEntryId);
  if (count > 0 && firstUnreadEntryId !== null) return { kind: 'unread', count, firstUnreadEntryId };
  if (input.streaming) return { kind: 'streaming' };
  if (input.viewportHeight > 0 && input.distanceFromBottom > input.viewportHeight) return { kind: 'away' };
  return { kind: 'live' };
}

/** Whether the cue carries the jade "something new" tone rather than the calm one. */
export function catchUpIsFresh(state: TranscriptCatchUp): boolean {
  return state.kind === 'unread' || state.kind === 'streaming' || (state.kind === 'detached' && state.newerActivity);
}
