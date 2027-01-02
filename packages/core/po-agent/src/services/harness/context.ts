import type { Context } from '@agimon-ai/po-contract/context';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import type { AssistantMessage, Message, Tool, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';

import type { SessionImpl } from '../session';
import { SystemEntry } from '../session/entries';
import { idFromNumber } from '../session/ids';
import type { ContextEdit, ConversationId, Cursor, EntryId, EntryQuery, EntryRecord, Storage } from '../session/types';
import type { ContextView } from './types';

const SCAN_PAGE_SIZE = 256;
const EXCLUDED_STOP_REASONS: ReadonlySet<AssistantMessage['stopReason']> = new Set(['aborted', 'error', 'deferred']);
const MISSING_RESULT_TEXT = 'Tool result unavailable: history ends before this call completed.';

/** Head marker and newest visible entry that fix one committed context range. */
export type ContextBounds = {
  readonly head: (EntryRecord & { readonly head: EntryId }) | undefined;
  readonly tail: EntryId;
};

/**
 * Capture the bounds of the current context, or of the context cut off at the visible entry `at`. The newest entry
 * and head marker are known from the Session's commits, so the current bounds usually cost no Storage read. Run this
 * on the Session line; entries at or below the tail are immutable, so `deriveContext()` can then scan them off the
 * line.
 */
export async function captureContextBounds(
  session: SessionImpl,
  storage: Storage,
  conversationId: ConversationId,
  context: Context,
  at?: EntryId,
  /** Set when `at` is known to be visible, as an entry of a range of the conversation is. */
  visible = false,
): Promise<ContextBounds | undefined> {
  let tail: EntryId | undefined;
  if (at === undefined) {
    tail = await session.latestEntryId(conversationId, context);
    if (tail === undefined) return undefined;
  } else {
    if (!visible && (await storage.entry(conversationId, at, context)) === undefined) {
      throw new Error(`Entry ${at} is not visible from conversation ${conversationId}`);
    }
    tail = at;
  }
  return { head: await session.latestHeadMarker(conversationId, tail, context), tail };
}

/**
 * One context read: the visible entries it scanned, from the head marker's head, or transcript start, through
 * `bounds.tail`, oldest first, and the view derived from them. Entries at or below the tail never change, so a later
 * read with the same head marker extends both.
 */
type DerivedRange = {
  readonly bounds: ContextBounds;
  readonly entries: readonly EntryRecord[];
  readonly view: ContextView;
  /** Targets of the edits in `entries`. */
  readonly edited: ReadonlySet<EntryId>;
  /** Entries held without their `data` (context projection); `rangeEntry()` leaves them to a Storage read. */
  readonly strippedIds: ReadonlySet<EntryId>;
  /**
   * `view.messages` from the contributed messages before the last assistant message. Tool results are ordered within
   * the messages up to the next assistant message, so later entries cannot change these.
   */
  readonly settled: readonly Message[];
  /** Contributed messages from the last assistant message on, before tool result ordering. */
  readonly open: readonly Message[];
  /** The baseline's system message; see `findBaseline()`. */
  readonly baseline: Baseline;
  /**
   * Whether the range reached the conversation's newest entry when it was read, so the entries of later commits extend
   * it (`advanceRange()`); a range cut off at an earlier entry is not.
   */
  readonly current: boolean;
};

// Entries, edits and ordered messages share bodies. Admit the entire projection or leave
// it to the next bounded Storage scan, never retain a partial provider view.
export const RANGE_BYTES = 2 * 1024 * 1024;
// A prepare-to-request handoff never enters the idle cache. The conservative charge
// counts shared display/model strings twice at two bytes per character.
const HANDOFF_BYTES = 4 * 1024 * 1024;
export type ContextRange = DerivedRange & { readonly estimatedBytes: number };

// Conservative UTF-16 and structural charges without serializing large tool results.
function charge(value: unknown, remaining: number): number {
  if (typeof value === 'string') return remaining - 16 - value.length * 2;
  if (value === null || typeof value !== 'object') return remaining - 16;
  remaining -= 64;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    remaining = charge((value as Record<string, unknown>)[key], remaining - 16 - key.length * 2);
    if (remaining < 0) break;
  }
  return remaining;
}

