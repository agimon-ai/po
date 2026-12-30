/**
 * Serial admission control for child spawns.
 *
 * The owning session runtime injects an in-memory live-run counter backed by
 * direct child events. No process ids or durable files participate in liveness.
 */

import { Deferred, Effect, Semaphore } from 'effect';

import { AdmissionTimeout } from '../../dataTypes/admissionGateErrors';
import { PoTeamOperationError } from '../../dataTypes/teamErrors';
import { runTeamEffect, type TeamInvocation, type ConcurrencyEventReporter } from '../runWithConcurrency';
import type { SessionScope } from '../sessionPaths';

/** How often a waiting spawn re-checks for a free slot. */
export const DEFAULT_ADMISSION_POLL_INTERVAL_MS = 250;

/**
 * How long a spawn waits for a slot before it is refused.
 *
 * Generous on purpose: children are long-lived, so a queued child behind a
 * saturated machine is normal, and turning that into an error too eagerly
 * would be a worse regression than the wait it replaces.
 */
export const DEFAULT_ADMISSION_TIMEOUT_MS = 300_000;

/** Live children, counted however the caller can count them. */
export type LiveRunCounter = (scope: SessionScope) => number | Promise<number>;

export interface AdmissionRequest {
  /** Session whose child runs are being admitted. */
  sessionScope: SessionScope;
  /** Maximum children alive at once, across every concurrent call in this process. */
  maxLiveRuns: number;
  /** How long to wait for a slot before refusing. */
  timeoutMs: number;
  report?: ConcurrencyEventReporter;
  signal?: AbortSignal;
}

export interface AdmissionTicket {
  /** Give the slot back. Idempotent; safe to call from a `finally`. */
  release(): void;
}

export interface AdmissionGateContract {
  admit(request: AdmissionRequest): Promise<AdmissionTicket>;
}

export interface HostAdmissionCap {
  readonly maxLiveRuns: number;
  reserved: number;
  readonly countLiveRuns: () => number | Promise<number>;
}

export interface AdmissionGateOptions {
  lifetime?: AbortSignal;
  invocation?: TeamInvocation;
  subscribe?: (wake: () => void) => () => void;
  wakeHost?: () => void;
  countLiveRuns: LiveRunCounter;
  hostCap?: HostAdmissionCap;
  wait?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  now?: () => number;
}

export class AdmissionGate implements AdmissionGateContract {
  readonly #countLiveRuns: LiveRunCounter;
  private readonly hostCap: HostAdmissionCap | undefined;
  readonly #wait?: (ms: number) => Promise<void>;
  readonly #pollIntervalMs: number;
  readonly #now: () => number;
  /** Admitted spawns that have not registered themselves yet. */
  #reserved = 0;
  /** Serializes admissions so no two callers can read the same free slot. */
  private readonly queue = Semaphore.makeUnsafe(1);
  private wake?: () => void;

  constructor(private readonly options: AdmissionGateOptions) {
    this.#countLiveRuns = options.countLiveRuns;
    this.hostCap = options.hostCap;
    this.#wait = options.wait;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_ADMISSION_POLL_INTERVAL_MS;
    this.#now = options.now ?? Date.now;
  }

  async admit(request: AdmissionRequest): Promise<AdmissionTicket> {
    const signal = this.options.lifetime
      ? AbortSignal.any(request.signal ? [this.options.lifetime, request.signal] : [this.options.lifetime])
      : request.signal;
    signal?.throwIfAborted();
    let reserved: AdmissionTicket | undefined;
    const program = this.queue.withPermits(1)(
      Effect.scoped(
        this.waitForSlot(request).pipe(
          Effect.tap((ticket) =>
            Effect.sync(() => {
              reserved = ticket;
            }),
          ),
        ),
      ),
    );
    try {
      const ticket = await runTeamEffect(program, this.options.invocation, signal);
      // Preserve the cancellation window between reservation and Promise delivery.
      if (request.signal) await Promise.resolve();
      signal?.throwIfAborted();
      return ticket;
    } catch (error) {
      reserved?.release();
      throw error;
    }
  }
  private waitForSlot(request: AdmissionRequest) {
    return Effect.gen({ self: this }, function* () {
      let changed = Deferred.makeUnsafe<void>();
      const wake = () => {
        Deferred.doneUnsafe(changed, Effect.void);
      };
      const unsubscribe = this.options.subscribe?.(wake);
      this.wake = wake;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          this.wake = undefined;
          unsubscribe?.();
        }),
      );
      const read = Effect.fnUntraced(function* (count: () => number | Promise<number>) {
        const { value } = yield* Effect.try({
          try: () => ({ value: count() }),
          catch: (cause) => new PoTeamOperationError({ cause }),
        });
        return typeof value === 'number'
          ? value
          : yield* Effect.tryPromise({ try: () => value, catch: (cause) => new PoTeamOperationError({ cause }) });
      });
      const deadline = this.#now() + request.timeoutMs;
      const waitStartedAt = this.#now();
      let waited = false;

      for (;;) {
        const live = (yield* read(() => this.#countLiveRuns(request.sessionScope))) + this.#reserved;
        const host = this.hostCap;
        const hostLive = host ? (yield* read(() => host.countLiveRuns())) + host.reserved : 0;
        if (live < request.maxLiveRuns && (this.hostCap === undefined || hostLive < this.hostCap.maxLiveRuns)) {
          this.#reserved += 1;
          if (this.hostCap !== undefined) {
            this.hostCap.reserved += 1;
          }
          return this.#ticket();
        }
        if (!waited) {
          waited = true;
          request.report?.('po_team.admission_wait', {
            'team.live_runs': live,
            'team.max_live_runs': request.maxLiveRuns,
          });
        }
        if (this.#now() >= deadline) {
          request.report?.('po_team.admission_timeout', {
            'team.live_runs': live,
            'team.max_live_runs': request.maxLiveRuns,
            duration_ms: this.#now() - waitStartedAt,
          });
          if (this.hostCap !== undefined && hostLive >= this.hostCap.maxLiveRuns) {
            return yield* Effect.fail(
              new AdmissionTimeout({
                message: `No host child slot became available within ${request.timeoutMs}ms: ${hostLive} of at most ${this.hostCap.maxLiveRuns} children are already running across the host.`,
              }),
            );
          }
          return yield* Effect.fail(
            new AdmissionTimeout({
              message: `No child slot became available within ${request.timeoutMs}ms: ${live} of at most ${request.maxLiveRuns} children are already running. Wait for running children to finish, or raise parallel.maxLiveRuns in the subagent config.`,
            }),
          );
        }
        if (this.#wait)
          yield* Effect.tryPromise({
            try: () => this.#wait!(this.#pollIntervalMs),
            catch: (cause) => new PoTeamOperationError({ cause }),
          });
        else {
          const remaining = Math.max(0, deadline - this.#now());
          yield* Deferred.await(changed).pipe(
            Effect.timeoutOption(this.options.subscribe ? remaining : Math.min(remaining, this.#pollIntervalMs)),
          );
          changed = Deferred.makeUnsafe<void>();
        }
      }
    });
  }
  #ticket(): AdmissionTicket {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.#reserved -= 1;
        this.wake?.();
        if (this.hostCap !== undefined) {
          this.hostCap.reserved -= 1;
          this.options.wakeHost?.();
        }
      },
    };
  }
}
