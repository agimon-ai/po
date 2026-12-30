/**
 * Pure derivation of task graph signals, opportunities, and domain-scoped
 * suppressions for `@agimon-ai/po-task`.
 *
 * Reads only active task graph state: never parses rendered context text,
 * never duplicates `timeboxWake` scheduling, and keeps `Task.metadata.objectiveId`
 * and protected routine bindings strictly typed and separate from `po-goal`,
 * `ProfileObjective`, or Org Chart seats.
 */

import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceOpportunity,
  type IntelligenceReference,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import { taskProgress, type Task, type TaskDocument } from '../../models/task';
import { activeOrder, deriveBlocks } from '../../models/taskGraph';
import { isStanding, runsInWindow, timeboxBucket, timeboxWindow } from '../../models/timebox';
import {
  delegationRef,
  isDelegationActive,
  objectiveLinkRef,
  readObjectiveId,
  routineBindingRef,
  taskCorrelations,
  taskRef,
  taskRevision,
  throwIfAborted,
  truncate,
} from './authority';

const DEFAULT_TTL_MS = 5 * 60_000;

export interface DerivedTaskContributions {
  readonly signals: IntelligenceSignal[];
  readonly suppressions: IntelligenceSuppression[];
  readonly opportunities: IntelligenceOpportunity[];
}

interface EnvelopeFactory {
  (
    id: string,
    revision: string,
    references: IntelligenceReference[],
    correlationKeys?: TypedCorrelationKey[],
    expiresAt?: string,
  ): {
    version: typeof PO_INTELLIGENCE_SCHEMA_VERSION;
    id: string;
    revision: string;
    observedAt: string;
    expiresAt: string;
    audience: IntelligenceAudience;
    references: IntelligenceReference[];
    correlationKeys?: TypedCorrelationKey[];
  };
}

interface TaskItemContext {
  readonly docRev: number;
  readonly task: Task;
  readonly subject: string;
  readonly rev: string;
  readonly nowMs: number;
  readonly ready: boolean;
  readonly unblocksCount: number;
  readonly openBlockerIds: readonly number[];
  readonly directDependents: readonly number[];
  readonly taskById: ReadonlyMap<number, Task>;
  readonly standing: boolean;
  readonly satisfied: boolean;
  readonly delegationActive: boolean;
  readonly window: ReturnType<typeof timeboxWindow> | undefined;
  readonly windowEndIso: string | undefined;
  readonly itemExpiresAt: string;
  readonly baseRef: IntelligenceReference;
  readonly bindRef: IntelligenceReference | undefined;
  readonly objRef: IntelligenceReference | undefined;
  readonly delRef: IntelligenceReference | undefined;
  readonly objectiveId: string | undefined;
  readonly refs: IntelligenceReference[];
  readonly correlations: TypedCorrelationKey[] | undefined;
  readonly makeEnvelope: EnvelopeFactory;
}

function appendStateSignals(ctx: TaskItemContext, out: DerivedTaskContributions, evidenceIds: string[]): void {
  const { task, subject, rev, refs, correlations, itemExpiresAt, makeEnvelope } = ctx;
  if (ctx.ready) {
    const id = `po-task:signal:ready:${task.id}`;
    evidenceIds.push(id);
    const leverageNote = ctx.unblocksCount > 0 ? ` (unblocks ${ctx.unblocksCount})` : '';
    out.signals.push({
      ...makeEnvelope(id, rev, refs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.ready',
      state: 'ready',
      summary: `Task #${task.id} "${subject}" is ready${leverageNote}.`,
      ...(ctx.unblocksCount > 0 ? { measurement: { value: ctx.unblocksCount, unit: 'downstream-tasks' } } : {}),
      ...(ctx.window
        ? {
            window: {
              startAt: new Date(ctx.window.start).toISOString(),
              endAt: new Date(ctx.window.end).toISOString(),
            },
          }
        : {}),
    });
    return;
  }

  if (task.status === 'failed' && ctx.unblocksCount > 0) {
    const id = `po-task:signal:blocker-failed:${task.id}`;
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, rev, refs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.blocker.failed',
      state: 'failed-blocker',
      summary: `Failed task #${task.id} "${subject}" blocks ${ctx.unblocksCount} downstream.`,
      measurement: { value: ctx.unblocksCount, unit: 'downstream-tasks' },
    });
    return;
  }

  if (task.status === 'failed') {
    const id = `po-task:signal:failed:${task.id}`;
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, rev, refs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.failed',
      state: 'failed',
      summary: `Task #${task.id} "${subject}" failed.`,
    });
    return;
  }

  if (ctx.openBlockerIds.length > 0 && task.status === 'pending') {
    const id = `po-task:signal:blocked:${task.id}`;
    evidenceIds.push(id);
    const blockerRefs = ctx.openBlockerIds
      .map((blockerId) => ctx.taskById.get(blockerId))
      .filter((blocker): blocker is Task => blocker !== undefined)
      .map((blocker) => taskRef(ctx.docRev, blocker));
    out.signals.push({
      ...makeEnvelope(id, rev, [...refs, ...blockerRefs], correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.blocked',
      state: 'blocked',
      summary: `Task #${task.id} "${subject}" blocked by ${ctx.openBlockerIds.map((b) => `#${b}`).join(', ')}.`,
      measurement: { value: ctx.openBlockerIds.length, unit: 'open-blockers' },
    });
    out.suppressions.push({
      ...makeEnvelope(`po-task:suppression:blocked:${task.id}`, rev, [ctx.baseRef], correlations, itemExpiresAt),
      kind: 'suppression',
      targetRefs: [ctx.baseRef],
      reason: 'waiting-on-dependency',
      until: itemExpiresAt,
      invalidatedBy: blockerRefs.length > 0 ? blockerRefs : [ctx.baseRef],
    });
    return;
  }

  if (task.status === 'in_progress') {
    const id = `po-task:signal:in-progress:${task.id}`;
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, rev, refs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.in-progress',
      state: 'in_progress',
      summary: `Task #${task.id} "${subject}" is in progress.`,
    });
  }
}