function admit(range: DerivedRange, previous?: ContextRange, budget = RANGE_BYTES): ContextRange | undefined {
  if (range === previous) return previous.estimatedBytes <= budget ? previous : undefined;
  const extending =
    previous !== undefined &&
    previous.bounds.head?.id === range.bounds.head?.id &&
    previous.bounds.tail < range.bounds.tail;
  let remaining = extending ? budget - previous.estimatedBytes : charge(range.bounds.head, budget);
  if (remaining < 0) return undefined;
  for (let i = extending ? previous.entries.length : 0; i < range.entries.length; i++) {
    remaining = charge(range.entries[i], remaining - 128);
    if (remaining < 0) return undefined;
  }
  return { ...range, estimatedBytes: budget - remaining };
}

/** A baseline's system message, `null` when the range cannot have one, or `undefined` while a later entry may be one. */
type Baseline = Message | null | undefined;

/**
 * `readContext()` that reuses `previous`, an earlier range of the same conversation: with the same head marker, only
 * entries after its tail are scanned. Returns the full view and, if admitted, a range for the next read. A range outlives the
 * read, so its entries are frozen like `MemoryStorage` records, and the returned view has its own arrays. A caller that
 * keeps the range for `advanceRange()` checks `current` again, synchronously where it installs it: a commit can be
 * published between this function's return and the caller's continuation.
 */
export async function readContextFrom(
  session: SessionImpl,
  storage: Storage,
  conversationId: ConversationId,
  context: Context,
  at: EntryId | undefined,
  previous: ContextRange | undefined,
  prepare = false,
): Promise<{ readonly view: ContextView; readonly range: ContextRange | undefined; readonly handoff?: ContextRange }> {
  const visible = at !== undefined && previous !== undefined && rangeEntry(previous, at) !== undefined;
  const bounds = await session.readOnLine((line) =>
    captureContextBounds(session, line, conversationId, context, at, visible),
  );
  // A handoff hit skips the page scan and its abort checks.
  context.abortSignal?.throwIfAborted();
  if (bounds === undefined) return { view: emptyView(), range: undefined };
  freezeJson(bounds.head);
  const current = at === undefined;
  let range: DerivedRange;
  if (previous === undefined || previous.bounds.head?.id !== bounds.head?.id) {
    const scanned = await scanRange(storage, conversationId, rangeQuery(bounds), context, true);
    range = deriveRange(bounds, scanned.entries, current, scanned.stripped);
  } else if (bounds.tail === previous.bounds.tail) {
    range = previous;
  } else if (bounds.tail < previous.bounds.tail) {
    range = deriveRange(
      bounds,
      previous.entries.filter((entry) => entry.id <= bounds.tail),
      false,
      previous.strippedIds,
    );
  } else {
    const minEntryId = idFromNumber<EntryId>(previous.bounds.tail + 1);
    const added = await scanRange(storage, conversationId, { minEntryId, maxEntryId: bounds.tail }, context, true);
    range = extendRange(previous, bounds, added.entries, current, added.stripped);
  }
  // Entries committed while the scan ran off the line are not in the range: it is current only if none was.
  if (range.current && session.knownLatestEntryId(conversationId) !== range.bounds.tail) {
    range = { ...range, current: false };
  }
  const { view } = range;
  const admitted = admit(range, previous, prepare ? HANDOFF_BYTES : RANGE_BYTES);
  // Fresh uncached arrays can be transferred directly; a reused handoff belongs to the caller.
  if (!admitted && view !== previous?.view) return { view, range: undefined };
  return {
    view: {
      ...view,
      entries: [...view.entries],
      contributions: [...view.contributions],
      messages: [...view.messages],
    },
    ...(admitted && admitted.estimatedBytes > RANGE_BYTES
      ? { range: undefined, handoff: admitted }
      : { range: admitted }),
  };
}

