import type { EntryMetadata, EntryMetadataFilter } from '@agimon-ai/po-agent';

import type { PoHeadlessCondition } from './headlessCondition';

/** Options of a durable write that carries entry metadata. */
export interface PoEntryWriteOptions {
  metadata?: EntryMetadata;
}

/** An informational custom message; `metadata` is stored on the entry, never in the message. */
export interface PoHeadlessInformationalMessage {
  type: string;
  text: string;
  display?: boolean;
  details?: unknown;
  metadata?: EntryMetadata;
}

/** Detached read of a conversation's metadata index. `truncated` reports that the oldest items were evicted. */
export interface PoMetadataIndexRead {
  readonly items: readonly {
    readonly id: string;
    readonly seq: number;
    readonly kind: string;
    readonly metadata: EntryMetadata;
  }[];
  readonly truncated: boolean;
}

/** Row-bounded, branch-isolated reads of the active conversation's history. Optional while hosts adopt them. */
export interface PoHeadlessHistoryReads {
  /** Tagged entries of the active conversation from the write-maintained index. Reads no entry rows. */
  readMetadataIndex?(filter?: EntryMetadataFilter): Promise<PoMetadataIndexRead>;
  /**
   * Projected entries for at most 100 IDs (`"42"` or `"42:1"`), only when visible from the active conversation.
   * Each entry carries `durableKind`. Unknown or foreign IDs are omitted.
   */
  readEntriesById?(entryIds: readonly string[]): Promise<Record<string, unknown>[]>;
  /**
   * Branch-wide durable `ContextEdit` records (`omit` / `replace`) ordered oldest-to-newest so the latest edit per
   * numeric `target` wins. Returned detached without full bodies of unselected entries.
   */
  readBranchEdits?(): Promise<Record<string, unknown>[]>;
  /** First entry of the active context after the newest compaction or checkpoint at or before the cutoff. */
  findLatestCompactionBoundary?(atOrBeforeEntryId?: string): Promise<string | undefined>;
  /** Bounded keyset scan (1..100 raw records) of the active conversation, for nearby context and capped text search. */
  scanHistory?(query: {
    order?: 'newest' | 'oldest';
    minEntryId?: string;
    maxEntryId?: string;
    limit: number;
  }): Promise<{ entries: Record<string, unknown>[]; lastEntryId?: string; done: boolean }>;
}

/** Authoritative boundary snapshot passed into an active-tool compaction summarizer callback. */
export interface PoActiveToolCompactionBoundary {
  readonly firstKept: string;
  readonly windowEntries: readonly unknown[];
  readonly branchEdits?: ReadonlyMap<string, Record<string, unknown>> | readonly unknown[];
}

/** Summary payload produced by an active-tool compaction summarizer callback. */
export interface PoActiveToolCompactionSummary {
  readonly summary: string;
  readonly summarized: number;
  readonly model: string;
}

/** Internal request for generation-owned compaction during one running model-issued tool call. */
export interface PoActiveToolCompactionRequest {
  readonly callId: string;
  readonly summaryAttempt: string;
  readonly instructions?: string;
  readonly signal: AbortSignal;
  readonly summarize: (boundary: PoActiveToolCompactionBoundary) => Promise<PoActiveToolCompactionSummary>;
}

/** Result returned after an active-tool compaction checkpoint is durably committed. */
export interface PoActiveToolCompactionResult {
  readonly entryId: string;
  readonly summarized: number;
  readonly model: string;
}

/** A grant-filtered skill view available only during one remote MCP tool invocation. */
export interface PoMcpSkillAccess {
  list(): Promise<readonly { name: string; description: string }[]>;
  read(name: string): Promise<string>;
}

/**
 * A skill's link to another skill. `requires` means read the target first; `references` only points to it.
 * `evidence` says where the link came from: a Po declaration, SKILL.md frontmatter, or a literal SKILL.md link.
 */
export interface PoSkillRelation {
  readonly kind: 'requires' | 'references';
  readonly skill: string;
  readonly evidence: 'declared' | 'frontmatter' | 'link';
  /** The target is admitted only in some contexts (for example bot sessions), so its absence is expected, not a typo. */
  readonly conditional?: boolean;
}

/** A skill's pointer at a code-mode namespace, or one member of it, written `@codemode:<ns>` or `@codemode:<ns>.<member>`. Never grants access. */
export interface PoCodemodeLink {
  readonly namespace: string;
  readonly member?: string;
  readonly evidence: 'declared' | 'frontmatter' | 'link';
}

/** Read-only metadata for the currently applied session, never executable declarations or resource bodies. */
export interface PoHeadlessCapability {
  readonly source: string;
  readonly name: string;
  readonly kind: 'tool' | 'skill';
  /** The description this declaration contributed, even when inactive or shadowed. */
  readonly description?: string;
  readonly when?: PoHeadlessCondition;
  readonly active: boolean;
  readonly discoverable: boolean;
  readonly reason?: 'inactive' | 'restricted' | 'superseded' | 'shadowed' | 'unavailable' | 'not-discoverable';
  /** Skills only: declared, then parsed from the active copy's text. Absent means not read and none declared. */
  readonly relations?: readonly PoSkillRelation[];
  /** Skills only: code-mode namespaces the active copy's text names with `@codemode:`. */
  readonly codemodeLinks?: readonly PoCodemodeLink[];
  /** Skills only: malformed frontmatter or links that name no admitted skill. */
  readonly diagnostics?: readonly string[];
}
