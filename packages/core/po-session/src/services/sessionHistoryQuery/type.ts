import type { EntryMetadata, EntryMetadataFilter, EntryMetadataScalar } from '@agimon-ai/po-agent';

/** One tagged entry from a conversation's write-maintained metadata index. */
export interface HistoryIndexItem {
  readonly id: string;
  readonly seq: number;
  readonly kind: string;
  readonly metadata: EntryMetadata;
}

/**
 * The indexed history reads a session offers (`PoHeadlessSession`). Every read is bounded: the index reads no entry
 * rows, `readEntriesById` reads one or two rows per ID, and `scanHistory` reads at most `limit` records.
 */
export interface HistorySource {
  readonly conversationId?: string;
  readonly signal?: AbortSignal;
  readMetadataIndex(
    filter?: EntryMetadataFilter,
  ): Promise<{ readonly items: readonly HistoryIndexItem[]; readonly truncated: boolean }>;
  readEntriesById(entryIds: readonly string[]): Promise<Record<string, unknown>[]>;
  findLatestCompactionBoundary(atOrBeforeEntryId?: string): Promise<string | undefined>;
  scanHistory(query: {
    order?: 'newest' | 'oldest';
    minEntryId?: string;
    maxEntryId?: string;
    limit: number;
  }): Promise<{ entries: Record<string, unknown>[]; lastEntryId?: string; done: boolean }>;
}

/** Which side of the newest compaction boundary to read. `all` skips the boundary lookup. */
export type HistoryScope = 'all' | 'compacted' | 'active';

/** Line window over an entry's readable text. Lines are 0-based. */
export interface LineSliceOptions {
  readonly lineOffset?: number;
  readonly lineLimit?: number;
  readonly maxLineChars?: number;
  readonly maxChars?: number;
}

export interface LineSlice {
  readonly text: string;
  readonly lineOffset: number;
  readonly returnedLines: number;
  readonly totalLines: number;
  readonly totalChars: number;
  /** Lines or characters were left out. */
  readonly truncated: boolean;
  /** Lines shortened by `maxLineChars`. */
  readonly truncatedLines: number;
  /** Pass as `lineOffset` to continue. */
  readonly nextLineOffset?: number;
}

export interface HistorySearchOptions {
  /** All of these tags. */
  readonly tags?: readonly string[];
  /** Any of these tags. */
  readonly tagsAny?: readonly string[];
  readonly source?: string;
  readonly attrs?: Readonly<Record<string, EntryMetadataScalar>>;
  /** Durable entry kinds, such as `po.entry` or a custom entry type. */
  readonly kinds?: readonly string[];
  /** Only tagged entries; uses the index even without other metadata filters. */
  readonly hasMetadata?: boolean;
  /** Case-insensitive text to find in the readable text. */
  readonly query?: string;
  /** Message roles, such as `user`, `assistant` or `toolResult`. */
  readonly roles?: readonly string[];
  /** Custom message or custom entry types. */
  readonly customTypes?: readonly string[];
  /** Projected entry types: `message`, `custom`, `compaction`, `branch_summary`. */
  readonly entryTypes?: readonly string[];
  readonly scope?: HistoryScope;
  readonly order?: 'newest' | 'oldest';
  /** Exclusive numeric ID bounds. */
  readonly afterEntryId?: string;
  readonly beforeEntryId?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: string;
  readonly previewLines?: number;
  readonly maxLineChars?: number;
  readonly previewChars?: number;
  /** Untagged searches only: raw records read before returning `complete: false`. Default 200, at most 500. */
  readonly maxRawScan?: number;
}

export interface HistoryItem {
  readonly entryId: string;
  readonly seq: number;
  readonly kind: string;
  readonly type: string;
  readonly role?: string;
  readonly customType?: string;
  readonly timestamp?: number;
  readonly metadata?: EntryMetadata;
  readonly preview: LineSlice;
  /** Up to 5 matching lines, with their 0-based line numbers, when `query` is set. */
  readonly matchedLines?: readonly { readonly line: number; readonly text: string }[];
}

export interface HistorySearchResult {
  readonly items: readonly HistoryItem[];
  readonly nextCursor?: string;
  /** The metadata index served the search. */
  readonly indexed: boolean;
  /** Entry records read to answer. */
  readonly totalScanned: number;
  /** False when a row budget stopped the search early; continue with `nextCursor`. */
  readonly complete: boolean;
  /** Items were left out to stay under the response budget; continue with `nextCursor`. */
  readonly responseTruncated: boolean;
  /** The index evicted its oldest items. */
  readonly indexTruncated?: boolean;
}

export interface HistoryTagSummary {
  readonly tags: readonly {
    readonly tag: string;
    readonly count: number;
    readonly compacted: number;
    readonly active: number;
  }[];
  readonly sources: readonly { readonly source: string; readonly count: number }[];
  readonly agents: readonly { readonly agent: string; readonly count: number }[];
  readonly totalTaggedEntries: number;
  /** First entry after the newest compaction, when one exists and was looked up. */
  readonly boundaryEntryId?: string;
  /** False when the index evicted its oldest items. */
  readonly complete: boolean;
}

export interface HistoryReadOptions extends LineSliceOptions {
  readonly entryId: string;
}

export interface HistoryReadResult {
  readonly found: boolean;
  readonly entryId: string;
  readonly seq?: number;
  readonly kind?: string;
  readonly type?: string;
  readonly role?: string;
  readonly customType?: string;
  readonly timestamp?: number;
  readonly metadata?: EntryMetadata;
  readonly body?: LineSlice;
}

export interface HistoryAroundOptions {
  readonly entryId: string;
  readonly before?: number;
  readonly after?: number;
  readonly previewLines?: number;
  readonly maxLineChars?: number;
  readonly previewChars?: number;
}

export interface HistoryAroundResult {
  readonly center?: HistoryItem;
  readonly before: readonly HistoryItem[];
  readonly after: readonly HistoryItem[];
}

export interface TaggedDigestOptions {
  /** Only entries at or before this ID: the last entry the compaction removed. */
  readonly beforeEntryId?: string;
  readonly maxItems?: number;
  readonly maxChars?: number;
}
