import type { Task, TaskBinding, taskProgress } from '@agimon-ai/po-task/taskService';

import type { RoutineInspection } from '../routine/type';

export type RoutineTrajectoryState = 'satisfied' | 'in-progress' | 'at-risk' | 'blocked' | 'unknown';

export type RoutinePaceHint = 'ahead' | 'on-pace' | 'behind' | 'unknown';

export interface RoutineTrajectoryItem {
  readonly bindingId: string;
  readonly definitionHash: string;
  readonly subject: string;
  readonly timezone: string;
  readonly windowStart?: string;
  readonly windowEnd?: string;
  readonly windowId?: string;
  readonly target: number;
  readonly verifiedCount: number;
  readonly remaining: number;
  /** Linear elapsed-day ratio in [0, 1]. Strictly a weak prioritization hint, never a hard failure judgment. */
  readonly elapsedRatio?: number;
  /** Weak prioritization signal derived from verified ratio vs elapsed day ratio. */
  readonly paceHint: RoutinePaceHint;
  readonly taskId?: number;
  readonly taskStatus?: Task['status'];
  readonly hasActiveWork: boolean;
  readonly pendingVerification: boolean;
  readonly state: RoutineTrajectoryState;
}

export interface RoutineTrajectory {
  readonly applied: boolean;
  readonly evaluatedAt: string;
  readonly items: readonly RoutineTrajectoryItem[];
}

export const ROUTINE_TARGET_MIN = 1;
export const ROUTINE_TARGET_MAX = 24;

function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function isValidTarget(target: number): boolean {
  return Number.isInteger(target) && target >= ROUTINE_TARGET_MIN && target <= ROUTINE_TARGET_MAX;
}

function findMatchingTask(binding: TaskBinding, tasks: readonly Task[]): Task | undefined {
  // Match strictly by cryptographic binding key + definition hash. Never match by title similarity.
  return tasks.find(
    (task) =>
      task.status !== 'deleted' && task.binding?.key === binding.key && task.binding?.definition === binding.definition,
  );
}

function hasOpenBlocker(task: Task, tasks: readonly Task[]): boolean {
  if (!task.blockedBy || task.blockedBy.length === 0) return false;
  const byId = new Map<number, Task>();
  for (const candidate of tasks) {
    byId.set(candidate.id, candidate);
  }
  return task.blockedBy.some((blockerId) => {
    const blocker = byId.get(blockerId);
    // Missing or non-completed/non-deleted blockers stay conservatively open.
    if (!blocker) return true;
    return blocker.status !== 'completed' && blocker.status !== 'deleted';
  });
}

function isActiveDelegation(task: Task): boolean {
  const state = task.delegation?.state;
  return state === 'requested' || state === 'running';
}

function computeElapsedRatio(start: number, end: number, nowMs: number): number | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(nowMs) || end <= start) {
    return undefined;
  }
  const raw = (nowMs - start) / (end - start);
  return Math.max(0, Math.min(1, raw));
}

function computePaceHint(verifiedCount: number, target: number, elapsedRatio: number | undefined): RoutinePaceHint {
  if (elapsedRatio === undefined || !isValidTarget(target)) return 'unknown';
  const completionRatio = Math.max(0, Math.min(1, verifiedCount / target));
  const delta = completionRatio - elapsedRatio;
  if (delta >= 0.15) return 'ahead';
  if (delta <= -0.25) return 'behind';
  return 'on-pace';
}

function evaluateBinding(
  binding: TaskBinding,
  tasks: readonly Task[],
  nowMs: number,
  computeProgress: typeof taskProgress,
): RoutineTrajectoryItem {
  const target = binding.target;
  const base = {
    bindingId: binding.key,
    definitionHash: binding.definition,
    subject: binding.subject,
    timezone: binding.timezone,
    target,
  };

  if (!isValidTarget(target) || !isValidTimeZone(binding.timezone)) {
    return {
      ...base,
      verifiedCount: 0,
      remaining: isValidTarget(target) ? target : 0,
      paceHint: 'unknown',
      hasActiveWork: false,
      pendingVerification: false,
      state: 'unknown',
    };
  }

  const task = findMatchingTask(binding, tasks);
  if (!task) {
    return {
      ...base,
      verifiedCount: 0,
      remaining: target,
      paceHint: 'unknown',
      hasActiveWork: false,
      pendingVerification: false,
      state: 'unknown',
    };
  }

  const progress = computeProgress(task, nowMs);
  if (
    !progress ||
    !Number.isFinite(progress.start) ||
    !Number.isFinite(progress.end) ||
    progress.end <= progress.start
  ) {
    return {
      ...base,
      taskId: task.id,
      taskStatus: task.status,
      verifiedCount: 0,
      remaining: target,
      paceHint: 'unknown',
      hasActiveWork: task.status === 'in_progress' || isActiveDelegation(task),
      pendingVerification: task.status === 'completed' || task.status === 'in_progress',
      state: 'unknown',
    };
  }

  const verifiedCount = Math.max(0, progress.count);
  const remaining = Math.max(0, target - verifiedCount);
  const windowStart = new Date(progress.start).toISOString();
  const windowEnd = new Date(progress.end).toISOString();
  const windowId = `${binding.timezone}:${windowStart}:${windowEnd}`;
  const elapsedRatio = computeElapsedRatio(progress.start, progress.end, nowMs);
  const paceHint = computePaceHint(verifiedCount, target, elapsedRatio);
  const hasActiveWork = task.status === 'in_progress' || isActiveDelegation(task);
  // Pending verification is never completion: a completed/in-progress status without verified runs stays pending.
  const pendingVerification = remaining > 0 && (task.status === 'completed' || hasActiveWork);

  let state: RoutineTrajectoryState;
  if (remaining === 0) {
    state = 'satisfied';
  } else if (task.status === 'failed' || hasOpenBlocker(task, tasks)) {
    state = 'blocked';
  } else if (hasActiveWork) {
    state = 'in-progress';
  } else if (elapsedRatio !== undefined && (elapsedRatio >= 0.85 || (elapsedRatio >= 0.5 && paceHint === 'behind'))) {
    // Weak prioritization state only, never a hard failure judgment.
    state = 'at-risk';
  } else {
    state = 'in-progress';
  }

  return {
    ...base,
    windowStart,
    windowEnd,
    windowId,
    verifiedCount,
    remaining,
    elapsedRatio,
    paceHint,
    taskId: task.id,
    taskStatus: task.status,
    hasActiveWork,
    pendingVerification,
    state,
  };
}

/**
 * Pure, read-only trajectory projection over an existing `RoutineInspection`.
 * Never reconciles tasks, checks in, mutates state, or infers completion from unverified status.
 */
export function computeRoutineTrajectory(
  inspection: RoutineInspection,
  nowMs: number,
  computeProgress: typeof taskProgress,
): RoutineTrajectory {
  const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
  if (!inspection.applied || !Number.isFinite(nowMs)) {
    return {
      applied: false,
      evaluatedAt: new Date(safeNow).toISOString(),
      items: [],
    };
  }
  const items = inspection.bindings.map((binding) =>
    evaluateBinding(binding, inspection.tasks, nowMs, computeProgress),
  );
  return {
    applied: true,
    evaluatedAt: new Date(nowMs).toISOString(),
    items,
  };
}
