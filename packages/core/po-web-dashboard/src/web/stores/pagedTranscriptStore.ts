import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';
import { PO_NOTIFICATION_ENTRY_TYPE } from '@agimon-ai/po-core/notification';
import {
  PoProtocolError,
  type ActivityRunPage,
  type ActivityRunRequest,
  type GroupedTranscriptItem,
  type GroupedTranscriptPage,
  type GroupedTranscriptPageRequest,
  type HistoryItem,
  type HistoryToolCallLink,
  type JsonValue,
  type ProtocolEvent,
  type SessionLive,
  type SessionService,
  type SessionServiceState,
  type TranscriptItemsPage,
  type TranscriptItemsRequest,
  type TranscriptPage,
} from '@agimon-ai/po-core/sessionProtocol';
import { batch } from '@tanstack/store';

import type { BrowserPerformanceEvent } from '../lib/browserTelemetry';
import type { DurableWindowRecord } from '../lib/sessionModel';
import { hasSessionProtocol } from '../lib/sessionProtocolCommands';
import { bindImageReader } from './imageRefStore';
import {
  applySessionLifecycle,
  bindHistoryReader,
  clearPagedOlderHistory,
  commitDurableWindow,
  refreshSessionSelection,
  beginSessionReplay,
  endSessionReplay,
  setPagedHistory,
  applySettingsSwitch,
  type ActivityRunState,
  type HistoryEdgeState,
  setSessionCompacting,
  setSessionStreamed,
} from './sessionStore';

const PAGE_SIZE = 100;
const MAX_BUFFER = 512;
export const MAX_SEQ_BY_ID_ENTRIES = 10_000;
const MIB = 1024 * 1024;
/** Summed projected bytes a web transcript window keeps before it evicts from the edge farthest from the reader. */
export const WEB_TRANSCRIPT_BYTE_BUDGET = 24 * MIB;
/** The native window budget: a phone holds a third of what a browser tab does. */
export const NATIVE_TRANSCRIPT_BYTE_BUDGET = 8 * MIB;
type Direction = 'older' | 'newer' | 'latest';
type Edge = 'older' | 'newer';
/** A projected entry id: the record's sequence, then the message's position when the record holds several. */
const ENTRY_ID = /^(\d{1,15})(?::\d{1,4})?$/u;

type AnyTranscriptPage = TranscriptItemsPage | GroupedTranscriptPage | TranscriptPage;

export type PagedTranscriptService = Pick<SessionService, 'readTranscriptPage'> & {
  readGroupedTranscriptPage?: (args: GroupedTranscriptPageRequest, context: Context) => Promise<AnyTranscriptPage>;
  /** Turn-aligned item pages (`po.session.history@1` or dormant `?format=items-v1`), tried first. */
  readTranscriptItems?: (args: TranscriptItemsRequest, context: Context) => Promise<AnyTranscriptPage>;
  /** The omitted middle of a cut activity run, read on demand by its signed group cursor. */
  readActivityRun?: (args: ActivityRunRequest, context: Context) => Promise<ActivityRunPage>;
};

export interface PagedTranscriptOptions {
  /** Summed page bytes kept in the window; defaults to {@link WEB_TRANSCRIPT_BYTE_BUDGET}. */
  readonly byteBudget?: number;
}

interface NormalizedGroupSpan {
  readonly groupId: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly calls: readonly HistoryToolCallLink[];
  readonly continuesOlder: boolean;
  readonly continuesNewer: boolean;
  readonly ordinalBase?: 'start' | 'unknown';
  /** Leading records that are the cut run's `head`; hydrated gap records insert right after them. */
  readonly headCount?: number;
  readonly gap?: {
    readonly groupCursor: string;
    readonly omittedCalls: number;
  };
  readonly totals?: ActivityRunState['totals'];
}

interface NormalizedItems {
  entries: JsonValue[];
  groups: NormalizedGroupSpan[];
}

interface NormalizedTranscriptPage extends NormalizedItems {
  context: JsonValue[];
  startCursor: string | null;
  endCursor: string | null;
  olderCursor: string | null;
  newerCursor: string | null;
  generation: number;
  revision: number;
  /** Projected bytes of `entries`, the unit of the window budget. */
  bytes: number;
  /** The owning prompt pinned above a run the main scan could not reach the start of. */
  turnHead?: NormalizedItems;
  turnHeadMissing?: boolean;
}

function isTranscriptReadUnsupported(error: unknown): boolean {
  return error instanceof PoProtocolError && (error.code === 'not_found' || error.code === 'unsupported');
}

