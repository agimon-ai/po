import {
  checkEntryMetadataFilter,
  type EntryMetadata,
  type EntryMetadataFilter,
  HISTORY_TAGS,
} from '@agimon-ai/po-agent';

import type {
  HistoryAroundOptions,
  HistoryAroundResult,
  HistoryIndexItem,
  HistoryItem,
  HistoryReadOptions,
  HistoryReadResult,
  HistoryScope,
  HistorySearchOptions,
  HistorySearchResult,
  HistorySource,
  HistoryTagSummary,
  LineSlice,
  LineSliceOptions,
  TaggedDigestOptions,
} from './type';

const PROJECTED_ID = /^(\d{1,15})(?::(\d{1,4}))?$/u;
/** Hard cap on the serialized size of one search, around or tag response. */
export const HISTORY_RESPONSE_CHARS = 32_000;
const SCAN_PAGE = 50;
const ID_BATCH = 20;
const MAX_INDEXED_FETCH = 200;

/** Inclusive integer ranges shared by validation and code-mode discovery. */
export const HISTORY_BOUNDS = Object.freeze({
  lineOffset: Object.freeze([0, 10_000_000] as const),
  lineLimit: Object.freeze([1, 500] as const),
  maxLineChars: Object.freeze([20, 4000] as const),
  maxChars: Object.freeze([100, 32_000] as const),
  previewLines: Object.freeze([1, 80] as const),
  previewLineChars: Object.freeze([20, 2000] as const),
  previewChars: Object.freeze([100, 8000] as const),
  limit: Object.freeze([1, 50] as const),
  offset: Object.freeze([0, 1000] as const),
  maxRawScan: Object.freeze([1, 500] as const),
  tagLimit: Object.freeze([1, 500] as const),
  before: Object.freeze([0, 20] as const),
  after: Object.freeze([0, 20] as const),
});

type Entry = Record<string, unknown>;
type Grouped = { seq: number; entries: Entry[] };

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function clampInt(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new RangeError(name + ' must be an integer from ' + min + ' to ' + max + '.');
  return value;
}

/** Parse \`"42"\` or \`"42:1"\` (the second message of record 42). */
export function parseProjectedEntryId(id: unknown): { seq: number; position?: number } {
  const match = typeof id === 'string' ? PROJECTED_ID.exec(id) : null;
  if (!match) throw new TypeError('Entry IDs look like "42" or "42:1".');
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new TypeError('Entry IDs are positive integers.');
  return match[2] === undefined ? { seq } : { seq, position: Number(match[2]) };
}

function partsText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!isRecord(part)) return '';
      if (part.type === 'text' && typeof part.text === 'string') return part.text;
      if (part.type === 'image') return '[image]';
      if (part.type === 'toolCall') {
        const args = JSON.stringify(part.arguments ?? {});
        return '[tool_call ' + String(part.name) + '(' + (args.length > 200 ? args.slice(0, 197) + '...' : args) + ')]';
      }
      return '';
    })
    .filter((text) => text.length > 0)
    .join('\n');
}

function dataText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (isRecord(data)) {
    for (const key of ['content', 'output', 'text', 'summary'])
      if (typeof data[key] === 'string' && data[key]) return data[key] as string;
  }
  return data === undefined ? '' : JSON.stringify(data);
}

/** Readable text of one projected entry: thinking dropped, tool calls compacted, images as \`[image]\`. */
export function extractEntryText(entry: Entry): string {
  const type = entry.type;
  if (type === 'compaction' || type === 'branch_summary') return typeof entry.summary === 'string' ? entry.summary : '';
  if (type === 'custom') return dataText(entry.data);
  if (type === 'message' && isRecord(entry.message)) {
    const message = entry.message;
    switch (message.role) {
      case 'toolResult':
        return '[tool_result ' + str(message.toolName) + ']\n' + partsText(message.content);
      case 'bashExecution':
        return '$ ' + str(message.command) + '\n' + str(message.output);
      case 'compactionSummary':
      case 'branchSummary':
        return str(message.summary);
      default:
        return partsText(message.content);
    }
  }
  return '';
}

