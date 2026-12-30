import type { EntryMetadata, EntryMetadataFilter } from '@agimon-ai/po-agent';

import type { MetadataIndexRead } from '../../services/durableMetadataIndex/type';

/** Bounded keyset scan of the active conversation's history. */
export type HistoryScanQuery = {
  readonly order?: 'newest' | 'oldest';
  /** Inclusive numeric entry ID bounds. */
  readonly minEntryId?: string;
  readonly maxEntryId?: string;
  /** Raw records to read, 1 to 100. */
  readonly limit: number;
};

/** Projected entries, the last raw record ID read, and whether the range is exhausted. */
export type HistoryScanPage = {
  readonly entries: Record<string, unknown>[];
  readonly lastEntryId?: string;
  readonly done: boolean;
};

/** Row-bounded, branch-isolated history reads of the active conversation, and the custom writes that tag it. */
export interface DirectHarnessHistoryReads {
  /** Tagged entries of the active conversation from its write-maintained index; reads no entry rows. */
  readMetadataIndex(filter?: EntryMetadataFilter): Promise<MetadataIndexRead>;
  /**
   * Projected entries for at most 100 IDs (`"42"` or `"42:1"`) visible from the active conversation. IDs held by
   * the conversation's warm metadata index use one primary-key read; every other ID is ancestry checked.
   */
  readEntriesById(entryIds: readonly string[]): Promise<Record<string, unknown>[]>;
  /** Branch-wide durable `ContextEdit` records ordered oldest-to-newest without loading unselected bodies. */
  readBranchEdits(): Promise<Record<string, unknown>[]>;
  /** First entry of the context after the newest compaction or checkpoint at or before the cutoff; resets are skipped. */
  findLatestCompactionBoundary(atOrBeforeEntryId?: string): Promise<string | undefined>;
  /** Bounded keyset scan (1..100 records) of the active conversation, projected. */
  scanHistory(query: HistoryScanQuery): Promise<HistoryScanPage>;
  appendCustomEntry(customType: string, data?: unknown, options?: { metadata?: EntryMetadata }): Promise<string>;
  /** Same custom write, including during a turn, with a durable receipt scoped to the conversation. */
  appendCustomEntryOnce(
    customType: string,
    data: unknown,
    requestId: string,
    conversationId?: string,
    options?: { metadata?: EntryMetadata },
  ): Promise<string>;
}
