import type { EntryId } from '@agimon-ai/po-agent';
import type { JsonObject } from '@agimon-ai/po-contract/json';

import { defineServiceContract } from '../../../schemas/serverScope';
import type { DirectHarnessRuntime, DirectHarnessRuntimeOptions } from '../../../types/server/directHarnessRuntime';

type DirectHarnessTool = Parameters<DirectHarnessRuntime['replaceTools']>[0][number];

/** Service identifier for the session-scoped ephemeral fork primitive. */
export const PO_EPHEMERAL_FORK_SERVICE = 'po/ephemeral-fork';

/** Committed parent transcript cursor captured when opening an ephemeral fork. */
export type ParentContextCursor = EntryId;

/** Explicit model selection for an ephemeral fork run. */
export interface EphemeralForkModelSelection {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: string;
}

/** Options controlling an isolated memory-backed ephemeral fork. */
export interface EphemeralForkOptions {
  /** Committed parent entry cursor to snapshot. Defaults to the parent's newest visible entry. */
  readonly forkAt?: ParentContextCursor;
  /** Optional model override. When absent, inherits the parent session's current model. */
  readonly model?: EphemeralForkModelSelection;
  /** Optional thinking level override. */
  readonly thinkingLevel?: string;
  /** Maximum assistant turns across the initial prompt and all continuations. Defaults to 12. */
  readonly maxTurns?: number;
  /** Maximum wall-clock duration in milliseconds across the whole run. Defaults to 120_000. */
  readonly timeoutMs?: number;
  /** Optional safety bound on pre-disposal idle continuation callbacks. Defaults to 5. */
  readonly maxIdleContinuations?: number;
  /** Optional system prompt prefix override; otherwise inherits the parent committed system prompt prefix. */
  readonly systemPrompt?: string;
  /** Optional read-only tools exposed inside the private fork. */
  readonly tools?: readonly DirectHarnessTool[];
  /** Opt into plugin-declared reads within the parent grant. An explicit allowlist narrows discovery. */
  readonly discoverForkReads?: 'standard' | 'steering';
  /** Optional explicit namespace-to-member allowlist enforced by the fork-readonly tool factory. */
  readonly allowedMembers?: Readonly<Record<string, readonly string[]>>;
  /** Optional final lane guard run before any tool executes inside the private fork. */
  readonly beforeTool?: DirectHarnessRuntimeOptions['beforeTool'];
  /** External cancellation signal. */
  readonly signal?: AbortSignal;
  /** Optional metadata attached to auxiliary usage records. */
  readonly metadata?: JsonObject;
  /** Optional authorization predicate rechecked across async boundaries; returning false terminates the fork. */
  readonly isAuthorized?: () => boolean | Promise<boolean>;
}

/** Sanitized aggregate usage reported by an ephemeral fork run. Absent fields or undefined usage mean unavailable. */
export interface EphemeralForkUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly cost?: number;
}

/** Snapshot passed to the pre-disposal idle continuation callback. */
export interface ForkIdleState {
  /** Newest assistant text produced strictly after the latest accepted private input boundary. */
  readonly assistantText: string | undefined;
  /** Total assistant turns completed in this fork run. */
  readonly turnCount: number;
  /** 1-indexed count of idle continuation checks for this run. */
  readonly idleCount: number;
  /** Elapsed wall-clock milliseconds since the run started. */
  readonly elapsedMs: number;
  /** Remaining turn budget across the run. */
  readonly remainingTurns: number;
  /** Remaining wall-clock milliseconds across the run. */
  readonly remainingMs: number;
  /** Entry ID of the newest assistant message seen in this fork after the input boundary. */
  readonly latestEntryId: EntryId | undefined;
  /** Stop reason of the newest assistant message, when reported. */
  readonly stopReason: string | undefined;
  /** Provider error message of the newest assistant message, when stopped in error. */
  readonly errorMessage: string | undefined;
  /** Sanitized aggregate usage observed so far in this fork run, when available. */
  readonly usage?: EphemeralForkUsage;
}

/** Decision returned by the pre-disposal idle continuation gate. */
export type ForkContinuation<T> =
  | { readonly kind: 'complete'; readonly value: T }
  | { readonly kind: 'followUp'; readonly text: string; readonly requestId: string }
  | { readonly kind: 'discard'; readonly reason: string };

/** Terminal result returned by `EphemeralFork.run()`. */
export type ForkResult<T> =
  | {
      readonly status: 'completed';
      readonly value: T;
      readonly forkAt: ParentContextCursor;
      readonly turnCount: number;
      readonly elapsedMs: number;
      readonly assistantText?: string;
      readonly usage?: EphemeralForkUsage;
    }
  | {
      readonly status: 'discarded';
      readonly reason: string;
      readonly forkAt: ParentContextCursor;
      readonly turnCount: number;
      readonly elapsedMs: number;
      readonly usage?: EphemeralForkUsage;
    }
  | {
      readonly status: 'aborted' | 'timeout' | 'turn_limit' | 'error';
      readonly reason: string;
      readonly error?: unknown;
      readonly forkAt: ParentContextCursor;
      readonly turnCount: number;
      readonly elapsedMs: number;
      readonly usage?: EphemeralForkUsage;
    };

/** Handle to one isolated, disposable memory-backed fork of the parent session context. */
export interface EphemeralFork {
  readonly forkAt: ParentContextCursor;
  run<T>(prompt: string, onIdle: (state: ForkIdleState) => Promise<ForkContinuation<T>>): Promise<ForkResult<T>>;
  steer(text: string, requestId: string): Promise<void>;
  followUp(text: string, requestId: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

/** Session-scoped service that opens isolated, memory-backed ephemeral forks. */
export interface PoEphemeralForkService {
  open(options?: EphemeralForkOptions): Promise<EphemeralFork>;
}

export const PO_EPHEMERAL_FORK_CONTRACT = defineServiceContract<PoEphemeralForkService>()(PO_EPHEMERAL_FORK_SERVICE, {
  scope: 'session',
  description: 'Open an isolated memory-backed ephemeral fork of this session context.',
});
