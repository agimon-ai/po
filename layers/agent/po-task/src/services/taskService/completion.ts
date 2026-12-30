import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { isDelegationActive, taskProgress, type Task, type TaskItemMutation } from '../../models/task';
import type { TaskStore } from '../taskStore';

export type CompletionCheck = (task: Task, now: number) => string | string[];

/** Review a detached snapshot without owning the file lock. Return only synchronous commit checks. */
export async function prepareCompletions(
  store: TaskStore,
  items: TaskItemMutation[],
  signal?: AbortSignal,
  approvedDigest?: string,
) {
  const checks = new Map<number, CompletionCheck>();
  const hook = store.completionHook;
  if (!hook || !items.some((item) => item.id !== undefined && item.status === 'completed')) return checks;
  const path = store.storePath;
  const { tasks } = await store.readFresh();
  for (const [index, item] of items.entries()) {
    if (item.status !== 'completed') continue;
    const task = tasks.find((row) => row.id === item.id);
    if (!task?.binding || task.status !== 'in_progress' || isDelegationActive(task)) continue;
    const { binding, startedAt } = task;
    const progress = taskProgress(task, Date.now());
    if (!progress || !startedAt || !(Date.parse(startedAt) >= progress.start && Date.parse(startedAt) <= Date.now())) {
      checks.set(
        index,
        () => 'Run expired. Inspect prior effects before starting another run; never repeat an action automatically.',
      );
      continue;
    }
    if (!item.evidence?.length) {
      checks.set(index, () => 'Cite current execution record IDs in evidence.');
      continue;
    }
    signal?.throwIfAborted();
    try {
      const verdict = await hook(
        structuredClone({ task, binding, startedAt, evidence: item.evidence, note: item.note, approvedDigest }),
      );
      const ids = verdict.evidenceIds;
      if (!ids.length || ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length)
        throw new Error('Cite distinct execution records.');
      const hashes = ids.map((id) => sha256(id));
      checks.set(index, (current, now) => {
        if (
          store.storePath !== path ||
          store.completionHook !== hook ||
          JSON.stringify(current) !== JSON.stringify(task) ||
          now < progress.start ||
          now >= progress.end ||
          !verdict.isCurrent()
        )
          return 'Run, definition, evidence or window changed. Inspect before resubmitting; do not repeat the action.';
        return hashes;
      });
    } catch (error) {
      checks.set(index, () =>
        error instanceof Error ? error.message : 'Review failed. Check evidence and retry verification.',
      );
    }
  }
  return checks;
}
