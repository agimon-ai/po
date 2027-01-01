import type { TaskObligationIntent, TaskObligationService } from '@agimon-ai/po-core/hubChannel';

import type { Task, TaskOutcomeObligation as Obligation } from '../../models/task';
import { isBlocked } from '../../models/taskGraph';
import { isStanding } from '../../models/timebox';
import { applyTaskMutation, formatUpsertFailure } from '../reducer';
import type { TaskStore } from '../taskStore';

type Key = { taskId: number; dispatchKey: string };
export type { TaskObligationIntent, TaskObligationService } from '@agimon-ai/po-core/hubChannel';

export function newObligation(
  { dispatchKey, kind, expectedOutcome, followUpAt, dueAt, targetSessionId }: TaskObligationIntent,
  now: string,
): Obligation {
  if (
    !dispatchKey.trim() ||
    !expectedOutcome.trim() ||
    !Number.isFinite(Date.parse(followUpAt)) ||
    (dueAt !== undefined && !Number.isFinite(Date.parse(dueAt)))
  )
    throw new Error('Invalid obligation intent.');
  return {
    obligationId: dispatchKey,
    dispatchKey,
    kind,
    expectedOutcome,
    followUpAt,
    ...(dueAt ? { dueAt } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    state: 'pending_dispatch',
    deliveryState: 'pending',
    createdAt: now,
    updatedAt: now,
  };
}

function terminal(o: Obligation) {
  return o.state === 'verified' || o.state === 'cancelled' || o.state === 'reassigned';
}

type Signal = 'uncertain' | 'admitted' | 'returned' | 'cancelled' | 'blocked' | 'reassigned';
function advance(o: Obligation, signal: Signal, now: string): Obligation {
  if (terminal(o)) return o;
  if (signal === 'uncertain' || signal === 'admitted') {
    if (o.state !== 'pending_dispatch' || o.deliveryState === signal) return o;
    return {
      ...o,
      deliveryState: signal,
      state: signal === 'admitted' ? 'awaiting_return' : 'pending_dispatch',
      updatedAt: now,
    };
  }
  if (signal === 'returned')
    return o.state === 'review_ready' ? o : { ...o, state: 'review_ready', deliveryState: 'admitted', updatedAt: now };
  return { ...o, state: signal, updatedAt: now };
}

/** Apply inside the delegation write so a crash cannot split the child result and its review. */
export function delegationOutcome(task: Task, requestId: string, signal: Signal, now: string): Task {
  if (isStanding(task)) return task;
  const rows = task.outcomeObligations ?? [];
  const existing = rows.find((o) => o.dispatchKey === requestId);
  // A legacy in-flight assignment may predate persisted intents.
  const row =
    existing ??
    newObligation(
      { taskId: task.id, dispatchKey: requestId, kind: 'subagent', expectedOutcome: task.subject, followUpAt: now },
      task.delegation?.startedAt ?? now,
    );
  const next = advance(row, signal, now);
  if (next === existing) return task;
  return { ...task, outcomeObligations: existing ? rows.map((o) => (o === existing ? next : o)) : [...rows, next] };
}

export function createTaskObligationService(
  store: TaskStore,
  available: () => boolean,
  maxTasks?: number,
): TaskObligationService {
  function check() {
    if (!available()) throw new Error('Task session unavailable.');
  }
  async function update(
    { taskId, dispatchKey }: Key,
    change: (o: Obligation, now: string) => Obligation,
    confirmEvidence?: string,
  ) {
    check();
    const { value } = await store.mutate<Obligation>((doc, corrupt) => {
      check();
      if (corrupt) throw corrupt;
      const task = doc.tasks.find((t) => t.id === taskId);
      const rows = task?.outcomeObligations;
      const row = rows?.find((o) => o.dispatchKey === dispatchKey);
      if (!task || !rows || !row || task.status === 'deleted' || isStanding(task) || task.binding)
        throw new Error('Outcome obligation unavailable.');
      // Cancelling a sibling never completes the task. An explicit repeat verification
      // with the original evidence can commit once the remaining work is resolved.
      const confirm =
        row.state === 'verified' &&
        !!confirmEvidence &&
        row.evidenceRef === confirmEvidence &&
        task.status !== 'completed' &&
        rows.every(terminal);
      if (terminal(row) && !confirm) return { value: row };
      const now = new Date().toISOString();
      const next = confirm ? row : change(row, now);
      if (next === row && !confirm) return { value: row };
      const outcomeObligations = rows.map((o) => (o === row ? next : o));
      const verified = next.state === 'verified';
      const complete = verified && outcomeObligations.every(terminal);
      if (complete && isBlocked(doc.tasks, task)) throw new Error('Task dependencies still open.');
      const updated: Task = {
        ...task,
        outcomeObligations,
        updatedAt: now,
        ...(complete ? { status: 'completed' } : {}),
      };
      return {
        value: next,
        document: { ...doc, tasks: doc.tasks.map((t) => (t === task ? updated : t)) },
        ...(verified ? { verifiedDispatchKey: dispatchKey } : {}),
      };
    });
    return structuredClone(value);
  }
  const signal = (key: Key, s: Signal) => update(key, (o, now) => advance(o, s, now));
  return {
    async recordIntent(input) {
      check();
      const { taskId, dispatchKey } = input;
      const intent = newObligation(input, new Date().toISOString());
      const { value } = await store.mutate<{ taskId: number; created: boolean; obligation: Obligation }>(
        (doc, corrupt) => {
          check();
          if (corrupt) throw corrupt;
          for (const t of doc.tasks) {
            const previous = t.outcomeObligations?.find((o) => o.dispatchKey === dispatchKey);
            if (!previous) continue;
            if (
              (taskId !== undefined && t.id !== taskId) ||
              previous.kind !== intent.kind ||
              previous.expectedOutcome !== intent.expectedOutcome ||
              previous.targetSessionId !== intent.targetSessionId
            )
              throw new Error('Dispatch key already bound.');
            return { value: { taskId: t.id, created: false, obligation: previous } };
          }
          // Create the owning task under the same lock as the dispatch claim.
          if (taskId === undefined) {
            if (intent.kind === 'subagent') throw new Error('Subagent assignment requires a task.');
            const result = applyTaskMutation(
              doc,
              'upsert',
              {
                tasks: [{ subject: intent.expectedOutcome, status: 'in_progress' }],
              },
              intent.createdAt,
              maxTasks,
            );
            if (result.op.kind !== 'upsert') throw new Error('Cannot create outcome task.');
            if (result.op.failed) throw new Error(formatUpsertFailure(result.op));
            doc = result.document;
          }
          const task = doc.tasks.find((t) => t.id === (taskId ?? doc.nextId - 1));
          if (!task || task.status === 'deleted' || task.status === 'completed' || isStanding(task) || task.binding)
            throw new Error('Open non-standing task required.');
          const updated = {
            ...task,
            updatedAt: intent.createdAt,
            outcomeObligations: [...(task.outcomeObligations ?? []), intent],
          };
          return {
            value: { taskId: task.id, created: true, obligation: intent },
            document: { ...doc, tasks: doc.tasks.map((t) => (t === task ? updated : t)) },
          };
        },
      );
      return structuredClone(value);
    },
    markUncertain: (key) => signal(key, 'uncertain'),
    confirmAdmitted: (key) => signal(key, 'admitted'),
    markReturnReceived: (key) => signal(key, 'returned'),
    cancel: (key) => signal(key, 'cancelled'),
    reassign: (key) => signal(key, 'reassigned'),
    async reconcilePending(lookup, kinds) {
      check();
      const doc = await store.readFresh();
      for (const task of doc.tasks)
        for (const row of task.outcomeObligations ?? []) {
          if (task.status === 'deleted' || (kinds && !kinds.includes(row.kind))) continue;
          if (row.state !== 'pending_dispatch' && row.state !== 'awaiting_return') continue;
          check();
          const { dispatchKey, kind } = row;
          const match = await Promise.resolve()
            .then(() => lookup(dispatchKey, kind))
            .catch(() => undefined);
          await signal(
            { taskId: task.id, dispatchKey },
            match?.dispatchKey === dispatchKey ? match.state : 'uncertain',
          );
        }
    },
    recordReview: (input) =>
      update(input, (o, now) => {
        if (!input.reviewBucket.trim() || !Number.isFinite(Date.parse(input.followUpAt)))
          throw new Error('Invalid review.');
        return {
          ...o,
          reviewBucket: input.reviewBucket,
          lastCheckedAt: now,
          followUpAt: input.followUpAt,
          updatedAt: now,
        };
      }),
    verify: (input) =>
      update(
        input,
        (o, now) => {
          if (
            typeof input.passed !== 'boolean' ||
            o.state !== 'review_ready' ||
            o.deliveryState !== 'admitted' ||
            !input.evidenceRef.trim()
          )
            throw new Error('Returned result and verification evidence required.');
          return {
            ...o,
            state: input.passed === true ? 'verified' : 'blocked',
            evidenceRef: input.evidenceRef,
            lastCheckedAt: now,
            updatedAt: now,
          };
        },
        input.passed === true ? input.evidenceRef : undefined,
      ),
  };
}
