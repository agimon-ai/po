import type { Cursor, EntryId, EntryQuery, EntryRecord, Page } from '@agimon-ai/po-agent';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import type { Context } from '@agimon-ai/po-contract/context';

import type { DirectHarnessRuntime, Entry } from '../../types/server/directHarnessRuntime';

/** Most entry records read per storage call. */
const SCAN_BATCH = 100;

export interface TranscriptEntryQuery {
  order?: 'oldestFirst' | 'newestFirst';
  limit?: number;
  cursor?: { seq: number; position?: number };
}
export interface TranscriptLane {
  findEntries(query: TranscriptEntryQuery, context: Context): Promise<Entry[]>;
  /** The lane's `IdentityHistoryDoc`: one document read instead of a backwards scan for the avatar in effect. */
  readIdentities: DirectHarnessRuntime['readIdentities'];
}

/** Multiple model messages from one durable record share its sequence number. */
export function entryPosition(entry: Entry): number {
  return entry.id.includes(':') ? Number(entry.id.slice(entry.id.lastIndexOf(':') + 1)) : 0;
}

/** Scans one conversation's fork-aware entries, as `Conversation.entries` and `Storage.scanEntries` both do. */
export type DurableEntryScan = (
  query: Omit<EntryQuery, 'conversationId'>,
  limit: number,
  cursor: Cursor | undefined,
  context: Context,
) => Promise<Page<EntryRecord, Cursor>>;

/** Project only the current page, preserving raw ancestry even across page boundaries. */
export async function* durableEntriesNewestFirst(scan: DurableEntryScan, context: Context): AsyncGenerator<Entry> {
  yield* projectedHistory(scan, context, false);
}

/** Native edit bodies are for headless history only, never transcript or transport entries. */
export async function* projectedHistory(
  scan: DurableEntryScan,
  context: Context,
  includeEvidence: boolean,
  firstBatch = SCAN_BATCH,
): AsyncGenerator<Entry> {
  let cursor: Cursor | undefined;
  do {
    const page = await scan({ order: 'descending' }, cursor ? SCAN_BATCH : firstBatch, cursor, context);
    const oldest = page.items.at(-1);
    const predecessor =
      oldest && page.next
        ? (await scan({ maxEntryId: (oldest.id - 1) as EntryId }, 1, undefined, context)).items[0]
        : undefined;
    const entries = projectDurableEntries(page.items.toReversed(), predecessor ? String(predecessor.id) : null);
    const origins = includeEvidence ? new Map(page.items.map((raw) => [Number(raw.id), raw])) : undefined;
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      const raw = origins?.get(entry.seq);
      if (raw) {
        // Override any display fields with evidence from storage only.
        Object.assign(entry, { durableKind: raw.kind });
        if (raw.edits === undefined) Reflect.deleteProperty(entry, 'edits');
        else Object.assign(entry, { edits: raw.edits });
      }
      yield entry;
    }
    cursor = page.next;
  } while (cursor);
}

/** The newest projected entry that matches, reading only the pages up to it. */
export async function findNewestDurableEntry(
  scan: DurableEntryScan,
  context: Context,
  match: (entry: Entry) => boolean,
): Promise<Entry | undefined> {
  for await (const entry of durableEntriesNewestFirst(scan, context)) if (match(entry)) return entry;
  return undefined;
}

/** Keyset reads of one conversation: only the pages that hold the requested entries load. */
export function durableTranscriptLane(
  scan: DurableEntryScan,
  readIdentities: TranscriptLane['readIdentities'],
): TranscriptLane {
  return {
    async findEntries(query, context) {
      const ascending = query.order === 'oldestFirst';
      const after = query.cursor?.seq;
      const position = query.cursor?.position;
      const range: Omit<EntryQuery, 'conversationId'> = ascending
        ? {
            order: 'ascending',
            ...(after === undefined ? {} : { minEntryId: (after + (position === undefined ? 1 : 0)) as EntryId }),
          }
        : {
            order: 'descending',
            ...(after === undefined ? {} : { maxEntryId: (after - (position === undefined ? 1 : 0)) as EntryId }),
          };
      const limit = query.limit ?? Infinity;
      const maxRawRecords = Number.isFinite(limit) ? Math.max(limit * 4, SCAN_BATCH * 2) : Infinity;
      const found: Entry[] = [];
      let rawScanned = 0;
      let cursor: Cursor | undefined;
      do {
        const remainingRaw = Number.isFinite(maxRawRecords) ? maxRawRecords - rawScanned : SCAN_BATCH;
        if (remainingRaw <= 0) break;
        // Replay the boundary record for composite cursors, then discard only messages already emitted.
        const scanned = await scan(range, Math.min(limit - found.length, SCAN_BATCH, remainingRaw), cursor, context);
        rawScanned += scanned.items.length;
        const entries = projectDurableEntries(ascending ? scanned.items : scanned.items.toReversed());
        found.push(
          ...(ascending ? entries : entries.toReversed()).filter(
            (entry) =>
              after === undefined ||
              position === undefined ||
              entry.seq !== after ||
              (ascending ? entryPosition(entry) > position : entryPosition(entry) < position),
          ),
        );
        cursor = scanned.items.length === 0 ? undefined : scanned.next;
      } while (cursor && found.length < limit && rawScanned < maxRawRecords);
      return query.limit === undefined ? found : found.slice(0, query.limit);
    },
    readIdentities,
  };
}
