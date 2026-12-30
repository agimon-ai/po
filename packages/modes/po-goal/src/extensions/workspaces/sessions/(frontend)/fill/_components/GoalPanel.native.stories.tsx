import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import {
  formatGoalCriteriaView,
  formatGoalStatusView,
  GOAL_CRITERIA_STATUS_KEY,
  GOAL_VIEW_STATUS_KEY,
} from '../../../../../../types/goalView';
import type { GoalDraft } from '../_lib/goalCommands';
import { GoalActivitySection } from './GoalActivitySection.native';
import { GoalDraftSheet, GoalPanel } from './GoalPanel.native';

const meta = { title: 'Native/Goal/Panel', component: GoalPanel, tags: ['style-system', 'mockup', 'native'] };
export default meta;

const OBJECTIVE = 'Ship the release with green CI';
const CRITERIA = [
  { id: 'c1', text: 'pnpm nx test @agimon-ai/po-goal passes' },
  { id: 'c2', text: 'CI is green on the release branch' },
  { id: 'c3', text: 'The Activity dock shows the checklist at 390 px phone width' },
];
const props = slotPropsFixture({
  sessionId: 's1',
  statuses: {
    [GOAL_VIEW_STATUS_KEY]: formatGoalStatusView(OBJECTIVE, 'active 52.1k/100k'),
    [GOAL_CRITERIA_STATUS_KEY]:
      formatGoalCriteriaView({
        criteria: CRITERIA,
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
const unbudgeted = slotPropsFixture({
  sessionId: 's1',
  statuses: { [GOAL_VIEW_STATUS_KEY]: formatGoalStatusView(OBJECTIVE, 'paused') },
}).props;
const noop = (): void => undefined;

function Phone({ scheme, children }: { scheme: 'dark' | 'light'; children: React.ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme as never);
  return (
    <PoNativeProvider>
      <View style={{ width: 390, height: 844 }}>{children}</View>
    </PoNativeProvider>
  );
}

const sheet = (draft: GoalDraft) => (
  <GoalDraftSheet
    draft={draft}
    objective={OBJECTIVE}
    rows={CRITERIA.map(({ text }) => text)}
    stale={false}
    pending={false}
    onChange={noop}
    onSubmit={noop}
    onClose={noop}
  />
);

export const Dark = {
  render: () => (
    <Phone scheme="dark">
      <GoalPanel {...props} />
    </Phone>
  ),
};
export const Light = {
  render: () => (
    <Phone scheme="light">
      <GoalPanel {...props} />
    </Phone>
  ),
};
/** No budget and no criteria: the bar goes, and Resume replaces Pause. */
export const PausedEmpty = {
  render: () => (
    <Phone scheme="dark">
      <GoalPanel {...unbudgeted} />
    </Phone>
  ),
};
export const EditCriterion = {
  render: () => <Phone scheme="dark">{sheet({ kind: 'criterion', index: 1, text: 'CI is green on main' })}</Phone>,
};
export const ConfirmRemoveGoal = { render: () => <Phone scheme="dark">{sheet({ kind: 'goal' })}</Phone> };
/** The Activity card body; the dock draws the frame and the Goal heading around it. */
export const CardDark = {
  render: () => (
    <Phone scheme="dark">
      <GoalActivitySection {...props} />
    </Phone>
  ),
};
export const CardLight = {
  render: () => (
    <Phone scheme="light">
      <GoalActivitySection {...props} />
    </Phone>
  ),
};