function isOfflineError(error: unknown): boolean {
  const online = (globalThis as { navigator?: { onLine?: boolean } }).navigator?.onLine;
  if (online === false) return true;
  if (error instanceof PoProtocolError) return /disconnect|offline|link_closed/iu.test(error.code);
  return /offline|network|failed to fetch|disconnected/iu.test(error instanceof Error ? error.message : String(error));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function entryIdOf(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const id = (entry as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function recordBytes(entry: unknown): number {
  return JSON.stringify(entry)?.length ?? 0;
}

function sumBytes(entries: readonly unknown[]): number {
  let bytes = 0;
  for (const entry of entries) bytes += recordBytes(entry);
  return bytes;
}

/** The durable sequence of a projected record: its id's leading number, else a numeric `seq` field. */
export function durableSeqOf(entry: unknown): number | undefined {
  const id = entryIdOf(entry);
  const match = id === undefined ? null : ENTRY_ID.exec(id);
  if (match) return Number(match[1]);
  const seq = (entry as { seq?: unknown } | undefined)?.seq;
  return typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : undefined;
}

/** The record sequence a live `transcriptCursor` names, or undefined for an opaque cursor. */
export function seqFromTranscriptCursor(cursor: unknown): number | undefined {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 1024 || typeof atob !== 'function')
    return undefined;
  try {
    const base64 = cursor.replaceAll('-', '+').replaceAll('_', '/');
    const decoded: unknown = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
    const seq = Array.isArray(decoded) ? decoded[3] : undefined;
    return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined;
  } catch {
    return undefined;
  }
}

function normalizeItems(items: readonly (HistoryItem | GroupedTranscriptItem)[], tailOpen: boolean): NormalizedItems {
  const entries: JsonValue[] = [];
  const groups: NormalizedGroupSpan[] = [];
  items.forEach((item, index) => {
    if (item.kind === 'entry') {
      entries.push(item.entry);
      return;
    }
    const startIndex = entries.length;
    if ('ordinalBase' in item) {
      const head = item.head ?? [];
      for (const record of head) entries.push(record);
      for (const record of item.records) entries.push(record);
      if (entries.length - 1 < startIndex) return;
      groups.push({
        groupId: item.id,
        startIndex,
        endIndex: entries.length - 1,
        calls: item.calls,
        // Item pages are turn aligned; only a run whose start was never read continues above the page.
        continuesOlder: item.ordinalBase === 'unknown' && head.length === 0,
        continuesNewer: tailOpen && index === items.length - 1,
        ordinalBase: item.ordinalBase,
        ...(head.length > 0 ? { headCount: head.length } : {}),
        ...(item.gap ? { gap: item.gap } : {}),
        ...(item.totals ? { totals: item.totals } : {}),
      });
      return;
    }
    for (const record of item.records) entries.push(record);
    if (entries.length - 1 < startIndex) return;
    groups.push({
      groupId: item.id,
      startIndex,
      endIndex: entries.length - 1,
      calls: item.calls,
      continuesOlder: item.continuesOlder,
      continuesNewer: item.continuesNewer,
    });
  });
  return { entries, groups };
}

function normalizeTranscriptPage(raw: AnyTranscriptPage): NormalizedTranscriptPage {
  const cursors = {
    context: [...raw.context],
    startCursor: raw.startCursor,
    endCursor: raw.endCursor,
    olderCursor: raw.olderCursor,
    newerCursor: raw.newerCursor,
    generation: raw.generation,
    revision: raw.revision,
  };
  if ('items' in raw) {
    const { entries, groups } = normalizeItems(raw.items, raw.newerCursor !== null);
    const turnHead =
      'turnHead' in raw && raw.turnHead && raw.turnHead.length > 0 ? normalizeItems(raw.turnHead, false) : undefined;
    return {
      ...cursors,
      entries,
      groups,
      bytes: sumBytes(entries) + (turnHead ? sumBytes(turnHead.entries) : 0),
      ...(turnHead ? { turnHead } : {}),
      ...('turnHeadMissing' in raw && raw.turnHeadMissing === true ? { turnHeadMissing: true } : {}),
    };
  }
  return {
    ...cursors,
    entries: [...raw.entries],
    groups: [],
    bytes: sumBytes(raw.entries),
  };
}

function ordinalsOf(span: NormalizedGroupSpan): Readonly<Record<string, number>> | undefined {
  if (span.ordinalBase !== 'start') return undefined;
  const ordinals: Record<string, number> = {};
  for (const call of span.calls) if (call.ordinal !== undefined) ordinals[call.toolCallId] = call.ordinal;
  return ordinals;
}

function pushItemRecords(
  records: DurableWindowRecord[],
  items: NormalizedItems,
  seqById: ReadonlyMap<string, number>,
  openTailGroupId: string | undefined,
  skip?: ReadonlySet<string>,
): string | undefined {
  const spanByIndex = new Map<
    number,
    {
      groupId: string;
      span: NormalizedGroupSpan;
      ordinals?: Record<string, number>;
    }
  >();
  let nextOpenTail: string | undefined;
  for (let g = 0; g < items.groups.length; g++) {
    const span = items.groups[g]!;
    const groupId =
      g === 0 && span.startIndex === 0 && span.continuesOlder && openTailGroupId !== undefined
        ? openTailGroupId
        : span.groupId;
    const ordinals = ordinalsOf(span);
    const info = { groupId, span, ...(ordinals ? { ordinals } : {}) };
    for (let idx = span.startIndex; idx <= span.endIndex; idx++) spanByIndex.set(idx, info);
    if (g === items.groups.length - 1 && span.endIndex === items.entries.length - 1 && span.continuesNewer) {
      nextOpenTail = groupId;
    }
  }
  for (let idx = 0; idx < items.entries.length; idx++) {
    const entry = items.entries[idx];
    const id = entryIdOf(entry);
    if (id !== undefined && skip?.has(id)) continue;
    const info = spanByIndex.get(idx);
    const seq = (id === undefined ? undefined : seqById.get(id)) ?? durableSeqOf(entry);
    records.push({
      entry,
      ...(info === undefined ? {} : { activityGroupId: info.groupId }),
      ...(seq === undefined ? {} : { seq }),
      ...(info?.span.ordinalBase === undefined ? {} : { ordinalBase: info.span.ordinalBase }),
      ...(info?.ordinals === undefined ? {} : { ordinals: info.ordinals }),
    });
  }
  return nextOpenTail;
}

function buildWindowRecords(
  pages: readonly NormalizedTranscriptPage[],
  seqById: ReadonlyMap<string, number> = new Map(),
): DurableWindowRecord[] {
  const records: DurableWindowRecord[] = [];
  const first = pages[0];
  if (first?.turnHead) {
    // Pinned above the window until an older page brings those real entries, then dropped by id.
    const loaded = new Set<string>();
    for (const page of pages) for (const entry of page.entries) loaded.add(entryIdOf(entry) ?? '');
    pushItemRecords(records, first.turnHead, seqById, undefined, loaded);
  }
  let openTailGroupId: string | undefined;
  for (const page of pages) openTailGroupId = pushItemRecords(records, page, seqById, openTailGroupId);
  return records;
}

function sliceGroups(groups: readonly NormalizedGroupSpan[], count: number): NormalizedGroupSpan[] {
  const kept: NormalizedGroupSpan[] = [];
  for (const span of groups) {
    if (span.startIndex >= count) break;
    kept.push(span.endIndex >= count ? { ...span, endIndex: count - 1, continuesNewer: true } : span);
  }
  return kept;
}

function slicePagePrefix(page: NormalizedTranscriptPage, count: number): NormalizedTranscriptPage {
  const entries = page.entries.slice(0, count);
  return {
    ...page,
    entries,
    groups: sliceGroups(page.groups, count),
    bytes: sumBytes(entries),
    // The original end cursor now points inside the overlapping latest page.
    endCursor: null,
    newerCursor: page.endCursor,
  };
}

function stitchLatestPage(
  existing: NormalizedTranscriptPage[],
  incoming: NormalizedTranscriptPage,
): NormalizedTranscriptPage[] {
  if (existing.length === 0) return [incoming];
  const tail = existing.at(-1)!;
  if (tail.generation !== incoming.generation) return [incoming];

  const incomingIds = new Set<string>();
  for (const entry of incoming.entries) {
    const id = entryIdOf(entry);
    if (id !== undefined) incomingIds.add(id);
  }

  // Find the earliest overlap between existing window and incoming latest page.
  let overlapPage = -1;
  let overlapEntry = -1;
  if (incomingIds.size > 0) {
    outer: for (let p = 0; p < existing.length; p++) {
      const page = existing[p]!;
      for (let i = 0; i < page.entries.length; i++) {
        const id = entryIdOf(page.entries[i]);
        if (id !== undefined && incomingIds.has(id)) {
          overlapPage = p;
          overlapEntry = i;
          break outer;
        }
      }
    }
  }

  // Reader is in older history of the same generation with no overlap: keep viewport intact.
  if (overlapPage === -1 && tail.newerCursor !== null) return existing;

  let next: NormalizedTranscriptPage[];
  if (overlapPage !== -1) {
    next = existing.slice(0, overlapPage);
    if (overlapEntry > 0) next.push(slicePagePrefix(existing[overlapPage]!, overlapEntry));
    next.push(incoming);
  } else {
    next = [incoming];
  }

  return next;
}

/** The ordinal the next live call in a run takes: one past the highest known, counting any omitted gap. */
function nextOrdinalOf(span: NormalizedGroupSpan): number {
  let next = span.calls.length + (span.gap?.omittedCalls ?? 0);
  for (const call of span.calls) if (call.ordinal !== undefined && call.ordinal >= next) next = call.ordinal + 1;
  return next;
}

function windowBytes(pages: readonly NormalizedTranscriptPage[]): number {
  let bytes = 0;
  for (const page of pages) bytes += page.bytes;
  return bytes;
}

/**
 * Removes records inside an oversized single page at activity-run boundaries, oldest run first, keeping
 * every run's head and the newest run's last record so prompts, prose and the live tail stay. Returns the
 * bytes freed. The trimmed runs are marked `continuesOlder`; a cut run keeps its `gap` for rehydration.
 */
function evictInsideTurn(page: NormalizedTranscriptPage, excess: number): number {
  const remove = new Set<number>();
  let freed = 0;
  const groups = page.groups;
  const take = (span: NormalizedGroupSpan, keepLast: boolean) => {
    const from = span.startIndex + Math.max(1, span.headCount ?? 1);
    const to = keepLast ? span.endIndex - 1 : span.endIndex;
    // Older runs are trimmed whole so eviction lands on a run boundary; the live run sheds its oldest records.
    for (let idx = from; idx <= to && (!keepLast || freed < excess); idx++) {
      remove.add(idx);
      freed += recordBytes(page.entries[idx]);
    }
  };
  for (let g = 0; g < groups.length - 1 && freed < excess; g++) take(groups[g]!, false);
  if (freed < excess && groups.length > 0) take(groups.at(-1)!, true);
  if (remove.size === 0) return 0;
  const entries: JsonValue[] = [];
  const indexMap: number[] = [];
  page.entries.forEach((entry, idx) => {
    indexMap[idx] = entries.length;
    if (!remove.has(idx)) entries.push(entry);
  });
  page.groups = groups.map((span) => {
    let end = indexMap[span.endIndex]!;
    if (remove.has(span.endIndex)) end -= 1;
    let trimmed = false;
    for (let idx = span.startIndex; idx <= span.endIndex; idx++) if (remove.has(idx)) trimmed = true;
    return {
      ...span,
      startIndex: indexMap[span.startIndex]!,
      endIndex: end,
      ...(trimmed ? { continuesOlder: true } : {}),
    };
  });
  page.entries = entries;
  page.bytes -= freed;
  return freed;
}

/**
 * Keeps summed page bytes within `budget`, evicting from the edge farthest from the reader. Pages go
 * whole; a single oversized turn left on its own is trimmed at activity-run boundaries.
 */
function enforceByteBudget(pages: NormalizedTranscriptPage[], budget: number, keep: 'newest' | 'oldest'): boolean {
  let evicted = false;
  while (pages.length > 1 && windowBytes(pages) > budget) {
    evicted = true;
    if (keep === 'newest') {
      pages.shift();
      if (pages[0] && pages[0].startCursor !== null) pages[0].olderCursor = pages[0].startCursor;
    } else {
      pages.pop();
      // Drop sliced prefixes without a resumable boundary, or newer would skip entries.
      while (pages.length > 1 && pages.at(-1)!.endCursor === null) pages.pop();
      const tail = pages.at(-1)!;
      tail.newerCursor = tail.endCursor;
    }
  }
  const only = pages[0];
  if (pages.length === 1 && only && only.bytes > budget && keep === 'newest') {
    if (evictInsideTurn(only, only.bytes - budget) > 0) evicted = true;
  }
  return evicted;
}

/**
 * A run's call links in record order after hydration. Hydrated calls arrive without ordinals; each takes
 * one less than the next known ordinal, which is exact because a cut run's calls are contiguous.
 */
function orderRunCalls(records: readonly JsonValue[], links: readonly HistoryToolCallLink[]): HistoryToolCallLink[] {
  const byId = new Map<string, HistoryToolCallLink>();
  for (const link of links) byId.set(link.toolCallId, { ...byId.get(link.toolCallId), ...link });
  const ordered: HistoryToolCallLink[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const message = (record as { message?: { role?: unknown; content?: unknown } } | null)?.message;
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content as unknown[]) {
      const call = block as { type?: unknown; id?: unknown };
      if (call?.type !== 'toolCall' || typeof call.id !== 'string' || seen.has(call.id)) continue;
      seen.add(call.id);
      ordered.push(byId.get(call.id) ?? { toolCallId: call.id });
    }
  }
  for (const link of byId.values()) if (!seen.has(link.toolCallId)) ordered.push(link);
  let next: number | undefined;
  for (let index = ordered.length - 1; index >= 0; index--) {
    const link = ordered[index]!;
    if (link.ordinal !== undefined) next = link.ordinal;
    else if (next !== undefined && next > 0) {
      next -= 1;
      ordered[index] = { ...link, ordinal: next };
    } else next = undefined;
  }
  return ordered;
}

type LiveActivity = 'start' | 'append' | null;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * How a live journal record joins tool activity, mirroring po-core's `classifyGroupedEntry` so a run keeps the same
 * group whether it arrived live or was paged: info notices, call-only or empty assistant steps and tool results append.
 */
export function liveActivityOf(entry: Record<string, unknown>): LiveActivity {
  if (entry.type === 'custom')
    return entry.customType === PO_NOTIFICATION_ENTRY_TYPE && isPlainRecord(entry.data) && entry.data.level === 'info'
      ? 'append'
      : null;
  const message = entry.type === 'message' ? entry.message : undefined;
  if (!isPlainRecord(message)) return null;
  const { role, content } = message;
  if (role === 'toolResult') return 'append';
  if (role === 'assistant') {
    const blocks = Array.isArray(content) ? content.filter(isPlainRecord) : [];
    const text =
      message.stopReason === 'error' ||
      message.status === 'error' ||
      (typeof content === 'string'
        ? content.trim() !== ''
        : blocks.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== ''));
    const calls = blocks.some((block) => block.type === 'toolCall' && typeof block.id === 'string' && block.id !== '');
    return text ? (calls ? 'start' : null) : 'append';
  }
  if (role === 'custom') {
    if (message.customType === 'po-codemode-finished' && message.display === true) return 'append';
    return isPlainRecord(message.details) &&
      typeof message.details.notice === 'string' &&
      message.details.notice.trim() !== ''
      ? 'append'
      : null;
  }
  return null;
}

