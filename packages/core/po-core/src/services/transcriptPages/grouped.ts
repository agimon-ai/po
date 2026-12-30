import type { Context } from '@agimon-ai/po-contract/context';

import type {
  GroupedToolCallLink,
  GroupedTranscriptItem,
  GroupedTranscriptPage,
  GroupedTranscriptPageRequest,
} from '../../exports/sessionProtocol';
import { PO_NOTIFICATION_ENTRY_TYPE } from '../../schemas/notification';
import type { Entry } from '../../types/server/directHarnessRuntime';
import { recordTranscriptProjection } from '../platformFiles/diagnostics';
import { entryPosition } from './durable';
import {
  PAGE_BYTES,
  parseTranscriptRequest,
  projectTranscriptEntry,
  resolveIdentityContext,
  transcriptCursor,
  utf8Bytes,
  type IdentityCache,
  type TranscriptPageRuntime,
} from './shared';

type GroupingRole = 'standalone' | 'activity_start' | 'activity_append';

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasVisibleAssistantText(message: Record<string, unknown>): boolean {
  if (message.stopReason === 'error' || message.status === 'error') return true;
  const content = message.content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      isObjectRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0,
  );
}

function extractToolCallIds(message: Record<string, unknown>): string[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (isObjectRecord(block) && block.type === 'toolCall' && typeof block.id === 'string' && block.id.length > 0) {
      ids.push(block.id);
    }
  }
  return ids;
}

export function classifyGroupedEntry(entry: Entry): GroupingRole {
  if (entry.type === 'compaction' || entry.type === 'branch_summary') return 'standalone';
  if (entry.type === 'custom') {
    if (entry.customType === PO_NOTIFICATION_ENTRY_TYPE && isObjectRecord(entry.data) && entry.data.level === 'info') {
      return 'activity_append';
    }
    return 'standalone';
  }
  const message = entry.message as unknown;
  if (!isObjectRecord(message)) return 'standalone';
  const role = message.role;
  if (role === 'toolResult') return 'activity_append';
  if (role === 'assistant') {
    const hasText = hasVisibleAssistantText(message);
    const hasCalls = extractToolCallIds(message).length > 0;
    if (hasText && hasCalls) return 'activity_start';
    if (hasText) return 'standalone';
    return 'activity_append';
  }
  if (role === 'custom') {
    if (message.customType === 'po-codemode-finished' && message.display === true) return 'activity_append';
    if (
      isObjectRecord(message.details) &&
      typeof message.details.notice === 'string' &&
      message.details.notice.trim().length > 0
    ) {
      return 'activity_append';
    }
    return 'standalone';
  }
  return 'standalone';
}

export function buildGroupedToolCalls(entries: readonly Entry[]): GroupedToolCallLink[] {
  const calls = new Map<string, GroupedToolCallLink>();
  for (const entry of entries) {
    if (entry.type !== 'message') continue;
    const message = entry.message as unknown;
    if (!isObjectRecord(message)) continue;
    if (message.role === 'assistant') {
      for (const toolCallId of extractToolCallIds(message)) {
        const existing = calls.get(toolCallId);
        if (existing) existing.callEntryId ??= entry.id;
        else calls.set(toolCallId, { toolCallId, callEntryId: entry.id });
      }
    } else if (
      message.role === 'toolResult' &&
      typeof message.toolCallId === 'string' &&
      message.toolCallId.length > 0
    ) {
      const existing = calls.get(message.toolCallId);
      if (existing) existing.resultEntryId = entry.id;
      else calls.set(message.toolCallId, { toolCallId: message.toolCallId, resultEntryId: entry.id });
    }
  }
  return Array.from(calls.values());
}

function isOrphanToolResult(entry: Entry, knownCallIds: ReadonlySet<string>): boolean {
  if (entry.type !== 'message') return false;
  const message = entry.message as unknown;
  if (!isObjectRecord(message) || message.role !== 'toolResult') return false;
  return typeof message.toolCallId === 'string' && !knownCallIds.has(message.toolCallId);
}

export type RawGroup =
  | { kind: 'entry'; entry: Entry }
  | { kind: 'activity'; entries: Entry[]; continuesOlder: boolean; continuesNewer: boolean };

