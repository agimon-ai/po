import { Duration, Effect } from 'effect';

import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { PoHeadlessStartupReadinessError } from '../../dataTypes/headlessErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import type {
  PoSessionLifecycle,
  PoSessionLifecycleListener,
  PoSessionLifecycleSnapshot,
  PoSessionLifecycleState,
} from '../../schemas/sessionLifecycle';
import type {
  PoSessionLifecycleAttempt,
  PoSessionLifecycleAuthority,
  PoSessionLifecycleFailure,
  PoSessionLifecycleOptions,
} from './type';

const NEXT: Readonly<Record<PoSessionLifecycleState, readonly PoSessionLifecycleState[]>> = {
  dormant: ['opening', 'paused', 'stopping', 'removed'],
  opening: ['waiting_profile', 'waiting_provider', 'waiting_plugin', 'ready', 'stopping', 'failed', 'dormant'],
  waiting_profile: ['waiting_provider', 'waiting_plugin', 'ready', 'stopping', 'failed', 'dormant'],
  waiting_provider: ['waiting_plugin', 'ready', 'stopping', 'failed', 'dormant'],
  waiting_plugin: ['ready', 'stopping', 'failed', 'dormant'],
  ready: ['stopping', 'failed'],
  stopping: ['dormant', 'removed', 'failed'],
  failed: ['opening', 'dormant', 'paused', 'stopping', 'removed'],
  paused: ['opening', 'dormant', 'stopping', 'removed'],
  removed: [],
};

const OPEN_STATES: readonly PoSessionLifecycleState[] = [
  'opening',
  'waiting_profile',
  'waiting_provider',
  'waiting_plugin',
];
const RETRYABLE_REASONS: readonly unknown[] = [
  'profile_timeout',
  'recovery_timeout',
  'profile_source_failed',
  'profile_changed',
  'provider_not_ready',
  'plugin_not_ready',
];
const TERMINAL_REASONS: readonly unknown[] = ['profile_missing', 'profile_not_applied'];

type Gate = Parameters<PoSessionLifecycle['registerGate']>[1];
interface Entry {
  snapshot: PoSessionLifecycleSnapshot;
  readonly attempt?: PoSessionLifecycleAttempt;
  readonly controller?: AbortController;
  readonly gates: Map<string, Gate>;
  gatesStarted?: true;
}

/** Errors may come from independently bundled plugins. Project only known codes, never their messages. */
function classify(error: unknown): PoSessionLifecycleFailure {
  if (error instanceof Error && 'lifecycleReason' in error && typeof error.lifecycleReason === 'string') {
    // This internal admission tag changes retry policy, not the public lifecycle reason.
    if (error.lifecycleReason === 'workspace_not_ready') return { reason: 'open_failed', retryable: true };
    if (RETRYABLE_REASONS.includes(error.lifecycleReason)) return { reason: error.lifecycleReason, retryable: true };
    if (TERMINAL_REASONS.includes(error.lifecycleReason)) return { reason: error.lifecycleReason, retryable: false };
  }
  return { reason: 'open_failed', retryable: false };
}

