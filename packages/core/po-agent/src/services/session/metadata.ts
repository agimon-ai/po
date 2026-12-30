import type { EntryRecord } from './types';

/** Scalar value allowed in entry metadata attributes. */
export type EntryMetadataScalar = string | number | boolean;

/** Bounded, queryable labels attached to a durable entry when it is written. */
export type EntryMetadata = {
  /** Lowercase labels such as \`subagent:result\` or \`mode:plan\`. */
  readonly tags?: readonly string[];
  /** Package or subsystem that wrote the entry, such as \`po-team\`. */
  readonly source?: string;
  /** Exact-match scalar attributes, such as \`runId\` or \`agent\`. */
  readonly attrs?: Readonly<Record<string, EntryMetadataScalar>>;
};

/** Filter over entry metadata. Every supplied field must match. */
export type EntryMetadataFilter = {
  /** Entry kinds, any of. */
  readonly kinds?: readonly string[];
  /** Tags that must all be present. */
  readonly tags?: readonly string[];
  /** Tags of which at least one must be present. */
  readonly tagsAny?: readonly string[];
  readonly source?: string;
  /** Attributes that must match exactly, including type. */
  readonly attrs?: Readonly<Record<string, EntryMetadataScalar>>;
  /** \`true\` keeps only entries with metadata, \`false\` only entries without. */
  readonly hasMetadata?: boolean;
};

const TAG_PATTERN = /^[a-z0-9][a-z0-9._-]*(:[a-z0-9._/@+-]+)?$/;
const SOURCE_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
const ATTR_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/;

/** Hard bounds on entry metadata and metadata filters. */
export const ENTRY_METADATA_LIMITS = {
  maxTags: 24,
  maxTagLength: 64,
  maxSourceLength: 64,
  maxAttrs: 16,
  maxAttrStringLength: 256,
  maxBytes: 2048,
  maxFilterKinds: 16,
  maxFilterTags: 16,
  maxFilterTagsAny: 16,
  maxFilterAttrs: 12,
} as const;

/** Well-known history tags shared by the packages that write and read tagged entries. */
export const HISTORY_TAGS = {
  subagent: 'subagent',
  subagentResult: 'subagent:result',
  subagentJournal: 'subagent:journal',
  subagentWake: 'subagent:wake',
  subagentInline: 'subagent:inline',
  subagentIntercom: 'subagent:intercom',
  plan: 'plan',
  modePlan: 'mode:plan',
  planDocument: 'plan:document',
  planReview: 'plan:review',
  planApproved: 'plan:approved',
  planRejected: 'plan:rejected',
  planEvidence: 'plan:evidence',
} as const;

const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wellFormed(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}

function checkTag(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw new TypeError(label + ' must be a string.');
  const tag = raw.trim().toLowerCase();
  if (tag.length === 0 || tag.length > ENTRY_METADATA_LIMITS.maxTagLength || !wellFormed(tag) || !TAG_PATTERN.test(tag))
    throw new TypeError(label + ' is not a valid tag: ' + JSON.stringify(raw).slice(0, 80));
  return tag;
}

function checkSource(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('Entry metadata source must be a string.');
  const source = raw.trim();
  if (!wellFormed(source) || !SOURCE_PATTERN.test(source))
    throw new TypeError('Entry metadata source is not valid: ' + JSON.stringify(raw).slice(0, 80));
  return source;
}

function checkAttr(key: string, value: unknown): EntryMetadataScalar {
  if (!ATTR_KEY_PATTERN.test(key))
    throw new TypeError('Entry metadata attribute key is not valid: ' + JSON.stringify(key).slice(0, 80));
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Entry metadata attribute ' + key + ' must be a finite number.');
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > ENTRY_METADATA_LIMITS.maxAttrStringLength || !wellFormed(value))
      throw new TypeError(
        'Entry metadata attribute ' + key + ' must be a well-formed string of at most 256 characters.',
      );
    return value;
  }
  throw new TypeError('Entry metadata attribute ' + key + ' must be a string, finite number, or boolean.');
}

function checkAttrs(raw: unknown, max: number, label: string): Record<string, EntryMetadataScalar> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError(label + ' must be an object.');
  const keys = Object.keys(raw).sort();
  if (keys.length > max) throw new TypeError(label + ' allows at most ' + max + ' keys.');
  if (keys.length === 0) return undefined;
  const attrs: Record<string, EntryMetadataScalar> = {};
  for (const key of keys) attrs[key] = checkAttr(key, raw[key]);
  return attrs;
}

