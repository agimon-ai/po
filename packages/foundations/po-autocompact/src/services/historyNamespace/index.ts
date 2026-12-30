import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import {
  HISTORY_BOUNDS as bounds,
  type HistorySource,
  listSubagentResults,
  readSessionHistoryAround,
  readSessionHistoryEntry,
  searchSessionHistory,
  summarizeHistoryTags,
} from '@agimon-ai/po-session/historyQuery';

import type { HistoryNamespaceOptions } from './type';

// A small argument normalizer for the five history members: trailing undefined trim, field aliases,
// unknown-key strip and deduplicated, bounded run.note warnings that never echo argument values.
interface ArgumentWarningInput {
  readonly member: string;
  readonly detail: string;
  readonly signature: string;
}
interface ArgumentWarningReporter {
  warn(input: ArgumentWarningInput): void;
}
interface FieldAliasRule {
  readonly alias: string;
  readonly canonical: string;
  normalizeValue?(value: unknown): { ok: true; value: unknown } | { ok: false; reason: string };
  readonly valuesEqual?: (a: unknown, b: unknown) => boolean;
}

const WARNING_SAFETY_CHARS = 360;
const MAX_WARNINGS_PER_RUN = 64;
const oneLine = (text: string): string => text.replace(/\s+/gu, ' ').trim();
const bounded = (text: string): string =>
  text.length <= WARNING_SAFETY_CHARS ? text : `${text.slice(0, WARNING_SAFETY_CHARS - 3)}...`;

function createArgumentWarningReporter(note?: (message: string) => void): ArgumentWarningReporter {
  const seen = new Set<string>();
  return {
    warn({ member, detail, signature }) {
      const strip = (text: string) => oneLine(text).replace(/\.+$/u, '');
      const message = bounded(oneLine(`Warning: ${oneLine(member)} ${strip(detail)}. Use ${strip(signature)}.`));
      if (!note || message.length === 0 || seen.has(message) || seen.size >= MAX_WARNINGS_PER_RUN) return;
      seen.add(message);
      note(message);
    },
  };
}

function trimTrailingUndefinedArgs(args: readonly unknown[], maxArity: number) {
  let end = args.length;
  while (end > maxArity && args[end - 1] === undefined) end -= 1;
  return { args: end === args.length ? args : args.slice(0, end), trimmed: args.length - end };
}

function applyFieldAliases(
  record: Readonly<Record<string, unknown>>,
  rules: readonly FieldAliasRule[],
  member: string,
  signature: string,
): { ok: true; record: Record<string, unknown>; warnings: ArgumentWarningInput[] } | { ok: false; reason: string } {
  const next: Record<string, unknown> = { ...record };
  const warnings: ArgumentWarningInput[] = [];
  for (const rule of rules) {
    if (!Object.hasOwn(next, rule.alias)) continue;
    const raw = next[rule.alias];
    delete next[rule.alias];
    if (raw === undefined) continue;
    const normalized = rule.normalizeValue ? rule.normalizeValue(raw) : { ok: true as const, value: raw };
    if (!normalized.ok) return normalized;
    if (Object.hasOwn(next, rule.canonical) && next[rule.canonical] !== undefined) {
      if (!(rule.valuesEqual ?? Object.is)(next[rule.canonical], normalized.value))
        return { ok: false, reason: `${member}: conflicting "${rule.canonical}" and "${rule.alias}" arguments.` };
      const detail = `received both "${rule.canonical}" and "${rule.alias}" with the same value (kept "${rule.canonical}")`;
      warnings.push({ member, detail, signature });
      continue;
    }
    next[rule.canonical] = normalized.value;
    warnings.push({
      member,
      detail: `uses "${rule.canonical}", not "${rule.alias}" (applied ${rule.canonical})`,
      signature,
    });
  }
  return { ok: true, record: next, warnings };
}

function stripUnknownReadKeys(record: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>) {
  const entries = Object.entries(record);
  return {
    ok: true as const,
    record: Object.fromEntries(entries.filter(([key]) => allowed.has(key))),
    ignoredKeys: entries.filter(([key]) => !allowed.has(key)).map(([key]) => key),
  };
}

const pageBounds = `limit ${bounds.limit.join(' to ')}, offset ${bounds.offset.join(' to ')} (use cursor instead to continue)`;
const previewBounds = `previewLines ${bounds.previewLines.join(' to ')}, maxLineChars ${bounds.previewLineChars.join(' to ')}, previewChars ${bounds.previewChars.join(' to ')}`;

