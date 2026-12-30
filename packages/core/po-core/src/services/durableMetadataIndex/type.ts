import type { ConversationId, EntryMetadata, EntryMetadataFilter } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';

/** One tagged entry as stored in the index document. */
export type MetadataIndexStoredItem = { id: number; kind: string; metadata: EntryMetadata };

/** Stored value of the conversation metadata index. */
export type MetadataIndexValue = { items: MetadataIndexStoredItem[]; truncated: boolean };

/** Detached index item returned to readers. */
export type MetadataIndexItem = {
  readonly id: string;
  readonly seq: number;
  readonly kind: string;
  readonly metadata: EntryMetadata;
};

/** Detached index read. \`truncated\` reports that the oldest items were evicted to stay within bounds. */
export type MetadataIndexRead = { readonly items: readonly MetadataIndexItem[]; readonly truncated: boolean };

export interface MetadataIndexReader {
  /** Read the conversation's tagged entries in ascending ID order, filtered in memory. Reads no entry rows. */
  read(conversationId: ConversationId, context: Context, filter?: EntryMetadataFilter): Promise<MetadataIndexRead>;
  /** Synchronous check against the warm cache only; never reads storage. */
  hasCachedEntry(conversationId: ConversationId, entryId: number): boolean;
}