/** Committed context of one conversation: bounds captured on the Session line, entries derived off it. */
export async function readContext(
  session: SessionImpl,
  storage: Storage,
  conversationId: ConversationId,
  context: Context,
  at?: EntryId,
): Promise<ContextView> {
  const bounds = await session.readOnLine((line) => captureContextBounds(session, line, conversationId, context, at));
  return deriveContext(storage, conversationId, bounds, context);
}

/**
 * Derive the active transcript and model context of one conversation within captured bounds.
 *
 * H = newest visible head marker; the range runs from `H.head` (or transcript start) through the tail. Per target,
 * the newest edit in the range wins. Context entries are H followed by the range's non-head entries.
 */
export async function deriveContext(
  storage: Storage,
  conversationId: ConversationId,
  bounds: ContextBounds | undefined,
  context: Context,
): Promise<ContextView> {
  if (bounds === undefined) return emptyView();
  const scanned = await scanRange(storage, conversationId, rangeQuery(bounds), context);
  return deriveRange(bounds, scanned.entries, false, scanned.stripped).view;
}

function emptyView(): ContextView {
  return { head: undefined, entries: [], contributions: [], messages: [] };
}

/**
 * Entry `id` of `range`, by binary search: a range holds its entries in ID order, every one visible from its
 * conversation. A stripped entry is `undefined`, so the caller reads its full record from Storage.
 */
export function rangeEntry(range: ContextRange, id: EntryId): EntryRecord | undefined {
  if (range.strippedIds.has(id)) return undefined;
  const entries = range.entries;
  let low = 0;
  let high = entries.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const entry = entries[middle]!;
    if (entry.id === id) return entry;
    if (entry.id < id) low = middle + 1;
    else high = middle - 1;
  }
  return undefined;
}

/**
 * `range` with the entries one commit appended to its conversation, in ID order, without reading Storage: the
 * conversation's own new entries are its newest, and a new head marker's head never lies before the range's start.
 * A range that is not `current` stays as it is; the next read extends it from Storage. `undefined` drops the range.
 */
export function advanceRange(range: ContextRange, appended: readonly EntryRecord[]): ContextRange | undefined {
  if (!range.current || appended.length === 0) return range;
  const stripped = new Set<EntryId>();
  const added = freezeJson(appended.map((entry) => stripContextData(entry, stripped)));
  let head = range.bounds.head;
  for (const entry of added) if (entry.head !== undefined) head = entry as typeof head;
  const bounds = { head, tail: added.at(-1)!.id };
  if (head?.id === range.bounds.head?.id) return admit(extendRange(range, bounds, added, true, stripped), range);
  const start = head!.head;
  // Heads only move forward: compaction keeps a later entry, a reset starts at itself, an older head is stale.
  if (range.bounds.head !== undefined && start < range.bounds.head.head) return undefined;
  const entries = [...range.entries, ...added].filter((entry) => entry.id >= start);
  const retained = new Set([...range.strippedIds, ...stripped].filter((id) => id >= start));
  return admit(deriveRange(bounds, entries, true, retained));
}

/** `entry` as model context reads it: without `data` when it has no model messages, recording its ID in `stripped`. */
function stripContextData(entry: EntryRecord, stripped: Set<EntryId>): EntryRecord {
  if (entry.model !== undefined || entry.data === undefined) return canonicalEntry(entry);
  const { data: _data, ...record } = entry;
  stripped.add(entry.id);
  return record;
}

