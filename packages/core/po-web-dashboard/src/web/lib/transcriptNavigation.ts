import type { TimelineUnit } from './timelineGroups';
import type { TranscriptTurn } from './transcriptTurns';

export type TranscriptUnit = TimelineUnit | TranscriptTurn;

export const unitHasEntry = (unit: TranscriptUnit, targetId: string): boolean =>
  unit.kind === 'turn'
    ? unit.sequence.some((entry) => entry.id === targetId)
    : unit.kind === 'group'
      ? unit.entries.some((entry) => entry.id === targetId)
      : unit.entry.id === targetId;

/** Only a measurement for the current mount counts, never overscan alone. */
export function isEntryVisible(
  entryId: string,
  mounted: Element | null,
  measurement:
    | (Pick<IntersectionObserverEntry, 'target' | 'isIntersecting' | 'intersectionRatio'> & { entryId: string })
    | null,
): boolean {
  return (
    measurement?.entryId === entryId &&
    measurement.target === mounted &&
    measurement.isIntersecting &&
    measurement.intersectionRatio > 0
  );
}

type NavigationStep =
  | { kind: 'cancel' | 'wait' | 'page' | 'fallback' }
  | { kind: 'scroll'; index: number }
  | { kind: 'focus'; entryId: string };

/** Re-evaluate after paging or mounting with the verified target and remaining page budget. */
export function transcriptNavigationStep(state: {
  current: boolean;
  entryId: string | null;
  units: readonly TranscriptUnit[];
  unresolvedRequest?: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  pagesRemaining: number;
  measuredEntryId: string | null;
  expired: boolean;
}): NavigationStep {
  if (!state.current) return { kind: 'cancel' };
  const { entryId } = state;
  if ((!entryId && !state.unresolvedRequest) || state.expired) return { kind: 'fallback' };
  const index = !entryId ? -1 : state.units.findIndex((unit) => unitHasEntry(unit, entryId));
  if (entryId && index >= 0)
    return state.measuredEntryId === entryId ? { kind: 'focus', entryId } : { kind: 'scroll', index };
  if (state.loadingOlder) return { kind: 'wait' };
  return state.hasOlder && state.pagesRemaining > 0 ? { kind: 'page' } : { kind: 'fallback' };
}
