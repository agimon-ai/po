import type { Context } from '@agimon-ai/po-contract/context';
import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import type {
  ActivityRunPage,
  ActivityRunRequest,
  HistoryItem,
  HistoryToolCallLink,
  TranscriptItemsPage,
  TranscriptItemsRequest,
} from '../../exports/sessionProtocol';
import type { Entry } from '../../types/server/directHarnessRuntime';
import { recordTranscriptProjection } from '../platformFiles/diagnostics';
import { entryPosition } from './durable';
import {
  buildGroupedToolCalls,
  classifyGroupedEntry,
  groupChronologicalEntries,
  isObjectRecord,
  type RawGroup,
} from './grouped';
import {
  PAGE_BYTES,
  parseTranscriptRequest,
  projectTranscriptEntry,
  resolveIdentityContext,
  transcriptCursor,
  utf8Bytes,
  type TranscriptPageRuntime,
} from './shared';

/** Raw records scanned per batch while collecting top-level items. */
const ITEM_SCAN_BATCH = 200;
const DEFAULT_ITEMS = 20;
/** Most raw records one items page scans before it stops looking for more items or the owning prompt. */
export const MAX_ITEM_SCAN_RECORDS = 2000;
/** Extra items scanned past the requested count to reach the owning prompt. */
const MAX_TURN_EXTRA_ITEMS = 20;
/** Records the separate backward scan reads looking for the owning prompt of a huge run. */
const MAX_TURN_HEAD_SCAN = 500;
/** Inline byte cap of one activity run; a larger run keeps its head and newest tail and names the middle by cursor. */
export const MAX_RUN_INLINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_RUN_RECORDS = 50;
const MAX_RUN_RECORDS = 100;
const ENVELOPE_RESERVE = 64 * 1024;

type ItemGroup = RawGroup & { startScanned: boolean };
interface Key {
  seq: number;
  position: number | undefined;
}

const keyOf = (entry: Entry): Key => ({ seq: entry.seq, position: entryPosition(entry) });
const compareKey = (left: Key, right: Key): number =>
  left.seq - right.seq || (left.position ?? 0) - (right.position ?? 0);
const cursorQuery = (key: Key) => ({ seq: key.seq, ...(key.position === undefined ? {} : { position: key.position }) });

function isUserPrompt(group: RawGroup | undefined): boolean {
  if (group?.kind !== 'entry' || group.entry.type !== 'message') return false;
  const message = group.entry.message as unknown;
  return isObjectRecord(message) && message.role === 'user';
}

function historyCalls(entries: readonly Entry[], ordinals: boolean): HistoryToolCallLink[] {
  return buildGroupedToolCalls(entries).map((call, ordinal) => (ordinals ? { ...call, ordinal } : call));
}

function runTotals(entries: readonly Entry[], complete: boolean) {
  const names = new Set<string>();
  let calls = 0;
  let failed = 0;
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    const message = entry.message as unknown;
    if (!isObjectRecord(message)) continue;
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isObjectRecord(block) || block.type !== 'toolCall') continue;
        calls++;
        if (typeof block.name === 'string') names.add(block.name);
      }
    } else if (message.role === 'toolResult' && message.isError === true) failed++;
  }
  return { calls, failed, names: Array.from(names), complete };
}

/** Exclusive (low, high) keyset range of one run's omitted middle, bound to session, lane and generation. */
function encodeGroupCursor(runtime: TranscriptPageRuntime, generation: number, low: Key, high: Key): string {
  return Base64Url.encode(
    JSON.stringify([
      'run',
      runtime.sessionId,
      runtime.laneName,
      generation,
      low.seq,
      low.position ?? null,
      high.seq,
      high.position ?? null,
    ]),
  );
}

