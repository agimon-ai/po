import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { isDelegationActive, type Task, type TaskBinding, type TaskDocument } from '../../models/task';
import { isStanding, safeZone, timeboxError, toTimebox } from '../../models/timebox';

function reconcileTask(previous: Task | undefined, binding: TaskBinding, id: number, now: string): Task {
  const { subject, description, target, timezone } = binding;
  const input = { window: '1d', target };
  const error = timeboxError(input, Date.parse(now), timezone);
  if (error || safeZone(timezone) !== timezone || !binding.key || !binding.definition || !subject.trim())
    throw new Error(error ?? 'Invalid protected task definition.');
  if (
    previous?.binding &&
    previous.status !== 'deleted' &&
    JSON.stringify(previous.binding) === JSON.stringify(binding)
  )
    return previous;
  if (previous?.binding?.definition === binding.definition && previous.status !== 'deleted')
    return { ...previous, binding, updatedAt: now };
  if (previous && isDelegationActive(previous))
    throw new Error('Wait for the active delegation before changing its definition.');
  const timebox = toTimebox(input, now, timezone);
  return {
    ...previous,
    id,
    subject,
    description,
    binding,
    timebox,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    status: 'pending',
    startedAt: undefined,
    // Retain history, never treat old runs as proof for a new definition.
    runs: previous?.runs ? { ...previous.runs, window: 0, count: 0 } : undefined,
  };
}

function plan(
  current: Pick<TaskDocument, 'tasks' | 'nextId'>,
  bindings: ReadonlyMap<string, TaskBinding>,
  maxTasks: number,
  now: string,
) {
  const desired = new Map(bindings);
  let nextId = current.nextId;
  const tasks = current.tasks.map((task) => {
    if (!task.binding) return task;
    const binding = desired.get(task.binding.key);
    if (binding) {
      desired.delete(binding.key);
      return reconcileTask(task, binding, task.id, now);
    }
    if (task.status === 'deleted') return task;
    if (isDelegationActive(task)) throw new Error('Wait for the active delegation before removing its definition.');
    return { ...task, status: 'deleted' as const, updatedAt: now };
  });
  for (const binding of desired.values()) tasks.push(reconcileTask(undefined, binding, nextId++, now));
  if (tasks.filter((t) => isStanding(t) && t.status !== 'deleted').length > maxTasks)
    throw new Error('Standing task limit reached.');
  const changed = tasks.some((task, i) => current.tasks[i] !== task);
  return { changed, tasks, nextId };
}
export const taskPlanner = Object.freeze({ plan });
export const WorkspaceEngine = defineServiceContract<typeof taskPlanner>()('po/task/engine', {
  scope: 'workspace',
  description: 'Plan protected task reconciliation.',
});
export const makeWorkspaceEngine = Effect.sync(() => Object.freeze({ plan }));