export function createPoSessionLifecycle(options: PoSessionLifecycleOptions = {}): PoSessionLifecycleAuthority {
  const entries = new Map<string, Entry>();
  const listeners = new Set<PoSessionLifecycleListener>();
  let nextAttempt = 0;
  let sealed = false;

  const publish = (
    entry: Entry,
    state: PoSessionLifecycleState,
    reason?: string,
    previous?: PoSessionLifecycleState,
  ) => {
    const { sessionId, attemptId, trigger } = entry.snapshot;
    const snapshot = Object.freeze({
      sessionId,
      attemptId,
      state,
      since: new Date().toISOString(),
      ...(trigger === undefined ? {} : { trigger }),
      ...(reason === undefined ? {} : { reason }),
    });
    entry.snapshot = snapshot;
    if (state === 'removed') entries.delete(sessionId);
    else entries.set(sessionId, entry);
    if (listeners.size === 0) return;
    const subscribed = [...listeners];
    queueMicrotask(() => {
      for (const listener of subscribed) {
        if (!listeners.has(listener)) continue;
        try {
          listener(snapshot, previous);
        } catch (error) {
          try {
            options.onError?.(error);
          } catch {
            // If the error reporter fails, the fallback is to continue delivery to the remaining observers.
            continue;
          }
        }
      }
    });
  };

  const move = (entry: Entry, state: PoSessionLifecycleState, reason?: string) => {
    const previous = entry.snapshot.state;
    if (previous === state) return;
    if (!NEXT[previous].includes(state)) throw new Error(`Session cannot go from ${previous} to ${state}.`);
    publish(entry, state, reason, previous);
    if (!OPEN_STATES.includes(state)) entry.gates.clear();
    if (
      (state === 'stopping' || state === 'removed' || state === 'dormant' || state === 'failed') &&
      entry.controller
    ) {
      // A dormant entry outlives its host. Format the reason's stack now: unformatted call sites retain the
      // receivers of every frame that aborted the attempt, which pinned a released runtime in memory.
      const reason = new DOMException('This operation was aborted', 'AbortError');
      Reflect.get(reason, 'stack');
      entry.controller.abort(reason);
    }
  };

  const subscribe = (listener: PoSessionLifecycleListener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const assertOpening = (attempt: PoSessionLifecycleAttempt): Entry => {
    attempt.signal.throwIfAborted();
    const entry = entries.get(attempt.sessionId);
    if (entry?.attempt !== attempt || !OPEN_STATES.includes(entry.snapshot.state))
      throw new Error('The session startup attempt is not current.');
    return entry;
  };

  return {
    snapshot: (sessionId) => entries.get(sessionId)?.snapshot,
    list: () => [...entries.values()].map((entry) => entry.snapshot),
    subscribe,
    rememberDormant(sessionId) {
      if (entries.has(sessionId)) return;
      publish({ snapshot: { sessionId, attemptId: 0, state: 'dormant', since: '' }, gates: new Map() }, 'dormant');
    },
    seal() {
      sealed = true;
    },
    begin(sessionId, trigger, join) {
      if (sealed) throw new Error('The headless hub is closed.');
      const current = entries.get(sessionId);
      if (join !== undefined) {
        if (join.sessionId !== sessionId) throw new Error('Cannot join another session startup.');
        assertOpening(join);
        return join;
      }
      if (current?.snapshot.reason === 'stop_failed') throw new Error(`Session '${sessionId}' did not clean up.`);
      if (current?.snapshot.reason === 'startup_cleanup_failed')
        throw new Error(`Session '${sessionId}' did not clean up after startup.`);
      const previous = current?.snapshot.state;
      if (previous !== undefined && !NEXT[previous].includes('opening'))
        throw new Error(`Session '${sessionId}' cannot open from ${previous}.`);
      const controller = new AbortController();
      const attempt = Object.freeze({ id: ++nextAttempt, sessionId, signal: controller.signal });
      publish(
        {
          snapshot: { sessionId, attemptId: attempt.id, state: 'opening', since: '', trigger },
          attempt,
          controller,
          gates: new Map(),
        },
        'opening',
        undefined,
        previous,
      );
      return attempt;
    },
    transition(sessionId, attemptId, state, reason) {
      const entry = entries.get(sessionId);
      // An absent entry is not implicit dormant. Removal needs no retained tombstone: IDs are never reused.
      if (entry === undefined || entry.snapshot.attemptId !== attemptId) return false;
      move(entry, state, reason);
      return true;
    },
    fail(sessionId, attemptId, error, outcome) {
      const entry = entries.get(sessionId);
      if (entry === undefined || entry.snapshot.attemptId !== attemptId) return;
      const { state } = entry.snapshot;
      if (!OPEN_STATES.includes(state) && state !== 'ready') return;
      if (outcome.cancelled) {
        if (state === 'ready') move(entry, 'stopping', 'cancelled');
        move(entry, 'dormant', 'cancelled');
      } else move(entry, 'failed', classify(error).reason);
      if (!outcome.recorded && entries.get(sessionId) === entry) move(entry, 'removed', 'not_recorded');
    },
    classify,
    opening(sessionId) {
      const entry = entries.get(sessionId);
      return entry && OPEN_STATES.includes(entry.snapshot.state) ? entry.attempt : undefined;
    },
    sessionView(attempt, own) {
      return {
        snapshot() {
          const entry = entries.get(attempt.sessionId);
          return entry?.attempt === attempt ? entry.snapshot : undefined;
        },
        subscribe(listener) {
          const dispose = subscribe((current, previous) => {
            if (current.sessionId === attempt.sessionId && current.attemptId === attempt.id)
              listener(current, previous);
          });
          own?.(dispose);
          return dispose;
        },
        registerGate(id, ready) {
          const entry = assertOpening(attempt);
          if (entry.gatesStarted) throw new Error('Session startup gates have already started.');
          if (!/^[a-z0-9][a-z0-9._/-]{0,63}$/u.test(id)) throw new Error('Invalid session startup gate id.');
          if (entry.gates.has(id)) throw new Error(`Session startup gate '${id}' is already registered.`);
          entry.gates.set(id, ready);
          const dispose = () => {
            if (entry.gates.get(id) === ready) entry.gates.delete(id);
          };
          own?.(dispose);
          return dispose;
        },
      };
    },
    async runGates(attempt, signal) {
      const entry = assertOpening(attempt);
      signal?.throwIfAborted();
      if (entry.gatesStarted) throw new Error('Session startup gates have already started.');
      entry.gatesStarted = true;
      const gates = [...entry.gates.values()];
      if (gates.length === 0) return;
      move(entry, 'waiting_plugin', 'plugin_pending');
      const deadline = new AbortController();
      const waitSignal = AbortSignal.any(
        signal ? [attempt.signal, signal, deadline.signal] : [attempt.signal, deadline.signal],
      );
      const timeoutMs = options.gateTimeoutMs ?? 10_000;
      const waitGates = Effect.tryPromise({
        try: () =>
          Promise.all(
            gates.map(async (gate) => {
              waitSignal.throwIfAborted();
              await gate(waitSignal);
            }),
          ),
        catch: poBoundaryFailure,
      });
      const deadlineAbort = Effect.sleep(Duration.millis(timeoutMs)).pipe(
        Effect.andThen(
          Effect.sync(() => deadline.abort(new DOMException('Session startup gate timed out.', 'TimeoutError'))),
        ),
        Effect.andThen(Effect.fail(new PoHeadlessStartupReadinessError({ reason: 'plugin' }))),
      );
      let onAbort: (() => void) | undefined;
      const aborted = Effect.callback<never, PoBoundaryFailure>((resume) => {
        let done = false;
        onAbort = () => {
          if (done) return;
          done = true;
          resume(Effect.fail(poBoundaryFailure(waitSignal.reason)));
        };
        if (waitSignal.aborted) onAbort();
        else waitSignal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await runPoBoundaryPromise(
          Effect.raceFirst(waitGates, Effect.raceFirst(aborted, deadlineAbort)).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (onAbort) waitSignal.removeEventListener('abort', onAbort);
              }),
            ),
          ),
        );
        assertOpening(attempt);
        signal?.throwIfAborted();
      } catch (error) {
        deadline.abort();
        attempt.signal.throwIfAborted();
        signal?.throwIfAborted();
        // Keep known startup admission outcomes, but never forward plugin-owned text or causes.
        const { reason } = classify(error);
        throw new PoHeadlessStartupReadinessError({
          reason:
            reason === 'provider_not_ready' ? 'provider' : reason === 'profile_not_applied' ? 'selection' : 'plugin',
        });
      }
    },
  };
}