/** Deterministic 0-based line window with per-line truncation (\`...\`) and a total character cap. */
export function sliceLines(text: string, options: LineSliceOptions = {}): LineSlice {
  const lineOffset = clampInt(options.lineOffset, 0, ...HISTORY_BOUNDS.lineOffset, 'lineOffset');
  const lineLimit = clampInt(options.lineLimit, 120, ...HISTORY_BOUNDS.lineLimit, 'lineLimit');
  const maxLineChars = clampInt(options.maxLineChars, 500, ...HISTORY_BOUNDS.maxLineChars, 'maxLineChars');
  const maxChars = clampInt(options.maxChars, 16_000, ...HISTORY_BOUNDS.maxChars, 'maxChars');
  const lines = text.length === 0 ? [] : text.split(/\r?\n/u);
  const out: string[] = [];
  let chars = 0;
  let truncatedLines = 0;
  let index = lineOffset;
  for (; index < lines.length && out.length < lineLimit; index++) {
    let line = lines[index]!;
    if (line.length > maxLineChars) {
      line = line.slice(0, maxLineChars - 3).replace(/[\uD800-\uDBFF]$/u, '') + '...';
      truncatedLines++;
    }
    if (chars + line.length + 1 > maxChars && out.length > 0) break;
    out.push(line);
    chars += line.length + 1;
  }
  const more = index < lines.length;
  return {
    text: out.join('\n'),
    lineOffset,
    returnedLines: out.length,
    totalLines: lines.length,
    totalChars: text.length,
    truncated: more || lineOffset > 0 || truncatedLines > 0,
    truncatedLines,
    ...(more ? { nextLineOffset: index } : {}),
  };
}

function group(entries: readonly Entry[]): Grouped[] {
  const bySeq = new Map<number, Entry[]>();
  for (const entry of entries) {
    const seq = typeof entry.seq === 'number' ? entry.seq : Number(String(entry.id).split(':')[0]);
    if (!Number.isSafeInteger(seq)) continue;
    const list = bySeq.get(seq) ?? [];
    list.push(entry);
    bySeq.set(seq, list);
  }
  return [...bySeq].map(([seq, list]) => ({ seq, entries: list }));
}

function describe(record: Grouped) {
  const first = record.entries[0]!;
  const message = isRecord(first.message) ? first.message : undefined;
  const role = typeof message?.role === 'string' ? message.role : undefined;
  const customType =
    typeof first.customType === 'string'
      ? first.customType
      : typeof message?.customType === 'string'
        ? message.customType
        : undefined;
  return {
    entryId: String(record.seq),
    seq: record.seq,
    kind: typeof first.durableKind === 'string' ? first.durableKind : str(first.type),
    type: str(first.type),
    ...(role === undefined ? {} : { role }),
    ...(customType === undefined ? {} : { customType }),
    ...(typeof first.timestamp === 'number' && first.timestamp > 0 ? { timestamp: first.timestamp } : {}),
    ...(isRecord(first.metadata) ? { metadata: first.metadata as EntryMetadata } : {}),
  };
}

const recordText = (record: Grouped) => record.entries.map(extractEntryText).filter(Boolean).join('\n');

type PreviewOptions = { previewLines: number; maxLineChars: number; previewChars: number; query?: string };

function previewOptions(options: {
  previewLines?: number;
  maxLineChars?: number;
  previewChars?: number;
  query?: string;
}): PreviewOptions {
  return {
    previewLines: clampInt(options.previewLines, 10, ...HISTORY_BOUNDS.previewLines, 'previewLines'),
    maxLineChars: clampInt(options.maxLineChars, 240, ...HISTORY_BOUNDS.previewLineChars, 'maxLineChars'),
    previewChars: clampInt(options.previewChars, 1600, ...HISTORY_BOUNDS.previewChars, 'previewChars'),
    ...(options.query === undefined ? {} : { query: options.query.toLowerCase() }),
  };
}

function toItem(record: Grouped, preview: PreviewOptions): HistoryItem {
  const text = recordText(record);
  const item: HistoryItem = {
    ...describe(record),
    preview: sliceLines(text, {
      lineLimit: preview.previewLines,
      maxLineChars: preview.maxLineChars,
      maxChars: preview.previewChars,
    }),
  };
  if (preview.query === undefined) return item;
  const matchedLines: { line: number; text: string }[] = [];
  const lines = text.split(/\r?\n/u);
  for (let line = 0; line < lines.length && matchedLines.length < 5; line++)
    if (lines[line]!.toLowerCase().includes(preview.query)) {
      const value = lines[line]!;
      matchedLines.push({
        line,
        text: value.length > preview.maxLineChars ? value.slice(0, preview.maxLineChars - 3) + '...' : value,
      });
    }
  return { ...item, matchedLines };
}