export function groupChronologicalEntries(entries: readonly Entry[]): RawGroup[] {
  const groups: RawGroup[] = [];
  for (const entry of entries) {
    const role = classifyGroupedEntry(entry);
    if (role === 'standalone') {
      groups.push({ kind: 'entry', entry });
    } else if (role === 'activity_start') {
      groups.push({ kind: 'activity', entries: [entry], continuesOlder: false, continuesNewer: false });
    } else {
      const previous = groups.at(-1);
      if (previous?.kind === 'activity') previous.entries.push(entry);
      else groups.push({ kind: 'activity', entries: [entry], continuesOlder: false, continuesNewer: false });
    }
  }
  return groups;
}

/**
 * Bounded grouped transcript page read: groups consecutive tool activity server-side over the same
 * `limit + 1` keyset scan window, trims incomplete outer-edge activity runs when possible, and enforces
 * the exact 8 MiB UTF-8 JSON envelope budget.
 */
export async function readGroupedTranscriptPage(
  runtime: TranscriptPageRuntime,
  request: GroupedTranscriptPageRequest,
  generation: number,
  context: Context,
): Promise<Omit<GroupedTranscriptPage, 'revision'>> {
  const { limit, newer, seq, position } = parseTranscriptRequest(runtime, request, generation);
  const rows = await runtime.lane.findEntries(
    {
      order: newer ? 'oldestFirst' : 'newestFirst',
      limit: limit + 1,
      ...(seq === undefined ? {} : { cursor: { seq, ...(position === undefined ? {} : { position }) } }),
    },
    context,
  );
  const pageLimit = Math.min(rows.length, limit);
  const hasMore = rows.length > pageLimit;
  const lookahead = hasMore ? rows[pageLimit] : undefined;
  const windowEntries = newer ? rows.slice(0, pageLimit) : rows.slice(0, pageLimit).toReversed();
  if (windowEntries.length === 0) {
    runtime.onPageBytes?.(0);
    return {
      items: [],
      context: [],
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
      generation,
    };
  }

  const groups = groupChronologicalEntries(windowEntries);
  let trimmedBySeam = false;
  if (!newer) {
    if (seq !== undefined) {
      const newestGroup = groups.at(-1);
      if (
        newestGroup?.kind === 'activity' &&
        buildGroupedToolCalls(newestGroup.entries).some(
          (call) => call.callEntryId !== undefined && call.resultEntryId === undefined,
        )
      ) {
        newestGroup.continuesNewer = true;
      }
    }
    const oldestGroup = groups[0];
    if (oldestGroup?.kind === 'activity' && lookahead !== undefined) {
      const firstRole = classifyGroupedEntry(oldestGroup.entries[0]!);
      const lookaheadContinues = firstRole === 'activity_append' && classifyGroupedEntry(lookahead) !== 'standalone';
      const calls = buildGroupedToolCalls(oldestGroup.entries);
      const hasOrphan = calls.some((call) => call.callEntryId === undefined && call.resultEntryId !== undefined);
      if (lookaheadContinues || hasOrphan) {
        if (groups.length > 1) {
          groups.shift();
          trimmedBySeam = true;
        } else {
          oldestGroup.continuesOlder = true;
          const knownCallIds = new Set(
            calls.filter((call) => call.callEntryId !== undefined).map((call) => call.toolCallId),
          );
          const firstNonOrphan = oldestGroup.entries.findIndex((entry) => !isOrphanToolResult(entry, knownCallIds));
          if (firstNonOrphan > 0) {
            oldestGroup.entries = oldestGroup.entries.slice(firstNonOrphan);
            trimmedBySeam = true;
          }
        }
      }
    }
  } else {
    const oldestGroup = groups[0];
    if (
      oldestGroup?.kind === 'activity' &&
      buildGroupedToolCalls(oldestGroup.entries).some(
        (call) => call.callEntryId === undefined && call.resultEntryId !== undefined,
      )
    ) {
      oldestGroup.continuesOlder = true;
    }
    const newestGroup = groups.at(-1);
    if (
      newestGroup?.kind === 'activity' &&
      lookahead !== undefined &&
      classifyGroupedEntry(lookahead) === 'activity_append'
    ) {
      if (groups.length > 1) {
        groups.pop();
        trimmedBySeam = true;
      } else {
        newestGroup.continuesNewer = true;
      }
    }
  }

  const history = await runtime.lane.readIdentities(context);
  const encode = (entry: Entry): string =>
    transcriptCursor(runtime.sessionId, runtime.laneName, generation, entry.seq, entryPosition(entry));
  const identityCache: IdentityCache = { seq: -1, value: undefined, bytes: 0 };

  const measureEnvelope = (first: Entry, last: Entry, more: boolean) => {
    const startCursor = encode(first);
    const endCursor = encode(last);
    const olderCursor = newer || more ? startCursor : null;
    const newerCursor = newer ? (more ? endCursor : null) : seq !== undefined ? endCursor : null;
    const identity = resolveIdentityContext(history, first.seq, identityCache);
    const overhead =
      utf8Bytes(
        JSON.stringify({
          items: [],
          context: [],
          startCursor,
          endCursor,
          olderCursor,
          newerCursor,
          generation,
          revision: Number.MAX_SAFE_INTEGER,
        }),
      ) + identity.bytes;
    return {
      overhead,
      startCursor,
      endCursor,
      olderCursor,
      newerCursor,
      context: identity.value ? [identity.value] : [],
    };
  };

  const scanOrder = newer ? groups : groups.toReversed();
  const accepted: { item: GroupedTranscriptItem; first: Entry; last: Entry }[] = [];
  let acceptedItemBytes = 0;
  let projectedRecordBytes = 0;
  let trimmedByBudget = false;

  for (let index = 0; index < scanOrder.length; index++) {
    const group = scanOrder[index]!;
    const moreIfAccepted = hasMore || trimmedBySeam || index < scanOrder.length - 1;
    if (group.kind === 'entry') {
      let projected = projectTranscriptEntry(group.entry);
      recordTranscriptProjection(projected.bytes);
      let item: GroupedTranscriptItem = { kind: 'entry', entry: projected.value };
      let itemBytes = utf8Bytes(JSON.stringify(item));
      const first = newer ? (accepted[0]?.first ?? group.entry) : group.entry;
      const last = newer ? group.entry : (accepted[0]?.last ?? group.entry);
      const envelope = measureEnvelope(first, last, moreIfAccepted);
      if (envelope.overhead + acceptedItemBytes + itemBytes + accepted.length > PAGE_BYTES) {
        if (accepted.length > 0) {
          trimmedByBudget = true;
          break;
        }
        projected = projectTranscriptEntry(group.entry, true);
        item = { kind: 'entry', entry: projected.value };
        itemBytes = utf8Bytes(JSON.stringify(item));
        if (envelope.overhead + itemBytes > PAGE_BYTES) {
          throw new Error('Transcript entry identity exceeds the page byte budget');
        }
      }
      accepted.push({ item, first: group.entry, last: group.entry });
      acceptedItemBytes += itemBytes;
      projectedRecordBytes += projected.bytes;
      continue;
    }

    const projectedEntries = group.entries.map((entry) => {
      const projected = projectTranscriptEntry(entry);
      recordTranscriptProjection(projected.bytes);
      return { entry, projected };
    });
    const fullItem: GroupedTranscriptItem = {
      kind: 'activity',
      id: group.entries[0]!.id,
      records: projectedEntries.map((row) => row.projected.value),
      calls: buildGroupedToolCalls(group.entries),
      continuesOlder: group.continuesOlder,
      continuesNewer: group.continuesNewer,
    };
    const fullItemBytes = utf8Bytes(JSON.stringify(fullItem));
    const fullFirst = newer ? (accepted[0]?.first ?? group.entries[0]!) : group.entries[0]!;
    const fullLast = newer ? group.entries.at(-1)! : (accepted[0]?.last ?? group.entries.at(-1)!);
    const fullEnvelope = measureEnvelope(fullFirst, fullLast, moreIfAccepted);

    if (fullEnvelope.overhead + acceptedItemBytes + fullItemBytes + accepted.length <= PAGE_BYTES) {
      accepted.push({ item: fullItem, first: group.entries[0]!, last: group.entries.at(-1)! });
      acceptedItemBytes += fullItemBytes;
      projectedRecordBytes += projectedEntries.reduce((sum, row) => sum + row.projected.bytes, 0);
      continue;
    }

    if (accepted.length > 0) {
      trimmedByBudget = true;
      break;
    }

    // Single activity item exceeds 8 MiB: split record-by-record into a valid continuation fragment.
    const recordOrder = newer ? projectedEntries : projectedEntries.toReversed();
    const kept: typeof projectedEntries = [];
    let bestFragment:
      | {
          item: GroupedTranscriptItem;
          first: Entry;
          last: Entry;
          recordBytes: number;
        }
      | undefined;
    for (let recordIndex = 0; recordIndex < recordOrder.length; recordIndex++) {
      const candidate = recordOrder[recordIndex]!;
      const nextKept = [...kept, candidate];
      const chrono = newer ? nextKept : nextKept.toReversed();
      const rawEntries = chrono.map((row) => row.entry);
      const splitDropped = recordIndex < recordOrder.length - 1;
      const candidateItem: GroupedTranscriptItem = {
        kind: 'activity',
        id: rawEntries[0]!.id,
        records: chrono.map((row) => row.projected.value),
        calls: buildGroupedToolCalls(rawEntries),
        continuesOlder: !newer ? splitDropped || group.continuesOlder : group.continuesOlder,
        continuesNewer: newer ? splitDropped || group.continuesNewer : group.continuesNewer,
      };
      const candidateBytes = utf8Bytes(JSON.stringify(candidateItem));
      const candidateEnvelope = measureEnvelope(rawEntries[0]!, rawEntries.at(-1)!, moreIfAccepted || splitDropped);
      if (candidateEnvelope.overhead + candidateBytes <= PAGE_BYTES) {
        kept.push(candidate);
        bestFragment = {
          item: candidateItem,
          first: rawEntries[0]!,
          last: rawEntries.at(-1)!,
          recordBytes: chrono.reduce((sum, row) => sum + row.projected.bytes, 0),
        };
        continue;
      }
      if (kept.length > 0) break;
      const omitted = projectTranscriptEntry(candidate.entry, true);
      const omittedSplit = recordOrder.length > 1;
      const omittedItem: GroupedTranscriptItem = {
        kind: 'activity',
        id: candidate.entry.id,
        records: [omitted.value],
        calls: buildGroupedToolCalls([candidate.entry]),
        continuesOlder: !newer ? omittedSplit || group.continuesOlder : group.continuesOlder,
        continuesNewer: newer ? omittedSplit || group.continuesNewer : group.continuesNewer,
      };
      const omittedBytes = utf8Bytes(JSON.stringify(omittedItem));
      const omittedEnvelope = measureEnvelope(candidate.entry, candidate.entry, moreIfAccepted || omittedSplit);
      if (omittedEnvelope.overhead + omittedBytes > PAGE_BYTES) {
        throw new Error('Transcript entry identity exceeds the page byte budget');
      }
      bestFragment = {
        item: omittedItem,
        first: candidate.entry,
        last: candidate.entry,
        recordBytes: omitted.bytes,
      };
      break;
    }
    if (bestFragment) {
      accepted.push({ item: bestFragment.item, first: bestFragment.first, last: bestFragment.last });
      projectedRecordBytes += bestFragment.recordBytes;
    }
    trimmedByBudget = true;
    break;
  }

  const ordered = newer ? accepted : accepted.toReversed();
  const finalFirst = ordered[0]!.first;
  const finalLast = ordered.at(-1)!.last;
  const finalMore = hasMore || trimmedBySeam || trimmedByBudget;
  const finalEnvelope = measureEnvelope(finalFirst, finalLast, finalMore);

  runtime.onPageBytes?.(projectedRecordBytes);
  return {
    items: ordered.map((row) => row.item),
    context: finalEnvelope.context,
    startCursor: finalEnvelope.startCursor,
    endCursor: finalEnvelope.endCursor,
    olderCursor: finalEnvelope.olderCursor,
    newerCursor: finalEnvelope.newerCursor,
    generation,
  };
}
