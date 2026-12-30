/*
 * Plain CSF objects for the style-system renderer. The panel reads the session's
 * own statuses, so each story supplies status lines rather than a view model.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import {
  formatGoalCriteriaView,
  formatGoalStatusView,
  GOAL_CRITERIA_STATUS_KEY,
  GOAL_VIEW_STATUS_KEY,
} from '../../../../../../types/goalView';
import { GoalPanel } from './GoalPanel';

const props = slotPropsFixture({
  sessionId: 's1',
  statuses: {
    [GOAL_VIEW_STATUS_KEY]: formatGoalStatusView('Ship the release with green CI', 'active 52.1k/100k'),
    [GOAL_CRITERIA_STATUS_KEY]:
      formatGoalCriteriaView({
        criteria: [
          { id: 'c1', text: 'pnpm nx test @agimon-ai/po-goal passes' },
          { id: 'c2', text: 'CI is green on the release branch' },
          { id: 'c3', text: 'The Activity dock shows the checklist at 390 px phone width' },
        ],
        lastReview: {
          action: 'complete',
          accepted: false,
          score: 6,
          verdict: '[unmet:c2] CI run 4812 is still failing.',
          failedCriteria: ['c2'],
        },
      }) ?? '',
  },
}).props;

const meta = {
  title: 'Goal/GoalPanel',
  component: GoalPanel,
  tags: ['style-system'],
};

export default meta;

/** The Open goal tab: objective, Definition of Done after a rejected review, and the budget. */
export const Playground = {
  render: () => (
    <div className="flex h-[760px] w-[960px] bg-po-bg">
      <GoalPanel {...props} />
    </div>
  ),
};
