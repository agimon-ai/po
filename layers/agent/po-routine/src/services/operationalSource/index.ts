import { operationalProjection } from '@agimon-ai/po-core/intelligence';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { TaskBinding } from '@agimon-ai/po-task/taskService';

import type { RoutineInspectionService } from '../routine/type';
function metricId({ objectiveRef: o, metricRef: m }: Pick<TaskBinding, 'objectiveRef' | 'metricRef'>) {
  return o && m ? sha256(JSON.stringify([o.ownerType, o.ownerId, o.objectiveId, m.sourceId, m.metricId])) : undefined;
}
export function routineSource(service: RoutineInspectionService) {
  return operationalProjection('po-routine', async (out) => {
    const { authorityPartition, sessionId, workspaceId } = out;
    const { applied, routines, bindings, tasks } = await service.inspect();
    if (!applied) {
      out.partial();
      return;
    }
    let index = 0;
    for (const definition of routines) {
      const routine = {
        authorityPartition,
        kind: 'routine' as const,
        ownerType: 'session',
        ownerId: sessionId,
        id: sha256(definition.id),
      };
      out.node(routine);
      out.edge(out.session, routine, 'applies');
      for (const i of definition.checks.keys()) {
        const check = {
          authorityPartition,
          kind: 'check' as const,
          ownerType: 'routine',
          ownerId: routine.id,
          id: String(i),
        };
        out.node(check);
        out.edge(routine, check, 'requires');
      }
      for (const { id } of definition.kpis ?? []) {
        const kpi = {
          authorityPartition,
          kind: 'kpi' as const,
          ownerType: 'routine',
          ownerId: routine.id,
          id: sha256(id),
        };
        out.node(kpi);
        out.edge(routine, kpi, 'tracks');
        const binding = bindings[index++];
        if (!binding) {
          out.partial();
          continue;
        }
        const bound = { ...routine, kind: 'binding' as const, id: binding.key };
        out.node(bound);
        out.edge(kpi, bound, 'binding');
        const expected = metricId(binding);
        if (expected) {
          const metric = {
            authorityPartition,
            kind: 'metric' as const,
            ownerType: 'session',
            ownerId: sessionId,
            id: expected,
          };
          out.node(metric);
          out.edge(bound, metric, 'expectsMetric');
        }
        const standing = tasks.filter((task) => task.status !== 'deleted' && task.binding?.key === binding.key);
        if (!standing.length) out.edge(kpi, bound, 'missingTask');
        for (const task of standing) {
          const entity = { authorityPartition, kind: 'task' as const, workspaceId, sessionId, taskId: task.id };
          if (
            !task.binding ||
            task.binding.definition !== binding.definition ||
            metricId(task.binding) !== expected ||
            standing.length > 1
          ) {
            out.edge(bound, entity, standing.length > 1 ? 'duplicateTask' : 'staleBinding');
            continue;
          }
          out.edge(bound, entity, 'assigned');
          const seen = new Set<string>();
          for (const credit of task.credits ?? []) {
            if (
              credit.definition !== binding.definition ||
              !credit.evidenceHashes.length ||
              metricId(credit) !== expected
            )
              continue;
            const evidence = JSON.stringify(credit.evidenceHashes.toSorted());
            if (seen.has(evidence)) continue;
            seen.add(evidence);
            out.edge(
              kpi,
              {
                authorityPartition,
                kind: 'credit',
                ownerType: 'task',
                ownerId: String(task.id),
                id: credit.completedAt,
              },
              'verified',
            );
          }
        }
      }
    }
  });
}
