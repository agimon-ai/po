import { Effect, PartitionedSemaphore } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary';
import { generationContext } from './generationGate';
import type { HeadlessHub } from './headlessHubTypes';

const creationSlots = 4;
const waitingSlots = 32;
// Queue a workspace-wide wake burst without increasing concurrent initialization.
const wakeWaitingSlots = 128;
const automaticCreationSlots = 2;
const interactiveQueueReserve = 8;

type CreationTier = 'wake' | 'create' | 'automatic';

interface CreationWaiter {
  readonly sessionId: string;
  readonly workspace: string;
  tier: CreationTier;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
  readonly grant: () => void;
  settled: boolean;
}

class TieredWorkspaceQueue {
  private readonly byWorkspace = new Map<string, CreationWaiter[]>();
  private readonly order: string[] = [];

  enqueue(waiter: CreationWaiter): void {
    let queue = this.byWorkspace.get(waiter.workspace);
    if (queue === undefined) {
      queue = [];
      this.byWorkspace.set(waiter.workspace, queue);
      this.order.push(waiter.workspace);
    }
    queue.push(waiter);
  }

  dequeue(): CreationWaiter | undefined {
    while (this.order.length > 0) {
      const workspace = this.order.shift()!;
      const queue = this.byWorkspace.get(workspace);
      if (queue === undefined || queue.length === 0) {
        this.byWorkspace.delete(workspace);
        continue;
      }
      const waiter = queue.shift()!;
      if (queue.length === 0) {
        this.byWorkspace.delete(workspace);
      } else {
        this.order.push(workspace);
      }
      return waiter;
    }
    return undefined;
  }

  remove(target: CreationWaiter): boolean {
    const queue = this.byWorkspace.get(target.workspace);
    if (queue === undefined) return false;
    const index = queue.indexOf(target);
    if (index === -1) return false;
    queue.splice(index, 1);
    if (queue.length === 0) {
      this.byWorkspace.delete(target.workspace);
      const orderIndex = this.order.indexOf(target.workspace);
      if (orderIndex !== -1) this.order.splice(orderIndex, 1);
    }
    return true;
  }

  extractBySession(sessionId: string): CreationWaiter[] {
    const extracted: CreationWaiter[] = [];
    for (const [workspace, queue] of this.byWorkspace.entries()) {
      const kept: CreationWaiter[] = [];
      for (const waiter of queue) {
        if (waiter.sessionId === sessionId) extracted.push(waiter);
        else kept.push(waiter);
      }
      if (kept.length === 0) {
        this.byWorkspace.delete(workspace);
        const orderIndex = this.order.indexOf(workspace);
        if (orderIndex !== -1) this.order.splice(orderIndex, 1);
      } else if (kept.length !== queue.length) {
        this.byWorkspace.set(workspace, kept);
      }
    }
    return extracted;
  }
}

function classifyTier(trigger: string | undefined): CreationTier {
  if (trigger === 'wake') return 'wake';
  if (trigger === 'boot' || trigger === 'retry') return 'automatic';
  return 'create';
}