const declarations = `declare const history: {
  /** Tag, source and agent counts from the metadata index (no entry reads), split by the newest compaction. Integer limit ${bounds.tagLimit.join(' to ')}. */
  tags(options?: { prefix?: string; scope?: HistoryScope; limit?: number }): Promise<HistoryTagSummary>;
  /** Subagent results (subagent:result), newest first. mode: launch mode such as 'plan'. Always indexed. Integers: ${pageBounds}, ${previewBounds}. */
  subagents(options?: HistoryPage & HistoryPreview & { mode?: string; agent?: string; status?: string; tags?: string[]; query?: string; scope?: HistoryScope }): Promise<HistorySearchResult>;
  /** Search history. Metadata filters use the index; otherwise maxRawScan defaults to 200. Integers: ${pageBounds}, maxRawScan ${bounds.maxRawScan.join(' to ')}, ${previewBounds}. */
  search(options?: HistoryPage & HistoryPreview & HistoryFilter): Promise<HistorySearchResult>;
  /** Read an entry by positive safe integer (42) or string ("42", or "42:1" for one message) with a line window. Integers: lineOffset ${bounds.lineOffset.join(' to ')}, lineLimit ${bounds.lineLimit.join(' to ')}, maxLineChars ${bounds.maxLineChars.join(' to ')}, maxChars ${bounds.maxChars.join(' to ')}. If body.nextLineOffset is present, repeat history.read with the same entryId and lineOffset: body.nextLineOffset. */
  read(options: { entryId: string | number; lineOffset?: number; lineLimit?: number; maxLineChars?: number; maxChars?: number }): Promise<HistoryReadResult>;
  /** Preview neighboring records. Integers: before ${bounds.before.join(' to ')}, after ${bounds.after.join(' to ')}, ${previewBounds}. */
  around(options: { entryId: string | number; before?: number; after?: number } & HistoryPreview): Promise<HistoryAroundResult>;
};
type HistoryScope = 'all' | 'compacted' | 'active';
type Scalar = string | number | boolean;
interface HistoryPage {
  limit?: number;
  offset?: number;
  cursor?: string;
  order?: 'newest' | 'oldest';
  afterEntryId?: string | number;
  beforeEntryId?: string | number;
}
interface HistoryPreview {
  /** Maximum lines per item preview. */
  previewLines?: number;
  /** Maximum characters per preview line. */
  maxLineChars?: number;
  /** Total character cap per item preview. */
  previewChars?: number;
}
interface HistoryFilter {
  /** Entry must have all listed tags. */
  tags?: string[];
  /** Entry must have at least one listed tag. */
  tagsAny?: string[];
  source?: string;
  attrs?: Record<string, Scalar>;
  kinds?: string[];
  hasMetadata?: boolean;
  /** Case-insensitive substring query. */
  query?: string;
  /** Message roles to match, e.g. ['user', 'assistant']. */
  roles?: string[];
  customTypes?: string[];
  entryTypes?: string[];
  scope?: HistoryScope;
  maxRawScan?: number;
}
interface EntryMetadata { tags?: string[]; source?: string; attrs?: Record<string, Scalar> }
interface LineSlice { text: string; lineOffset: number; returnedLines: number; totalLines: number; totalChars: number; truncated: boolean; truncatedLines: number; nextLineOffset?: number }
interface HistoryItem { entryId: string; seq: number; kind: string; type: string; role?: string; customType?: string; timestamp?: number; metadata?: EntryMetadata; preview: LineSlice; matchedLines?: { line: number; text: string }[] }
interface HistorySearchResult { items: HistoryItem[]; nextCursor?: string; indexed: boolean; totalScanned: number; complete: boolean; responseTruncated: boolean; indexTruncated?: boolean }
interface HistoryTagSummary { tags: { tag: string; count: number; compacted: number; active: number }[]; sources: { source: string; count: number }[]; agents: { agent: string; count: number }[]; totalTaggedEntries: number; boundaryEntryId?: string; complete: boolean }
interface HistoryReadResult { found: boolean; entryId: string; seq?: number; kind?: string; type?: string; role?: string; customType?: string; timestamp?: number; metadata?: EntryMetadata; body?: LineSlice }
interface HistoryAroundResult { center?: HistoryItem; before: HistoryItem[]; after: HistoryItem[] }`;

