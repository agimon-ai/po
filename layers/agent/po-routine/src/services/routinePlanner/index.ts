import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { TaskBinding } from '@agimon-ai/po-task/taskService';

import type { RoutineInspection } from '../routine/type';

export function planRoutines(profileName: string | undefined, routines: RoutineInspection['routines']) {
  return routines.flatMap(({ id, objective, checks, kpis }) =>
    (kpis ?? []).map((kpi) => {
      const binding: TaskBinding = {
        key: sha256(JSON.stringify([profileName, id, kpi.id])),
        definition: sha256(
          JSON.stringify([objective, checks, kpi.id, kpi.action, kpi.target, kpi.window, kpi.timezone]),
        ),
        ...(kpi.objectiveRef && { objectiveRef: kpi.objectiveRef }),
        ...(kpi.metricRef && { metricRef: kpi.metricRef }),
        subject: kpi.action,
        description: [objective, ...checks].join('\n'),
        target: kpi.target,
        timezone: kpi.timezone,
      };
      return { binding, objective, checks: [...checks] };
    }),
  );
}