/**
 * Validate and normalize entry metadata: tags are trimmed, lowercased, deduplicated and sorted; attribute keys are
 * sorted; empty arrays and objects are omitted. Returns \`undefined\` when nothing remains. Throws \`TypeError\` on
 * an invalid shape or when a bound is exceeded.
 */
export function normalizeEntryMetadata(value: unknown): EntryMetadata | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new TypeError('Entry metadata must be an object.');
  for (const key of Object.keys(value))
    if (key !== 'tags' && key !== 'source' && key !== 'attrs')
      throw new TypeError('Unknown entry metadata key: ' + key);
  let tags: string[] | undefined;
  if (value['tags'] !== undefined) {
    if (!Array.isArray(value['tags'])) throw new TypeError('Entry metadata tags must be an array.');
    const unique = [...new Set(value['tags'].map((tag, index) => checkTag(tag, 'Entry metadata tag ' + index)))].sort();
    if (unique.length > ENTRY_METADATA_LIMITS.maxTags) throw new TypeError('Entry metadata allows at most 24 tags.');
    if (unique.length > 0) tags = unique;
  }
  const source = value['source'] === undefined ? undefined : checkSource(value['source']);
  const attrs = checkAttrs(value['attrs'], ENTRY_METADATA_LIMITS.maxAttrs, 'Entry metadata attrs');
  if (tags === undefined && source === undefined && attrs === undefined) return undefined;
  const metadata: EntryMetadata = {
    ...(tags === undefined ? {} : { tags }),
    ...(source === undefined ? {} : { source }),
    ...(attrs === undefined ? {} : { attrs }),
  };
  if (encoder.encode(JSON.stringify(metadata)).byteLength > ENTRY_METADATA_LIMITS.maxBytes)
    throw new TypeError('Entry metadata exceeds 2048 serialized bytes.');
  return metadata;
}

function checkFilterList(raw: unknown, max: number, label: string, check: (value: unknown, label: string) => string) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new TypeError(label + ' must be an array.');
  if (raw.length === 0) throw new TypeError(label + ' must not be empty.');
  if (raw.length > max) throw new TypeError(label + ' allows at most ' + max + ' values.');
  return [...new Set(raw.map((value, index) => check(value, label + '[' + index + ']')))];
}

function checkKind(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128 || !wellFormed(raw))
    throw new TypeError(label + ' must be a non-empty string of at most 128 characters.');
  return raw;
}

/** Validate and normalize a metadata filter. Throws \`TypeError\` on invalid input or empty lists. */
export function checkEntryMetadataFilter(filter: unknown): EntryMetadataFilter {
  if (filter === undefined || filter === null) return {};
  if (!isRecord(filter)) throw new TypeError('Entry metadata filter must be an object.');
  for (const key of Object.keys(filter))
    if (!['kinds', 'tags', 'tagsAny', 'source', 'attrs', 'hasMetadata'].includes(key))
      throw new TypeError('Unknown entry metadata filter key: ' + key);
  const kinds = checkFilterList(filter['kinds'], ENTRY_METADATA_LIMITS.maxFilterKinds, 'kinds', checkKind);
  const tags = checkFilterList(filter['tags'], ENTRY_METADATA_LIMITS.maxFilterTags, 'tags', checkTag);
  const tagsAny = checkFilterList(filter['tagsAny'], ENTRY_METADATA_LIMITS.maxFilterTagsAny, 'tagsAny', checkTag);
  const source = filter['source'] === undefined ? undefined : checkSource(filter['source']);
  const attrs = checkAttrs(filter['attrs'], ENTRY_METADATA_LIMITS.maxFilterAttrs, 'attrs');
  const hasMetadata = filter['hasMetadata'];
  if (hasMetadata !== undefined && typeof hasMetadata !== 'boolean')
    throw new TypeError('hasMetadata must be a boolean.');
  return {
    ...(kinds === undefined ? {} : { kinds }),
    ...(tags === undefined ? {} : { tags }),
    ...(tagsAny === undefined ? {} : { tagsAny }),
    ...(source === undefined ? {} : { source }),
    ...(attrs === undefined ? {} : { attrs }),
    ...(hasMetadata === undefined ? {} : { hasMetadata }),
  };
}