function abort(source: HistorySource) {
  source.signal?.throwIfAborted();
}

async function boundarySeq(source: HistorySource, scope: HistoryScope): Promise<number | undefined> {
  if (scope === 'all') return undefined;
  const boundary = await source.findLatestCompactionBoundary();
  abort(source);
  return boundary === undefined ? undefined : Number(boundary);
}

/** Whether \`seq\` falls in \`scope\` given the newest boundary (no boundary: nothing is compacted). */
function inScope(seq: number, scope: HistoryScope, boundary: number | undefined): boolean {
  if (scope === 'compacted') return boundary !== undefined && seq < boundary;
  if (scope === 'active') return boundary === undefined || seq >= boundary;
  return true;
}

function hash(value: string): string {
  let h = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    h ^= value.charCodeAt(index);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

type Cursor = { v: 1; c: string; o: 'newest' | 'oldest'; a: number; f: string };

function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function decodeCursor(raw: string, expected: Omit<Cursor, 'a' | 'v'>): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(raw.replaceAll('-', '+').replaceAll('_', '/')));
  } catch {
    throw new TypeError('Invalid history cursor.');
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.a !== 'number' ||
    !Number.isSafeInteger(parsed.a) ||
    parsed.c !== expected.c ||
    parsed.o !== expected.o ||
    parsed.f !== expected.f
  )
    throw new TypeError('History cursor does not match this conversation, order or filter. Start without it.');
  return parsed.a;
}

function metadataFilterOf(options: HistorySearchOptions): EntryMetadataFilter | undefined {
  const filter = checkEntryMetadataFilter({
    ...(options.tags === undefined ? {} : { tags: options.tags }),
    ...(options.tagsAny === undefined ? {} : { tagsAny: options.tagsAny }),
    ...(options.source === undefined ? {} : { source: options.source }),
    ...(options.attrs === undefined ? {} : { attrs: options.attrs }),
    ...(options.kinds === undefined ? {} : { kinds: options.kinds }),
  });
  const indexed =
    filter.tags !== undefined ||
    filter.tagsAny !== undefined ||
    filter.source !== undefined ||
    filter.attrs !== undefined ||
    options.hasMetadata === true;
  return indexed ? filter : undefined;
}

function postFilter(options: HistorySearchOptions, preview: PreviewOptions) {
  const roles = options.roles;
  const customTypes = options.customTypes;
  const entryTypes = options.entryTypes;
  const query = preview.query;
  const kinds = options.kinds;
  const active = roles !== undefined || customTypes !== undefined || entryTypes !== undefined || query !== undefined;
  const matches = (record: Grouped): boolean => {
    const info = describe(record);
    if (kinds !== undefined && !kinds.includes(info.kind)) return false;
    if (
      roles !== undefined &&
      !record.entries.some((entry) => isRecord(entry.message) && roles.includes(String(entry.message.role)))
    )
      return false;
    if (customTypes !== undefined && (info.customType === undefined || !customTypes.includes(info.customType)))
      return false;
    if (entryTypes !== undefined && !entryTypes.includes(info.type)) return false;
    if (query !== undefined && !recordText(record).toLowerCase().includes(query)) return false;
    return true;
  };
  return { active, matches };
}

class ResponseBudget {
  #chars = 0;
  truncated = false;
  fits(item: HistoryItem): boolean {
    const size = JSON.stringify(item).length;
    if (this.#chars + size > HISTORY_RESPONSE_CHARS) {
      this.truncated = true;
      return false;
    }
    this.#chars += size;
    return true;
  }
}

