import { defineSessionStore } from '@agimon-ai/po-core/native';

import { type GoalCriteriaStatusView, parseGoalCriteriaView } from '../../../../../../types/goalView';

export interface GoalCriteriaSession {
  readonly raw?: string;
  readonly view?: GoalCriteriaStatusView;
}

export const goalCriteria = defineSessionStore<GoalCriteriaSession>({});

/** Record the latest raw criteria status for a session, parsing only when it changes. */
export function recordGoalCriteria(sessionId: string, raw: string | undefined): void {
  goalCriteria.update(sessionId, (current) =>
    current.raw === raw ? current : { raw, view: parseGoalCriteriaView(raw) },
  );
}