/** Derive the context view from the entries scanned within `bounds`. */
function deriveRange(
  bounds: ContextBounds,
  entries: readonly EntryRecord[],
  current: boolean,
  strippedIds: ReadonlySet<EntryId>,
): DerivedRange {
  const edits = new Map<EntryId, ContextEdit>();
  // Edits of every entry in the range count, including older head markers that `selectActive()` drops.
  for (const entry of entries) for (const edit of entry.edits ?? []) edits.set(edit.target, edit);
  const active = selectActive(bounds.head, entries);
  const contributions = active.map((entry) => contribute(entry, edits.get(entry.id)));
  const { settled, open } = settle([], contributions.flat());
  const baseline = findBaseline(bounds.head, active);
  const messages = leadWithSystem([...settled, ...orderToolResults(open)], baseline);
  const view = { head: bounds.head, entries: active, contributions, messages };
  return { bounds, entries, view, edited: new Set(edits.keys()), strippedIds, settled, open, baseline, current };
}

/**
 * `previous` extended by the entries `added` after its tail under the same head marker: only their contributions and
 * the open messages are derived. An added edit can change an earlier entry, so it derives the whole range again.
 */
function extendRange(
  previous: ContextRange,
  bounds: ContextBounds,
  added: readonly EntryRecord[],
  current: boolean,
  addedStripped: ReadonlySet<EntryId>,
): DerivedRange {
  const entries = [...previous.entries, ...added];
  const strippedIds =
    addedStripped.size === 0 ? previous.strippedIds : new Set([...previous.strippedIds, ...addedStripped]);
  if (added.some((entry) => entry.edits !== undefined || entry.head !== undefined || previous.edited.has(entry.id))) {
    return deriveRange(bounds, entries, current, strippedIds);
  }
  const contributions = added.map((entry) => contribute(entry, undefined));
  const { settled, open } = settle(previous.settled, [...previous.open, ...contributions.flat()]);
  const baseline = previous.baseline !== undefined ? previous.baseline : findBaseline(bounds.head, added);
  const view = {
    head: bounds.head,
    entries: [...previous.view.entries, ...added],
    contributions: [...previous.view.contributions, ...contributions],
    messages: leadWithSystem([...settled, ...orderToolResults(open)], baseline),
  };
  return { bounds, entries, view, edited: previous.edited, strippedIds, settled, open, baseline, current };
}

/**
 * The baseline among `entries`, oldest first: the system message of the first `pi.system` entry after the head
 * marker, or of the transcript without one, when generation wrote it with every section and tool in effect. After a
 * head marker it always does, and omits the retained `pi.system` entries. Without one it does when it saw no system
 * message before, which holds unless an earlier entry carries one, even if an edit omits it later. An edit that targets
 * the baseline contributes other messages, or none, so none leads; a later entry does not take its place.
 */
function findBaseline(head: ContextBounds['head'], entries: readonly EntryRecord[]): Baseline {
  for (const entry of entries) {
    if (head !== undefined && entry.id <= head.id) continue;
    if (SystemEntry.is(entry)) return entry.model?.find((message) => message.role === 'system') ?? null;
    if (head === undefined && carriesSystemMessage(entry)) return null;
  }
  return undefined;
}

const isSystem = (message: Message) => message.role === 'system';

/** Whether an entry's own messages, or the replacement messages of its edits, include a system message. */
function carriesSystemMessage(entry: EntryRecord): boolean {
  return (
    (entry.model?.some(isSystem) ?? false) ||
    (entry.edits?.some((edit) => edit.action === 'replace' && edit.messages.some(isSystem)) ?? false)
  );
}

/**
 * Move the first system message to the front when only user messages precede it, or when it is the baseline's. A run's
 * input is committed before generation renders the system prompt, so a transcript starts with the input followed by
 * the baseline, and the range after a compaction with the kept history, assistant messages included. Providers treat
 * only a leading system message as the initial prompt and tool set; without it, a later tool change rewrites the
 * request's tool list and invalidates the whole prompt cache. Only the first system message moves, so replaying
 * system messages in order gives the same sections and tools. Any other system message, before an assistant message,
 * stays where it was committed: moving it would change what it means to the model.
 */
function leadWithSystem(messages: Message[], baseline: Baseline): Message[] {
  const index = messages.findIndex((message) => message.role === 'system');
  if (index <= 0) return messages;
  const system = messages[index]!;
  if (system !== baseline && messages.slice(0, index).some((message) => message.role !== 'user')) {
    return messages;
  }
  return [system, ...messages.slice(0, index), ...messages.slice(index + 1)];
}

