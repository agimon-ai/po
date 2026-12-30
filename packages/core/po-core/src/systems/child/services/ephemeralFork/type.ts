import type { EntryId } from '@agimon-ai/po-agent';
import type { PoHostTelemetryService } from '@agimon-ai/po-contract';

import type { EphemeralForkUsage, ParentContextCursor } from '../../types/ephemeralFork';

/** Assistant message observed strictly after the latest accepted private input boundary. */
export interface ForkObservedAssistant {
  readonly entryId: EntryId;
  readonly text: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly hasToolCalls: boolean;
}

/** Current private lane activity snapshot used by the pre-disposal continuation gate. */
export interface ForkLaneActivity {
  readonly isIdle: boolean;
  readonly hasPendingMessages: boolean;
}

/**
 * Low-level private runtime driver consumed by the generic ephemeral fork continuation gate.
 * Keeps continuation semantics, deduplication, turn/time budgets, and disposal idempotency
 * decoupled from any specific Harness/storage adapter.
 */
export interface EphemeralForkDriver {
  /** Submits a private input message and returns the accepted entry boundary watermark. */
  submit(text: string, mode: 'prompt' | 'steer' | 'followUp', requestId: string): Promise<EntryId>;
  /** Waits until the private lane is genuinely idle (no active run, tool calls, or queued inputs). */
  waitForIdle(signal?: AbortSignal): Promise<void>;
  /** Reads the private lane's current idle/pending snapshot. */
  activity(): Promise<ForkLaneActivity>;
  /** Reads assistant messages strictly after `afterEntryId` in ascending entry order. */
  readAssistantMessagesAfter(afterEntryId: EntryId): Promise<readonly ForkObservedAssistant[]>;
  /** Reads sanitized aggregate usage observed so far, or undefined when unavailable. */
  usage?(): EphemeralForkUsage | undefined;
  /** Aborts any active private generation and withdraws queued private inputs. */
  abort(): Promise<void>;
  /** Idempotently closes the private runtime, listeners, timers, and memory storage. */
  dispose(): Promise<void>;
}

/** Options for constructing a generic ephemeral fork handle around a private driver. */
export interface EphemeralForkGateOptions {
  readonly hostTelemetry?: PoHostTelemetryService;
  readonly forkAt: ParentContextCursor;
  readonly driver: EphemeralForkDriver;
  readonly maxTurns?: number;
  readonly timeoutMs?: number;
  readonly maxIdleContinuations?: number;
  readonly signal?: AbortSignal;
  readonly isAuthorized?: () => boolean | Promise<boolean>;
  readonly now?: () => number;
  readonly onDispose?: () => void;
}