function parseGroupCursor(runtime: TranscriptPageRuntime, value: unknown, generation: number): { low: Key; high: Key } {
  if (typeof value !== 'string' || value.length > 1024) throw new Error('Invalid activity run cursor');
  let cursor: unknown;
  try {
    cursor = JSON.parse(Result.getOrThrow(Base64Url.decodeString(value)));
  } catch {
    throw new Error('Invalid activity run cursor');
  }
  const isSeq = (item: unknown) => Number.isSafeInteger(item) && (item as number) >= 0;
  const isPosition = (item: unknown) => item === null || isSeq(item);
  if (
    !Array.isArray(cursor) ||
    cursor.length !== 8 ||
    cursor[0] !== 'run' ||
    cursor[1] !== runtime.sessionId ||
    cursor[2] !== runtime.laneName ||
    !isSeq(cursor[4]) ||
    !isPosition(cursor[5]) ||
    !isSeq(cursor[6]) ||
    !isPosition(cursor[7])
  )
    throw new Error('Invalid activity run cursor');
  if (cursor[3] !== generation) throw new Error('STALE_TRANSCRIPT_CURSOR');
  return {
    low: { seq: cursor[4] as number, position: (cursor[5] as number | null) ?? undefined },
    high: { seq: cursor[6] as number, position: (cursor[7] as number | null) ?? undefined },
  };
}

function projectBounded(entry: Entry, cap: number) {
  let projected = projectTranscriptEntry(entry);
  if (projected.bytes > cap) projected = projectTranscriptEntry(entry, true);
  recordTranscriptProjection(projected.bytes);
  return projected;
}

/**
 * Turn-aligned item page: scans 200-record batches until "items" top-level items and their owning prompt are
 * collected, within MAX_ITEM_SCAN_RECORDS. A run over 2 MiB keeps record 0 as "head", names the omitted middle by
 * "gap.groupCursor" for readActivityRun, and inlines its newest tail.
 */
