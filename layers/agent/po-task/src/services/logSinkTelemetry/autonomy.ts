import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import type { TaskDocument } from '../../models/task';
import { TASK_EVENT, type TaskEventSink } from '../../types/telemetry';

// One opaque key per observation unit (decision, delivery, transition, dispatch/bucket,
// entity/revision, snapshot/assistant, action/attempt or human intervention).
const metrics = [
  'eligible_decision',
  'clarification',
  'brain_over_three',
  'ordinary_delivery',
  'displaced',
  'starved',
  'handoff',
  'persisted_handoff',
  'completion',
  'verified',
  'reopened',
  'overdue',
  'reviewed',
  'duplicate_run',
  'approval_violation',
  'wait',
  'fenced',
  'blocked_mutation',
  'patched_block',
  'stall',
  'alert',
  'hold',
  'silent_hold',
  'node_wake',
  'node_resumed',
  'cloud_wake',
  'cloud_resumed',
  'paired_read',
  'mismatch',
  'blocker',
  'misattributed',
  'navigation',
  'over_two_taps',
  'transcript',
  'attempt',
  'verified_submit',
  'denial',
  'feedback',
  'stale_refresh',
  'returned',
  'clarify',
  'status',
  'nudge',
  'unblock',
] as const;
type Metric = (typeof metrics)[number];
type Coverage = 'complete' | 'partial' | 'unavailable' | 'host_unattested';
export interface AutonomyObservation {
  'autonomy.kind': Metric;
  'autonomy.id': string;
  'autonomy.status': Coverage;
}

/** Emit only committed changes, never the task, evidence, recipient, or raw dispatch key. */
export function observeTaskCommit(before: TaskDocument, after: TaskDocument, event: TaskEventSink) {
  const previous = new Map(before.tasks.map((task) => [task.id, task]));
  for (const task of after.tasks) {
    const prior = previous.get(task.id);
    const emit = (kind: Metric, key: string, coverage: Coverage) =>
      event(TASK_EVENT.autonomy, {
        'autonomy.kind': kind,
        'autonomy.id': sha256(JSON.stringify([task.id, key])),
        'autonomy.status': coverage,
      });
    const keys = new Set(prior?.outcomeObligations?.map((item) => item.dispatchKey));
    for (const item of task.outcomeObligations ?? []) {
      if (keys.has(item.dispatchKey)) continue;
      const pending = item.state === 'pending_dispatch' && item.deliveryState === 'pending';
      emit('handoff', item.dispatchKey, pending ? 'complete' : 'partial');
      if (pending) emit('persisted_handoff', item.dispatchKey, 'complete');
    }
    const coverage = after.completionCoverage === 'complete' ? 'complete' : 'partial';
    const transition = task.completionTransitionId;
    if (transition && transition !== prior?.completionTransitionId) {
      emit('completion', transition, coverage);
      if (task.outcomeObligations?.some((item) => item.state === 'verified' && item.evidenceRef?.trim()))
        emit('verified', transition, coverage);
    } else if (
      prior?.completionTransitionId &&
      !transition &&
      after.completionEvents?.some(
        (item) =>
          item.kind === 'task_reopened' &&
          item.transitionId === prior.completionTransitionId &&
          item.taskId === task.id,
      )
    ) {
      emit('reopened', prior.completionTransitionId, coverage);
    }
  }
}

export interface AutonomyWindow {
  startMs: number;
  endMs: number;
  /** Explicit source attestation, including members with zero observed events. */
  members: readonly { id: string; coverage: Coverage; events: readonly (AutonomyObservation & { atMs: number })[] }[];
}

const opaque = /^id_[0-9a-f]{8}$/u;
function summarize(window: AutonomyWindow, cohort: Set<string>) {
  const seen = new Set<string>();
  const coverage = new Set<Coverage>();
  const addCoverage = (value: Coverage) => {
    if (!['complete', 'partial', 'unavailable', 'host_unattested'].includes(value))
      throw new Error('Invalid autonomy coverage');
    coverage.add(value);
  };
  const units = new Map<Metric, Set<string>>(metrics.map((metric) => [metric, new Set()]));
  for (const member of window.members) {
    if (!cohort.has(member.id) || seen.has(member.id)) throw new Error('Unmatched autonomy cohort');
    seen.add(member.id);
    addCoverage(member.coverage);
    for (const observation of member.events) {
      const { atMs, 'autonomy.id': id, 'autonomy.kind': metric, 'autonomy.status': status } = observation;
      if (
        !Number.isSafeInteger(atMs) ||
        atMs < window.startMs ||
        atMs >= window.endMs ||
        !opaque.test(id) ||
        !units.has(metric)
      )
        throw new Error('Invalid autonomy observation');
      addCoverage(status);
      units.get(metric)!.add(member.id + ':' + id);
    }
  }
  if (seen.size !== cohort.size) throw new Error('Missing autonomy cohort member');
  const count = (metric: Metric) => units.get(metric)!.size;
  const matched = (base: Metric, signal: Metric) =>
    [...units.get(base)!].filter((key) => units.get(signal)!.has(key)).length;
  const verified = [...units.get('verified')!].filter(
    (key) => units.get('completion')!.has(key) && !units.get('reopened')!.has(key),
  ).length;
  const interventions = new Set(
    ['clarify', 'status', 'nudge', 'unblock'].flatMap((metric) => [...units.get(metric as Metric)!]),
  ).size;
  const complete = coverage.size === 1 && coverage.has('complete');
  const rate = (base: Metric, signal: Metric) => (complete && count(base) ? matched(base, signal) / count(base) : null);
  return {
    coverage: [...coverage].sort(),
    complete,
    counts: Object.fromEntries(metrics.map((metric) => [metric, count(metric)])) as Record<Metric, number>,
    verified,
    interventions,
    interventionsPer100: complete && verified ? (100 * interventions) / verified : null,
    abandonedOverdue: complete ? count('overdue') - matched('overdue', 'reviewed') : null,
    nodeWakeRate: rate('node_wake', 'node_resumed'),
    cloudWakeRate: rate('cloud_wake', 'cloud_resumed'),
    silentHoldRate: rate('hold', 'silent_hold'),
  };
}

/** Caller supplies authorized, already partitioned logs. Never infer a baseline from exposure. */
export function aggregateAutonomyWindows(authorized: readonly string[], pre: AutonomyWindow, post: AutonomyWindow) {
  const cohort = new Set(authorized);
  if (
    !cohort.size ||
    cohort.size !== authorized.length ||
    authorized.some((id) => !opaque.test(id)) ||
    ![pre.startMs, pre.endMs, post.startMs, post.endMs].every(Number.isSafeInteger) ||
    pre.startMs >= pre.endMs ||
    pre.endMs > post.startMs ||
    pre.endMs - pre.startMs !== post.endMs - post.startMs
  )
    throw new Error('Invalid autonomy comparison');
  const before = summarize(pre, cohort);
  const after = summarize(post, cohort);
  return {
    pre: before,
    post: after,
    interventionDelta:
      before.interventionsPer100 === null || after.interventionsPer100 === null
        ? null
        : after.interventionsPer100 - before.interventionsPer100,
    silentHoldDecreased:
      before.silentHoldRate === null || after.silentHoldRate === null
        ? null
        : after.silentHoldRate < before.silentHoldRate,
  };
}
