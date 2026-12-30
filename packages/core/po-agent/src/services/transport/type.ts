import type { Context } from '@agimon-ai/po-contract/context';
import type { Stream, SubscriptionRef } from 'effect';

import type { InboxState } from '../harness/inbox';
import type { LiveState } from '../harness/live';
import type { ConversationId, EntryId } from '../session/types';
import type { AgentEvent, ViewEntry } from './events';

/** A bounded snapshot a follower gets after it fell behind: current state and at most `RESYNC_ENTRY_LIMIT` entries. */
export interface AgentResync {
  readonly live: LiveState | undefined;
  readonly inbox: InboxState | undefined;
  readonly entries: readonly ViewEntry[];
  /** Older entries exist; page them with the transcript reader. */
  readonly truncated: boolean;
}

/** One commit's agent events for one conversation, in publication order. */
export interface AgentCommitBatch {
  /** Monotonic publication counter of the transport, deferred commits included. */
  readonly publicationSeq: number;
  /** Backend commit seq when persisted; undefined for a deferred in-memory commit. */
  readonly storageSeq?: number;
  /** Per-conversation monotonic publication counter; a gap tells a follower it missed batches. */
  readonly conversationSeq: number;
  readonly conversationId: ConversationId;
  /** The commit's context without its abort signal, for downstream storage and telemetry calls. */
  readonly context: Context;
  readonly events: readonly AgentEvent[];
  /** Latest entry at or before this batch. */
  readonly lastEntryId?: EntryId;
  readonly resync?: AgentResync;
}

/**
 * With a backlog, crossing half the byte budget or the depth limit signals overload once until drained.
 * Crossing the byte budget or twice the depth limit quarantines the subscriber with one `OverloadError`.
 */
export interface ControlSubscriberOptions {
  readonly maxQueueDepth?: number;
  /** Hard backlog limit, shared with the downstream delivery queue when a budget is supplied. */
  readonly maxQueueBytes?: number;
  readonly queueBudget?: { used: number };
  readonly onQueueOverload?: (stats: { readonly depth: number; readonly estimatedBytes: number }) => void;
}

/** Agent events of one conversation over a lossless control tier and a bounded follower tier. */
export interface ConversationTransport {
  /** The newest entry when the transport attached, to link the entries it emits. */
  readonly predecessorId: EntryId | undefined;
  readonly live: SubscriptionRef.SubscriptionRef<LiveState | undefined>;
  readonly inbox: SubscriptionRef.SubscriptionRef<InboxState | undefined>;
  /**
   * Deliver every batch in order to `listener`, one at a time: publication never waits for it, so a listener may
   * commit or wait for tasks. With limits set, a listener that stops draining is quarantined instead of growing the
   * queue. Returns a stop that detaches and waits for queued batches, except those of a quarantined listener.
   */
  subscribeControl(
    listener: (batch: AgentCommitBatch) => Promise<void>,
    report: (error: unknown) => void,
    options?: ControlSubscriberOptions,
  ): () => Promise<void>;
  /** Batches for UI and wire followers; a slow follower drops old ones and gets a bounded `resync` batch instead. */
  subscribeFollower(): Stream.Stream<AgentCommitBatch>;
  /** Detach from the conversation, end followers, and wait for control subscribers to drain. */
  close(): Promise<void>;
}
