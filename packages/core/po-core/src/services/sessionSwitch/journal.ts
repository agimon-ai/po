import { Deferred, Effect } from 'effect';

import type {
  SessionSwitchAdmission,
  SessionSwitchOutcome,
  SessionSwitchStatus,
  SessionSwitchWinners,
  SessionSwitchValues,
} from '../../schemas/sessionSwitch';
import { keys, deriveOps } from './ops';
import type { Active, Member, OutcomeDetail, Pending, SwitchReceipt } from './type';

export function pending(members: Member[]): Pending {
  const deferred = Deferred.makeUnsafe<SessionSwitchStatus>();
  const id = crypto.randomUUID();
  return {
    id,
    members,
    deferred,
    admission: { id, status: 'accepted', settled: Effect.runPromise(Deferred.await(deferred)) },
  };
}
export function settle(next: Pending, receipt: SwitchReceipt) {
  Effect.runSync(Deferred.succeed(next.deferred, projection(receipt)));
}
export function recovery(receipt: SwitchReceipt, transferred?: Active) {
  // A transferred lease follows an uncertain write as one unresolved handoff.
  if (transferred?.committing && transferred.receipt.phase === 'failed') return;
  const { id, from, to, reason, retryable, restored, compactionFailed, canSkipCompaction } = receipt;
  return { id, from, to, reason, retryable, restored, compactionFailed, canSkipCompaction };
}
/** Keep the prompt decision visible without attributing its failure to this batch. */
export function outstanding(receipt: SwitchReceipt): SwitchReceipt {
  if (receipt.phase !== 'complete' || !receipt.recovery || !receipt.failedAxes?.length) return receipt;
  return {
    ...receipt,
    ...receipt.recovery,
    phase: 'failed',
    recovery: undefined,
    checkpoint: undefined,
    summaryAttempt: undefined,
  };
}

const visible = (key: string) => !key.startsWith('runtime:');
export function publicWinners(winners: SessionSwitchWinners) {
  return Object.fromEntries(Object.entries(winners).filter(([key]) => visible(key)));
}

export function projection(receipt: SwitchReceipt): SessionSwitchStatus {
  const {
    id,
    phase,
    from,
    to,
    retryable,
    compactionFailed,
    canSkipCompaction,
    winners,
    queued,
    failedAxes,
    held,
    reason,
    actual,
    resolution,
    restored,
    persistenceFailed,
    timestamp,
  } = receipt;
  return structuredClone({
    id,
    phase,
    from,
    to,
    retryable,
    compactionFailed,
    canSkipCompaction,
    winners: winners && publicWinners(winners),
    queued,
    failedAxes: failedAxes?.filter(visible),
    held,
    reason,
    actual,
    resolution,
    restored,
    persistenceFailed,
    timestamp,
  });
}

