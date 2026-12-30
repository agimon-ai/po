import {
  BACKGROUND_WORK_HOLDING_PROVIDERS,
  PO_LIVE_CALL_WORK_PROVIDER,
  awaitsCompletion,
  type PoBackgroundWorkSnapshot,
} from '@agimon-ai/po-core/backgroundWork';
import type {
  BoundaryLease,
  ReconcilePackageOutcome,
  BoundaryOwnershipRegistry,
  ToolBoundaryExecutionScope,
} from '@agimon-ai/po-core/serverTransaction';
import { Effect, Latch } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';
import { PackageReloadDeferredError } from '../../dataTypes/toolBoundaryHoldErrors';

/** A tool boundary is not a work boundary. Keep the registrations that own
 * accepted work through terminal delivery, even before a child has a run ID. */
export function holdsPackageReload(snapshot: PoBackgroundWorkSnapshot): boolean {
  return (
    snapshot.items.some(({ provider }) => provider === PO_LIVE_CALL_WORK_PROVIDER) ||
    snapshot.errors.some(({ provider }) => BACKGROUND_WORK_HOLDING_PROVIDERS.includes(provider)) ||
    snapshot.items.some((item) => BACKGROUND_WORK_HOLDING_PROVIDERS.includes(item.provider) && awaitsCompletion(item))
  );
}

/** The part of a session runtime a shared reload needs: work that runs between its tool rounds. */
export interface ToolBoundaryRuntime {
  readonly sessionId: string;
  runAtToolBoundary<T>(callback: () => Promise<T>): Promise<T>;
}

/**
 * Runs a shared package swap while every given session is parked at its tool boundary, so no
 * session loses a provider in the middle of a tool round. Each session resumes when the swap
 * settles, failed or not: the swap is one generation, and its `Latch` opens when it ends. A
 * disposed session holds nothing.
 *
 * A tool may itself be waiting on this reload. On timeout release parked sessions without
 * withdrawing any services. A watcher can then recheck fresh packages once the stragglers arrive.
 */
export async function holdAtToolBoundaries<T>(
  runtimes: readonly ToolBoundaryRuntime[],
  mutate: () => Promise<T>,
  options: { timeoutMs: number; onTimeout?: (waiting: number) => void; onReadyAfterTimeout?: () => void },
): Promise<T> {
  const released = Latch.makeUnsafe(false);
  const allArrived = Latch.makeUnsafe(runtimes.length === 0);
  let waiting = runtimes.length;
  let deferred = false;
  const arrive = () => {
    if (--waiting !== 0) return;
    allArrived.openUnsafe();
    if (deferred) options.onReadyAfterTimeout?.();
  };
  const holds = runtimes.map((runtime) => {
    let counted = false;
    const once = () => {
      if (counted) return;
      counted = true;
      arrive();
    };
    return runWithToolBoundaryOwnership(runtime, async () => {
      once();
      await cliHost.run(released.await);
    }).catch(once);
  });
  try {
    await cliHost.run(
      allArrived.await.pipe(
        Effect.timeoutOrElse({
          duration: options.timeoutMs,
          orElse: () => Effect.void,
        }),
      ),
    );
    if (waiting > 0) {
      deferred = true;
      options.onTimeout?.(waiting);
      throw new PackageReloadDeferredError({
        message: `Reload deferred: ${String(waiting)} session(s) still in a tool round. No packages changed.`,
      });
    }
    return await mutate();
  } finally {
    released.openUnsafe();
    if (!deferred) await Promise.all(holds);
  }
}

// Distinct hosts and successive incarnations of a session can share its id.
const scopes = new WeakMap<ToolBoundaryRuntime, ToolBoundaryExecutionScope>();
interface PublicationFrame {
  readonly lease: BoundaryLease;
  active: boolean;
  readonly nested: Set<Promise<unknown>>;
}
const publications = cliHost.asyncContext.create<readonly PublicationFrame[]>();

