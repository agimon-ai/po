import { operationalProjection } from '@agimon-ai/po-core/intelligence';

import { isDelegationActive, staleAt, wrapUpAt } from '../../models/task';
import { runsInWindow, timeboxSoonAt, timeboxWindow } from '../../models/timebox';
import type { TaskService } from '../taskService/type';
export function taskSource(service: TaskService) {
  return operationalProjection('po-task', async (out) => {
    const { authorityPartition, workspaceId, sessionId } = out;
    const key = (taskId: number) => ({ authorityPartition, workspaceId, sessionId, kind: 'task' as const, taskId });
    const tasks = await service.inspect();
    const done = new Set(tasks.filter((t) => t.status === 'completed').map((t) => t.id));
    const now = Date.now();
    for (const task of tasks) {
      if (task.status === 'deleted') continue;
      const entity = key(task.id);
      out.node(entity);
      out.edge(out.session, entity, task.status);
      if (!isDelegationActive(task) && !task.blockedBy?.some((id) => !done.has(id))) {
        const box = task.timebox;
        const window = box && timeboxWindow(box, now);
        let due = staleAt(task);
        if (box && window) {
          if (box.target !== undefined)
            due = wrapUpAt(task) ?? (runsInWindow(task, window.counter) < box.target ? window.start : undefined);
          else if (task.status !== 'completed') due = timeboxSoonAt(box, window);
        }
        if (due !== undefined)
          out.edge(
            entity,
            { kind: 'wake', authorityPartition, ownerType: 'session', ownerId: sessionId, id: 'due:' + due },
            'due',
          );
      }
      for (const id of task.blockedBy ?? []) out.edge(entity, key(id), 'requires');
      if (task.delegation) {
        const handoff = {
          authorityPartition,
          kind: 'handoff' as const,
          ownerType: 'session',
          ownerId: sessionId,
          id: task.delegation.requestId,
        };
        out.node(handoff);
        out.edge(entity, handoff, task.delegation.state);
      }
      for (const credit of task.credits ?? []) {
        if (!task.binding || credit.definition !== task.binding.definition || !credit.evidenceHashes.length) continue;
        const proof = {
          authorityPartition,
          kind: 'credit' as const,
          ownerType: 'task',
          ownerId: String(task.id),
          id: credit.completedAt,
        };
        out.node(proof);
        out.edge(proof, entity, 'verified');
      }
    }
  });
}