/** One active entry's model messages after its edit and excluded stop reasons, before tool result ordering. */
function contribute(entry: EntryRecord, edit: ContextEdit | undefined): readonly Message[] {
  if (edit?.action === 'omit') return Object.freeze([]);
  const contributed = edit?.action === 'replace' ? edit.messages : (entry.model ?? []);
  return Object.freeze(
    contributed.filter((message) => message.role !== 'assistant' || !EXCLUDED_STOP_REASONS.has(message.stopReason)),
  );
}

/** Objects `freezeJson()` froze with everything in them. `Object.isFrozen()` holds for shallow freezes too. */
const deeplyFrozen = new WeakSet<object>();

/** Freeze a JSON value and everything in it. */
function freezeJson<T>(value: T): T {
  if (value === null || typeof value !== 'object' || deeplyFrozen.has(value)) return value;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
  deeplyFrozen.add(value);
  return value;
}

/**
 * Move the ordered messages before the last assistant message of `open` to `settled`. `orderToolResults()` of a
 * sequence equals the concatenation over its parts when each later part starts with an assistant message.
 */
function settle(
  settled: readonly Message[],
  open: readonly Message[],
): { readonly settled: readonly Message[]; readonly open: readonly Message[] } {
  const last = open.findLastIndex((message) => message.role === 'assistant');
  if (last <= 0) return { settled, open };
  return { settled: [...settled, ...orderToolResults(open.slice(0, last))], open: open.slice(last) };
}

/** The visible range of `bounds`: from the head marker's head, or transcript start, through the tail. */
function rangeQuery(bounds: ContextBounds): Omit<EntryQuery, 'conversationId'> {
  const head = bounds.head;
  return head === undefined ? { maxEntryId: bounds.tail } : { minEntryId: head.head, maxEntryId: bounds.tail };
}

/** Visible entries within `range`, oldest first, under the context projection, and the IDs it stripped. */
async function scanRange(
  storage: Storage,
  conversationId: ConversationId,
  range: Omit<EntryQuery, 'conversationId'>,
  context: Context,
  immutable = false,
): Promise<{ readonly entries: EntryRecord[]; readonly stripped: ReadonlySet<EntryId> }> {
  const entries: EntryRecord[] = [];
  const stripped = new Set<EntryId>();
  for await (const page of contextPages(storage, conversationId, range, context)) {
    // Drop duplicate display bodies before fetching the next page.
    for (const entry of page.items) entries.push(immutable ? freezeJson(canonicalEntry(entry)) : entry);
    for (const id of page.strippedEntryIds ?? []) stripped.add(id);
  }
  return { entries: entries.reverse(), stripped };
}

async function* contextPages(
  storage: Storage,
  conversationId: ConversationId,
  range: Omit<EntryQuery, 'conversationId'>,
  context: Context,
) {
  let cursor: Cursor | undefined;
  do {
    context.abortSignal?.throwIfAborted();
    const page = await storage.scanEntries(
      { conversationId, ...range, projection: 'context' },
      SCAN_PAGE_SIZE,
      cursor,
      context,
    );
    context.abortSignal?.throwIfAborted();
    yield page;
    cursor = page.next;
  } while (cursor !== undefined);
}

// Newest first: the newest declaration wins, but the oldest write since deletion fixes
// insertion order. Moving each repeated key to the end gives reverse insertion order.
function replaySystemBackwards(
  messages: readonly Message[],
  sections: Set<string>,
  tools: Map<string, Tool>,
  deletedSections: Set<string>,
  removedTools: Set<string>,
): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'system') continue;
    for (const [key, value] of Object.entries(message.sections ?? {}).reverse()) {
      if (value === null) deletedSections.add(key);
      else if (!deletedSections.has(key)) {
        sections.delete(key);
        sections.add(key);
      }
    }
    // Forward replay removes before adding, including a changed declaration in one patch.
    for (const tool of message.toolsAdded?.toReversed() ?? []) {
      if (removedTools.has(tool.name)) continue;
      const latest = tools.get(tool.name) ?? tool;
      tools.delete(tool.name);
      tools.set(tool.name, latest);
    }
    for (const tool of message.toolsRemoved ?? []) removedTools.add(tool.name);
  }
}

