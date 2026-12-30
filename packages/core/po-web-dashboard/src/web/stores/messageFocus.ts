import { Store } from '@tanstack/store';

import type { Collaboration, PeopleEvent } from './collaborationStore';
import type { railSummaries } from './railSummaryStore';
import { resolveSessionLiveStatus } from './sessionLiveStatusStore';

export function messageRows(ids: readonly string[], summaries: typeof railSummaries.state) {
  return ids
    .flatMap((sessionId) => (summaries.get(sessionId)?.attention ?? []).map((item) => ({ sessionId, item })))
    .sort((a, b) => b.item.createdAt - a.item.createdAt);
}

export const messageFocus = new Store<{ sessionId: string; eventId: string; generation: string } | null>(null);
export function focusMessage(sessionId: string, eventId: string) {
  const { authGeneration: generation } = resolveSessionLiveStatus(sessionId);
  messageFocus.setState(() => ({ sessionId, eventId, generation }));
}

type Match = { entryId: string } | { event: PeopleEvent };
// Summary pointers have no journal discriminator. Resolve only after the destination room is admitted.
export async function lookupMessage(
  journal: Collaboration['journal'],
  eventId: string,
  current: () => boolean,
): Promise<Match | undefined> {
  if (!current() || !journal.lookupMessageWindow) return;
  const assistant = await journal
    .lookupMessageWindow({ journal: 'assistant', eventId, limit: 1 })
    .catch((error: unknown) => {
      if ((error as { code?: string })?.code !== 'not_found') throw error;
      return undefined;
    });
  if (!current()) return;
  if (assistant) {
    if (assistant.journal !== 'assistant' || assistant.eventIds.length > 1) return;
    if (assistant.eventIds.length) return assistant.eventIds[0] ? { entryId: assistant.eventIds[0] } : undefined;
  }
  const people = await journal.lookupMessageWindow({ journal: 'people_only', eventId, limit: 1 });
  if (!current() || people.journal !== 'people_only' || people.eventIds.length !== 1 || people.eventIds[0] !== eventId)
    return;
  let beforeSequence: number | undefined;
  while (current()) {
    const { events } = await journal.readPeopleJournalPage({
      limit: 100,
      ...(beforeSequence === undefined ? {} : { beforeSequence }),
    });
    if (!current()) return;
    const event = events.find((item) => item.eventId === eventId);
    if (event) return { event };
    const oldest = Math.min(...events.map((item) => item.sequence));
    if (!Number.isSafeInteger(oldest) || oldest <= 1 || (beforeSequence !== undefined && oldest >= beforeSequence))
      return;
    beforeSequence = oldest;
  }
  return undefined;
}
