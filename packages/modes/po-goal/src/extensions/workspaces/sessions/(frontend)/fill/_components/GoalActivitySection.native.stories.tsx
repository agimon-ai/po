import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { View } from 'react-native';

import {
  formatGoalCriteriaView,
  formatGoalStatusView,
  GOAL_CRITERIA_STATUS_KEY,
  GOAL_VIEW_STATUS_KEY,
  type GoalCriteriaStatusView,
} from '../../../../../../types/goalView';
import { GoalActivitySection, GoalCriteriaChecklist, GoalSheet } from './GoalActivitySection.native';

const meta = {
  title: 'Native/Goal/Activity',
  component: GoalActivitySection,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

const noop = (): void => undefined;

const CRITERIA = [
  { id: 'c1', text: 'pnpm nx test @agimon-ai/po-goal passes' },
  { id: 'c2', text: 'CI is green on the release branch' },
  { id: 'c3', text: 'The Activity dock shows the checklist at 390 px phone width' },
];
const UNCHECKED: GoalCriteriaStatusView = { criteria: CRITERIA };
const REJECTED: GoalCriteriaStatusView = {
  criteria: CRITERIA,
  lastReview: {
    action: 'complete',
    accepted: false,
    score: 6,
    verdict: '[unmet:c2] CI run 4812 is still failing.',
    failedCriteria: ['c2'],
  },
};
const ACCEPTED: GoalCriteriaStatusView = {
  criteria: CRITERIA,
  lastReview: { action: 'complete', accepted: true, score: 9, verdict: 'All criteria proven.' },
};

export const Playground = {
  render: () => (
    <GoalActivitySection
      {...slotPropsFixture({
        statuses: {
          [GOAL_VIEW_STATUS_KEY]: formatGoalStatusView('Finish the release review', 'active 12.4k/100k'),
        },
      }).props}
    />
  ),
};

export const Unavailable = {
  render: () => (
    <GoalActivitySection {...slotPropsFixture({ statuses: { [GOAL_VIEW_STATUS_KEY]: 'unreadable' } }).props} />
  ),
};

/** A rejected completion: the checklist opens on its own with c2 unmet and the last score. */
export const DefinitionOfDone = {
  render: () => (
    <PoNativeProvider>
      <GoalActivitySection
        {...slotPropsFixture({
          statuses: {
            [GOAL_VIEW_STATUS_KEY]: formatGoalStatusView('Ship the release with green CI', 'active 52.1k/100k'),
            [GOAL_CRITERIA_STATUS_KEY]: formatGoalCriteriaView(REJECTED) ?? '',
          },
        }).props}
      />
    </PoNativeProvider>
  ),
};

/** The checklist states side by side: unchecked, accepted (all met). */
export const DefinitionOfDoneStates = {
  render: () => (
    <>
      <GoalCriteriaChecklist view={UNCHECKED} defaultOpen />
      <GoalCriteriaChecklist view={ACCEPTED} defaultOpen />
    </>
  ),
};

/** The edit sheet with the Definition of Done input, its n/12 counter and the command preview. */
export const EditSheetDefinitionOfDone = {
  render: () => (
    <PoNativeProvider>
      <View style={{ width: 390, height: 844 }}>
        <GoalSheet
          objective="Ship the release with green CI"
          state="active 52.1k/100k"
          criteria={CRITERIA}
          mode="edit"
          submit={noop}
          close={noop}
          pending={false}
        />
      </View>
    </PoNativeProvider>
  ),
};
