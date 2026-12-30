/**
 * The lifecycle surface a headless session exposes to plugins (`PoHeadlessSession.lifecycle`).
 *
 * Built on the injected runtime and the shared host CompactionBudget, so plugins such as
 * po-autocompact and po-autostop consume one contract instead of host internals.
 */
import { Effect } from 'effect';

import { poBoundaryFailure, runPoBoundaryPromise } from '../../../schemas/effectBoundary';
import type { PoHeadlessHoldState, PoHeadlessLifecycle } from '../../../schemas/headlessLifecycle';
import { generationContext } from '../../../server/generationGate';
import { type CompactionBudgetShape, makeCompactionBudget } from '../../../services/compactionBudget';
import type { HeadlessSessionState } from './headlessSessionState';

type BeforeDispose = () => void | Promise<void>;

/** Handlers keyed by session state, run before the runtime disposes. */
const beforeDispose = new WeakMap<object, Set<BeforeDispose>>();

/** Host-wide compaction budget shared by every session of this process when no host budget is injected. */
let processBudget: CompactionBudgetShape | undefined;
const defaultBudget = (): CompactionBudgetShape => (processBudget ??= Effect.runSync(makeCompactionBudget(4)));

export interface HeadlessLifecycleDeps {
  readLifecycle(): Promise<{
    operation: { kind: string; status: string } | null;
    paused: boolean;
    holdReason?: 'switch_failed' | 'switch_pending' | 'stopped' | 'paused';
  }>;
  runIfIdle(action: () => void): Promise<boolean>;
  shutdown(): void;
  readonly sessionId: string;
  readonly switchActive?: () => boolean;
  readonly budget?: CompactionBudgetShape;
  readonly disposed: () => boolean;
}

/** The lifecycle surface for one direct headless session, built from its shared state. */
export function sessionLifecycle(shared: HeadlessSessionState): PoHeadlessLifecycle {
  const { runtime, options } = shared;
  return createHeadlessLifecycle(shared, {
    sessionId: runtime.sessionId,
    readLifecycle: () => runtime.readLifecycle(),
    runIfIdle: (action) => runtime.runIfIdle(action),
    shutdown: () => (options.requestShutdown ? options.requestShutdown() : shared.stop()),
    switchActive: () => runtime.settingsSwitch?.hasActive?.() === true,
    disposed: () => shared.disposed,
  });
}

export function createHeadlessLifecycle(owner: object, deps: HeadlessLifecycleDeps): PoHeadlessLifecycle {
  const handlers = beforeDispose.get(owner) ?? new Set<BeforeDispose>();
  beforeDispose.set(owner, handlers);
  const budget = deps.budget ?? defaultBudget();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  handlers.add(() => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
  return {
    async holdState(): Promise<PoHeadlessHoldState> {
      const lifecycle = await deps.readLifecycle();
      const switchGate =
        lifecycle.holdReason === 'switch_pending' ||
        lifecycle.holdReason === 'switch_failed' ||
        deps.switchActive?.() === true;
      const stopped = lifecycle.holdReason === 'stopped';
      const paused = lifecycle.paused && !stopped;
      const state = deps.disposed()
        ? 'Dormant'
        : lifecycle.operation?.status === 'aborting'
          ? 'Aborting'
          : lifecycle.operation?.kind === 'compaction'
            ? 'Compacting'
            : lifecycle.operation
              ? 'Running'
              : switchGate
                ? 'Switching'
                : stopped || paused
                  ? 'Paused'
                  : 'Idle';
      return { stopped, paused, switchGate, state };
    },
    withCompactionPermit(work) {
      const controller = new AbortController();
      return runPoBoundaryPromise(
        budget.withPermit(
          deps.sessionId,
          Effect.tryPromise({ try: () => work(controller.signal), catch: poBoundaryFailure }).pipe(
            Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
          ),
        ),
      );
    },
    scheduleIdle(delayMs, task) {
      if (deps.disposed()) return () => {};
      const timer = setTimeout(
        () => {
          timers.delete(timer);
          // Idle work outlives the request that scheduled it. Never reuse that request's expired lease.
          if (!deps.disposed()) void generationContext.run({ kind: 'background' }, () => Promise.resolve().then(task));
        },
        Math.max(0, delayMs),
      );
      (timer as { unref?: () => void }).unref?.();
      timers.add(timer);
      return () => {
        clearTimeout(timer);
        timers.delete(timer);
      };
    },
    offerEvent() {
      // The lifecycle actor consumes host events directly; plugin events are advisory and lossless to drop here.
    },
    onBeforeDispose(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    shutdownIfIdle() {
      return deps.runIfIdle(() => deps.shutdown());
    },
  };
}

/** Run every before-dispose handler for `owner`; failures are returned, never thrown. */
export async function runBeforeDispose(owner: object): Promise<unknown[]> {
  const handlers = beforeDispose.get(owner);
  beforeDispose.delete(owner);
  const failures: unknown[] = [];
  for (const handler of handlers ?? []) {
    try {
      await handler();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

/** Give every execution context's session the one lifecycle surface this session owns, without touching its getters. */
export function attachSessionLifecycle<A extends unknown[], C extends { session?: object }>(
  context: (...args: A) => C,
  lifecycle: PoHeadlessLifecycle,
): (...args: A) => C {
  return (...args) => {
    const built = context(...args);
    if (built.session !== undefined && !('lifecycle' in built.session))
      Object.defineProperty(built.session, 'lifecycle', { value: lifecycle, enumerable: true });
    return built;
  };
}