export async function readTranscriptItems(
  runtime: TranscriptPageRuntime,
  request: TranscriptItemsRequest,
  generation: number,
  context: Context,
): Promise<Omit<TranscriptItemsPage, 'revision'>> {
  const target = request.items ?? DEFAULT_ITEMS;
  if (!Number.isInteger(target) || target < 1 || target > 50)
    throw new Error('Transcript item count must be between 1 and 50');
  const { newer, seq, position } = parseTranscriptRequest(
    runtime,
    { cursor: request.cursor, direction: request.direction },
    generation,
  );
  const rows: Entry[] = [];
  let exhausted = false;
  let groups: ItemGroup[] = [];
  const regroup = () => {
    groups = groupChronologicalEntries(newer ? rows : rows.toReversed()).map((group) => ({
      ...group,
      startScanned: true,
    }));
    const oldest = groups[0];
    if (
      oldest?.kind === 'activity' &&
      classifyGroupedEntry(oldest.entries[0]!) === 'activity_append' &&
      (newer ? seq !== undefined : !exhausted)
    )
      oldest.startScanned = false;
  };
  // Complete groups in scan order: an open run at the far edge is held back until it is scanned to its end.
  const usable = (): ItemGroup[] => {
    const ordered = newer ? [...groups] : groups.toReversed();
    const edge = ordered.at(-1);
    if (!exhausted && edge?.kind === 'activity' && (newer || !edge.startScanned)) ordered.pop();
    return ordered;
  };
  const enough = (): boolean => {
    const ordered = usable();
    if (ordered.length < target) return false;
    if (newer) return ordered.length > target;
    return (
      ordered.length >= target + MAX_TURN_EXTRA_ITEMS ||
      ordered.slice(target - 1, target + MAX_TURN_EXTRA_ITEMS).some(isUserPrompt)
    );
  };
  let scanCursor: Key | undefined = seq === undefined ? undefined : { seq, position };
  while (!exhausted && rows.length < MAX_ITEM_SCAN_RECORDS) {
    const limit = Math.min(ITEM_SCAN_BATCH, MAX_ITEM_SCAN_RECORDS - rows.length);
    const batch = await runtime.lane.findEntries(
      {
        order: newer ? 'oldestFirst' : 'newestFirst',
        limit,
        ...(scanCursor === undefined ? {} : { cursor: cursorQuery(scanCursor) }),
      },
      context,
    );
    rows.push(...batch);
    if (batch.length < limit) exhausted = true;
    if (batch.length > 0) scanCursor = keyOf(batch.at(-1)!);
    regroup();
    if (enough()) break;
  }
  const capped = !exhausted && rows.length >= MAX_ITEM_SCAN_RECORDS;

  // Select in scan order: the requested count, then on to the owning prompt (older) or up to the next one (newer).
  let ordered = usable();
  if (ordered.length === 0 && groups.length > 0) ordered = [newer ? groups[0]! : groups.at(-1)!];
  const selected: ItemGroup[] = [];
  let nextIsPrompt = false;
  for (const group of ordered) {
    if (selected.length >= target) {
      if (newer && isUserPrompt(group)) {
        nextIsPrompt = true;
        break;
      }
      if (!newer && isUserPrompt(selected.at(-1))) break;
      if (selected.length >= target + MAX_TURN_EXTRA_ITEMS) break;
    }
    selected.push(group);
  }
  if (selected.length === 0) {
    runtime.onPageBytes?.(0);
    return {
      items: [],
      turnAligned: true,
      context: [],
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
      generation,
    };
  }

  let projectedBytes = 0;
  const toItem = (group: ItemGroup): { item: HistoryItem; bytes: number; first: Entry; last: Entry } => {
    if (group.kind === 'entry') {
      const projected = projectBounded(group.entry, PAGE_BYTES / 2);
      projectedBytes += projected.bytes;
      const item: HistoryItem = { kind: 'entry', entry: projected.value };
      return { item, bytes: utf8Bytes(JSON.stringify(item)), first: group.entry, last: group.entry };
    }
    const entries = group.entries;
    const ordinalBase = group.startScanned ? 'start' : 'unknown';
    const calls = historyCalls(entries, group.startScanned);
    const projectedRows = entries.map((entry) => projectBounded(entry, MAX_RUN_INLINE_BYTES / 2));
    const totals = runTotals(entries, group.startScanned);
    const total = projectedRows.reduce((sum, row) => sum + row.bytes, 0);
    const base = { first: entries[0]!, last: entries.at(-1)! };
    if (total <= MAX_RUN_INLINE_BYTES || entries.length < 3) {
      projectedBytes += total;
      const item: HistoryItem = {
        kind: 'activity',
        id: entries[0]!.id,
        records: projectedRows.map((row) => row.value),
        calls,
        ordinalBase,
        totals,
      };
      return { item, bytes: utf8Bytes(JSON.stringify(item)), ...base };
    }
    // Cut run: head is record 0, the tail is the newest records within the inline cap, the middle is on demand.
    let budget = MAX_RUN_INLINE_BYTES - projectedRows[0]!.bytes;
    let tailStart = entries.length;
    while (tailStart > 2 && budget >= projectedRows[tailStart - 1]!.bytes) {
      tailStart--;
      budget -= projectedRows[tailStart]!.bytes;
    }
    if (tailStart === entries.length) tailStart--;
    const visible = new Set([entries[0]!.id, ...entries.slice(tailStart).map((entry) => entry.id)]);
    projectedBytes += projectedRows[0]!.bytes;
    for (let index = tailStart; index < entries.length; index++) projectedBytes += projectedRows[index]!.bytes;
    const item: HistoryItem = {
      kind: 'activity',
      id: entries[0]!.id,
      head: [projectedRows[0]!.value],
      gap: {
        groupCursor: encodeGroupCursor(runtime, generation, keyOf(entries[0]!), keyOf(entries[tailStart]!)),
        omittedCalls: runTotals(entries.slice(1, tailStart), true).calls,
      },
      records: projectedRows.slice(tailStart).map((row) => row.value),
      calls: calls.filter(
        (call) =>
          (call.callEntryId !== undefined && visible.has(call.callEntryId)) ||
          (call.resultEntryId !== undefined && visible.has(call.resultEntryId)),
      ),
      ordinalBase,
      totals,
    };
    return { item, bytes: utf8Bytes(JSON.stringify(item)), ...base };
  };

  const accepted: ReturnType<typeof toItem>[] = [];
  let acceptedBytes = 0;
  let trimmed = false;
  for (const group of selected) {
    const built = toItem(group);
    if (accepted.length > 0 && acceptedBytes + built.bytes > PAGE_BYTES - ENVELOPE_RESERVE) {
      trimmed = true;
      break;
    }
    accepted.push(built);
    acceptedBytes += built.bytes;
  }
  const allScanned = exhausted && accepted.length === ordered.length && ordered.length === groups.length;
  const turnAligned = !trimmed && (newer ? nextIsPrompt || allScanned : isUserPrompt(selected.at(-1)) || allScanned);
  const chrono = newer ? accepted : accepted.toReversed();
  const first = chrono[0]!.first;
  const last = chrono.at(-1)!.last;
  const encode = (entry: Entry) =>
    transcriptCursor(runtime.sessionId, runtime.laneName, generation, entry.seq, entryPosition(entry));
  const startCursor = encode(first);
  const endCursor = encode(last);
  const olderCursor = newer || !allScanned ? startCursor : null;
  const newerCursor = newer ? (allScanned ? null : endCursor) : seq !== undefined ? endCursor : null;
  const history = await runtime.lane.readIdentities(context);
  const identity = resolveIdentityContext(history, first.seq, { seq: -1, value: undefined, bytes: 0 });

  // A huge run hit the scan cap before its prompt: a separately bounded backward scan looks for the owning prompt.
  let turnHead: HistoryItem[] | undefined;
  let turnHeadMissing: boolean | undefined;
  if (!newer && !turnAligned && capped && !trimmed) {
    const back = await runtime.lane.findEntries(
      { order: 'newestFirst', limit: MAX_TURN_HEAD_SCAN, cursor: cursorQuery(keyOf(first)) },
      context,
    );
    const promptIndex = back.findIndex((entry) => isUserPrompt({ kind: 'entry', entry }));
    if (promptIndex < 0) turnHeadMissing = true;
    else {
      const headGroups = groupChronologicalEntries(back.slice(0, promptIndex + 1).toReversed());
      turnHead = headGroups.map((group, index): HistoryItem => {
        const opener = projectBounded(
          group.kind === 'entry' ? group.entry : group.entries[0]!,
          MAX_RUN_INLINE_BYTES / 2,
        );
        projectedBytes += opener.bytes;
        if (group.kind === 'entry') return { kind: 'entry', entry: opener.value };
        // Only each run's first record: the run that continues into the page is in "items".
        return {
          kind: 'activity',
          id: group.entries[0]!.id,
          head: [opener.value],
          records: [],
          calls: [],
          ordinalBase: index === 0 ? 'start' : 'unknown',
        };
      });
    }
  }

  runtime.onPageBytes?.(projectedBytes);
  return {
    items: chrono.map((row) => row.item),
    ...(turnHead ? { turnHead } : {}),
    ...(turnHeadMissing ? { turnHeadMissing } : {}),
    turnAligned,
    context: identity.value ? [identity.value] : [],
    startCursor,
    endCursor,
    olderCursor,
    newerCursor,
    generation,
  };
}

