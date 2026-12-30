/** Branch-isolated, row-bounded history reads of the active conversation. */
import type { EntryId, EntryRecord } from '@agimon-ai/po-agent';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';

import type { HistoryScanPage, HistoryScanQuery } from '../types/server/directHarnessRuntime';
import { PO_ENTRY_KIND, nativeId } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

const PROJECTED_ID = /^(\d{1,15})(?::(\d{1,4}))?$/u;
const MAX_ENTRY_IDS = 100;
const MAX_SCAN_LIMIT = 100;

function parseEntryId(value: unknown): { seq: number; position?: number } {
  const match = typeof value === 'string' ? PROJECTED_ID.exec(value) : null;
  if (!match) throw new TypeError('Entry IDs must look like "42" or "42:1".');
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new TypeError('Entry IDs must be positive integers.');
  return match[2] === undefined ? { seq } : { seq, position: Number(match[2]) };
}

function projectRecord(record: EntryRecord): Record<string, unknown>[] {
  return projectDurableEntries([record]).map((entry) => ({ ...entry, durableKind: record.kind }));
}

/**
 * Branch-isolated entry reads. An ID present in this conversation's warm metadata index was written to (or copied into)
 * this conversation's own index, so its single-row global read is safe; every other ID is checked against ancestry.
 */
export async function readEntriesById<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  entryIds: readonly string[],
): Promise<Record<string, unknown>[]> {
  if (!Array.isArray(entryIds)) throw new TypeError('entryIds must be an array.');
  if (entryIds.length > MAX_ENTRY_IDS) throw new RangeError('Read at most 100 entry IDs per call.');
  const parsed = entryIds.map(parseEntryId);
  const lane = scope.conversation;
  const records = new Map<number, EntryRecord | undefined>();
  for (const { seq } of parsed) {
    if (records.has(seq)) continue;
    const id = nativeId<EntryId>(String(seq));
    const record = scope.projection.metadataIndex.hasCachedEntry(lane.id, seq)
      ? await lane.entryById(id, scope.context)
      : await lane.entry(id, scope.context);
    records.set(seq, record);
  }
  const result: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const [index, { seq, position }] of parsed.entries()) {
    const key = entryIds[index]!;
    if (seen.has(key)) continue;
    seen.add(key);
    const record = records.get(seq);
    if (!record) continue;
    const projected = projectRecord(record);
    if (position === undefined) result.push(...projected);
    else {
      const match = projected.find((entry) => entry.id === key);
      if (match) result.push(match);
    }
  }
  return result;
}

/**
 * Newest real compaction boundary through the head-marker index: a `pi.compaction` (its head is the first kept entry)
 * or a self-headed `po.entry` checkpoint. Other head markers, such as `pi.reset`, are skipped.
 */
export async function findLatestCompactionBoundary<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  atOrBeforeEntryId?: string,
): Promise<string | undefined> {
  let upper =
    atOrBeforeEntryId === undefined ? undefined : nativeId<EntryId>(String(parseEntryId(atOrBeforeEntryId).seq));
  const lane = scope.conversation;
  for (;;) {
    const marker = await lane.latestHeadMarker(upper, scope.context);
    if (!marker) return undefined;
    if (marker.kind === 'pi.compaction' || (marker.kind === PO_ENTRY_KIND && marker.head === marker.id))
      return String(marker.head);
    if (Number(marker.id) <= 1) return undefined;
    upper = nativeId<EntryId>(String(Number(marker.id) - 1));
  }
}

export async function scanHistory<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  query: HistoryScanQuery,
): Promise<HistoryScanPage> {
  if (!query || typeof query !== 'object') throw new TypeError('scanHistory requires a query.');
  const { order = 'newest', minEntryId, maxEntryId, limit } = query;
  if (order !== 'newest' && order !== 'oldest') throw new TypeError('order must be "newest" or "oldest".');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT)
    throw new RangeError('scanHistory limit must be an integer from 1 to 100.');
  const bound = (value: string | undefined) =>
    value === undefined ? undefined : nativeId<EntryId>(String(parseEntryId(value).seq));
  const min = bound(minEntryId);
  const max = bound(maxEntryId);
  const page = await scope.conversation.entries(
    {
      order: order === 'newest' ? 'descending' : 'ascending',
      ...(min === undefined ? {} : { minEntryId: min }),
      ...(max === undefined ? {} : { maxEntryId: max }),
    },
    limit,
    undefined,
    scope.context,
  );
  const last = page.items.at(-1);
  return {
    entries: page.items.flatMap(projectRecord),
    ...(last === undefined ? {} : { lastEntryId: String(last.id) }),
    done: page.next === undefined,
  };
}

/**
 * Branch-wide durable `ContextEdit` records (`omit` / `replace`) ordered oldest-to-newest so the latest edit per
 * numeric `target` wins. Uses `projection: "context"` so entries without model messages omit `data`, and returns
 * only the detached edit objects without full bodies of unselected entries.
 */
export async function readBranchEdits<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Promise<Record<string, unknown>[]> {
  const edits: Record<string, unknown>[] = [];
  let cursor: Parameters<LaneRuntimeScope<TContext>['conversation']['entries']>[2];
  for (;;) {
    const page = await scope.conversation.entries(
      { order: 'ascending', projection: 'context' },
      MAX_SCAN_LIMIT,
      cursor,
      scope.context,
    );
    for (const record of page.items) {
      if (!record.edits?.length) continue;
      for (const edit of record.edits) {
        edits.push(structuredClone(edit) as unknown as Record<string, unknown>);
      }
    }
    if (page.next === undefined) break;
    cursor = page.next;
  }
  return edits;
}