function checkSearch(options: HistorySearchOptions) {
  const limit = clampInt(options.limit, 10, ...HISTORY_BOUNDS.limit, 'limit');
  const offset = clampInt(options.offset, 0, ...HISTORY_BOUNDS.offset, 'offset');
  if (offset > 0 && options.cursor !== undefined) throw new TypeError('Use offset or cursor, not both.');
  const order = options.order ?? 'newest';
  if (order !== 'newest' && order !== 'oldest') throw new TypeError('order is "newest" or "oldest".');
  const scope = options.scope ?? 'all';
  if (scope !== 'all' && scope !== 'compacted' && scope !== 'active')
    throw new TypeError('scope is "all", "compacted" or "active".');
  if (
    options.query !== undefined &&
    (typeof options.query !== 'string' || options.query.length === 0 || options.query.length > 200)
  )
    throw new TypeError('query is 1 to 200 characters.');
  const after = options.afterEntryId === undefined ? undefined : parseProjectedEntryId(options.afterEntryId).seq;
  const before = options.beforeEntryId === undefined ? undefined : parseProjectedEntryId(options.beforeEntryId).seq;
  const maxRawScan = clampInt(options.maxRawScan, 200, ...HISTORY_BOUNDS.maxRawScan, 'maxRawScan');
  return { limit, offset, order, scope, after, before, maxRawScan } as const;
}

/**
 * Search the active conversation's history. Metadata filters (\`tags\`, \`tagsAny\`, \`source\`, \`attrs\`,
 * \`hasMetadata\`) use the write-maintained index and read at most \`limit\` entry rows (up to 200 with text or role
 * post-filters). Without them the search scans raw records newest first, stopping at \`maxRawScan\` rows with
 * \`complete: false\` and a \`nextCursor\`; it never reads the whole history.
 */