/** System messages keep their relative order through tool-result ordering and baseline placement. */
export async function readTranscriptOrder(
  session: SessionImpl,
  storage: Storage,
  conversationId: ConversationId,
  context: Context,
) {
  const bounds = await session.readOnLine((line) => captureContextBounds(session, line, conversationId, context));
  if (!bounds) return { shownOrder: [], offered: [] };
  const sections = new Set<string>();
  const tools = new Map<string, Tool>();
  const deleted = new Set<string>();
  const removed = new Set<string>();
  const edits = new Map<EntryId, readonly Message[]>();
  const replay = (entry: EntryRecord) => {
    replaySystemBackwards(edits.get(entry.id) ?? entry.model ?? [], sections, tools, deleted, removed);
    edits.delete(entry.id);
  };
  for await (const page of contextPages(
    storage,
    conversationId,
    { ...rangeQuery(bounds), systemOrderOnly: true },
    context,
  )) {
    for (const entry of page.items) {
      // Edits target earlier entries. Even superseded head markers contribute edits.
      for (const edit of entry.edits?.toReversed() ?? []) {
        if (!edits.has(edit.target)) edits.set(edit.target, edit.messages?.filter(isSystem) ?? []);
      }
      if (entry.head === undefined) replay(entry);
    }
  }
  if (bounds.head) replay(bounds.head);
  return { shownOrder: [...sections].reverse(), offered: [...tools.values()].reverse() };
}

/** The head marker followed by the range's non-head entries, or the whole range without a marker. */
function selectActive(head: ContextBounds['head'], range: readonly EntryRecord[]): readonly EntryRecord[] {
  return head === undefined ? range : [head, ...range.filter((entry) => entry.head === undefined)];
}

/**
 * Place each assistant's tool results directly after it in call order. Results are taken from the messages before
 * the next assistant; a missing result is synthesized and unmatched results are dropped.
 */
export function orderToolResults(messages: readonly Message[]): Message[] {
  const ordered: Message[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === 'toolResult') continue;
    ordered.push(message);
    if (message.role !== 'assistant') continue;
    const calls = message.content.filter((content): content is ToolCall => content.type === 'toolCall');
    if (calls.length === 0) continue;
    const results = new Map<string, number>();
    for (let next = index + 1; next < messages.length && messages[next]!.role !== 'assistant'; next++) {
      const candidate = messages[next]!;
      if (candidate.role === 'toolResult' && !results.has(candidate.toolCallId)) {
        results.set(candidate.toolCallId, next);
      }
    }
    for (const call of calls) {
      const resultIndex = results.get(call.id);
      ordered.push(resultIndex === undefined ? missingResult(call, message.timestamp) : messages[resultIndex]!);
    }
  }
  return ordered;
}

function missingResult(call: ToolCall, timestamp: number): ToolResultMessage {
  return freezeJson({
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: 'text', text: MISSING_RESULT_TEXT }],
    isError: true,
    details: { reason: 'missing_result' },
    timestamp,
  });
}

// Storage decodes the display and model projections independently. Share only identical
// bodies in the immutable range, never a transformed custom or attributed input.
function canonicalEntry(entry: EntryRecord): EntryRecord {
  const { data, model } = entry;
  if (!model?.length || !data || typeof data !== 'object' || Array.isArray(data) || data.type !== 'message')
    return entry;
  const message = model[0] as unknown as JsonValue;
  if (data.message === message || !jsonEqual(data.message, message)) return entry;
  return { ...entry, data: { ...data, message } };
}

/** Structural equality of two JSON values; object key order is ignored. */
export function jsonEqual(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => jsonEqual(value, right[index]));
  }
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}