/** Whether a record (or index item) matches a checked filter. Attribute values match by type and value. */
export function matchesEntryMetadata(
  record: Pick<EntryRecord, 'kind'> & { readonly metadata?: EntryMetadata },
  filter: EntryMetadataFilter,
): boolean {
  const metadata = record.metadata;
  if (filter.hasMetadata === true && metadata === undefined) return false;
  if (filter.hasMetadata === false && metadata !== undefined) return false;
  if (filter.kinds !== undefined && !filter.kinds.includes(record.kind)) return false;
  const tags = metadata?.tags ?? [];
  if (filter.tags !== undefined && !filter.tags.every((tag) => tags.includes(tag))) return false;
  if (filter.tagsAny !== undefined && !filter.tagsAny.some((tag) => tags.includes(tag))) return false;
  if (filter.source !== undefined && metadata?.source !== filter.source) return false;
  if (filter.attrs !== undefined)
    for (const [key, value] of Object.entries(filter.attrs)) if (metadata?.attrs?.[key] !== value) return false;
  return true;
}

/**
 * Build a valid tag from a prefix and an arbitrary value, replacing disallowed characters. Never throws: returns
 * \`undefined\` when nothing usable remains.
 */
export function toEntryTag(prefix: string, raw: string | number | boolean | undefined | null): string | undefined {
  const head = prefix
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '');
  if (head.length === 0) return undefined;
  if (raw === undefined || raw === null) return head.length <= ENTRY_METADATA_LIMITS.maxTagLength ? head : undefined;
  const text = typeof raw === 'string' ? raw : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '';
  const value = text
    .toLowerCase()
    .replace(/[^a-z0-9._/@+-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (value.length === 0) return undefined;
  const tag = (head + ':' + value).slice(0, ENTRY_METADATA_LIMITS.maxTagLength);
  return TAG_PATTERN.test(tag) ? tag : undefined;
}

/** Active Plan context as reported by the Plan mode package. */
export type PlanContextSnapshot = {
  readonly active: boolean;
  readonly flavor?: string;
  readonly planPath?: string;
};

/** \`mode:<id>\` tags for the selected modes, plus \`plan:<flavor>\` while Plan mode is active. */
export function activeModeTags(modes: readonly string[] | undefined, planContext?: PlanContextSnapshot): string[] {
  const tags = new Set<string>();
  for (const mode of modes ?? []) {
    const tag = toEntryTag('mode', mode);
    if (tag !== undefined) tags.add(tag);
  }
  if (planContext?.active === true) {
    tags.add(HISTORY_TAGS.modePlan);
    const flavor = toEntryTag('plan', planContext.flavor);
    if (planContext.flavor !== undefined && flavor !== undefined) tags.add(flavor);
  }
  return [...tags];
}

/** Plan mode write that carries history metadata. */
export type PlanEntryEvent = 'document' | 'review' | 'approved' | 'rejected' | 'evidence';

/** Metadata for a durable Plan mode write. */
export function buildPlanEntryMetadata(input: {
  readonly event: PlanEntryEvent;
  readonly flavor?: string;
  readonly path?: string;
  readonly title?: string;
  readonly modes?: readonly string[];
}): EntryMetadata {
  const tags = new Set<string>([HISTORY_TAGS.plan, HISTORY_TAGS.modePlan]);
  const event = toEntryTag('plan', input.event);
  if (event !== undefined) tags.add(event);
  const flavor = input.flavor === undefined ? undefined : toEntryTag('plan', input.flavor);
  if (flavor !== undefined) tags.add(flavor);
  for (const tag of activeModeTags(input.modes)) tags.add(tag);
  const attrs: Record<string, EntryMetadataScalar> = { event: input.event };
  if (input.flavor !== undefined) attrs['flavor'] = clip(input.flavor);
  if (input.path !== undefined) attrs['path'] = clip(input.path);
  if (input.title !== undefined) attrs['title'] = clip(input.title);
  return normalizeEntryMetadata({ tags: [...tags].slice(0, ENTRY_METADATA_LIMITS.maxTags), source: 'po-plan', attrs })!;
}

function clip(value: string): string {
  const cleaned = value.replaceAll('\0', '').toWellFormed();
  if (cleaned.length <= ENTRY_METADATA_LIMITS.maxAttrStringLength) return cleaned;
  return cleaned.slice(0, ENTRY_METADATA_LIMITS.maxAttrStringLength - 3).toWellFormed() + '...';
}
