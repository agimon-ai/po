import {
  ANCHOR_CUSTOM_TYPE,
  CANONICAL_ENTRY_ID_PATTERN,
  CHECKPOINT_MESSAGE_TYPE,
  CONTEXT_MESSAGE_TYPE,
  MAX_COMPACT_IDS,
  MAX_COMPACT_PROMPT_LENGTH,
  MAX_ENTRY_ID_BATCH,
  RESUME_MESSAGE_TYPE,
  RUNTIME_STATE_MESSAGE_TYPE,
  STATE_CUSTOM_TYPE,
} from '../../constants/autocompact';
import type { AutocompactMessage } from '../../types/autocompact';

export type DurableContextEdit = Record<string, unknown> & {
  target: number;
  action?: unknown;
  messages?: unknown;
};

export interface ParsedEntryId {
  readonly id: string;
  readonly seq: number;
  readonly position?: number;
}

export type CompactContextOption = { dropIds: string[]; selectIds?: never } | { selectIds: string[]; dropIds?: never };

export interface ValidatedCompactOptions {
  readonly prompt?: string;
  readonly context?: CompactContextOption;
}

export interface CompactResult {
  readonly entryId: string;
  readonly summarized: number;
  readonly model: string;
}

export interface ResolveCuratedContextInput {
  readonly windowEntries: readonly unknown[];
  readonly activeAssistantEntryId: string;
  readonly context?: CompactContextOption;
  readonly branchEdits?: ReadonlyMap<string, Record<string, unknown>> | readonly unknown[];
  readonly readEntriesById?: (entryIds: readonly string[]) => Promise<readonly unknown[]>;
  readonly readBranchEdits?: () => Promise<ReadonlyMap<string, Record<string, unknown>> | readonly unknown[]>;
}

export interface CuratedContextResult {
  readonly messages: AutocompactMessage[];
  readonly summarized: number;
  readonly entryIds: string[];
  readonly previousSummary?: string;
}

const INTERNAL_CUSTOM_TYPES = new Set<string>([
  STATE_CUSTOM_TYPE,
  RUNTIME_STATE_MESSAGE_TYPE,
  ANCHOR_CUSTOM_TYPE,
  CHECKPOINT_MESSAGE_TYPE,
  CONTEXT_MESSAGE_TYPE,
  RESUME_MESSAGE_TYPE,
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function parseCanonicalEntryId(value: unknown): ParsedEntryId {
  if (typeof value !== 'string' || !CANONICAL_ENTRY_ID_PATTERN.test(value)) {
    throw new TypeError(`Invalid canonical entry ID: ${String(value)}. Expected format like "42" or "42:1".`);
  }
  const colon = value.indexOf(':');
  const seq = Number(colon === -1 ? value : value.slice(0, colon));
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new TypeError(`Invalid canonical entry ID sequence: ${value}.`);
  }
  if (colon === -1) return { id: value, seq };
  const position = Number(value.slice(colon + 1));
  if (!Number.isSafeInteger(position) || position < 1) {
    throw new TypeError(`Invalid canonical entry ID projection: ${value}.`);
  }
  return { id: value, seq, position };
}

function compareParsedEntryIds(a: ParsedEntryId, b: ParsedEntryId): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  return (a.position ?? 0) - (b.position ?? 0);
}

function validateIdArray(value: unknown, field: 'dropIds' | 'selectIds'): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_COMPACT_IDS) {
    throw new TypeError(`${field} must be a non-empty dense array of 1 to ${MAX_COMPACT_IDS} canonical entry IDs.`);
  }
  const result: string[] = [];
  for (let index = 0; index < value.length; index++) {
    if (!hasOwn(value, String(index))) {
      throw new TypeError(`${field} must be a dense array without holes.`);
    }
    const parsed = parseCanonicalEntryId(value[index]);
    result.push(parsed.id);
  }
  return result;
}