function executionScope(runtime: ToolBoundaryRuntime): ToolBoundaryExecutionScope {
  const existing = scopes.get(runtime);
  if (existing) return existing;
  let current: BoundaryLease | undefined;
  const ownership: BoundaryOwnershipRegistry = {
    active: (id) => (current?.sessionId === id ? current : undefined),
    async runWithToolBoundaryOwnership(sessionId, work) {
      let chain = Promise.resolve();
      const lease: BoundaryLease = {
        sessionId,
        get publicationChain() {
          return chain;
        },
        publish<T>(callback: () => Promise<T>) {
          if (current !== lease) return Promise.reject(new Error('Tool boundary lease expired'));
          const stack = publications.current() ?? [];
          const parent = stack.find((frame) => frame.active && frame.lease === lease);
          if (parent) {
            const nested = Promise.resolve().then(callback);
            parent.nested.add(nested);
            const settled = () => parent.nested.delete(nested);
            void nested.then(settled, settled);
            return nested;
          }
          const result = chain.then(async () => {
            const frame: PublicationFrame = { lease, active: true, nested: new Set() };
            try {
              return await publications.run([...stack, frame], callback);
            } finally {
              while (frame.nested.size) await Promise.allSettled(frame.nested);
              // Descendant timers inherit async context but not permanent ownership.
              frame.active = false;
            }
          });
          // Failures reach the publisher but cannot poison subsequent work.
          chain = result.then(
            () => undefined,
            () => undefined,
          );
          return result;
        },
      };
      current = lease;
      try {
        return await work(lease);
      } finally {
        // Another publication can arrive while the tail is settling.
        let tail;
        do {
          tail = chain;
          await tail;
        } while (tail !== chain);
        current = undefined;
      }
    },
  };
  const scope: ToolBoundaryExecutionScope = {
    sessionId: runtime.sessionId,
    ownership,
    runAtToolBoundary: (work) => runtime.runAtToolBoundary(work),
  };
  scopes.set(runtime, scope);
  return scope;
}

/** Independent reload and selection requests always queue behind the current owner. */
export function runWithToolBoundaryOwnership<T>(runtime: ToolBoundaryRuntime, work: () => Promise<T>): Promise<T> {
  const scope = executionScope(runtime);
  return scope.runAtToolBoundary(() => scope.ownership.runWithToolBoundaryOwnership(scope.sessionId, work));
}

/** Autonomous mutations join a parked session rather than waiting behind themselves. */
export function publishAtToolBoundary<T>(runtime: ToolBoundaryRuntime, work: () => Promise<T>): Promise<T> {
  const scope = executionScope(runtime);
  const active = scope.ownership.active(scope.sessionId);
  if (active) return active.publish(work);
  return scope.runAtToolBoundary(() =>
    scope.ownership.runWithToolBoundaryOwnership(scope.sessionId, (lease) => lease.publish(work)),
  );
}

/** A queued withdrawal or rollback cannot overwrite a newer generation by the time a round ends. */
export function publishScopeMutation(
  runtime: ToolBoundaryRuntime,
  current: () => { outcomes(names: readonly string[]): readonly ReconcilePackageOutcome[] } | undefined,
  reported: readonly ReconcilePackageOutcome[],
  publish: (outcomes: readonly ReconcilePackageOutcome[]) => Promise<void>,
): Promise<void> {
  return publishAtToolBoundary(runtime, async () => {
    const live = current();
    if (!live) return;
    const serving = new Map(
      live.outcomes(reported.map((item) => item.packageName)).map((item) => [item.packageName, item]),
    );
    const fresh = reported.filter((item) => {
      const now = serving.get(item.packageName);
      return (
        now?.generation === item.generation &&
        now.effectiveBuildIdentity === item.effectiveBuildIdentity &&
        now.effectiveSnapshotRoot === item.effectiveSnapshotRoot
      );
    });
    if (fresh.length) await publish(fresh);
  });
}