function appendTimeboxSignal(ctx: TaskItemContext, out: DerivedTaskContributions, evidenceIds: string[]): void {
  const { task, subject, rev, refs, correlations, itemExpiresAt, window, windowEndIso, makeEnvelope } = ctx;
  if (!task.timebox || !window) return;

  const id = `po-task:signal:timebox:${task.id}`;
  evidenceIds.push(id);
  const windowField = {
    startAt: new Date(window.start).toISOString(),
    endAt: new Date(window.end).toISOString(),
  };

  if (!ctx.standing) {
    const bucket = timeboxBucket(task.timebox, window, ctx.nowMs);
    out.signals.push({
      ...makeEnvelope(id, rev, refs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.timebox',
      state: bucket,
      summary: `Timeboxed task #${task.id} "${subject}" is "${bucket}".`,
      window: windowField,
    });
    return;
  }

  const progress = taskProgress(task, ctx.nowMs);
  const count = progress?.count ?? runsInWindow(task, window.counter);
  const target = task.timebox.target ?? 0;
  const due = Math.max(0, target - count);
  const state = ctx.satisfied ? 'satisfied' : ctx.nowMs >= window.start ? 'due' : 'scheduled';
  out.signals.push({
    ...makeEnvelope(id, rev, refs, correlations, itemExpiresAt),
    kind: 'signal',
    signalType: 'task.timebox',
    state,
    summary: `Standing task #${task.id} "${subject}" is ${state} (${count}/${target}).`,
    measurement: { value: count, target, completed: count, required: due, unit: 'runs' },
    window: windowField,
  });

  if (ctx.satisfied) {
    const targetRefs = [ctx.baseRef, ...(ctx.bindRef ? [ctx.bindRef] : [])];
    const until = windowEndIso ?? itemExpiresAt;
    out.suppressions.push({
      ...makeEnvelope(`po-task:suppression:standing-satisfied:${task.id}`, rev, targetRefs, correlations, until),
      kind: 'suppression',
      targetRefs,
      reason: 'already-completed',
      until,
      invalidatedBy: [ctx.baseRef],
    });
  }
}

function appendDelegationEvidence(ctx: TaskItemContext, out: DerivedTaskContributions, evidenceIds: string[]): void {
  const { task, delRef, baseRef, correlations, itemExpiresAt, makeEnvelope } = ctx;
  const delegation = task.delegation;
  if (!delegation || !delRef) return;

  const id = `po-task:signal:delegation:${task.id}`;
  const delRefs = [baseRef, delRef];
  if (delegation.cancelRequested && delegation.state !== 'cancelled') {
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, delRef.revision, delRefs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.delegation.cancelled',
      state: 'cancel-requested',
      summary: `Delegation for #${task.id} (${delegation.agent}) cancel requested.`,
    });
    return;
  }

  if (delegation.state === 'requested' || delegation.state === 'running') {
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, delRef.revision, delRefs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.delegation.in-progress',
      state: delegation.state,
      summary: `Delegation for #${task.id} (${delegation.agent}) is ${delegation.state}.`,
    });
    out.suppressions.push({
      ...makeEnvelope(
        `po-task:suppression:delegation:${task.id}`,
        delRef.revision,
        delRefs,
        correlations,
        itemExpiresAt,
      ),
      kind: 'suppression',
      targetRefs: [baseRef],
      reason: 'already-in-progress',
      until: itemExpiresAt,
      invalidatedBy: [delRef],
    });
    return;
  }

  if (delegation.state === 'completed') {
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, delRef.revision, delRefs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.delegation.completed',
      state: 'completed',
      summary: `Delegation for #${task.id} (${delegation.agent}) completed.`,
    });
    out.suppressions.push({
      ...makeEnvelope(
        `po-task:suppression:delegation-completed:${task.id}`,
        delRef.revision,
        delRefs,
        correlations,
        itemExpiresAt,
      ),
      kind: 'suppression',
      targetRefs: [baseRef],
      reason: 'already-completed',
      until: itemExpiresAt,
      invalidatedBy: delRefs,
    });
    return;
  }

  if (delegation.state === 'cancelled') {
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, delRef.revision, delRefs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.delegation.cancelled',
      state: 'cancelled',
      summary: `Delegation for #${task.id} (${delegation.agent}) cancelled.`,
    });
    out.suppressions.push({
      ...makeEnvelope(
        `po-task:suppression:delegation-cancelled:${task.id}`,
        delRef.revision,
        delRefs,
        correlations,
        itemExpiresAt,
      ),
      kind: 'suppression',
      targetRefs: [baseRef],
      reason: 'dismissed',
      until: itemExpiresAt,
      invalidatedBy: delRefs,
    });
    return;
  }

  if (delegation.state === 'failed') {
    evidenceIds.push(id);
    out.signals.push({
      ...makeEnvelope(id, delRef.revision, delRefs, correlations, itemExpiresAt),
      kind: 'signal',
      signalType: 'task.delegation.failed',
      state: 'failed',
      summary: `Delegation for #${task.id} (${delegation.agent}) failed.`,
    });
  }
}