/** Hub-local pools. Interrupt only acquisition: active operations must finish before returning capacity. */
export function createHubPermits(lifecycle?: HeadlessHub['lifecycle']) {
  const disposal = new AbortController();
  const watchers = PartitionedSemaphore.makeUnsafe<string>({ permits: 4 });
  const admitted = new Map<string, { attemptId: number; release: () => void }>();
  const queues: Record<CreationTier, TieredWorkspaceQueue> = {
    wake: new TieredWorkspaceQueue(),
    create: new TieredWorkspaceQueue(),
    automatic: new TieredWorkspaceQueue(),
  };
  let activeTotal = 0;
  let activeAutomatic = 0;
  let outstanding = 0;
  let ordinaryOutstanding = 0;

  const canTake = (tier: CreationTier): boolean => {
    if (activeTotal >= creationSlots) return false;
    if (tier === 'automatic' && activeAutomatic >= automaticCreationSlots) return false;
    return true;
  };

  const acquireSlot = (tier: CreationTier): void => {
    activeTotal++;
    if (tier === 'automatic') activeAutomatic++;
  };

  const releaseSlot = (tier: CreationTier): void => {
    activeTotal--;
    if (tier === 'automatic') activeAutomatic--;
  };

  const drain = (): void => {
    while (activeTotal < creationSlots) {
      const next =
        queues.wake.dequeue() ??
        queues.create.dequeue() ??
        (activeAutomatic < automaticCreationSlots ? queues.automatic.dequeue() : undefined);
      if (next === undefined) break;
      next.settled = true;
      next.signal.removeEventListener('abort', next.onAbort);
      acquireSlot(next.tier);
      next.grant();
    }
  };

  const takeCreationSlot = (
    sessionId: string,
    workspace: string,
    tier: CreationTier,
    waiting: AbortSignal,
  ): Promise<CreationTier> => {
    if (canTake(tier)) {
      acquireSlot(tier);
      return Promise.resolve(tier);
    }
    return runPoBoundaryPromise(
      Effect.callback<CreationTier, PoBoundaryFailure>((resume) => {
        const waiter: CreationWaiter = {
          sessionId,
          workspace,
          tier,
          signal: waiting,
          settled: false,
          onAbort: () => {
            if (waiter.settled) return;
            waiter.settled = true;
            queues[waiter.tier].remove(waiter);
            waiting.removeEventListener('abort', waiter.onAbort);
            resume(Effect.fail(poBoundaryFailure(waiting.reason)));
          },
          grant: () => {
            resume(Effect.succeed(waiter.tier));
          },
        };
        if (waiting.aborted) {
          waiter.settled = true;
          resume(Effect.fail(poBoundaryFailure(waiting.reason)));
          return;
        }
        waiting.addEventListener('abort', waiter.onAbort, { once: true });
        queues[tier].enqueue(waiter);
        return Effect.sync(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          queues[waiter.tier].remove(waiter);
          waiting.removeEventListener('abort', waiter.onAbort);
        });
      }),
    );
  };

  const promote = (sessionId: string): boolean => {
    const promoted = [...queues.create.extractBySession(sessionId), ...queues.automatic.extractBySession(sessionId)];
    if (promoted.length === 0) return false;
    for (const waiter of promoted) {
      if (waiter.settled) continue;
      waiter.tier = 'wake';
      queues.wake.enqueue(waiter);
    }
    drain();
    return true;
  };

  const withCreationPermit: HeadlessHub['withCreationPermit'] = async (attempt, workspace, parentId, signal, run) => {
    if (admitted.get(attempt.sessionId)?.attemptId === attempt.id) return run();
    const current = lifecycle?.snapshot(attempt.sessionId);
    const tier = classifyTier(current?.attemptId === attempt.id ? current.trigger : undefined);
    // Wake bursts have their own waiting allowance. They must not consume the
    // entire smaller recovery queue. Keep the graph bound and interactive reserve.
    const reserve = tier === 'automatic' ? interactiveQueueReserve : 0;
    if (
      outstanding >= creationSlots + wakeWaitingSlots - reserve ||
      (tier !== 'wake' && ordinaryOutstanding >= creationSlots + waitingSlots - reserve)
    )
      throw new Error('Session creation queue is full. Retry later.');
    outstanding++;
    if (tier !== 'wake') ordinaryOutstanding++;
    try {
      const waiting = AbortSignal.any([signal, disposal.signal]);
      waiting.throwIfAborted();
      // Yield only the worker slot. The unfinished parent still counts toward the graph bound.
      if (parentId !== undefined) admitted.get(parentId)?.release();
      let grantedTier: CreationTier;
      try {
        grantedTier = await takeCreationSlot(attempt.sessionId, workspace, tier, waiting);
      } catch (error) {
        waiting.throwIfAborted();
        throw error;
      }
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        releaseSlot(grantedTier);
        drain();
      };
      admitted.set(attempt.sessionId, { attemptId: attempt.id, release });
      try {
        waiting.throwIfAborted();
        // Recovery timers can inherit an expired request. Only the current host recovery owns its preparation.
        const latest = lifecycle?.snapshot(attempt.sessionId);
        if (
          latest?.attemptId === attempt.id &&
          (latest.trigger === 'boot' || latest.trigger === 'retry') &&
          generationContext.current()?.kind === 'request'
        ) {
          return await generationContext.run(undefined, run);
        }
        return await run();
      } finally {
        if (admitted.get(attempt.sessionId)?.release === release) admitted.delete(attempt.sessionId);
        release();
      }
    } finally {
      outstanding--;
      if (tier !== 'wake') ordinaryOutstanding--;
    }
  };
  // Each session's watched reload takes its permit in its own partition, so the partitioned pool shares the permits
  // round-robin across sessions and one busy session cannot starve the rest; callers without a key share 'watch'.
  const withWatcherPermit: HeadlessHub['withWatcherPermit'] = async (run, partitionKey = 'watch') => {
    const { signal } = disposal;
    signal.throwIfAborted();
    const caller = generationContext.current();
    if (caller?.kind === 'request' && !caller.scope.active)
      throw new Error('The submitting request is no longer active.');
    await runPoBoundaryPromise(watchers.take(partitionKey, 1), { signal });
    try {
      signal.throwIfAborted();
      // The hub owns admitted reloads even if the request releases while waiting for a permit.
      return await (caller?.kind === 'request' ? generationContext.run(undefined, run) : run());
    } finally {
      await runPoBoundaryPromise(watchers.release(1));
    }
  };
  return { disposal, promote, withCreationPermit, withWatcherPermit };
}