export async function searchSessionHistory(
  source: HistorySource,
  options: HistorySearchOptions = {},
): Promise<HistorySearchResult> {
  const checked = checkSearch(options);
  const preview = previewOptions(options);
  const metadataFilter = metadataFilterOf(options);
  const filterKey = hash(
    JSON.stringify([
      metadataFilter ?? null,
      options.query ?? null,
      options.roles ?? null,
      options.customTypes ?? null,
      options.entryTypes ?? null,
      options.kinds ?? null,
      checked.scope,
      checked.after ?? null,
      checked.before ?? null,
    ]),
  );
  const cursorBase = { c: source.conversationId ?? '', o: checked.order, f: filterKey } as const;
  const resumeAt = options.cursor === undefined ? undefined : decodeCursor(options.cursor, cursorBase);
  const cursorAt = (seq: number) => encodeCursor({ v: 1, ...cursorBase, a: seq });
  const filter = postFilter(options, preview);
  const budget = new ResponseBudget();
  const items: HistoryItem[] = [];
  abort(source);
  const boundary = await boundarySeq(source, checked.scope);

  if (metadataFilter !== undefined) {
    const index = await source.readMetadataIndex(metadataFilter);
    abort(source);
    let candidates = index.items.filter(
      (item: HistoryIndexItem) =>
        inScope(item.seq, checked.scope, boundary) &&
        (checked.after === undefined || item.seq > checked.after) &&
        (checked.before === undefined || item.seq < checked.before),
    );
    if (checked.order === 'newest') candidates = [...candidates].reverse();
    if (resumeAt !== undefined)
      candidates = candidates.filter((item) =>
        checked.order === 'newest' ? item.seq < resumeAt : item.seq > resumeAt,
      );
    candidates = candidates.slice(checked.offset);
    let scanned = 0;
    if (!filter.active) {
      const page = candidates.slice(0, checked.limit);
      const records = page.length ? group(await source.readEntriesById(page.map((item) => item.id))) : [];
      abort(source);
      scanned = page.length;
      const bySeq = new Map(records.map((record) => [record.seq, record]));
      let last: number | undefined;
      for (const item of page) {
        const record = bySeq.get(item.seq);
        if (record) {
          const built = toItem(record, preview);
          if (!budget.fits(built)) break;
          items.push(built);
        }
        last = item.seq;
      }
      const more = candidates.length > page.length || budget.truncated;
      const nextSeq = budget.truncated ? items.at(-1)?.seq : last;
      return {
        items,
        ...(more && nextSeq !== undefined ? { nextCursor: cursorAt(nextSeq) } : {}),
        indexed: true,
        totalScanned: scanned,
        complete: true,
        responseTruncated: budget.truncated,
        ...(index.truncated ? { indexTruncated: true } : {}),
      };
    }
    let consumed = 0;
    let lastConsumed: number | undefined;
    while (
      consumed < candidates.length &&
      items.length < checked.limit &&
      scanned < MAX_INDEXED_FETCH &&
      !budget.truncated
    ) {
      const batch = candidates.slice(consumed, consumed + Math.min(ID_BATCH, MAX_INDEXED_FETCH - scanned));
      const bySeq = new Map(group(await source.readEntriesById(batch.map((item) => item.id))).map((r) => [r.seq, r]));
      abort(source);
      scanned += batch.length;
      for (const item of batch) {
        const record = bySeq.get(item.seq);
        if (record && filter.matches(record)) {
          const built = toItem(record, preview);
          if (!budget.fits(built)) break;
          items.push(built);
        }
        consumed++;
        lastConsumed = item.seq;
        if (items.length >= checked.limit) break;
      }
    }
    const remaining = consumed < candidates.length;
    return {
      items,
      ...(remaining && lastConsumed !== undefined ? { nextCursor: cursorAt(lastConsumed) } : {}),
      indexed: true,
      totalScanned: scanned,
      complete: !remaining || items.length >= checked.limit || budget.truncated,
      responseTruncated: budget.truncated,
      ...(index.truncated ? { indexTruncated: true } : {}),
    };
  }

  // Untagged: bounded raw scan in keyset pages.
  let min = checked.after === undefined ? undefined : checked.after + 1;
  let max = checked.before === undefined ? undefined : checked.before - 1;
  if (checked.scope === 'compacted') {
    if (boundary === undefined)
      return { items, indexed: false, totalScanned: 0, complete: true, responseTruncated: false };
    max = Math.min(max ?? Number.MAX_SAFE_INTEGER, boundary - 1);
  }
  if (checked.scope === 'active' && boundary !== undefined) min = Math.max(min ?? 0, boundary);
  if (resumeAt !== undefined) {
    if (checked.order === 'newest') max = Math.min(max ?? Number.MAX_SAFE_INTEGER, resumeAt - 1);
    else min = Math.max(min ?? 0, resumeAt + 1);
  }
  let scanned = 0;
  let skipped = 0;
  let lastConsumed: number | undefined;
  let done = false;
  outer: while (scanned < checked.maxRawScan) {
    if (min !== undefined && max !== undefined && min > max) {
      done = true;
      break;
    }
    const limit = Math.min(SCAN_PAGE, checked.maxRawScan - scanned);
    const page = await source.scanHistory({
      order: checked.order,
      ...(min === undefined ? {} : { minEntryId: String(min) }),
      ...(max === undefined ? {} : { maxEntryId: String(max) }),
      limit,
    });
    abort(source);
    const records = group(page.entries);
    const rawCount = page.lastEntryId === undefined ? 0 : new Set(records.map((record) => record.seq)).size;
    scanned += Math.max(rawCount, records.length);
    for (const record of records) {
      lastConsumed = record.seq;
      if (filter.matches(record)) {
        if (skipped < checked.offset) {
          skipped++;
          continue;
        }
        const built = toItem(record, preview);
        if (!budget.fits(built)) {
          lastConsumed = items.at(-1)?.seq ?? record.seq - (checked.order === 'newest' ? -1 : 1);
          break outer;
        }
        items.push(built);
        if (items.length >= checked.limit) break outer;
      }
    }
    if (page.done || page.lastEntryId === undefined) {
      done = true;
      break;
    }
    const lastSeq = Number(page.lastEntryId);
    if (checked.order === 'newest') max = lastSeq - 1;
    else min = lastSeq + 1;
  }
  const more = !done || items.length >= checked.limit || budget.truncated;
  return {
    items,
    ...(more && lastConsumed !== undefined && !(done && items.length < checked.limit)
      ? { nextCursor: cursorAt(lastConsumed) }
      : {}),
    indexed: false,
    totalScanned: scanned,
    complete: done || items.length >= checked.limit,
    responseTruncated: budget.truncated,
  };
}

/** Subagent results (\`subagent:result\`), optionally of one launch mode, agent or status. Always indexed. */
export function listSubagentResults(
  source: HistorySource,
  options: Omit<HistorySearchOptions, 'tags'> & {
    readonly mode?: string;
    readonly agent?: string;
    readonly status?: string;
    readonly tags?: readonly string[];
  } = {},
): Promise<HistorySearchResult> {
  const { mode, agent, status, tags, attrs, ...rest } = options;
  return searchSessionHistory(source, {
    ...rest,
    tags: [HISTORY_TAGS.subagentResult, ...(mode === undefined ? [] : ['mode:' + mode.toLowerCase()]), ...(tags ?? [])],
    ...(agent === undefined && status === undefined && attrs === undefined
      ? {}
      : {
          attrs: { ...attrs, ...(agent === undefined ? {} : { agent }), ...(status === undefined ? {} : { status }) },
        }),
  });
}