export class Journal {
  winners: SessionSwitchWinners = {};
  outcomes: SessionSwitchOutcome[] = [];
  private details = new Map<string, OutcomeDetail>();
  seq = 0;
  rememberFailure(failed: Set<string>, receipt: SwitchReceipt, next: Pending) {
    const changed = keys({ from: receipt.from, ops: deriveOps(receipt.from, receipt.to, {}) });
    const axes = new Set(changed.length ? changed : next.members.flatMap((item) => keys(item, receipt.from)));
    for (const item of next.members) {
      if (!item.runtimeIntent) continue;
      const entry = this.outcomes.find((outcome) => outcome.requestId === item.requestId);
      if (entry?.status === 'superseded' || entry?.status === 'unchanged') continue;
      if (item.runtimeApplied && !receipt.persistenceFailed) {
        for (const key of keys(item, receipt.from)) axes.delete(key);
      } else axes.add(item.runtimeIntent.key);
    }
    for (const key of axes) failed.add(key);
    const requests = new Set(next.members.map((item) => item.requestId ?? next.id));
    this.invalidate(new Set([...axes].filter((key) => requests.has(this.winners[key]?.requestId ?? ''))));
  }
  assertFresh(requestId: string | undefined, active?: Active) {
    if (requestId === undefined) return;
    const matches = (batch: Pending | undefined) =>
      batch?.id === requestId || batch?.members.some((item) => item.requestId === requestId);
    if (
      !requestId ||
      matches(active?.pending) ||
      matches(active?.queued) ||
      this.outcomes.some((entry) => entry.requestId === requestId)
    )
      throw new Error('Duplicate or invalid switch request id.');
  }
  detail(requestId: string) {
    const entry = this.outcomes.find((item) => item.requestId === requestId);
    if (!entry) return;
    const detail = this.details.get(requestId) ?? { failedAxes: [], collapsed: false };
    return structuredClone({ ...entry, ...detail });
  }
  terminal(receipt: SwitchReceipt, details = this.details) {
    for (const entry of this.outcomes) {
      if (entry.id !== receipt.id || entry.status === 'rejected') continue;
      details.set(entry.requestId, {
        terminalPhase: receipt.phase === 'complete' ? 'complete' : 'failed',
        failedAxes: receipt.phase === 'complete' ? [] : [...(receipt.failedAxes ?? [])],
        collapsed: this.details.get(entry.requestId)?.collapsed ?? false,
      });
    }
  }
  resume(saved: SwitchReceipt, failed: Set<string>, interactive?: boolean) {
    const receipt = outstanding(structuredClone(saved));
    this.restore(receipt);
    failed.clear();
    const interrupted =
      !!receipt.held ||
      !!receipt.queued ||
      receipt.phase !== 'complete' ||
      receipt.failedAxes?.length ||
      receipt.persistenceFailed;
    if (interrupted && !receipt.resolution) {
      this.interrupt(receipt, failed);
      receipt.phase = 'failed';
      receipt.restored = true;
      receipt.reason ??= 'Settings change was interrupted.';
      receipt.failedAxes = [...failed];
      receipt.held = receipt.persistenceFailed || interactive !== false;
    }
    receipt.retryable = false;
    delete receipt.canSkipCompaction;
    return receipt;
  }
  restore(receipt: SwitchReceipt) {
    this.seq = receipt.seq ?? 0;
    this.winners = publicWinners(structuredClone(receipt.winners ?? {}));
    this.outcomes = structuredClone(receipt.outcomes ?? []).slice(-64);
    for (const entry of this.outcomes) if (entry.winners) entry.winners = publicWinners(entry.winners);
    this.details.clear();
    for (const { requestId, ...detail } of receipt.details ?? []) this.details.set(requestId, detail);
    for (const values of [receipt.from, receipt.to, receipt.actual, receipt.queued?.to, receipt.queuedFrom])
      if (values) for (const key of Object.keys(values)) if (!visible(key)) Reflect.deleteProperty(values, key);
    receipt.failedAxes = receipt.failedAxes?.filter(visible);
    receipt.winners = this.winners;
  }
  record(entry: SessionSwitchOutcome) {
    this.outcomes = this.outcomes.filter((old) => old.requestId !== entry.requestId).slice(-63);
    this.outcomes.push(entry);
    for (const key of this.details.keys())
      if (!this.outcomes.some((item) => item.requestId === key)) this.details.delete(key);
    if (entry.status === 'rejected')
      this.details.set(entry.requestId, { terminalPhase: 'failed', failedAxes: [], collapsed: false });
  }
  admit(
    admission: SessionSwitchAdmission,
    disposition: NonNullable<SessionSwitchAdmission['disposition']>,
    members: Member[],
    base: SessionSwitchValues,
  ): SessionSwitchAdmission {
    const { id } = admission;
    const winners: SessionSwitchWinners = {};
    for (const item of members) {
      const requestId = item.requestId ?? id;
      for (const key of keys(item, base)) {
        const previous = this.winners[key];
        const winner = { requestId, revision: (previous?.revision ?? 0) + 1 };
        this.winners[key] = winner;
        winners[key] = winner;
        if (previous && previous.requestId !== requestId) {
          const old = this.outcomes.find((entry) => entry.requestId === previous.requestId);
          if (
            old &&
            old.id === id &&
            !Object.values(this.winners).some((value) => value.requestId === previous.requestId)
          )
            old.status = 'superseded';
        }
      }
      if (item.requestId)
        this.record({
          id,
          requestId,
          status: disposition === 'started' ? 'accepted' : disposition,
          winners: publicWinners(winners),
        });
    }
    return {
      ...admission,
      disposition,
      status: disposition === 'unchanged' ? 'unchanged' : 'accepted',
      winners: structuredClone(publicWinners(winners)),
    };
  }
  /** Invalidate prompts sent for an intended value that did not take effect. */
  invalidate(axes: Iterable<string>) {
    for (const axis of axes) {
      const winner = this.winners[axis];
      if (winner) this.winners[axis] = { ...winner, revision: winner.revision + 1 };
    }
  }
  collapse(receipt: SwitchReceipt, runtime: Map<string, Member>) {
    const changed = new Set(keys({ from: receipt.from, ops: deriveOps(receipt.from, receipt.to, {}) }));
    for (const entry of this.outcomes) {
      if (entry.id === receipt.id && !Object.keys(receipt.to).length && !runtime.size)
        this.details.set(entry.requestId, { failedAxes: [], collapsed: true });
      if (
        entry.id !== receipt.id ||
        [...runtime.values()].some((item) => item.requestId === entry.requestId) ||
        entry.status === 'superseded' ||
        entry.status === 'rejected'
      )
        continue;
      if (
        !Object.keys(entry.winners ?? {}).some(
          (key) => changed.has(key) && this.winners[key]?.requestId === entry.requestId,
        )
      )
        entry.status = 'unchanged';
    }
  }
  interrupt(receipt: SwitchReceipt, failed: Set<string>) {
    for (const key of receipt.failedAxes ?? []) failed.add(key);
    const unfinished = new Set<string>();
    if (receipt.phase !== 'complete' && (receipt.phase !== 'failed' || !failed.size))
      for (const key of keys({ ops: deriveOps(receipt.from, receipt.to, {}), from: receipt.from }))
        (receipt.phase === 'failed' ? failed : unfinished).add(key);
    if (receipt.queued) {
      const from = receipt.queuedFrom ?? { ...receipt.from, ...receipt.to };
      for (const key of keys({ ops: deriveOps(from, receipt.queued.to, {}), from })) unfinished.add(key);
    }
    this.invalidate(unfinished);
    receipt.winners = structuredClone(publicWinners(this.winners));
    for (const key of unfinished) failed.add(key);
    const interrupted = { ...receipt, phase: 'failed' as const, failedAxes: [...failed] };
    if (receipt.phase !== 'failed' && receipt.phase !== 'complete') this.terminal(interrupted);
    if (receipt.queued) this.terminal({ ...interrupted, id: receipt.queued.id });
  }
  attach(receipt: SwitchReceipt) {
    receipt.seq = ++this.seq;
    receipt.winners = structuredClone(publicWinners(this.winners));
    receipt.outcomes = structuredClone(this.outcomes);
    const details = new Map(this.details);
    if (receipt.phase === 'failed' || receipt.phase === 'complete') this.terminal(receipt, details);
    receipt.details = Array.from(details, ([requestId, detail]) => ({ requestId, ...detail }));
  }
}
