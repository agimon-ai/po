import {
  PoSessionCollaborationContract,
  PoSessionHistoryContract,
  type ProtocolClient,
  type SessionCollaborationRef,
} from '@agimon-ai/po-core/sessionProtocol';
import { foldDurableWindow, initialSessionState } from '@agimon-ai/po-web-dashboard/core';

type Source = { client: ProtocolClient; localId: string };
export type Landing = { journal: 'people_only' | 'assistant'; text: string } | 'unavailable' | 'retry';

async function peopleMessage(ref: SessionCollaborationRef, id: string, active: () => boolean): Promise<Landing> {
  let beforeSequence: number | undefined;
  while (active()) {
    const { events } = await ref.readPeopleJournalPage({
      ...(beforeSequence === undefined ? {} : { beforeSequence }),
      limit: 100,
    });
    if (!active()) return 'unavailable';
    const event = events.find((item) => item.eventId === id);
    if (event) return { journal: 'people_only', text: event.body };
    const next = Math.min(...events.map((item) => item.sequence));
    if (!Number.isSafeInteger(next) || next <= 1 || (beforeSequence !== undefined && next >= beforeSequence)) break;
    beforeSequence = next;
  }
  return 'unavailable';
}

async function assistantMessage(source: Source, id: string, active: () => boolean): Promise<Landing> {
  const history = await source.client.get(PoSessionHistoryContract, { sessionId: source.localId });
  try {
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (active()) {
      const page = await history.readTranscriptItems({ ...(cursor ? { cursor } : {}), direction: 'older', items: 50 });
      if (!active()) return 'unavailable';
      const records = page.items.flatMap((item) => (item.kind === 'entry' ? [{ entry: item.entry }] : []));
      const { entries } = foldDurableWindow({
        baseState: initialSessionState,
        previousEntries: [],
        contextEntries: [],
        records,
        projections: [],
        liveFrames: [],
        atLatest: false,
      });
      const entry = entries.find((item) => item.id === id || item.sourceEntryId === id);
      if (entry?.kind === 'user' || entry?.kind === 'assistant') return { journal: 'assistant', text: entry.text };
      if (!page.olderCursor || seen.has(page.olderCursor)) break;
      cursor = page.olderCursor;
      seen.add(cursor);
    }
    return 'unavailable';
  } finally {
    history.release();
  }
}

// Taps intentionally contain no journal or body. Only the admitted session may resolve the opaque ID.
export async function lookupTap(source: Source, eventId: string, active: () => boolean): Promise<Landing> {
  try {
    const ref = await source.client.get(PoSessionCollaborationContract, { sessionId: source.localId });
    try {
      for (const journal of ['people_only', 'assistant'] as const) {
        if (!active()) return 'unavailable';
        let result;
        try {
          result = await ref.lookupMessageWindow({ journal, eventId, limit: 1 });
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === 'forbidden' || code === 'access_revoked') return 'unavailable';
          if (code !== 'not_found') return 'retry';
          continue;
        }
        if (!active() || journal !== result.journal || result.eventIds.length > 1) return 'unavailable';
        if (!result.eventIds.length) continue;
        const id = result.eventIds[0];
        if (!id) return 'unavailable';
        if (journal === 'people_only') return id === eventId ? await peopleMessage(ref, id, active) : 'unavailable';
        return await assistantMessage(source, id, active);
      }
      return 'unavailable';
    } finally {
      ref.release();
    }
  } catch (error) {
    const code = (error as { code?: string })?.code;
    return code === 'forbidden' || code === 'access_revoked' ? 'unavailable' : 'retry';
  }
}