const PAGE = ['limit', 'offset', 'cursor', 'order', 'afterEntryId', 'beforeEntryId'];
const PREVIEW = ['previewLines', 'maxLineChars', 'previewChars'];
const FILTER = [
  'tags',
  'tagsAny',
  'source',
  'attrs',
  'kinds',
  'hasMetadata',
  'query',
  'roles',
  'customTypes',
  'entryTypes',
  'scope',
  'maxRawScan',
];
const MEMBERS = {
  tags: ['prefix', 'scope', 'limit'],
  subagents: [...PAGE, ...PREVIEW, 'mode', 'agent', 'status', 'tags', 'query', 'scope'],
  search: [...PAGE, ...PREVIEW, ...FILTER],
  read: ['entryId', 'lineOffset', 'lineLimit', 'maxLineChars', 'maxChars'],
  around: ['entryId', 'before', 'after', ...PREVIEW],
} as const;
type HistoryMember = keyof typeof MEMBERS;
const MEMBER_KEY_SETS: Readonly<Record<HistoryMember, ReadonlySet<string>>> = {
  tags: new Set(MEMBERS.tags),
  subagents: new Set(MEMBERS.subagents),
  search: new Set(MEMBERS.search),
  read: new Set(MEMBERS.read),
  around: new Set(MEMBERS.around),
};
const MEMBER_SIGNATURES: Readonly<Record<HistoryMember, string>> = {
  tags: 'history.tags({ prefix?, scope?, limit? })',
  subagents: 'history.subagents({ mode?, agent?, status?, tags?, query?, scope?, limit?, offset?, cursor?, order? })',
  search: 'history.search({ tags?, tagsAny?, source?, query?, roles?, scope?, limit?, offset?, cursor?, order? })',
  read: 'history.read({ entryId, lineOffset?, lineLimit?, maxLineChars?, maxChars? })',
  around: 'history.around({ entryId, before?, after?, previewLines?, maxLineChars?, previewChars? })',
};
const ENTRY_IDS = new Set(['entryId', 'afterEntryId', 'beforeEntryId']);
const STRINGS = new Set(['prefix', 'cursor', 'source', 'query', 'mode', 'agent', 'status']);
const LISTS = new Set(['tags', 'tagsAny', 'kinds', 'roles', 'customTypes', 'entryTypes']);
const NUMBERS = new Set([
  'limit',
  'offset',
  'previewLines',
  'maxLineChars',
  'previewChars',
  'maxRawScan',
  'lineOffset',
  'lineLimit',
  'maxChars',
  'before',
  'after',
]);

function stringArraysEqual(a: unknown, b: unknown): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, idx) => item === b[idx]);
}

const TAG_ALIAS_RULE: FieldAliasRule = {
  alias: 'tag',
  canonical: 'tags',
  normalizeValue(value) {
    if (typeof value === 'string') {
      if (value.length === 0 || value.length > 512) {
        return { ok: false, reason: 'tag must be a non-empty string or an array of strings.' };
      }
      return { ok: true, value: [value] };
    }
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return { ok: true, value };
    }
    return { ok: false, reason: 'tag must be a non-empty string or an array of strings.' };
  },
  valuesEqual: stringArraysEqual,
};

const READ_LINE_LIMIT_ALIAS_RULES: readonly FieldAliasRule[] = [
  {
    alias: 'limit',
    canonical: 'lineLimit',
    normalizeValue(value) {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return { ok: false, reason: 'lineLimit must be an integer.' };
      }
      return { ok: true, value };
    },
  },
  {
    alias: 'maxLines',
    canonical: 'lineLimit',
    normalizeValue(value) {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return { ok: false, reason: 'lineLimit must be an integer.' };
      }
      return { ok: true, value };
    },
  },
];

const MEMBER_ALIAS_RULES: Partial<Readonly<Record<HistoryMember, readonly FieldAliasRule[]>>> = {
  search: [TAG_ALIAS_RULE],
  subagents: [TAG_ALIAS_RULE],
  read: READ_LINE_LIMIT_ALIAS_RULES,
};

const ORDER_SYNONYMS: Readonly<Record<string, 'oldest' | 'newest'>> = {
  oldest: 'oldest',
  newest: 'newest',
  asc: 'oldest',
  ascending: 'oldest',
  desc: 'newest',
  descending: 'newest',
};

function invalidArgs(message: string): TypeError {
  return Object.assign(new TypeError(message), { code: 'member/invalid_args', ran: false });
}

