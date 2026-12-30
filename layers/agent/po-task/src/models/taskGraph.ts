import type { Task } from './task';
import { isStanding, runsInWindow, timeboxWindow, timeboxBucket, taskFocusRank } from './timebox';

const COMPLETED_STATUS: Task['status'] = 'completed';
const DELETED_STATUS: Task['status'] = 'deleted';

/** True when a non-empty list has no ordinary work left to finish. Standing work never finishes. */
export function isTaskListComplete(taskList: readonly Task[]): boolean {
  const visible = taskList.filter((task) => task.status !== DELETED_STATUS && !isStanding(task));
  return visible.length > 0 && visible.every((task) => task.status === COMPLETED_STATUS);
}

/**
 * Would merging `newBlockedBy` into `taskId`'s dependencies introduce a cycle?
 *
 * Takes the proposed additions explicitly so the reducer can ask the question
 * before mutating anything.
 */
export function detectCycle(taskList: readonly Task[], taskId: number, newBlockedBy: readonly number[]): boolean {
  const edges = new Map<number, number[]>();
  for (const task of taskList) {
    if (task.id === taskId) {
      edges.set(task.id, [...new Set([...(task.blockedBy ?? []), ...newBlockedBy])]);
    } else {
      edges.set(task.id, task.blockedBy ? [...task.blockedBy] : []);
    }
  }

  return hasDependencyCycle(edges.keys(), (id) => edges.get(id));
}

export function hasDependencyCycle(
  ids: Iterable<number>,
  dependencies: (id: number) => readonly number[] | undefined,
): boolean {
  const visiting = new Set<number>();
  const visited = new Set<number>();
  const hasCycleFrom = (node: number): boolean => {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const next of dependencies(node) ?? []) {
      if (hasCycleFrom(next)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };

  for (const node of ids) {
    if (hasCycleFrom(node)) return true;
  }
  return false;
}

/** Inverse adjacency: for each task, which tasks list it in their blockedBy. */
export function deriveBlocks(taskList: readonly Task[]): Map<number, number[]> {
  const blocks = new Map<number, number[]>();
  for (const task of taskList) {
    for (const dep of task.blockedBy ?? []) {
      const dependents = blocks.get(dep) ?? [];
      dependents.push(task.id);
      blocks.set(dep, dependents);
    }
  }
  return blocks;
}

/**
 * Blocking dependencies of a task that are not yet resolved.
 *
 * `completed` clears a dependency; `failed` deliberately does not, so a failed
 * delegation keeps its dependents blocked instead of silently releasing work
 * that was never actually finished.
 */
export function unresolvedBlockers(taskList: readonly Task[], task: Task): number[] {
  return (task.blockedBy ?? []).filter((dep) => {
    const blocker = taskList.find((candidate) => candidate.id === dep);
    if (!blocker) return false;
    return blocker.status !== COMPLETED_STATUS && blocker.status !== DELETED_STATUS;
  });
}

export function isBlocked(taskList: readonly Task[], task: Task): boolean {
  return unresolvedBlockers(taskList, task).length > 0;
}

/** Frontier tier of an open task: working, ready, next, other failed, deeper blocked. */
export type FrontierTier = 0 | 1 | 2 | 3 | 4;

export interface FrontierMeta {
  readonly tier: FrontierTier;
  /** Pending with no open blockers. */
  readonly ready: boolean;
  /** Pending whose open blockers are all working or ready. */
  readonly next: boolean;
  /** Open tasks downstream of this one, transitively. */
  readonly unblocksCount: number;
}

/**
 * Open tasks in frontier order: in_progress, then ready work and failed blockers, then their immediate
 * dependents, then other failed work, then deeper blocked work by topological depth. A legacy cycle
 * keeps every task on the board after the acyclic ones.
 */
export function activeOrder(tasks: readonly Task[], now: number) {
  const open = tasks.filter((t) => t.status !== 'completed' && t.status !== 'deleted');
  const byId = new Map(open.map((t) => [t.id, t]));
  const edges = deriveBlocks(open);
  const dependencies = new Map(open.map((t) => [t.id, (t.blockedBy ?? []).filter((id) => byId.has(id))]));
  const satisfied = new Set<number>();
  const due = new Set<number>();
  const focus = new Map(
    open.map((t) => {
      if (t.timebox) {
        const w = timeboxWindow(t.timebox, now);
        if (t.timebox.target) {
          if (runsInWindow(t, w.counter) >= t.timebox.target) satisfied.add(t.id);
          else if (now >= w.start) due.add(t.id);
        } else if (['soon', 'overrun'].includes(timeboxBucket(t.timebox, w, now))) due.add(t.id);
      }
      return [t.id, taskFocusRank(t, now) ?? Infinity];
    }),
  );
  const unblocks = new Map<number, number>();
  for (const t of open) {
    const seen = new Set<number>();
    const stack = [...(edges.get(t.id) ?? [])];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === t.id || seen.has(id)) continue;
      seen.add(id);
      stack.push(...(edges.get(id) ?? []));
    }
    unblocks.set(t.id, seen.size);
  }
  // Longest open-dependency path; a cycle member stays at Infinity so it sorts last.
  const depth = new Map<number, number>();
  const visiting = new Set<number>();
  const depthOf = (id: number): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return Infinity;
    visiting.add(id);
    let d = 0;
    for (const dep of dependencies.get(id)!) d = Math.max(d, depthOf(dep) + 1);
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  const tier = new Map<number, FrontierTier>();
  for (const t of open) {
    if (t.status === 'in_progress') tier.set(t.id, 0);
    else if (t.status === 'pending' && !dependencies.get(t.id)!.length) tier.set(t.id, 1);
    else if (t.status === 'failed' && (edges.get(t.id) ?? []).length) tier.set(t.id, 1);
  }
  const blockerTier = new Map<number, number>();
  for (const t of open) {
    if (tier.has(t.id) || t.status !== 'pending') continue;
    const tiers = dependencies.get(t.id)!.map((id) => tier.get(id));
    if (tiers.every((x) => x === 0 || x === 1)) blockerTier.set(t.id, Math.min(...(tiers as number[])));
  }
  for (const id of blockerTier.keys()) tier.set(id, 2);
  for (const t of open) if (!tier.has(t.id)) tier.set(t.id, t.status === 'failed' ? 3 : 4);
  const order = (a: number, b: number) => {
    const ta = tier.get(a)!;
    const diff = ta - tier.get(b)!;
    if (diff) return diff;
    if (ta === 3) return a - b;
    if (ta === 4) return depthOf(a) - depthOf(b) || a - b;
    return (
      (ta === 2 ? blockerTier.get(a)! - blockerTier.get(b)! : 0) ||
      Number(due.has(b)) - Number(due.has(a)) ||
      focus.get(a)! - focus.get(b)! ||
      (ta === 1 ? unblocks.get(b)! - unblocks.get(a)! : 0) ||
      a - b
    );
  };
  for (const t of open) depthOf(t.id);
  const ids = open
    .map((t) => t.id)
    .sort((a, b) => {
      const r = order(a, b);
      return Number.isNaN(r) ? a - b : r;
    });
  const meta = new Map<number, FrontierMeta>(
    open.map((t) => {
      const x = tier.get(t.id)!;
      return [
        t.id,
        { tier: x, ready: x === 1 && t.status === 'pending', next: x === 2, unblocksCount: unblocks.get(t.id)! },
      ];
    }),
  );
  return { ids, dependencies, byId, due, satisfied, meta };
}