function appendOpportunities(ctx: TaskItemContext, out: DerivedTaskContributions, evidenceIds: string[]): void {
  const { task, subject, rev, refs, correlations, itemExpiresAt, windowEndIso, makeEnvelope } = ctx;
  const hasTerminalCounterevidence =
    ctx.delegationActive ||
    task.delegation?.state === 'completed' ||
    task.delegation?.state === 'cancelled' ||
    task.delegation?.cancelRequested === true ||
    (ctx.standing && ctx.satisfied);

  if (hasTerminalCounterevidence || evidenceIds.length === 0) return;

  if (ctx.ready) {
    const benefit =
      ctx.unblocksCount > 0
        ? `Unblocks ${ctx.unblocksCount}${ctx.directDependents.length > 0 ? ` (${ctx.directDependents.map((d) => `#${d}`).join(',')})` : ''}.`
        : ctx.objectiveId
          ? `Advances objectiveId "${ctx.objectiveId}".`
          : 'Advances ready task work.';
    out.opportunities.push({
      ...makeEnvelope(`po-task:opportunity:ready:${task.id}`, rev, refs, correlations, itemExpiresAt),
      kind: 'opportunity',
      intent: 'act',
      summary: `Start #${task.id} "${subject}".`,
      evidenceRefs: evidenceIds,
      expectedBenefit: benefit,
      ...(windowEndIso ? { deadline: windowEndIso } : {}),
      costHint: ctx.unblocksCount > 0 ? 'medium' : 'low',
    });
    return;
  }

  if (task.status === 'failed' && ctx.unblocksCount > 0) {
    out.opportunities.push({
      ...makeEnvelope(`po-task:opportunity:unblock-failed:${task.id}`, rev, refs, correlations, itemExpiresAt),
      kind: 'opportunity',
      intent: 'act',
      summary: `Resolve failed blocker #${task.id} "${subject}".`,
      evidenceRefs: evidenceIds,
      expectedBenefit: `Unblocks ${ctx.unblocksCount} downstream task(s).`,
      ...(windowEndIso ? { deadline: windowEndIso } : {}),
      costHint: 'medium',
    });
  }
}