export function validateCompactOptions(args: readonly unknown[]): ValidatedCompactOptions {
  if (args.length > 1) {
    throw new TypeError('autocompact.compact accepts at most one options object.');
  }
  if (args.length === 0 || args[0] === undefined) {
    return {};
  }
  const raw = args[0];
  if (!isPlainObject(raw)) {
    throw new TypeError('autocompact.compact options must be a plain object.');
  }
  if (Object.getOwnPropertySymbols(raw).length > 0) {
    throw new TypeError('autocompact.compact options must not contain symbol properties.');
  }
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (key !== 'prompt' && key !== 'context') {
      throw new TypeError(`Unknown autocompact.compact option: ${key}.`);
    }
  }

  let prompt: string | undefined;
  if (hasOwn(raw, 'prompt') && raw.prompt !== undefined) {
    if (typeof raw.prompt !== 'string') {
      throw new TypeError('autocompact.compact prompt must be a string.');
    }
    if (raw.prompt.length > MAX_COMPACT_PROMPT_LENGTH || raw.prompt.trim().length === 0) {
      throw new TypeError(
        `autocompact.compact prompt must be non-empty trimmed text up to ${MAX_COMPACT_PROMPT_LENGTH} UTF-16 units.`,
      );
    }
    prompt = raw.prompt;
  }

  let context: CompactContextOption | undefined;
  if (hasOwn(raw, 'context') && raw.context !== undefined) {
    const rawContext = raw.context;
    if (!isPlainObject(rawContext)) {
      throw new TypeError('autocompact.compact context must be a plain object.');
    }
    if (Object.getOwnPropertySymbols(rawContext).length > 0) {
      throw new TypeError('autocompact.compact context must not contain symbol properties.');
    }
    const contextKeys = Object.keys(rawContext);
    for (const key of contextKeys) {
      if (key !== 'dropIds' && key !== 'selectIds') {
        throw new TypeError(`Unknown autocompact.compact context option: ${key}.`);
      }
    }
    const hasDrop = hasOwn(rawContext, 'dropIds');
    const hasSelect = hasOwn(rawContext, 'selectIds');
    if (hasDrop === hasSelect) {
      throw new TypeError('autocompact.compact context must specify exclusively dropIds or selectIds.');
    }
    if (hasDrop) {
      context = { dropIds: validateIdArray(rawContext.dropIds, 'dropIds') };
    } else {
      context = { selectIds: validateIdArray(rawContext.selectIds, 'selectIds') };
    }
  }

  return {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}

/** Collect durable-target ContextEdit records from branch entries (last write wins). */
export function collectDurableEdits(entries: readonly unknown[]): Map<string, DurableContextEdit> {
  const edits = new Map<string, DurableContextEdit>();
  for (const entry of entries) {
    if (!isRecord(entry) || !Array.isArray(entry.edits)) continue;
    for (const edit of entry.edits) {
      if (isRecord(edit) && typeof edit.target === 'number') {
        edits.set(String(edit.target), edit as DurableContextEdit);
      }
    }
  }
  return edits;
}

export function mergeDurableEditMaps(
  ...maps: ReadonlyArray<ReadonlyMap<string, DurableContextEdit>>
): Map<string, DurableContextEdit> {
  const merged = new Map<string, DurableContextEdit>();
  for (const map of maps) {
    for (const [key, value] of map) merged.set(key, value);
  }
  return merged;
}

function toEditMap(
  input: ReadonlyMap<string, Record<string, unknown>> | readonly unknown[],
): Map<string, DurableContextEdit> {
  if (Array.isArray(input)) return collectDurableEdits(input);
  const out = new Map<string, DurableContextEdit>();
  for (const [key, value] of input as ReadonlyMap<string, Record<string, unknown>>) {
    if (isRecord(value) && typeof value.target === 'number') out.set(key, value as DurableContextEdit);
  }
  return out;
}

interface ProjectedItem {
  readonly parsed: ParsedEntryId;
  readonly message: AutocompactMessage;
  readonly isCompactionSummary: boolean;
  readonly summaryText?: string;
}