function normalizeAndValidate(
  member: HistoryMember,
  rawArgs: readonly unknown[],
  required: boolean,
  reporter: ArgumentWarningReporter,
): Record<string, unknown> {
  const qualified = 'history.' + member;
  const signature = MEMBER_SIGNATURES[member];
  const pendingWarnings: ArgumentWarningInput[] = [];

  const { args, trimmed } = trimTrailingUndefinedArgs(rawArgs, 1);
  if (args.length > 1) {
    throw invalidArgs(qualified + ' takes at most 1 options object.');
  }
  if (trimmed > 0) {
    pendingWarnings.push({
      member: qualified,
      detail: 'ignored ' + trimmed + ' trailing undefined argument' + (trimmed === 1 ? '' : 's'),
      signature,
    });
  }

  const options = args[0];
  if (options === undefined && !required) {
    for (const warning of pendingWarnings) reporter.warn(warning);
    return {};
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw invalidArgs(qualified + ' takes an options object. Check discover for accepted fields.');
  }

  let working: Record<string, unknown> = { ...(options as Record<string, unknown>) };

  const aliasRules = MEMBER_ALIAS_RULES[member];
  if (aliasRules) {
    const aliased = applyFieldAliases(working, aliasRules, qualified, signature);
    if (!aliased.ok) throw invalidArgs(aliased.reason);
    working = aliased.record;
    pendingWarnings.push(...aliased.warnings);
  }

  if (MEMBER_KEY_SETS[member].has('order') && typeof working.order === 'string') {
    const rawOrder = working.order;
    if (rawOrder !== 'newest' && rawOrder !== 'oldest') {
      const lowered = rawOrder.trim().toLowerCase();
      const mapped = Object.hasOwn(ORDER_SYNONYMS, lowered) ? ORDER_SYNONYMS[lowered] : undefined;
      if (mapped) {
        working.order = mapped;
        pendingWarnings.push({
          member: qualified,
          detail: 'uses order "newest" | "oldest", not "' + lowered + '" (applied order: "' + mapped + '")',
          signature,
        });
      } else {
        working.order = 'newest';
        pendingWarnings.push({
          member: qualified,
          detail: 'received unrecognized order value (fell back to default order: "newest")',
          signature,
        });
      }
    }
  }

  const stripped = stripUnknownReadKeys(working, MEMBER_KEY_SETS[member]);
  if (stripped.ignoredKeys.length > 0) {
    const listed = stripped.ignoredKeys.slice(0, 5).join(', ');
    const more = stripped.ignoredKeys.length > 5 ? ' (+' + (stripped.ignoredKeys.length - 5) + ' more)' : '';
    pendingWarnings.push({
      member: qualified,
      detail:
        'ignored unrecognized field' + (stripped.ignoredKeys.length === 1 ? '' : 's') + ' (' + listed + more + ')',
      signature,
    });
  }

  const checked = validate(member, stripped.record, required);
  if (member === 'around') {
    for (const key of ['before', 'after'] as const) {
      const requested = checked[key];
      if (typeof requested !== 'number') continue;
      const [min, max] = bounds[key];
      const applied = Math.max(min, Math.min(max, requested));
      if (applied === requested) continue;
      checked[key] = applied;
      pendingWarnings.push({
        member: qualified,
        detail: `accepts ${key} from ${min} to ${max} (requested ${requested}, applied ${key}: ${applied})`,
        signature,
      });
    }
  }
  for (const warning of pendingWarnings) reporter.warn(warning);
  return checked;
}

/** Closed-key, typed validation before any storage read. */
function validate(member: HistoryMember, options: unknown, required: boolean): Record<string, unknown> {
  if (options === undefined && !required) return {};
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw invalidArgs('history.' + member + ' takes an options object. Check discover for accepted fields.');
  const allowed: readonly string[] = MEMBERS[member];
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (!allowed.includes(key))
      throw invalidArgs(
        'history.' + member + ' does not accept "' + key + '". Accepted fields: ' + allowed.join(', ') + '.',
      );
    if (value === undefined) continue;
    if (ENTRY_IDS.has(key)) {
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 1)
          throw invalidArgs(key + ' must be a non-empty string or positive integer.');
        normalized[key] = String(value);
        continue;
      }
      if (typeof value !== 'string' || value.length === 0 || value.length > 512)
        throw invalidArgs(key + ' must be a non-empty string or positive integer.');
      normalized[key] = value;
      continue;
    }
    if (STRINGS.has(key) && (typeof value !== 'string' || value.length === 0 || value.length > 512))
      throw invalidArgs(key + ' must be a non-empty string.');
    if (NUMBERS.has(key) && (typeof value !== 'number' || !Number.isInteger(value)))
      throw invalidArgs(key + ' must be an integer.');
    if (LISTS.has(key) && (!Array.isArray(value) || value.some((item) => typeof item !== 'string')))
      throw invalidArgs(key + ' must be an array of strings.');
    if (key === 'hasMetadata' && typeof value !== 'boolean') throw invalidArgs('hasMetadata must be a boolean.');
    if (key === 'attrs' && (typeof value !== 'object' || value === null || Array.isArray(value)))
      throw invalidArgs('attrs must be an object of strings, numbers or booleans.');
    if (key === 'order' && value !== 'newest' && value !== 'oldest')
      throw invalidArgs('order is "newest" or "oldest".');
    if (key === 'scope' && value !== 'all' && value !== 'compacted' && value !== 'active')
      throw invalidArgs('scope is "all", "compacted" or "active".');
    normalized[key] = value;
  }
  if (required && typeof normalized.entryId !== 'string')
    throw invalidArgs('history.' + member + ' needs an entryId from this session.');
  return normalized;
}

