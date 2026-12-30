import type { ConversationId } from '@agimon-ai/po-agent';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';

import type { PoSessionAssistant } from '../../schemas/hubChannel';

export type LiveSessionMetadataChange =
  | { readonly groups: readonly string[] }
  | { readonly bot: PoSessionAssistant | null; readonly botRevision: number };

/** Host-owned session metadata fields written through `updateSessionMetadata`. */
export interface DirectHarnessSessionMetadataPatch {
  readonly workspaceRoot?: string;
  readonly execution?: string;
  readonly mentions?: { readonly active: readonly string[]; readonly expired: readonly string[] };
}

/**
 * The Durable session operations the hub, the session host and the extension bridge use instead of
 * reaching into the raw Session, Harness and Conversation. The transaction-owning adapter implements them.
 */
export interface DirectHarnessDurableOperations {
  /** The active conversation. It changes when navigation forks the lane, so readers compare it to detect that. */
  readonly conversationId: string;
  /** Bind after startup reconciliation, before the hub exposes the live runtime. */
  bindMetadataWriter(write: (change: LiveSessionMetadataChange) => Promise<void>): void;
  /** Main lane only. Stores the name and emits `session_info_changed`. */
  setName(name: string): Promise<void>;
  /** Main lane only. Stores already normalized groups and emits SESSION_GROUPS_CHANGED_FRAME. */
  setGroups(groups: readonly string[]): Promise<void>;
  /**
   * Host-only. Compare-and-sets the bot marker against its revision, inside one commit, and emits
   * SESSION_ASSISTANT_CHANGED_FRAME on success. `null` clears the marker. Never wakes a sleeping session.
   */
  setAssistant(change: {
    readonly bot: PoSessionAssistant | null;
    readonly expectedRevision: number;
  }): Promise<{ readonly ok: true; readonly revision: number } | { readonly ok: false; readonly revision: number }>;
  /** The stored session metadata document. Fields added after version 1 may be absent; readers default them. */
  readSessionMetadata(): Promise<Readonly<Record<string, unknown>>>;
  /** Writes host-owned metadata fields in one commit, without a frame. */
  updateSessionMetadata(patch: DirectHarnessSessionMetadataPatch): Promise<void>;
  /** The stored public session identity. */
  readSessionIdentity(): Promise<{
    readonly id?: string;
    readonly createdAt?: number;
    readonly parentSessionId?: string;
  }>;
  /** The model and thinking level this lane's agent is on. */
  readAgentSelection(): Promise<{
    readonly model?: { readonly provider: string; readonly id: string };
    readonly thinkingLevel: ModelThinkingLevel;
  }>;
  /** True once this lane's history holds a head marker, such as a compaction or a context reset. */
  hasHeadMarker(): Promise<boolean>;
  /** Indexed native compaction, absent for legacy markers or context resets. */
  latestNativeCompaction?(): Promise<{ marker: number; start: number } | undefined>;
  /** Stops a stored child run without its launcher and returns its conversation, so the caller can close the lane. */
  abandonChildRun(runId: string): Promise<ConversationId | undefined>;
}
