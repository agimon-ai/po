import { Effect, Exit, FiberSet, Latch, Scope, Semaphore } from 'effect';
import { Clock as ClockRef } from 'effect/Clock';

import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import type {
  SessionSwitchAdmission,
  SessionSwitchCoordinator,
  SessionSwitchStatus,
  SessionSwitchValues,
} from '../../schemas/sessionSwitch';
import { switchDecision, switchStep } from '../../schemas/switchMachine';
import { generationContext } from '../../server/generationGate';
import { append, fold } from './execution';
import { Journal, pending, projection, publicWinners, settle, outstanding, recovery } from './journal';
import { member, admissionFacts, sourceKey, keys, SwitchRouting, type SwitchRoutingPolicy } from './ops';
import { storage } from './storage';
import type { Active, Member, Pending, SwitchPorts, SwitchReceipt, SessionSwitchReservation } from './type';
import { worker } from './worker';
export { SwitchCollectCapMs, SwitchQuietMs, SwitchRouting } from './ops';
export type { SwitchPorts, SwitchReceipt, SessionSwitchReservation } from './type';

/** The session owns the scope, not the tool or HTTP request that admitted the operation. */
export const makeSessionSwitch = (ports: SwitchPorts) =>
  Effect.map(SwitchRouting, (policy) => coordinator(ports, policy));