/** Tag, source and agent counts from the index (no entry rows), split around the newest compaction boundary. */
export async function summarizeHistoryTags(
  source: HistorySource,
  options: { readonly prefix?: string; readonly scope?: HistoryScope; readonly limit?: number } = {},
): Promise<HistoryTagSummary> {
  const scope = options.scope ?? 'all';
  const limit = clampInt(options.limit, 100, ...HISTORY_BOUNDS.tagLimit, 'limit');
  const prefix = options.prefix?.toLowerCase();
  abort(source);
  const index = await source.readMetadataIndex();
  abort(source);
  const boundary = await source.findLatestCompactionBoundary();
  abort(source);
  const boundaryValue = boundary === undefined ? undefined : Number(boundary);
  const tags = new Map<string, { count: number; compacted: number; active: number }>();
  const sources = new Map<string, number>();
  const agents = new Map<string, number>();
  let total = 0;
  for (const item of index.items) {
    if (!inScope(item.seq, scope, boundaryValue)) continue;
    total++;
    const compacted = inScope(item.seq, 'compacted', boundaryValue);
    for (const tag of item.metadata.tags ?? []) {
      if (prefix !== undefined && !tag.startsWith(prefix)) continue;
      const counts = tags.get(tag) ?? { count: 0, compacted: 0, active: 0 };
      counts.count++;
      if (compacted) counts.compacted++;
      else counts.active++;
      tags.set(tag, counts);
    }
    if (item.metadata.source) sources.set(item.metadata.source, (sources.get(item.metadata.source) ?? 0) + 1);
    const agent = item.metadata.attrs?.['agent'];
    if (typeof agent === 'string') agents.set(agent, (agents.get(agent) ?? 0) + 1);
  }
  const sorted = <T>(map: Map<string, T>, count: (value: T) => number) =>
    [...map].sort((a, b) => count(b[1]) - count(a[1]) || a[0].localeCompare(b[0])).slice(0, limit);
  return {
    tags: sorted(tags, (value) => value.count).map(([tag, value]) => ({ tag, ...value })),
    sources: sorted(sources, (value) => value).map(([name, count]) => ({ source: name, count })),
    agents: sorted(agents, (value) => value).map(([agent, count]) => ({ agent, count })),
    totalTaggedEntries: total,
    ...(boundary === undefined ? {} : { boundaryEntryId: boundary }),
    complete: !index.truncated,
  };
}

/** One entry (or one message of a multi-message record) with a line-sliced body. */
export async function readSessionHistoryEntry(
  source: HistorySource,
  options: HistoryReadOptions,
): Promise<HistoryReadResult> {
  const { seq, position } = parseProjectedEntryId(options.entryId);
  const slice = {
    lineOffset: options.lineOffset,
    lineLimit: options.lineLimit,
    maxLineChars: options.maxLineChars,
    maxChars: options.maxChars,
  };
  sliceLines('', slice);
  abort(source);
  const entries = await source.readEntriesById([options.entryId]);
  abort(source);
  const [record] = group(entries);
  if (!record) return { found: false, entryId: options.entryId };
  const selected = position === undefined ? record : { seq, entries: record.entries.slice(0, 1) };
  return {
    found: true,
    ...describe(selected),
    entryId: options.entryId,
    body: sliceLines(recordText(selected), slice),
  };
}

/** An entry with up to \`before\` earlier and \`after\` later records, each previewed. */
export async function readSessionHistoryAround(
  source: HistorySource,
  options: HistoryAroundOptions,
): Promise<HistoryAroundResult> {
  const { seq } = parseProjectedEntryId(options.entryId);
  const before = clampInt(options.before, 2, ...HISTORY_BOUNDS.before, 'before');
  const after = clampInt(options.after, 2, ...HISTORY_BOUNDS.after, 'after');
  const preview = previewOptions(options);
  abort(source);
  const [center] = group(await source.readEntriesById([String(seq)]));
  abort(source);
  if (!center) return { before: [], after: [] };
  const earlier =
    before > 0 && seq > 1
      ? group((await source.scanHistory({ order: 'newest', maxEntryId: String(seq - 1), limit: before })).entries)
      : [];
  const later =
    after > 0
      ? group((await source.scanHistory({ order: 'oldest', minEntryId: String(seq + 1), limit: after })).entries)
      : [];
  abort(source);
  const budget = new ResponseBudget();
  const keep = (records: Grouped[]) =>
    records.map((record) => toItem(record, preview)).filter((item) => budget.fits(item));
  const centerItem = toItem(center, preview);
  budget.fits(centerItem);
  return { center: centerItem, before: keep(earlier.reverse()), after: keep(later) };
}

