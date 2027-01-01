import type { Task, TaskDocument } from '../../models/task';
import { deriveBlocks } from '../../models/taskGraph';
import type { WebTask, WebTaskSummary } from '../../types/webTasks';
import { completionCoverage, netCompletions } from '../taskStore/completions';
/** Bounded so a long run never floods the phone; the full output stays in the host's run log. */
const MAX_DELEGATION_OUTPUT_CHARS = 4000;
function truncateDelegationOutput(output: string): string {
  if (output.length <= MAX_DELEGATION_OUTPUT_CHARS) return output;
  return `${output.slice(0, MAX_DELEGATION_OUTPUT_CHARS - 1)}…`;
}

type VisibleTask = Task & { status: WebTask['status'] };
export function webTask(task: VisibleTask, blockedBy: readonly number[], mode: 'legacy' | 'detail' | 'row'): WebTask {
  const view: WebTask = {
    id: task.id,
    subject: mode === 'detail' ? task.subject : task.subject.slice(0, 512),
    status: task.status,
    blockedBy: blockedBy.slice(0, 8),
  };
  if (mode === 'detail' && task.description !== undefined) view.description = task.description;
  if (mode === 'legacy' && task.description) view.description = truncateDelegationOutput(task.description);
  const focus = task.metadata?.['focus'];
  if (focus && typeof focus === 'object') {
    const day = 'day' in focus && typeof focus.day === 'string' ? focus.day : undefined;
    const window = 'window' in focus && typeof focus.window === 'number' ? focus.window : undefined;
    const rank = 'rank' in focus && typeof focus.rank === 'number' ? focus.rank : undefined;
    if (day !== undefined || window !== undefined) view.metadata = { focus: { day, window, rank } };
  }
  if (task.activeForm) view.activeForm = task.activeForm.slice(0, 512);
  if (task.owner) view.owner = task.owner.slice(0, 128);
  if (task.createdAt) view.createdAt = task.createdAt;
  if (task.updatedAt) view.updatedAt = task.updatedAt;
  if (task.status === 'completed' && task.completedAt && task.completionTransitionId) {
    view.completedAt = task.completedAt;
    view.completionTransitionId = task.completionTransitionId;
  }
  if (task.startedAt) view.startedAt = task.startedAt;
  if (task.delegation) {
    const { runId, agent, identity, state, model, startedAt, endedAt, result } = task.delegation;
    view.delegation = {
      ...(runId === undefined ? {} : { runId }),
      ...(agent === undefined ? {} : { agent }),
      ...(identity === undefined ? {} : { identity }),
      ...(state === undefined ? {} : { state }),
      ...(model === undefined ? {} : { model }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(endedAt === undefined ? {} : { endedAt }),
      ...(mode === 'row' || result === undefined
        ? {}
        : {
            result: {
              status: result.status,
              ...(mode !== 'legacy' || result.error === undefined
                ? {}
                : { error: truncateDelegationOutput(result.error) }),
              ...(result.output === undefined ? {} : { output: truncateDelegationOutput(result.output) }),
              ...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
              ...(result.toolCount === undefined ? {} : { toolCount: result.toolCount }),
            },
          }),
    };
  }
  if (task.timebox) view.timebox = { ...task.timebox };
  if (task.runs) view.runs = { ...task.runs };
  return view;
}
export function projectTasks(document: TaskDocument, generation: string) {
  const summary: WebTaskSummary = {
    total: 0,
    completed: 0,
    inProgress: 0,
    waiting: 0,
    pending: 0,
    failed: 0,
    recurring: 0,
    runningDelegations: 0,
  };
  const tasks = document.tasks.filter((t): t is VisibleTask => t.status !== 'deleted');
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const blockers = new Map<number, number[]>();
  const dependants = deriveBlocks(tasks);
  const active: VisibleTask[] = [],
    completed: VisibleTask[] = [],
    recurring: VisibleTask[] = [];
  const rank = new Map<number, number>();
  for (const t of tasks) {
    const unresolved = (t.blockedBy ?? []).filter((id) => byId.has(id) && byId.get(id)?.status !== 'completed');
    blockers.set(t.id, unresolved);
    if (t.delegation?.state === 'running' || t.delegation?.state === 'requested') summary.runningDelegations++;
    if (t.timebox?.target !== undefined) {
      recurring.push(t);
      summary.recurring++;
      continue;
    }
    summary.total++;
    if (t.status === 'completed') {
      completed.push(t);
      summary.completed++;
      continue;
    }
    active.push(t);
    const bucket =
      t.status === 'failed'
        ? 'failed'
        : unresolved.length
          ? 'waiting'
          : t.status === 'in_progress'
            ? 'inProgress'
            : 'pending';
    summary[bucket]++;
    rank.set(t.id, { failed: 0, inProgress: 1, waiting: 2, pending: 3 }[bucket]);
  }
  active.sort((a, b) => rank.get(a.id)! - rank.get(b.id)! || a.id - b.id);
  completed.sort((a, b) => b.id - a.id);
  recurring.sort((a, b) => a.id - b.id);
  for (const ids of [...blockers.values(), ...dependants.values()]) ids.sort((a, b) => a - b);
  const view = (task: VisibleTask, mode: 'row' | 'detail' = 'row') => webTask(task, blockers.get(task.id)!, mode);
  const preview = active.slice(0, 3).map((t) => view(t));
  return {
    document,
    coverage: completionCoverage(document),
    completions: netCompletions(document.completionEvents ?? []),
    byId,
    blockers,
    dependants,
    active,
    completed,
    recurring,
    view,
    summary,
    preview,
    generation,
    rev: document.rev,
  };
}
export type TaskProjection = ReturnType<typeof projectTasks>;

/** One cache per admitted session. A replacement invalidates even same-revision cursors. */
export function taskProjectionCache() {
  let cached: TaskProjection | undefined;
  let generation: string = crypto.randomUUID();
  return (document: TaskDocument) => {
    if (cached?.document === document) return cached;
    if (cached && document.rev <= cached.rev) {
      if (JSON.stringify(document) === JSON.stringify(cached.document)) return cached;
      generation = crypto.randomUUID();
    }
    cached = projectTasks(document, generation);
    return cached;
  };
}
