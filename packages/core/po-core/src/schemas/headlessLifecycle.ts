/**
 * Lifecycle surface a headless session exposes to plugins (autocompact, autostop, touchpoints).
 * Plugins consume only this injected contract; they never import host internals.
 */
import type { LifecycleState } from './conversationLifecycle';

export interface PoHeadlessHoldState {
  readonly stopped: boolean;
  readonly paused: boolean;
  /** A settings switch is unresolved and holds automatic input. */
  readonly switchGate: boolean;
  readonly state: LifecycleState['_tag'];
}

export interface PoHeadlessLifecycle {
  /** Durable fences that decide whether automatic input may wake the agent (I4). */
  holdState(): Promise<PoHeadlessHoldState>;
  /** Run a compaction under the host-wide CompactionBudget permit for this session. */
  withCompactionPermit<A>(work: (signal: AbortSignal) => Promise<A>): Promise<A>;
  /** Schedule idle work on the host LifecycleScheduler (Node timer wheel or a Durable Object alarm). Returns cancel. */
  scheduleIdle(delayMs: number, task: () => void | Promise<void>): () => void;
  /** Lossless, non-blocking hook event offer to the session's LifecycleActor. */
  offerEvent(event: { readonly type: string; readonly [key: string]: unknown }): void;
  /** Runs before the runtime disposes, so plugins stop background work before bridges close. */
  onBeforeDispose(handler: () => void | Promise<void>): () => void;
  /** Atomically shut the session down only when no run, compaction, switch or abort is active. */
  shutdownIfIdle(): Promise<boolean>;
}