export function deriveTaskContributions(
  document: TaskDocument,
  audience: IntelligenceAudience,
  nowMs: number,
  signal: AbortSignal,
): DerivedTaskContributions {
  const observedAt = new Date(nowMs).toISOString();
  const defaultExpiresAt = new Date(nowMs + DEFAULT_TTL_MS).toISOString();
  const docRev = document.rev;
  const tasks = document.tasks.filter((task) => task.status !== 'deleted');
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const active = activeOrder(tasks, nowMs);
  const blocks = deriveBlocks(tasks.filter((task) => task.status !== 'completed'));

  const out: DerivedTaskContributions = { signals: [], suppressions: [], opportunities: [] };

  const makeEnvelope: EnvelopeFactory = (id, revision, references, correlationKeys, expiresAt = defaultExpiresAt) => ({
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    id,
    revision,
    observedAt,
    expiresAt,
    audience,
    references,
    ...(correlationKeys ? { correlationKeys } : {}),
  });

  // Active tasks in frontier priority order so highest-leverage items survive bounding.
  for (const taskId of active.ids) {
    throwIfAborted(signal);
    const task = active.byId.get(taskId);
    const meta = active.meta.get(taskId);
    if (!task || !meta) continue;

    const window = task.timebox ? timeboxWindow(task.timebox, nowMs) : undefined;
    const windowId = window ? `${window.counter}:${window.start}:${window.end}` : undefined;
    const windowEndIso = window ? new Date(window.end).toISOString() : undefined;
    const itemExpiresAt =
      windowEndIso && window && window.end > nowMs && window.end < nowMs + DEFAULT_TTL_MS
        ? windowEndIso
        : defaultExpiresAt;
    const baseRef = taskRef(docRev, task, windowId);
    const bindRef = routineBindingRef(task, windowId);
    const objectiveId = readObjectiveId(task);
    const objRef = objectiveId ? objectiveLinkRef(docRev, task, objectiveId) : undefined;
    const delRef = delegationRef(task);

    const ctx: TaskItemContext = {
      docRev,
      task,
      subject: truncate(task.subject),
      rev: taskRevision(docRev, task),
      nowMs,
      ready: meta.ready,
      unblocksCount: meta.unblocksCount,
      openBlockerIds: active.dependencies.get(taskId) ?? [],
      directDependents: blocks.get(taskId) ?? [],
      taskById,
      standing: isStanding(task),
      satisfied: active.satisfied.has(taskId),
      delegationActive: isDelegationActive(task),
      window,
      windowEndIso,
      itemExpiresAt,
      baseRef,
      bindRef,
      objRef,
      delRef,
      objectiveId,
      refs: [baseRef, ...(bindRef ? [bindRef] : []), ...(objRef ? [objRef] : []), ...(delRef ? [delRef] : [])],
      correlations: taskCorrelations(task),
      makeEnvelope,
    };

    const evidenceIds: string[] = [];
    appendStateSignals(ctx, out, evidenceIds);
    appendTimeboxSignal(ctx, out, evidenceIds);

    if (task.binding && bindRef) {
      const id = `po-task:signal:routine-binding:${task.id}`;
      evidenceIds.push(id);
      out.signals.push({
        ...makeEnvelope(id, ctx.rev, [baseRef, bindRef], ctx.correlations, itemExpiresAt),
        kind: 'signal',
        signalType: 'task.routine-binding',
        state: ctx.satisfied ? 'satisfied' : 'bound',
        summary: `Task #${task.id} bound to routine "${task.binding.key}".`,
      });
    }

    if (objectiveId && objRef) {
      const id = `po-task:signal:objective-link:${task.id}`;
      evidenceIds.push(id);
      out.signals.push({
        ...makeEnvelope(id, ctx.rev, [baseRef, objRef], ctx.correlations, itemExpiresAt),
        kind: 'signal',
        signalType: 'task.objective-link',
        state: 'linked',
        summary: `Task #${task.id} links to objectiveId "${objectiveId}".`,
      });
    }

    appendDelegationEvidence(ctx, out, evidenceIds);

    if (task.status === 'in_progress' && !ctx.delegationActive && task.delegation?.state !== 'cancelled') {
      out.suppressions.push({
        ...makeEnvelope(
          `po-task:suppression:in-progress:${task.id}`,
          ctx.rev,
          [baseRef],
          ctx.correlations,
          itemExpiresAt,
        ),
        kind: 'suppression',
        targetRefs: [baseRef],
        reason: 'already-in-progress',
        until: itemExpiresAt,
        invalidatedBy: [baseRef],
      });
    }

    appendOpportunities(ctx, out, evidenceIds);
  }

  // Counterevidence for completed tasks that finished via delegation (avoid stale re-proposals).
  for (const task of tasks) {
    throwIfAborted(signal);
    if (task.status !== 'completed') continue;
    const delRef = delegationRef(task);
    if (!delRef || task.delegation?.state !== 'completed') continue;
    const baseRef = taskRef(docRev, task);
    const correlations = taskCorrelations(task);
    out.signals.push({
      ...makeEnvelope(`po-task:signal:delegation:${task.id}`, delRef.revision, [baseRef, delRef], correlations),
      kind: 'signal',
      signalType: 'task.delegation.completed',
      state: 'completed',
      summary: `Completed #${task.id} "${truncate(task.subject)}" finished delegation.`,
    });
    out.suppressions.push({
      ...makeEnvelope(
        `po-task:suppression:delegation-completed:${task.id}`,
        delRef.revision,
        [baseRef, delRef],
        correlations,
      ),
      kind: 'suppression',
      targetRefs: [baseRef],
      reason: 'already-completed',
      until: defaultExpiresAt,
      invalidatedBy: [baseRef, delRef],
    });
  }

  return out;
}
