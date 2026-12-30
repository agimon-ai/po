/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`.
 *
 * The row reads the session's own footer status, so the variants are status
 * lines in the shape `formatGoalStatusView` writes, not hand-built view models.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import {
  formatGoalCriteriaView,
  formatGoalStatusView,
  GOAL_CRITERIA_STATUS_KEY,
  GOAL_VIEW_STATUS_KEY,
  type GoalCriteriaStatusView,
} from '../../../../../../types/goalView';
import { GoalActivitySection } from './GoalActivitySection';
import { GoalCriteriaChecklist } from './GoalCriteriaChecklist';

const slot = (status?: string, sessionId: string | null = 's1', criteria?: string) =>
  slotPropsFixture({
    sessionId,
    statuses: {
      ...(status === undefined ? {} : { [GOAL_VIEW_STATUS_KEY]: status }),
      ...(criteria === undefined ? {} : { [GOAL_CRITERIA_STATUS_KEY]: criteria }),
    },
  }).props;

const CRITERIA = [
  { id: 'c1', text: 'pnpm nx test @agimon-ai/po-goal passes' },
  { id: 'c2', text: 'CI is green on the release branch' },
  { id: 'c3', text: 'The Activity dock shows the checklist at 390 px phone width' },
];

/** No review has run yet: every criterion is unchecked. */
const UNCHECKED: GoalCriteriaStatusView = { criteria: CRITERIA };
/** A rejected completion that named c2 unmet: c1 and c3 passed. */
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
/** An accepted completion: every criterion met. */
const ACCEPTED: GoalCriteriaStatusView = {
  criteria: CRITERIA,
  lastReview: { action: 'complete', accepted: true, score: 9, verdict: 'All criteria proven.' },
};

const LONG_OBJECTIVE =
  'Polish the goal activity row and its dialogs: widen the edit dialog, add pause and resume to the menu, ' +
  'show the state as a coloured chip, clamp long objectives behind a show more toggle, and keep the web and ' +
  'native rows at parity with tests and stories for every state the session can report.';

const meta = {
  title: 'Goal/GoalActivitySection',
  component: GoalActivitySection,
  tags: ['style-system'],
};

export default meta;

const Variant = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex w-80 flex-col gap-2">
    <span className="text-sm text-po-dim">{label}</span>
    {children}
  </div>
);

export const Playground = {
  render: () => (
    <div className="grid grid-cols-3 gap-6 bg-po-bg p-6">
      <Variant label="Budgeted goal">
        <GoalActivitySection
          {...slot(formatGoalStatusView('ship the plan panel and its activity row', 'active 12.4k/100k'))}
        />
      </Variant>
      <Variant label="Unbudgeted goal">
        <GoalActivitySection {...slot(formatGoalStatusView('keep the cockpit render pipeline green', 'active 3m'))} />
      </Variant>
      <Variant label="Long objective, clamped">
        <GoalActivitySection {...slot(formatGoalStatusView(LONG_OBJECTIVE, 'active 41.2k/200k'))} />
      </Variant>
      <Variant label="Paused">
        <GoalActivitySection {...slot(formatGoalStatusView('ship the plan panel and its activity row', 'paused'))} />
      </Variant>
      <Variant label="Blocked">
        <GoalActivitySection {...slot(formatGoalStatusView('migrate the session store to sqlite', 'blocked'))} />
      </Variant>
      <Variant label="Budget reached">
        <GoalActivitySection
          {...slot(formatGoalStatusView('ship the plan panel and its activity row', 'budget 100k/100k'))}
        />
      </Variant>
      <Variant label="Usage limit">
        <GoalActivitySection {...slot(formatGoalStatusView('keep the cockpit render pipeline green', 'usage'))} />
      </Variant>
      <Variant label="Complete">
        <GoalActivitySection {...slot(formatGoalStatusView('ship the plan panel and its activity row', 'complete'))} />
      </Variant>
      <Variant label="No session, menu disabled">
        <GoalActivitySection
          {...slot(formatGoalStatusView('ship the plan panel and its activity row', 'active 12.4k/100k'), null)}
        />
      </Variant>
      <Variant label="Definition of Done, unchecked (collapsed)">
        <GoalActivitySection
          {...slot(
            formatGoalStatusView('ship the release', 'active 12.4k/100k'),
            's1',
            formatGoalCriteriaView(UNCHECKED),
          )}
        />
      </Variant>
      <Variant label="Definition of Done, rejected (opens on unmet)">
        <GoalActivitySection
          {...slot(
            formatGoalStatusView('ship the release', 'active 52.1k/100k'),
            's1',
            formatGoalCriteriaView(REJECTED),
          )}
        />
      </Variant>
      <Variant label="Unreadable status">
        {/* Not "no goal set": that session publishes nothing, and the dock drops
            the whole group before this component mounts. */}
        <GoalActivitySection {...slot('active 12.4k/100k')} />
      </Variant>
    </div>
  ),
};

/** The Activity row's Definition of Done checklist in each state: unchecked, met and unmet with the last score. */
export const DefinitionOfDone = {
  render: () => (
    <div className="grid grid-cols-3 gap-6 bg-po-bg p-6">
      <Variant label="Unchecked, open">
        <GoalCriteriaChecklist view={UNCHECKED} defaultOpen />
      </Variant>
      <Variant label="Rejected: c2 unmet, score 6">
        <GoalCriteriaChecklist view={REJECTED} />
      </Variant>
      <Variant label="Accepted: all met, score 9">
        <GoalCriteriaChecklist view={ACCEPTED} defaultOpen />
      </Variant>
    </div>
  ),
};

/** The full row at phone width with a rejected review, so the checklist opens under the objective. */
export const DefinitionOfDonePhone = {
  render: () => (
    <div className="w-[390px] bg-po-bg p-4">
      <GoalActivitySection
        {...slot(
          formatGoalStatusView('ship the release with green CI and the new checklist', 'active 52.1k/100k'),
          's1',
          formatGoalCriteriaView(REJECTED),
        )}
      />
    </div>
  ),
};