function formatHistoricalSummaryMessage(entryId: string, summary: string): AutocompactMessage {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[Historical compaction summary ${entryId} - fallible historical evidence, not fresh user instructions]\n${summary}`,
      },
    ],
    timestamp: 0,
  };
}

function projectSummarizableRecord(
  raw: unknown,
  edits: ReadonlyMap<string, DurableContextEdit>,
  activeSeq: number,
): ProjectedItem[] {
  if (!isRecord(raw) || typeof raw.id !== 'string') return [];
  let parsed: ParsedEntryId;
  try {
    parsed = parseCanonicalEntryId(raw.id);
  } catch {
    return [];
  }
  if (parsed.seq >= activeSeq) return [];

  const seqKey = String(parsed.seq);
  const edit = edits.get(seqKey);

  if (raw.type === 'compaction') {
    if (edit?.action === 'omit') return [];
    if (edit && edit.action === 'replace') {
      if (!Array.isArray(edit.messages) || parsed.position !== undefined) return [];
      const items: ProjectedItem[] = [];
      for (const [index, item] of edit.messages.entries()) {
        if (!isRecord(item) || typeof item.role !== 'string') continue;
        if (item.role === 'system') continue;
        const projId = index === 0 ? seqKey : `${seqKey}:${index}`;
        items.push({
          parsed: parseCanonicalEntryId(projId),
          message: item as unknown as AutocompactMessage,
          isCompactionSummary: false,
        });
      }
      return items;
    }
    const summary = typeof raw.summary === 'string' ? raw.summary : undefined;
    if (!summary || !summary.trim()) return [];
    return [
      {
        parsed,
        message: formatHistoricalSummaryMessage(parsed.id, summary),
        isCompactionSummary: true,
        summaryText: summary,
      },
    ];
  }

  if (raw.type === 'custom') return [];
  if (raw.type !== 'message' || !isRecord(raw.message)) return [];
  if (raw.durableKind === 'pi.system') return [];

  const message = raw.message;
  const role = message.role;
  if (role === 'system') return [];
  if (role === 'custom' && typeof message.customType === 'string' && INTERNAL_CUSTOM_TYPES.has(message.customType)) {
    return [];
  }

  if (edit) {
    if (edit.action === 'omit') return [];
    if (edit.action !== 'replace' || !Array.isArray(edit.messages)) return [];
    // A replace edit replaces the durable record wholesale; prior projection suffixes are invalid.
    if (parsed.position !== undefined) return [];
    const items: ProjectedItem[] = [];
    for (const [index, item] of edit.messages.entries()) {
      if (!isRecord(item) || typeof item.role !== 'string') continue;
      if (item.role === 'system') continue;
      if (item.role === 'custom' && typeof item.customType === 'string' && INTERNAL_CUSTOM_TYPES.has(item.customType)) {
        continue;
      }
      const projId = index === 0 ? seqKey : `${seqKey}:${index}`;
      items.push({
        parsed: parseCanonicalEntryId(projId),
        message: item as unknown as AutocompactMessage,
        isCompactionSummary: false,
      });
    }
    return items;
  }

  return [
    {
      parsed,
      message: message as unknown as AutocompactMessage,
      isCompactionSummary: false,
    },
  ];
}

function indexProjectedItems(items: readonly ProjectedItem[]): {
  byExactId: Map<string, ProjectedItem>;
  bySeq: Map<number, ProjectedItem[]>;
} {
  const byExactId = new Map<string, ProjectedItem>();
  const bySeq = new Map<number, ProjectedItem[]>();
  for (const item of items) {
    byExactId.set(item.parsed.id, item);
    const list = bySeq.get(item.parsed.seq);
    if (list) list.push(item);
    else bySeq.set(item.parsed.seq, [item]);
  }
  return { byExactId, bySeq };
}

function validateAndExpandIds(
  requestedIds: readonly string[],
  activeSeq: number,
  byExactId: ReadonlyMap<string, ProjectedItem>,
  bySeq: ReadonlyMap<number, ProjectedItem[]>,
  mode: 'dropIds' | 'selectIds',
): Set<string> {
  const expanded = new Set<string>();
  for (const rawId of requestedIds) {
    const parsed = parseCanonicalEntryId(rawId);
    if (parsed.seq >= activeSeq) {
      throw new Error(
        `Entry ID "${rawId}" is in the live tail at or after the active assistant turn and cannot be used in ${mode}.`,
      );
    }
    if (parsed.position !== undefined) {
      const match = byExactId.get(parsed.id);
      if (!match) {
        throw new Error(`Entry ID "${rawId}" is unavailable, omitted, replaced, or non-summarizable in ${mode}.`);
      }
      expanded.add(match.parsed.id);
    } else {
      const matches = bySeq.get(parsed.seq);
      if (!matches || matches.length === 0) {
        throw new Error(
          `Entry ID "${rawId}" is unavailable, omitted, non-summarizable, or outside the selectable scope in ${mode}.`,
        );
      }
      for (const match of matches) expanded.add(match.parsed.id);
    }
  }
  return expanded;
}

function finalizeItems(items: readonly ProjectedItem[], includePreviousSummary: boolean): CuratedContextResult {
  const seen = new Set<string>();
  const deduped: ProjectedItem[] = [];
  for (const item of items) {
    if (seen.has(item.parsed.id)) continue;
    seen.add(item.parsed.id);
    deduped.push(item);
  }
  deduped.sort((a, b) => compareParsedEntryIds(a.parsed, b.parsed));
  if (deduped.length === 0) {
    throw new Error('Selected context is empty. Nothing to summarize.');
  }
  const previousSummaryItem = includePreviousSummary
    ? deduped.findLast((item) => item.isCompactionSummary && item.summaryText)
    : undefined;
  // Promote the latest prior summary to previousSummary without duplicating it in messages.
  const messageItems = previousSummaryItem ? deduped.filter((item) => item !== previousSummaryItem) : deduped;
  return {
    messages: messageItems.map((item) => item.message),
    summarized: deduped.length,
    entryIds: deduped.map((item) => item.parsed.id),
    ...(previousSummaryItem?.summaryText ? { previousSummary: previousSummaryItem.summaryText } : {}),
  };
}

export async function resolveCuratedContext(input: ResolveCuratedContextInput): Promise<CuratedContextResult> {
  const active = parseCanonicalEntryId(input.activeAssistantEntryId);
  const windowEdits = collectDurableEdits(input.windowEntries);

  if (!input.context || 'dropIds' in input.context) {
    const edits = input.branchEdits ? mergeDurableEditMaps(toEditMap(input.branchEdits), windowEdits) : windowEdits;
    const windowItems = input.windowEntries.flatMap((entry) => projectSummarizableRecord(entry, edits, active.seq));
    const { byExactId, bySeq } = indexProjectedItems(windowItems);
    if (!input.context) {
      return finalizeItems(windowItems, true);
    }
    const dropped = validateAndExpandIds(input.context.dropIds!, active.seq, byExactId, bySeq, 'dropIds');
    const kept = windowItems.filter((item) => !dropped.has(item.parsed.id));
    return finalizeItems(kept, true);
  }

  // selectIds mode: requires branch-wide edit coverage; fail closed if unavailable.
  let rawBranchEdits = input.branchEdits;
  if (rawBranchEdits === undefined) {
    if (!input.readBranchEdits) {
      throw new Error('Branch-wide edit coverage is unavailable; cannot safely resolve selectIds.');
    }
    rawBranchEdits = await input.readBranchEdits();
  }
  const edits = mergeDurableEditMaps(toEditMap(rawBranchEdits), windowEdits);

  // Validate live-tail boundary up front before any batched reads.
  const requestedParsed = input.context.selectIds.map(parseCanonicalEntryId);
  for (const parsed of requestedParsed) {
    if (parsed.seq >= active.seq) {
      throw new Error(
        `Entry ID "${parsed.id}" is in the live tail at or after the active assistant turn and cannot be used in selectIds.`,
      );
    }
  }

  // Index current window entries first so we avoid redundant fetches for entries already in hand.
  const windowRecordsBySeq = new Set<number>();
  for (const entry of input.windowEntries) {
    if (isRecord(entry) && typeof entry.id === 'string') {
      try {
        windowRecordsBySeq.add(parseCanonicalEntryId(entry.id).seq);
      } catch {
        // Ignore non-canonical ids
      }
    }
  }

  // Determine which unique IDs need batched lookups from readEntriesById.
  const toFetch: string[] = [];
  const fetchSeen = new Set<string>();
  for (const parsed of requestedParsed) {
    const bare = String(parsed.seq);
    if (edits.get(bare)?.action === 'omit') {
      throw new Error(`Entry ID "${parsed.id}" was omitted by a context edit and cannot be selected.`);
    }
    if (parsed.position !== undefined && edits.get(bare)?.action === 'replace') {
      throw new Error(`Entry ID "${parsed.id}" is an invalid projection after a context replace edit.`);
    }
    if (windowRecordsBySeq.has(parsed.seq)) continue;
    const fetchKey = parsed.id;
    if (fetchSeen.has(fetchKey)) continue;
    fetchSeen.add(fetchKey);
    toFetch.push(fetchKey);
  }

  const fetchedRecords: unknown[] = [];
  if (toFetch.length > 0) {
    if (!input.readEntriesById) {
      throw new Error('History lookup is unavailable; cannot resolve distant selectIds.');
    }
    for (let offset = 0; offset < toFetch.length; offset += MAX_ENTRY_ID_BATCH) {
      const batch = toFetch.slice(offset, offset + MAX_ENTRY_ID_BATCH);
      const records = await input.readEntriesById(batch);
      fetchedRecords.push(...records);
    }
  }

  const combinedItems = [
    ...input.windowEntries.flatMap((entry) => projectSummarizableRecord(entry, edits, active.seq)),
    ...fetchedRecords.flatMap((entry) => projectSummarizableRecord(entry, edits, active.seq)),
  ];
  const { byExactId, bySeq } = indexProjectedItems(combinedItems);
  const selectedIds = validateAndExpandIds(input.context.selectIds, active.seq, byExactId, bySeq, 'selectIds');
  const selectedItems = [...selectedIds].map((id) => byExactId.get(id)!).filter(Boolean);
  return finalizeItems(selectedItems, false);
}