export function createSessionSwitch(ports: SwitchPorts) {
  return Effect.runSync(makeSessionSwitch(ports));
}
function coordinator(ports: SwitchPorts, policy: SwitchRoutingPolicy) {
  const { contextKey } = policy;
  const scope = Scope.makeUnsafe();
  const spawn = Effect.runSync(Scope.provide(scope)(FiberSet.makeRuntime()));
  const gate = Semaphore.makeUnsafe(1);
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const withGate = <T>(fn: () => Promise<T>) =>
    runPoBoundaryPromise(gate.withPermits(1)(Effect.tryPromise({ try: fn, catch: poBoundaryFailure })));
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    ports.clock ? Effect.provideService(effect, ClockRef, ports.clock) : effect;
  const now = () => Effect.runSync(run(ClockRef.use((clock) => clock.currentTimeMillis)));
  const journal = new Journal();
  const listeners = new Set<(status: SessionSwitchStatus) => void>();
  let latest: SwitchReceipt | undefined;
  let active: Active | undefined;
  let admissions = 0;
  let retained: SwitchReceipt | undefined;
  let retry: { members: Member[]; source: string } | undefined;
  const failed = new Set<string>();
  const report = (error: unknown) => {
    try {
      ports.report(error);
    } catch {
      /* Diagnostics must not strand the lease. */
    }
  };
  const publish = (receipt: SwitchReceipt) => {
    latest = structuredClone(receipt);
    for (const listener of listeners)
      try {
        listener(projection(receipt));
      } catch (error) {
        report(error);
      }
  };
  const { save, read, readBack, source, drain } = storage(ports, signal, journal, now);
  const record = async (receipt: SwitchReceipt) => {
    await save(receipt);
    publish(receipt);
  };
  const release = (reservation: SessionSwitchReservation, open: boolean) => {
    try {
      reservation.release(open);
    } catch (error) {
      report(error);
    }
  };
  const failureState = (receipt: SwitchReceipt) => {
    if (!receipt.retryable) delete receipt.canSkipCompaction;
    receipt.failedAxes = [...failed];
    receipt.held = !!receipt.persistenceFailed || (!!failed.size && (ports.interactive ?? receipt.retryable));
    if (failed.size && receipt.phase === 'complete' && receipt.recovery) receipt.held ||= latest?.held;
    else if (failed.size) {
      receipt.phase = 'failed';
      receipt.reason ??= 'Settings could not be applied.';
    }
  };
  const resolve = (next: Pending, base: SessionSwitchValues) => {
    for (const item of next.members) for (const key of keys(item, base)) if (failed.delete(key)) retry = undefined;
  };
  const persistFinal = async (receipt: SwitchReceipt, next: Pending) => {
    failureState(receipt);
    if (!failed.size || receipt.phase !== 'complete') delete receipt.recovery;
    else if (receipt.recovery) {
      if (
        retry &&
        (retry.members.some((item) => item.signal?.aborted) ||
          (await source().then(sourceKey, report)) !== retry.source)
      )
        retry = undefined;
      receipt.recovery.retryable = !!retry;
      if (!retry) delete receipt.recovery.canSkipCompaction;
    }
    try {
      await save(receipt);
    } catch (error) {
      report(error);
      journal.rememberFailure(failed, receipt, next);
      receipt.phase = 'failed';
      delete receipt.recovery;
      receipt.reason = 'Could not save settings status.';
      receipt.retryable = false;
      retry = undefined;
      failureState(receipt);
      // A distinct failure marker, never a retry of the uncertain completion.
      await save(receipt).catch(report);
    }
    journal.terminal(receipt);
    publish(outstanding(receipt));
    settle(next, receipt.phase === 'complete' ? { ...receipt, failedAxes: [] } : receipt);
  };
  async function finish(self: Active, fingerprint: string, success: boolean) {
    if (active !== self) return;
    const { receipt, pending: next, queued, reservation } = self;
    if (self.mutation) await self.mutation.catch(report);
    const outcome = switchStep(self.stage, {
      type: 'finish',
      success,
      persistenceFailed: !!receipt.persistenceFailed,
      cancelled: signal.aborted,
      committing: !!self.committing,
      // Owner writes only run after committing. A sealed summary without a
      // confirmed checkpoint may itself have committed, however.
      uncertainSummary: !!self.sealed && !receipt.checkpoint,
      restricted: next.members.some((item) => item.signal?.aborted || item.approvedPlan),
    });
    const done = outcome.phase === 'complete';
    receipt.phase = outcome.phase;
    receipt.retryable = outcome.decision === 'retryable';
    if (done) resolve(next, self.base);
    else {
      journal.rememberFailure(failed, receipt, next);
      if (receipt.checkpoint) retained = structuredClone(receipt);
      retry = receipt.retryable ? { members: next.members, source: fingerprint } : undefined;
    }
    if (failed.size && ports.readCommitted)
      try {
        receipt.actual = await readBack();
      } catch (error) {
        report(error);
      }
    await persistFinal(receipt, next);
    if (!queued) {
      active = undefined;
      release(reservation, !receipt.held);
      return;
    }
    let lease = reservation;
    try {
      signal.throwIfAborted();
      if (receipt.persistenceFailed) throw new Error('Switch persistence failed.');
      if (reservation.handoff) lease = reservation.handoff(queued.id);
      else {
        release(reservation, false);
        lease = ports.reserve(queued.id);
      }
      await start(queued, await read(), lease);
      if (active === self) active = undefined;
    } catch (error) {
      report(error);
      const interrupted: SwitchReceipt = {
        ...receipt,
        id: queued.id,
        checkpoint: undefined,
        summaryAttempt: undefined,
        queued: undefined,
        phase: 'failed',
        retryable: false,
        from: receipt.queuedFrom ?? {},
        queuedFrom: undefined,
        to: receipt.queued?.to ?? {},
        reason: 'Queued settings were interrupted.',
      };
      journal.rememberFailure(failed, interrupted, queued);
      await persistFinal(interrupted, queued);
      active = undefined;
      release(lease, !interrupted.held);
    }
  }
  async function start(
    next: Pending,
    { base, source }: Awaited<ReturnType<typeof read>>,
    transferred?: SessionSwitchReservation,
    withoutCompaction = false,
  ): Promise<SessionSwitchAdmission> {
    const { target, from, to, runtime, base: live } = fold(base, next.members);
    if (
      withoutCompaction &&
      (!latest?.canSkipCompaction ||
        !ports.interactive ||
        JSON.stringify([from, to]) !== JSON.stringify([latest.from, latest.to]))
    )
      throw new Error('Switch requires compaction.');
    const initial = switchStep('waiting', {
      type: 'begin',
      changed: Object.keys(to).length > 0 || runtime.size > 0,
      approved: next.members.some((item) => !!item.approvedPlan),
    });
    const unchanged = initial.decision === 'unchanged';
    const receipt: SwitchReceipt = {
      id: next.id,
      phase: initial.phase,
      from,
      to,
      authority: next.members[0]!.authority,
      session: ports.session,
      branch: source.branch,
      revision: source.revision,
      retryable: false,
      failedAxes: [...failed],
      held: latest?.held,
      recovery: failed.size && latest ? recovery(latest, transferred ? active : undefined) : undefined,
      batchSize: next.members.length,
      authorities: next.members.map((item) => item.authority),
    };
    let reservation = transferred;
    if (!reservation && (!unchanged || failed.size))
      try {
        reservation = ports.reserve(next.id);
      } catch (error) {
        settle(next, { ...receipt, phase: 'failed' });
        throw error;
      }
    const admission = transferred
      ? next.admission
      : journal.admit(next.admission, unchanged ? 'unchanged' : 'started', next.members, base);
    if (unchanged) {
      resolve(next, base);
      for (const entry of journal.outcomes)
        if (entry.id === next.id && entry.status === 'queued') entry.status = 'unchanged';
      await persistFinal(receipt, next);
      if (!reservation && receipt.persistenceFailed) reservation = ports.reserve(next.id);
      if (reservation) release(reservation, !receipt.held);
      if (receipt.persistenceFailed) throw new Error('Could not save settings status.');
      return admission;
    }
    try {
      await record(receipt);
      signal.throwIfAborted();
    } catch (error) {
      if (!transferred) {
        journal.rememberFailure(failed, receipt, next);
        failureState(receipt);
        // Correlated requests persist this marker with their rejection below.
        if (!next.members.some((item) => item.requestId) && !signal.aborted) await save(receipt).catch(report);
        publish(receipt);
        settle(next, receipt);
        release(reservation!, false);
      }
      throw error;
    }
    const self: Active = {
      pending: next,
      withoutCompaction,
      base: live,
      target,
      receipt,
      reservation: reservation!,
      stage: initial.phase,
      controller: new AbortController(),
      attempt: new AbortController(),
      collapsed: false,
      version: 0,
      quietMs: 0,
      quietUntil: 0,
      capUntil: 0,
      collectCapMs: 0,
      wake: Latch.makeUnsafe(false),
    };
    active = self;
    const fingerprint = sourceKey(source);
    const work = worker(self, ports, fingerprint, retained, withGate, () => record(receipt), policy);
    retained = undefined;
    const task = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(restore(work.pipe(Effect.timeout(ports.timeoutMs ?? 300000))));
        if (Exit.isFailure(exit)) {
          self.controller.abort();
          report(exit.cause);
        }
        yield* Effect.promise(() => withGate(() => finish(self, fingerprint, Exit.isSuccess(exit))));
      }),
    );
    // The durable reservation belongs to the session, not the admitting request.
    generationContext.run(undefined, () => spawn(run(task)));
    return admission;
  }
  async function join(self: Active, item: Member, route: 'queue' | 'join') {
    const { receipt } = self;
    let result: SessionSwitchAdmission;
    if (route === 'queue') {
      const queued = (self.queued ??= pending([]));
      const base = { ...self.base, ...self.target };
      const previous = fold(base, queued.members).target;
      append(queued.members, item);
      const queuedFold = fold(base, queued.members);
      receipt.queuedFrom = queuedFold.target.mode ? { mode: queuedFold.base.mode } : {};
      receipt.queued = { id: queued.id, to: queuedFold.target };
      result = journal.admit(queued.admission, 'queued', [item], { ...base, ...previous });
    } else {
      const list = self.pending.members;
      append(list, item);
      const { base, target, from, to, runtime } = fold(self.base, list);
      self.version++;
      const { decision, phase } = switchStep(
        self.stage,
        Object.keys(to).length || runtime.size ? 'pick' : 'reverse',
        contextKey(receipt.to) !== contextKey(to),
      );
      self.collapsed = decision === 'collapse';
      const superseded = decision === 'supersede';
      result = journal.admit(self.pending.admission, self.collapsed ? 'unchanged' : 'joined', [item], {
        ...base,
        ...self.target,
      });
      self.base = base;
      self.target = target;
      Object.assign(receipt, { from, to, batchSize: list.length, authorities: list.map((entry) => entry.authority) });
      journal.collapse(receipt, runtime);
      if (self.collapsed) result.collapsed = true;
      if (self.collapsed || superseded) {
        self.stage = receipt.phase = phase;
        delete receipt.checkpoint;
        delete receipt.summaryAttempt;
        self.capUntil = now() + self.collectCapMs;
        self.attempt.abort();
      }
      if (self.stage === 'waiting') {
        self.quietUntil = now() + self.quietMs;
        self.wake.openUnsafe();
      }
    }
    try {
      await record(receipt);
    } catch (error) {
      self.controller.abort();
      throw error;
    }
    return result;
  }
  async function rejected(requestId: string | undefined, error: unknown): Promise<never> {
    if (requestId && !signal.aborted) {
      const receipt = active?.receipt ?? latest;
      journal.record({
        id: receipt?.id ?? '',
        requestId,
        status: 'rejected',
        reason: 'Settings request was rejected.',
      });
      if (receipt) await save(receipt).catch(report);
      else
        try {
          const origin = await source();
          await save({
            session: ports.session,
            branch: origin.branch,
            revision: origin.revision,
            authority: 'rejected',
            id: crypto.randomUUID(),
            phase: 'complete',
            retryable: false,
            from: {},
            to: {},
          });
        } catch (fault) {
          report(fault);
        }
    }
    throw error;
  }
  const service: SessionSwitchCoordinator = {
    routeMode: (facts) =>
      switchDecision(active?.stage ?? 'waiting', {
        ...facts,
        type: 'modeIntent',
        supported: facts.supported && policy.allowMode(facts),
      }),
    request: (change) => {
      admissions++;
      return withGate(async () => {
        signal.throwIfAborted();
        journal.assertFresh(change.requestId, active);
        try {
          const item = member(change);
          change.signal?.throwIfAborted();
          if (active) {
            const route = switchDecision(active.stage, admissionFacts(policy, active, item));
            // Wait outside the semaphore rather than attach another choice to an approval.
            if (route === 'handoff') return { handoff: active.pending.admission.settled };
            return await join(active, item, route);
          }
          const snapshot = await read(item);
          change.signal?.throwIfAborted();
          return await start(pending([item]), snapshot);
        } catch (error) {
          return rejected(change.requestId, error);
        }
      })
        .then(async (result) => {
          if (!('handoff' in result)) return result;
          await result.handoff;
          return service.request(change);
        })
        .finally(() => {
          admissions--;
        });
    },
    retry: (id, requestId, withoutCompaction = false) =>
      withGate(async () => {
        signal.throwIfAborted();
        journal.assertFresh(requestId, active);
        try {
          if (active || !retry || !latest?.retryable || latest.id !== id)
            throw new Error('Stale switch. Select settings again.');
          const snapshot = await read();
          if (retry.members.some((item) => item.signal?.aborted) || sourceKey(snapshot.source) !== retry.source)
            throw new Error('Stale switch. Select settings again.');
          const members = retry.members.map((item) => ({ ...item, requestId }));
          return await start(pending(members), snapshot, undefined, withoutCompaction);
        } catch (error) {
          return rejected(requestId, error);
        }
      }),
    dismiss: (id, requestId) =>
      withGate(async () => {
        signal.throwIfAborted();
        journal.assertFresh(requestId, active);
        if (active || latest?.id !== id || latest.phase !== 'failed')
          return rejected(requestId, new Error('Stale switch.'));
        if (latest.resolution && !requestId) return;
        if (requestId) journal.record({ id, requestId, status: latest.resolution ? 'unchanged' : 'accepted' });
        const receipt: SwitchReceipt = {
          ...latest,
          resolution: 'dismissed',
          canSkipCompaction: false,
          failedAxes: [],
          queued: undefined,
          queuedFrom: undefined,
          held: false,
          retryable: false,
          persistenceFailed: false,
        };
        try {
          await save(receipt);
        } catch (error) {
          publish({ ...latest, held: true, persistenceFailed: true, reason: 'Could not save settings status.' });
          return rejected(requestId, error);
        }
        if (!latest.resolution) {
          failed.clear();
          retry = undefined;
          retained = undefined;
          release(ports.reserve(id), true);
        }
        publish(receipt);
      }),
    outcome: (requestId) => structuredClone(journal.outcomes.find((entry) => entry.requestId === requestId)),
    outcomeDetail: (requestId) => journal.detail(requestId),
    revisions: () =>
      Object.fromEntries(Object.entries(publicWinners(journal.winners)).map(([key, value]) => [key, value.revision])),
    isApplying: () => active?.stage === 'applying' && active.pending.id === ports.applicationId(),
    hasActive: () => !!active || admissions > 0,
    cancel: () => active?.controller.abort(),
    current: () => latest && projection(latest),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    service,
    drainWrites: () => Effect.runPromise(drain),
    restore(saved: SwitchReceipt) {
      if (active || saved.session !== ports.session || (saved.seq ?? 0) < journal.seq) return;
      const receipt = journal.resume(saved, failed, ports.interactive);
      retry = undefined;
      retained = receipt.restored && !receipt.resolution ? receipt : undefined;
      if (receipt.held) release(ports.reserve(receipt.id), false);
      publish(receipt);
    },
    async close() {
      shutdown.abort();
      service.cancel();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await withGate(async () => {
        if (active) await finish(active, '', false);
      });
      listeners.clear();
    },
  };
}