function digestLine(item: HistoryIndexItem, text: string): string {
  const tags = item.metadata.tags ?? [];
  const label = tags.includes(HISTORY_TAGS.subagentResult)
    ? 'subagent:result'
    : (tags.find((tag) => tag.startsWith('plan:') && tag !== 'plan:') ?? tags[0] ?? item.kind);
  const attrs = item.metadata.attrs ?? {};
  const facts = ['agent', 'status', 'runId', 'taskId', 'path']
    .filter((key) => attrs[key] !== undefined)
    .map((key) => key + '=' + String(attrs[key]).slice(0, 60));
  const firstLine =
    text
      .split(/\r?\n/u)
      .find((line) => line.trim().length > 0)
      ?.trim() ?? '';
  const preview = firstLine.length > 120 ? firstLine.slice(0, 117) + '...' : firstLine;
  return '- [entryId ' + item.id + '] ' + [label, ...facts].join(' ') + (preview ? ': ' + preview : '');
}

/**
 * A bounded \`<recoverable-tagged-history>\` block naming the subagent and Plan results at or before
 * \`beforeEntryId\`, newest first, deduplicated by run and task. Reads the index and at most \`maxItems\` entry rows.
 * Returns an empty string when there is nothing to recover.
 */
export async function buildCompactedTaggedDigest(
  source: HistorySource,
  options: TaggedDigestOptions = {},
): Promise<string> {
  const maxItems = clampInt(options.maxItems, 12, 1, 12, 'maxItems');
  const maxChars = clampInt(options.maxChars, 2000, 200, 2000, 'maxChars');
  const before = options.beforeEntryId === undefined ? undefined : parseProjectedEntryId(options.beforeEntryId).seq;
  abort(source);
  const index = await source.readMetadataIndex({ tagsAny: [HISTORY_TAGS.subagentResult, HISTORY_TAGS.plan] });
  abort(source);
  const candidates = index.items.filter((item) => before === undefined || item.seq <= before);
  const rank = (item: HistoryIndexItem) => (item.metadata.tags?.includes(HISTORY_TAGS.subagentResult) ? 0 : 1);
  const ordered = [...candidates].reverse().sort((a, b) => rank(a) - rank(b));
  const seen = new Set<string>();
  const picked: HistoryIndexItem[] = [];
  for (const item of ordered) {
    const attrs = item.metadata.attrs ?? {};
    const key =
      attrs['runId'] !== undefined
        ? 'run:' + String(attrs['runId']) + ':' + String(attrs['leg'] ?? '')
        : attrs['taskId'] !== undefined
          ? 'task:' + String(attrs['taskId'])
          : 'entry:' + item.id;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(item);
    if (picked.length >= maxItems) break;
  }
  if (picked.length === 0) return '';
  const texts = new Map(
    group(await source.readEntriesById(picked.map((item) => item.id))).map((r) => [r.seq, recordText(r)]),
  );
  abort(source);
  const head =
    '<recoverable-tagged-history>\n' +
    'Earlier subagent and plan results were compacted out of context but are stored. Read one with ' +
    'history.read({ entryId }) or list them with history.subagents({ scope: "compacted" }) instead of repeating the work.';
  const tail = '\n</recoverable-tagged-history>';
  let body = '';
  let shown = 0;
  for (const item of picked.sort((a, b) => b.seq - a.seq)) {
    const line = '\n' + digestLine(item, texts.get(item.seq) ?? '');
    const remaining = picked.length - shown - 1;
    const more = remaining > 0 ? '\n- ... ' + remaining + ' more: history.subagents({ scope: "compacted" })' : '';
    if ((head + body + line + more + tail).length > maxChars) {
      const rest = picked.length - shown;
      body += '\n- ... ' + rest + ' more: history.subagents({ scope: "compacted" })';
      break;
    }
    body += line;
    shown++;
  }
  const block = head + body + tail;
  return block.length <= maxChars ? block : block.slice(0, maxChars - tail.length) + tail;
}