/** The omitted middle of a cut activity run, read on demand by its "gap.groupCursor", never past either bound. */
export async function readActivityRun(
  runtime: TranscriptPageRuntime,
  request: ActivityRunRequest,
  generation: number,
  context: Context,
): Promise<ActivityRunPage> {
  const { low, high } = parseGroupCursor(runtime, request.groupCursor, generation);
  const limit = request.limit ?? DEFAULT_RUN_RECORDS;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUN_RECORDS)
    throw new Error('Activity run limit must be between 1 and 100');
  if (request.direction !== undefined && !['older', 'newer'].includes(request.direction))
    throw new Error('Invalid transcript direction');
  const newer = request.direction === 'newer';
  const rows = await runtime.lane.findEntries(
    { order: newer ? 'oldestFirst' : 'newestFirst', limit: limit + 1, cursor: cursorQuery(newer ? low : high) },
    context,
  );
  const inside = rows.filter((entry) => compareKey(keyOf(entry), low) > 0 && compareKey(keyOf(entry), high) < 0);
  const kept = inside.slice(0, limit);
  const more = inside.length > limit;
  const chrono = newer ? kept : kept.toReversed();
  let bytes = 0;
  const records = chrono.map((entry) => {
    const projected = projectBounded(entry, MAX_RUN_INLINE_BYTES);
    bytes += projected.bytes;
    return projected.value;
  });
  runtime.onPageBytes?.(bytes);
  const oldest = chrono[0];
  const newest = chrono.at(-1);
  return {
    records,
    calls: historyCalls(chrono, false),
    olderCursor: !newer && more && oldest ? encodeGroupCursor(runtime, generation, low, keyOf(oldest)) : null,
    newerCursor: newer && more && newest ? encodeGroupCursor(runtime, generation, keyOf(newest), high) : null,
  };
}