/**
 * Read-only, portable \`history\` namespace: indexed tag and subagent queries, capped text search, and line-sliced
 * entry reads over the session's active conversation. Shared by the main agent and unrestricted subagents.
 */
export function createHistoryNamespace(options: HistoryNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'history',
    summary:
      'Search and read tagged session history (subagent results, plan outputs, earlier turns) with indexed filtering and line slicing.',
    promptGuideline:
      'After compaction or before repeating exploration, inspect earlier subagent and plan results with history.subagents() or history.search() and read slices with history.read().',
    guide: 'codemode-how-to-history',
    portable: true,
    access: {
      caller: 'any',
      childScope: 'session-only',
      effect: 'read',
      members: {
        tags: { effect: 'read', forkReadonly: true },
        subagents: { effect: 'read', forkReadonly: true },
        search: { effect: 'read', forkReadonly: true },
        read: { effect: 'read', forkReadonly: true },
        around: { effect: 'read', forkReadonly: true },
      },
    },
    declarations,
    bind(run) {
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = () => {
        run.signal.throwIfAborted();
        run.operationSignal?.throwIfAborted();
        if (!options.sessionId || run.sessionId !== options.sessionId) throw new Error('Wrong history session');
        if (disposed || !options.available()) throw new Error('History is no longer available');
      };
      const source = (): HistorySource => {
        const session = options.session();
        const { readMetadataIndex, readEntriesById, findLatestCompactionBoundary, scanHistory } = session;
        if (!readMetadataIndex || !readEntriesById || !findLatestCompactionBoundary || !scanHistory)
          throw new Error('This session host does not offer indexed history yet.');
        return {
          ...(session.conversationId === undefined ? {} : { conversationId: session.conversationId }),
          signal: run.signal,
          readMetadataIndex: readMetadataIndex.bind(session),
          readEntriesById: readEntriesById.bind(session),
          findLatestCompactionBoundary: findLatestCompactionBoundary.bind(session),
          scanHistory: scanHistory.bind(session),
        };
      };
      const call = async <T>(work: (history: HistorySource) => Promise<T>): Promise<T> => {
        check();
        const result = await work(source());
        check();
        return structuredClone(result);
      };
      const reporter = createArgumentWarningReporter((message) => run.note?.(message));
      return Object.assign(Object.create(null), {
        tags: async (...rawArgs: unknown[]) => {
          check();
          const checked = normalizeAndValidate('tags', rawArgs, false, reporter);
          return call((history) => summarizeHistoryTags(history, checked));
        },
        subagents: async (...rawArgs: unknown[]) => {
          check();
          const checked = normalizeAndValidate('subagents', rawArgs, false, reporter);
          return call((history) => listSubagentResults(history, checked));
        },
        search: async (...rawArgs: unknown[]) => {
          check();
          const checked = normalizeAndValidate('search', rawArgs, false, reporter);
          return call((history) => searchSessionHistory(history, checked));
        },
        read: async (...rawArgs: unknown[]) => {
          check();
          const checked = normalizeAndValidate('read', rawArgs, true, reporter);
          const options = { ...checked };
          for (const key of ['maxLineChars', 'maxChars'] as const) {
            const value = options[key];
            const [min, max] = bounds[key];
            if (typeof value !== 'number' || (value >= min && value <= max)) continue;
            const applied = Math.max(min, Math.min(max, value));
            options[key] = applied;
            run.note?.(
              'Warning: history.read adjusted ' +
                key +
                ' from ' +
                value +
                ' to ' +
                applied +
                '. Check body.truncated and body.nextLineOffset.',
            );
          }
          return call((history) => readSessionHistoryEntry(history, options as { entryId: string }));
        },
        around: async (...rawArgs: unknown[]) => {
          check();
          const checked = normalizeAndValidate('around', rawArgs, true, reporter);
          return call((history) => readSessionHistoryAround(history, checked as { entryId: string }));
        },
      });
    },
  };
}