function liveCallIds(entry: Record<string, unknown>): {
  calls: string[];
  resultOf?: string;
} {
  const message = (isPlainRecord(entry.message) ? entry.message : {}) as {
    role?: unknown;
    content?: unknown;
    toolCallId?: unknown;
  };
  if (message.role === 'toolResult')
    return {
      calls: [],
      ...(typeof message.toolCallId === 'string' ? { resultOf: message.toolCallId } : {}),
    };
  const calls: string[] = [];
  if (Array.isArray(message.content))
    for (const block of message.content)
      if (block && typeof block === 'object' && block.type === 'toolCall' && typeof block.id === 'string')
        calls.push(block.id);
  return { calls };
}

/** A bounded history window with a separate live event subscription. */
export function createPagedTranscript(
  sessionId: string,
  service: PagedTranscriptService,
  onFrame: (sessionId: string, frame: Record<string, unknown>, replay: boolean) => void,
  context: Context,
  record: (event: BrowserPerformanceEvent) => void = () => {},
  onToolFrame?: typeof onFrame,
  options: PagedTranscriptOptions = {},
) {
  const byteBudget = options.byteBudget ?? WEB_TRANSCRIPT_BYTE_BUDGET;
  let pages: NormalizedTranscriptPage[] = [];
  let pagedIds = new Set<string>();
  let itemsUnsupported = false;
  let groupedUnsupported = false;
  /** Failures per edge, with the direction a retry re-requests (a failed jump retries `latest`). */
  const failures: Record<Edge, { error: string; offline: boolean; direction: Direction } | undefined> = {
    older: undefined,
    newer: undefined,
  };
  let newerActivity: 'none' | 'exact' | 'unquantified' = 'none';
  let cursorValidity: 'valid' | 'unknown_after_reconnect' | 'expired_generation' = 'valid';
  let epoch = 0;
  // The saved pages outlive their transport. Do not pin a detached session or its cancellation context.
  let readerService: PagedTranscriptService | undefined = service;
  let browserOffline = false;
  let offline = false;
  /** Durable sequences decoded from live cursors, by entry id. */
  const seqById = new Map<string, number>();
  /** The live run the tail page is still growing, so appended tool records join it. */
  let liveRun: { groupId: string; ordinalBase: 'start' | 'unknown'; nextOrdinal: number } | undefined;
  let activityRuns: Record<string, ActivityRunState> = {};
  const runRequests = new Map<string, { loading: boolean; error: string | null }>();
  let revision = 0;
  let loading = false;
  let loadingDirection: Direction | null = null;
  let disposed = false;
  let overflow = false;
  let reloadPending = false;
  let reloadReset = false;
  let buffered: ProtocolEvent[] = [];
  let latestState: SessionServiceState | undefined;
  const emit = (frame: Record<string, unknown>, replay = false) => onFrame(sessionId, frame, replay);
  const atLatest = () => pages.at(-1)?.newerCursor === null;
  const detached = () => pages.length > 0 && !atLatest();
  const unavailable = () => disposed || !readerService || browserOffline || offline;
  const trimSeqByIdCap = () => {
    if (seqById.size <= MAX_SEQ_BY_ID_ENTRIES) return;
    let excess = seqById.size - MAX_SEQ_BY_ID_ENTRIES;
    for (const id of seqById.keys()) {
      if (excess <= 0) break;
      seqById.delete(id);
      excess -= 1;
    }
  };
  const rebuildPagedIds = () => {
    const next = new Set<string>();
    const retainedSeqIds = new Set<string>();
    for (const page of pages) {
      if (page.turnHead) {
        for (const entry of page.turnHead.entries) {
          const turnHeadId = entryIdOf(entry);
          if (turnHeadId !== undefined) retainedSeqIds.add(turnHeadId);
        }
      }
      for (const entry of page.entries) {
        const id = entryIdOf(entry);
        if (id !== undefined) {
          next.add(id);
          retainedSeqIds.add(id);
        }
      }
    }
    pagedIds = next;
    for (const id of seqById.keys()) {
      if (!retainedSeqIds.has(id)) seqById.delete(id);
    }
    trimSeqByIdCap();
  };
  const edgeState = (edge: Edge, hasMore: boolean): HistoryEdgeState => ({
    hasMore,
    loading:
      loadingDirection === edge ||
      (loadingDirection === 'latest' && (edge === 'older' ? pages.length === 0 : detached())),
    error: failures[edge]?.error ?? null,
    offline: unavailable(),
  });
  const syncActivityRuns = () => {
    const next: Record<string, ActivityRunState> = {};
    const seen = (span: NormalizedGroupSpan) => {
      const request = runRequests.get(span.groupId);
      if (!span.gap && !span.totals && !request?.error) return;
      next[span.groupId] = {
        groupCursor: span.gap?.groupCursor ?? null,
        omittedCalls: span.gap?.omittedCalls ?? 0,
        ordinalBase: span.ordinalBase ?? 'unknown',
        ...(span.totals ? { totals: span.totals } : {}),
        loading: request?.loading ?? false,
        error: request?.error ?? null,
      };
    };
    for (const page of pages) for (const span of page.groups) seen(span);
    const previous = activityRuns;
    const keys = Object.keys(next);
    const same =
      keys.length === Object.keys(previous).length &&
      keys.every((key) => {
        const a = previous[key];
        const b = next[key]!;
        return (
          a !== undefined &&
          a.groupCursor === b.groupCursor &&
          a.omittedCalls === b.omittedCalls &&
          a.ordinalBase === b.ordinalBase &&
          a.totals === b.totals &&
          a.loading === b.loading &&
          a.error === b.error
        );
      });
    if (!same) activityRuns = next;
  };
  const syncOlderHistory = () => {
    if (disposed) return;
    if (pages.length > 0 && atLatest()) newerActivity = 'none';
    syncActivityRuns();
    setPagedHistory(sessionId, {
      older: edgeState('older', Boolean(pages[0]?.olderCursor)),
      newer: edgeState('newer', pages.length > 0 && !atLatest()),
      canPage: pages.length > 0,
      turnHeadMissing: pages[0]?.turnHeadMissing === true,
      newerActivityWhileDetached: newerActivity !== 'none',
      activityRuns,
    });
  };
  const paged = (id: unknown) => typeof id === 'string' && pagedIds.has(id);
  const collectLiveFrames = (live: SessionLive | undefined, previous: SessionLive | undefined, replay: boolean) => {
    const frames: Record<string, unknown>[] = [];
    if (live?.message && live.message !== previous?.message)
      frames.push({ type: 'message_update', message: live.message, usage: live.message.usage });
    for (const tool of Object.values(live?.tools ?? {})) {
      if (replay)
        frames.push({
          type: 'tool_execution_start',
          toolCallId: tool.toolCallId,
          toolName: tool.toolName,
          args: tool.args,
        });
      if (tool.partialResult && tool.partialResult !== previous?.tools[tool.toolCallId]?.partialResult)
        frames.push({
          type: 'tool_execution_update',
          toolCallId: tool.toolCallId,
          partialResult: tool.partialResult,
        });
    }
    return frames;
  };
  // `live` holds whole values, so each change folds in as one replacing frame.
  const emitLive = (live: SessionLive | undefined, previous: SessionLive | undefined, replay: boolean) => {
    for (const frame of collectLiveFrames(live, previous, replay)) emit(frame, replay);
  };
  const rebuild = () =>
    batch(() => {
      const started = performance.now();
      beginSessionReplay(sessionId);
      try {
        const records = buildWindowRecords(pages, seqById);
        const projections = (latestState?.presentation?.projections ?? []).map((event) => event.frame);
        const liveFrames = atLatest() ? collectLiveFrames(latestState?.live, undefined, true) : [];
        const liveToolIds = latestState?.live ? new Set(Object.keys(latestState.live.tools)) : undefined;
        commitDurableWindow(sessionId, {
          contextEntries: pages[0]?.context ?? [],
          records,
          projections,
          liveFrames,
          atLatest: atLatest(),
          ...(liveToolIds === undefined ? {} : { liveToolIds }),
          compacting: latestState?.live?.phase === 'compaction',
          ...(latestState?.snapshot.lifecycle ? { lifecycle: latestState.snapshot.lifecycle } : {}),
          agentRunning: !latestState?.snapshot.lifecycle && latestState?.live?.phase === 'turn',
        });
        syncOlderHistory();
      } finally {
        endSessionReplay(sessionId);
        record({
          name: 'web.browser.transcript_render',
          duration_ms: performance.now() - started,
          count: pages.reduce((count, page) => count + page.entries.length, 0),
        });
      }
    });
  const apply = (event: ProtocolEvent) => {
    if (event.sequence <= revision) return;
    if (revision > 0 && event.sequence > revision + 1) {
      request('latest');
      return;
    }
    revision = event.sequence;
    const frame = event.frame;
    if (frame.type === 'navigation_end') {
      request('latest', true);
      return;
    }
    if (
      !atLatest() &&
      [
        'message_start',
        'message_update',
        'message_end',
        'entry_appended',
        'tool_execution_start',
        'tool_execution_update',
        'tool_execution_end',
        'agent_settled',
      ].includes(frame.type)
    ) {
      if (newerActivity === 'none') {
        newerActivity = 'exact';
        syncOlderHistory();
      }
      return;
    }
    if (frame.type === 'message_end') {
      emit(frame);
      // The entry_appended sent just before it already put the committed entry on the page. Only a
      // runtime that sent none needs the page read again.
      if (typeof frame.entryId === 'string' && paged(frame.entryId)) return;
      request('latest');
      return;
    }
    let outgoing: Record<string, unknown> = frame;
    let evicted = false;
    if (
      frame.type === 'entry_appended' &&
      frame.entry &&
      typeof frame.entry === 'object' &&
      !Array.isArray(frame.entry)
    ) {
      const entry = frame.entry;
      if (!paged(entry.id)) {
        const seq = seqFromTranscriptCursor(frame.transcriptCursor) ?? durableSeqOf(entry);
        const entryId = entryIdOf(entry);
        if (seq !== undefined && entryId !== undefined) {
          seqById.set(entryId, seq);
          trimSeqByIdCap();
        }
        let tail = pages.at(-1);
        let rolledOver = false;
        if (tail && tail.entries.length >= PAGE_SIZE) {
          const identity = [...tail.context, ...tail.entries].findLast(
            (item) =>
              item && typeof item === 'object' && !Array.isArray(item) && item.customType === 'po-profile-identity',
          );
          tail = {
            ...tail,
            context: identity ? [identity] : [],
            entries: [],
            groups: [],
            bytes: 0,
            olderCursor: null,
            startCursor: null,
            endCursor: null,
            newerCursor: null,
          };
          const previousTail = pages.at(-1)!;
          const lastSpan = previousTail.groups.at(-1);
          // A run open at the rollover continues into the new page under the same group id.
          if (liveRun && lastSpan && lastSpan.endIndex === previousTail.entries.length - 1)
            previousTail.groups[previousTail.groups.length - 1] = {
              ...lastSpan,
              continuesNewer: true,
            };
          pages.push(tail);
          rolledOver = true;
        }
        if (tail) {
          const activity = liveActivityOf(entry);
          const lastSpan = tail.groups.at(-1);
          const index = tail.entries.length;
          if (activity === null) liveRun = undefined;
          else {
            if (activity === 'start' || liveRun === undefined)
              liveRun = {
                groupId: entryId ?? `live:${index}`,
                ordinalBase: 'start',
                nextOrdinal: 0,
              };
            const run = liveRun;
            const { calls: callIds, resultOf } = liveCallIds(entry);
            const joins = lastSpan !== undefined && lastSpan.endIndex === index - 1 && lastSpan.groupId === run.groupId;
            const continued = !joins && index === 0 && activity === 'append' && rolledOver;
            const calls = [...(joins ? lastSpan.calls : [])];
            const ordinals: Record<string, number> = {};
            for (const toolCallId of callIds) {
              const ordinal = run.ordinalBase === 'start' ? run.nextOrdinal++ : undefined;
              if (ordinal !== undefined) ordinals[toolCallId] = ordinal;
              calls.push({
                toolCallId,
                ...(entryId === undefined ? {} : { callEntryId: entryId }),
                ...(ordinal === undefined ? {} : { ordinal }),
              });
            }
            if (resultOf !== undefined) {
              const at = calls.findIndex((call) => call.toolCallId === resultOf);
              if (at >= 0) {
                const call = calls[at]!;
                calls[at] = {
                  ...call,
                  ...(entryId === undefined ? {} : { resultEntryId: entryId }),
                };
                if (call.ordinal !== undefined) ordinals[resultOf] = call.ordinal;
              }
            }
            const span: NormalizedGroupSpan = {
              groupId: run.groupId,
              startIndex: joins ? lastSpan.startIndex : index,
              endIndex: index,
              calls,
              continuesOlder: joins ? lastSpan.continuesOlder : continued,
              continuesNewer: false,
              ordinalBase: run.ordinalBase,
              ...(joins && lastSpan.headCount !== undefined ? { headCount: lastSpan.headCount } : {}),
              ...(joins && lastSpan.gap ? { gap: lastSpan.gap } : {}),
              ...(joins && lastSpan.totals ? { totals: lastSpan.totals } : {}),
            };
            if (joins) tail.groups[tail.groups.length - 1] = span;
            else tail.groups.push(span);
            outgoing = {
              ...frame,
              activityGroupId: run.groupId,
              ordinalBase: run.ordinalBase,
              ...(Object.keys(ordinals).length > 0 ? { ordinals } : {}),
            };
          }
          if (seq !== undefined) outgoing = { ...outgoing, seq };
          tail.entries.push(entry);
          tail.bytes += recordBytes(entry);
          const id = entryIdOf(entry);
          if (id !== undefined) pagedIds.add(id);
          const cursor = typeof frame.transcriptCursor === 'string' ? frame.transcriptCursor : null;
          if (cursor !== null) {
            tail.endCursor = cursor;
            if (tail.startCursor === null) {
              tail.startCursor = cursor;
              if (pages.length > 1 || rolledOver) tail.olderCursor = cursor;
            }
          }
        }
        if (enforceByteBudget(pages, byteBudget, 'newest')) {
          evicted = true;
          rebuildPagedIds();
        }
        if (rolledOver || evicted) syncOlderHistory();
      }
    }
    emit(outgoing);
    // Eviction changed what the window holds, so it refolds rather than letting live frames grow it.
    if (evicted) rebuild();
  };
  /** Recomputes the run the tail page is still growing, after a page read replaced it. */
  const resetLiveRun = () => {
    const tail = pages.at(-1);
    const span = tail?.groups.at(-1);
    liveRun =
      tail && span && span.endIndex === tail.entries.length - 1 && tail.newerCursor === null
        ? {
            groupId: span.groupId,
            ordinalBase: span.ordinalBase ?? 'unknown',
            nextOrdinal: span.ordinalBase === 'start' ? nextOrdinalOf(span) : 0,
          }
        : undefined;
  };
  /** Items, then grouped, then flat pages: each tier is dropped for good once the server says it lacks it. */
  const readPage = (pageRequest: TranscriptItemsRequest, token: number): Promise<AnyTranscriptPage> => {
    const fallBack = (markUnsupported: () => void) => (error: unknown) => {
      if (token !== epoch || !isTranscriptReadUnsupported(error))
        throw error instanceof Error ? error : new Error(String(error));
      markUnsupported();
      return readPage(pageRequest, token);
    };
    const service = readerService;
    if (!service) return Promise.reject(new Error('Transcript reader detached'));
    if (!itemsUnsupported && service.readTranscriptItems)
      return service.readTranscriptItems(pageRequest, context).catch(
        fallBack(() => {
          itemsUnsupported = true;
        }),
      );
    if (!groupedUnsupported && service.readGroupedTranscriptPage)
      return service.readGroupedTranscriptPage(pageRequest, context).catch(
        fallBack(() => {
          groupedUnsupported = true;
        }),
      );
    return service.readTranscriptPage(pageRequest, context);
  };
  const load = async (direction: Direction, reset = false): Promise<void> => {
    const token = epoch;
    loading = true;
    loadingDirection = direction;
    syncOlderHistory();
    const cursor = direction === 'older' ? pages[0]?.olderCursor : pages.at(-1)?.newerCursor;
    try {
      const started = performance.now();
      const timed = (outcome: 'success' | 'error', count?: number) =>
        record({
          name: 'web.browser.transcript_page',
          duration_ms: performance.now() - started,
          ...(count === undefined ? {} : { count }),
          attributes: { session_id: sessionId, phase: direction, outcome },
        });
      let rawPage: AnyTranscriptPage;
      try {
        rawPage = await readPage(direction === 'latest' ? {} : { cursor: cursor!, direction }, token);
      } catch (error) {
        timed('error');
        if (token !== epoch) return;
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
      const page = normalizeTranscriptPage(rawPage);
      timed('success', page.entries.length);
      if (token !== epoch) return;
      if (direction !== 'latest' && page.generation !== pages[0]?.generation)
        throw new Error('STALE_TRANSCRIPT_CURSOR');
      cursorValidity = 'valid';
      if (direction === 'latest') {
        failures.older = undefined;
        pages = reset ? [page] : stitchLatestPage(pages, page);
        enforceByteBudget(pages, byteBudget, 'newest');
      } else if (direction === 'older') {
        if (page.entries.length === 0) {
          if (pages[0]) pages[0].olderCursor = null;
        } else {
          const previousFirst = pages[0];
          // The pinned owning prompt yields to the real entries the older page brings.
          if (previousFirst?.turnHead) {
            previousFirst.bytes -= sumBytes(previousFirst.turnHead.entries);
            delete previousFirst.turnHead;
            delete previousFirst.turnHeadMissing;
          }
          pages.unshift(page);
          enforceByteBudget(pages, byteBudget, 'oldest');
        }
      } else {
        pages.push(page);
        enforceByteBudget(pages, byteBudget, 'newest');
      }
      failures[direction === 'older' ? 'older' : 'newer'] = undefined;
      resetLiveRun();
      rebuildPagedIds();
      if (direction !== 'latest') for (const event of buffered) if (event.sequence <= page.revision) apply(event);
      revision = Math.max(revision, page.revision);
      batch(() => {
        rebuild();
        setSessionStreamed(sessionId, true);
      });
      if (direction === 'latest' && hasSessionProtocol(sessionId)) void refreshSessionSelection(sessionId);
    } finally {
      if (token === epoch) {
        loading = false;
        loadingDirection = null;
        syncOlderHistory();
        const events = buffered;
        buffered = [];
        if (!disposed) {
          if (overflow || reloadPending) {
            const forceReset = reloadReset;
            overflow = false;
            reloadPending = false;
            reloadReset = false;
            request('latest', forceReset);
          } else for (const event of events) apply(event);
        }
      }
    }
  };
  const request = (direction: Direction, reset = false, manual = false): boolean => {
    if (unavailable()) return false;
    if (direction === 'latest' && detached() && !manual) {
      newerActivity = 'unquantified';
      if (reset) cursorValidity = 'expired_generation';
      syncOlderHistory();
      return false;
    }
    if (direction !== 'latest' && cursorValidity === 'expired_generation') return false;
    if (loading) {
      if (!manual && direction === 'latest') {
        reloadPending = true;
        if (reset) reloadReset = true;
      }
      return false;
    }
    if (direction === 'older' && !pages[0]?.olderCursor) return false;
    if (direction === 'newer' && !pages.at(-1)?.newerCursor) return false;
    const token = epoch;
    void load(direction, reset).catch((error: unknown) => {
      if (token !== epoch) return;
      if (String(error).includes('STALE_TRANSCRIPT_CURSOR') && direction !== 'latest') {
        if (!detached()) {
          request('latest', true);
          return;
        }
        cursorValidity = 'expired_generation';
        newerActivity = 'unquantified';
      }
      offline = isOfflineError(error);
      // With no page yet, the timeline renders only the older edge, including its Retry action.
      failures[direction === 'older' || pages.length === 0 ? 'older' : 'newer'] = {
        error: errorMessage(error),
        offline,
        direction,
      };
      syncOlderHistory();
    });
    return true;
  };
  const retry = (edge: Edge): boolean => {
    const failure = failures[edge];
    if (failure === undefined || loading || unavailable()) return false;
    failures[edge] = undefined;
    syncOlderHistory();
    return request(failure.direction, failure.direction === 'latest' && !atLatest(), true);
  };
  /** Retries every edge waiting on connectivity, once the link or the browser reports it is back. */
  const retryOffline = () => {
    if (!readerService || browserOffline || !offline) return;
    offline = false;
    syncOlderHistory();
    for (const edge of ['older', 'newer'] as const)
      if (failures[edge]?.offline && (pages.length === 0 || failures[edge]?.direction !== 'latest')) retry(edge);
  };
  const findGap = (groupCursor: string) => {
    for (const page of pages)
      for (let g = 0; g < page.groups.length; g++)
        if (page.groups[g]!.gap?.groupCursor === groupCursor) return { page, index: g, span: page.groups[g]! };
    return undefined;
  };
  const setRunRequest = (groupId: string, next: { loading: boolean; error: string | null }) => {
    runRequests.set(groupId, next);
    syncOlderHistory();
  };
  /** Hydrates a cut run's omitted middle, newest chunk first, inserting each chunk right after the run head. */
  const requestRun = (groupCursor: string): boolean => {
    if (unavailable() || cursorValidity === 'expired_generation') return false;
    const token = epoch;
    const found = findGap(groupCursor);
    if (found === undefined || runRequests.get(found.span.groupId)?.loading) return false;
    const groupId = found.span.groupId;
    const reader = readerService?.readActivityRun;
    if (!reader) {
      setRunRequest(groupId, {
        loading: false,
        error: 'This session cannot load the rest of this activity yet.',
      });
      return false;
    }
    setRunRequest(groupId, { loading: true, error: null });
    void (async () => {
      try {
        const run = await reader({ groupCursor, direction: 'older' }, context);
        if (token !== epoch) return;
        const target = findGap(groupCursor);
        if (target === undefined) {
          setRunRequest(groupId, { loading: false, error: null });
          return;
        }
        const { page, index, span } = target;
        const fresh = run.records.filter((record) => {
          const recordId = entryIdOf(record);
          return recordId === undefined || !pagedIds.has(recordId);
        });
        const at = span.startIndex + Math.max(1, span.headCount ?? 1);
        page.entries.splice(at, 0, ...fresh);
        page.bytes += sumBytes(fresh);
        const calls = orderRunCalls(page.entries.slice(span.startIndex, span.endIndex + fresh.length + 1), [
          ...span.calls,
          ...run.calls,
        ]);
        const omittedCalls = Math.max(0, (span.gap?.omittedCalls ?? 0) - run.calls.length);
        const { gap: _gap, ...rest } = span;
        page.groups = page.groups.map((other, g) => {
          if (g === index)
            return {
              ...rest,
              endIndex: span.endIndex + fresh.length,
              calls,
              ...(run.olderCursor === null ? {} : { gap: { groupCursor: run.olderCursor, omittedCalls } }),
            };
          return g > index
            ? {
                ...other,
                startIndex: other.startIndex + fresh.length,
                endIndex: other.endIndex + fresh.length,
              }
            : other;
        });
        runRequests.delete(groupId);
        rebuildPagedIds();
        rebuild();
      } catch (error) {
        if (token !== epoch) return;
        setRunRequest(groupId, { loading: false, error: errorMessage(error) });
      }
    })();
    return true;
  };
  const unbind = bindHistoryReader(
    sessionId,
    // An explicit jump must leave an older viewport even when the newest page is disjoint.
    (direction) => request(direction, direction === 'latest' && !atLatest(), true),
    () => pages.length > 0,
    { activityRun: requestRun, retry },
  );
  const host = globalThis as {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  const markOffline = () => {
    browserOffline = true;
    syncOlderHistory();
  };
  const markOnline = () => {
    browserOffline = false;
    if (offline) retryOffline();
    else syncOlderHistory();
  };
  host.addEventListener?.('offline', markOffline);
  host.addEventListener?.('online', markOnline);
  syncOlderHistory();
  const bindImages = () =>
    bindImageReader(sessionId, (entryId) => {
      if (!readerService) return Promise.reject(new Error('Transcript reader detached'));
      return readerService.readTranscriptPage({ entryId }, context);
    });
  let unbindImages = bindImages();
  const releaseReader = () => {
    unbindImages();
    readerService = undefined;
    context = BACKGROUND_CONTEXT;
    epoch++;
  };
  // A new agent stream starts its own sequence. Pending history reads and cursors belong to the view.
  const detachLive = () => {
    if (disposed) return;
    buffered = [];
    latestState = undefined;
    revision = 0;
    setSessionCompacting(sessionId, false);
  };
  const detachReader = () => {
    if (!readerService || disposed) return;
    releaseReader();
    loading = overflow = reloadPending = reloadReset = false;
    loadingDirection = null;
    detachLive();
    runRequests.clear();
    if (detached()) {
      if (cursorValidity !== 'expired_generation') cursorValidity = 'unknown_after_reconnect';
      newerActivity = 'unquantified';
    }
    syncOlderHistory();
  };
  return {
    get cursorValidity() {
      return cursorValidity;
    },
    get newerActivity() {
      return newerActivity;
    },
    get manual_jump_in_flight() {
      return detached() && loadingDirection === 'latest';
    },
    detachLive,
    detachReader,
    attachReader(reader: PagedTranscriptService, opts: { preserveDetached: true; context?: Context }) {
      if (disposed) return;
      detachReader();
      readerService = reader;
      context = opts.context ?? BACKGROUND_CONTEXT;
      offline = itemsUnsupported = groupedUnsupported = false;
      failures.older = failures.newer = undefined;
      unbindImages = bindImages();
      syncOlderHistory();
    },
    initializeHistory() {
      if (!pages.length && !loading) request('latest');
    },
    initialize: async () => {
      if (disposed || !readerService || loading) return;
      if (!detached()) await load('latest');
      else if (hasSessionProtocol(sessionId)) void refreshSessionSelection(sessionId);
    },
    publish(state: SessionServiceState) {
      if (disposed || !readerService) return;
      // A state arriving means the link is back, so an edge that failed offline reads again.
      retryOffline();
      const previous = latestState?.presentation?.revision;
      const replay =
        previous === undefined || (state.presentation !== undefined && state.presentation.revision < previous);
      // Completion effects follow the live stream, never the paged transcript's revision or viewport.
      if (replay)
        for (const tool of Object.values(state.live?.tools ?? {}))
          onToolFrame?.(
            sessionId,
            { type: 'tool_execution_start', toolCallId: tool.toolCallId, toolName: tool.toolName, args: tool.args },
            true,
          );
      const change = state.presentation?.projections?.find((event) => event.frame.type === 'settings_switch');
      applySettingsSwitch(sessionId, change?.frame.settingsSwitch);
      const fastMode = state.snapshot.fastMode === true;
      if (!latestState || fastMode !== (latestState.snapshot.fastMode === true)) {
        emit({ type: 'fast_mode_changed', enabled: fastMode });
      }
      const locked = state.snapshot.locked === true;
      if (!latestState || locked !== (latestState.snapshot.locked === true)) {
        emit({ type: 'agent_lock_changed', locked });
      }
      const previousLive = latestState?.live;
      latestState = state;
      setSessionCompacting(sessionId, state.live?.phase === 'compaction');
      if (state.snapshot.lifecycle) applySessionLifecycle(sessionId, state.snapshot.lifecycle, previous === undefined);
      if (previous !== undefined && state.presentation && state.presentation.revision < previous) {
        revision = 0;
        request('latest');
        return;
      }
      // History can finish before the first state. Its revision already covers pending UI events.
      if (previous === undefined && !loading && pages.length > 0)
        for (const event of state.presentation?.projections ?? []) emit(event.frame, true);
      else if (previous !== undefined && !loading && pages.length > 0) {
        // Reconcile any newly appearing dialog projection once so steady-state browsers never strand a dialog.
        for (const event of state.presentation?.projections ?? []) {
          if (
            event.sequence > previous &&
            event.frame.type === 'extension_ui_request' &&
            typeof event.frame.id === 'string' &&
            typeof event.frame.method === 'string' &&
            ['select', 'confirm', 'input', 'editor'].includes(event.frame.method) &&
            !(state.presentation?.events ?? []).some((e) => e.sequence === event.sequence)
          )
            emit(event.frame, false);
        }
      }
      for (const event of state.presentation?.events ?? []) {
        if (
          !replay &&
          event.sequence > previous &&
          (event.frame.type === 'tool_execution_start' || event.frame.type === 'tool_execution_end')
        )
          onToolFrame?.(sessionId, event.frame, false);
        if (loading || pages.length === 0) {
          if (event.sequence <= revision || event.sequence <= (buffered.at(-1)?.sequence ?? -1)) continue;
          buffered.push(event);
          if (buffered.length > MAX_BUFFER) {
            overflow = true;
            buffered = buffered.slice(-MAX_BUFFER);
          }
        } else apply(event);
      }
      if (!loading && pages.length > 0 && atLatest()) emitLive(state.live, previousLive, false);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseReader();
      setSessionStreamed(sessionId, false);
      clearPagedOlderHistory(sessionId);
      unbind();
      host.removeEventListener?.('offline', markOffline);
      host.removeEventListener?.('online', markOnline);
      runRequests.clear();
      seqById.clear();
      pages = [];
      pagedIds = new Set<string>();
      buffered = [];
    },
  };
}
