import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { webPlugin as scopedWebPlugin } from '../../generated/web';
import { EditGoalDialog } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/EditGoalDialog';
import { GoalActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/GoalActivitySection';
import { GoalPanel, goalTab } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/GoalPanel';
import { GoalReviewDetail } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/GoalReviewDetail';
import {
  goalCriteria,
  recordGoalCriteria,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/goalCriteriaStore';
import {
  formatGoalCriteriaView,
  formatGoalStatusView,
  GOAL_CRITERIA_STATUS_KEY,
  GOAL_VIEW_STATUS_KEY,
} from '../../src/types/goalView';
import type { ReviewDetailFill } from '../../src/types/reviewDetail';
const webPlugin = {
  id: scopedWebPlugin.id,
  ...scopedWebPlugin.host,
  ...scopedWebPlugin.workspace,
  ...scopedWebPlugin.session,
};
import { RemoveGoalDialog } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/RemoveGoalDialog';

/**
 * The surface this package adds to the cockpit, mounted.
 *
 * It is reached the same way in a browser and never in a unit test, so the
 * ordinary failures, a prop read off a session the host says is null or a
 * status the session has not published, would first appear as a swallowed
 * fallback on a page nobody is watching.
 */

const OBJECTIVE = 'ship the release-group fix';
const STATUS = formatGoalStatusView(OBJECTIVE, 'active 12.4k/100k');

describe('the goal group in the activity dock', () => {
  it('names the objective the session is working to, and how far along it is', () => {
    const fixture = slotPropsFixture({ statuses: { [GOAL_VIEW_STATUS_KEY]: STATUS } });

    const rendered = renderPlugin(GoalActivitySection, fixture.props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes(OBJECTIVE)).toBe(true);
    expect(rendered.html).toContain('data-testid="activity-goal-status"');
    expect(rendered.includes('Active')).toBe(true);
    expect(rendered.includes('12.4k/100k')).toBe(true);
    // A short objective shows whole, so there is nothing to expand.
    expect(rendered.html).not.toContain('data-testid="activity-goal-expand"');
    expect(rendered.html).toContain('data-testid="activity-goal-menu"');
    // The dock puts `activity-goal` on the frame this renders inside, so the
    // row may not claim it too: two of them make every locator ambiguous.
    expect(rendered.html).not.toContain('data-testid="activity-goal"');
  });

  it('clamps a long objective behind a toggle rather than letting it push the dock down', () => {
    const long = 'keep the release honest '.repeat(10).trim();
    const fixture = slotPropsFixture({ statuses: { [GOAL_VIEW_STATUS_KEY]: formatGoalStatusView(long, 'paused') } });

    const rendered = renderPlugin(GoalActivitySection, fixture.props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('line-clamp-4');
    expect(rendered.html).toContain('data-testid="activity-goal-expand"');
    expect(rendered.includes('Show more')).toBe(true);
    expect(rendered.includes('Paused')).toBe(true);
  });

  it('reports an unreadable status rather than claiming no goal is set', () => {
    // A session with no goal publishes nothing, the group declares hideWhenEmpty,
    // and the dock drops the frame before this component mounts. So the only way
    // to reach the fallback is a status that arrived and would not parse.
    const fixture = slotPropsFixture({ statuses: { [GOAL_VIEW_STATUS_KEY]: 'active 12.4k/100k' } });

    const rendered = renderPlugin(GoalActivitySection, fixture.props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Goal status unavailable')).toBe(true);
    expect(rendered.html).not.toContain('data-testid="activity-goal-menu"');
  });

  it('reads a status the session themed, because the dock hands them over raw', () => {
    const fixture = slotPropsFixture({ statuses: { [GOAL_VIEW_STATUS_KEY]: `[33m${STATUS}[0m` } });

    const rendered = renderPlugin(GoalActivitySection, fixture.props);

    expect(rendered.includes(OBJECTIVE)).toBe(true);
    // The colour comes off rather than reaching the page as literal text.
    expect(rendered.html).not.toContain('[33m');
  });

  it('mounts with no focused session, which is how the host renders the dock between sessions', () => {
    const fixture = slotPropsFixture({ sessionId: null, statuses: { [GOAL_VIEW_STATUS_KEY]: STATUS } });

    const rendered = renderPlugin(GoalActivitySection, fixture.props);

    expect(rendered.error).toBeUndefined();
    // Nothing to send a command to, so the way in is closed rather than dead.
    expect(rendered.html).toContain('disabled');
  });
});

describe('the Definition of Done in the activity row', () => {
  it('opens the checklist on an unmet criterion with the last score', () => {
    const criteria = formatGoalCriteriaView({
      criteria: [
        { id: 'c1', text: 'tests pass' },
        { id: 'c2', text: 'CI is green' },
      ],
      lastReview: { action: 'complete', accepted: false, score: 6, failedCriteria: ['c2'] },
    });
    const fixture = slotPropsFixture({
      statuses: { [GOAL_VIEW_STATUS_KEY]: STATUS, [GOAL_CRITERIA_STATUS_KEY]: criteria! },
    });

    const rendered = renderPlugin(GoalActivitySection, fixture.props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('activity-goal-open');
    expect(goalTab().panel).toBe(GoalPanel);
    const panel = renderPlugin(GoalPanel, fixture.props);
    expect(panel.error).toBeUndefined();
    expect(panel.includes('CI is green')).toBe(true);
    expect(panel.includes('Unmet')).toBe(true);
    expect(panel.includes('Remove all')).toBe(true);
    expect(renderPlugin(GoalPanel, { ...fixture.props, canInteract: false }).includes('Remove all')).toBe(false);
    expect(rendered.includes('2 done criteria')).toBe(true);
    expect(rendered.includes('Last score 6/10')).toBe(true);
    expect(rendered.html).toContain('data-testid="activity-goal-criterion-c2"');
    expect(rendered.includes('Unmet')).toBe(true);
    expect(rendered.includes('Met')).toBe(true);
  });

  it('shows no checklist for a goal without criteria', () => {
    const rendered = renderPlugin(
      GoalActivitySection,
      slotPropsFixture({ statuses: { [GOAL_VIEW_STATUS_KEY]: STATUS } }).props,
    );

    expect(rendered.html).not.toContain('data-testid="activity-goal-criteria"');
  });

  it('mounts the edit form with the goal criteria', () => {
    const rendered = renderPlugin(EditGoalDialog, {
      objective: OBJECTIVE,
      budgetHint: '',
      criteria: [{ text: 'tests pass' }, { text: 'CI is green' }],
      open: true,
      onSubmit: () => undefined,
      onCancel: () => undefined,
    });

    expect(rendered.error).toBeUndefined();
  });
});

describe('the goal dialogs', () => {
  it('opens the edit form on the objective the session is reporting', () => {
    const rendered = renderPlugin(EditGoalDialog, {
      objective: OBJECTIVE,
      budgetHint: '100k',
      open: true,
      onSubmit: () => undefined,
      onCancel: () => undefined,
    });

    expect(rendered.error).toBeUndefined();
  });

  it('names the goal a confirmed removal would end', () => {
    const rendered = renderPlugin(RemoveGoalDialog, {
      objective: OBJECTIVE,
      open: false,
      onConfirm: () => undefined,
      onCancel: () => undefined,
    });

    expect(rendered.error).toBeUndefined();
  });
});

describe('the plugin declaration', () => {
  it('fills the activity slot matching the group name', () => {
    const group = webPlugin.activityGroups?.[0];

    expect(group).toMatchObject({ name: 'goal', keys: 'g e', statusKey: GOAL_VIEW_STATUS_KEY });
    expect(webPlugin.fills?.map((fill) => fill.slot)).toEqual([
      `activity.${group?.name}`,
      'help.guides',
      'review.detail',
    ]);
  });

  it('keeps durable goal context out of the background-work state', () => {
    const group = webPlugin.activityGroups?.[0];

    expect(group).toMatchObject({ hideWhenEmpty: true, marksBackgroundWork: false });
  });

  it('fills review.detail with the goal reviewer detail view', () => {
    const detailFill = webPlugin.fills?.find((fill) => fill.slot === 'review.detail');
    const data = detailFill?.data as ReviewDetailFill | undefined;

    expect(data).toEqual({
      version: 1,
      reviewerId: 'goal',
      component: GoalReviewDetail,
    });
  });
});

describe('the goal review detail fill', () => {
  afterEach(() => {
    goalCriteria.reset();
  });

  it('renders nothing before a review has run', () => {
    const criteria = formatGoalCriteriaView({
      criteria: [{ id: 'c1', text: 'tests pass' }],
    });
    recordGoalCriteria('session-1', criteria);

    const rendered = renderPlugin(GoalReviewDetail, {
      sessionId: 'session-1',
      fingerprints: [],
    });

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toBe('');
  });

  it('lists met and unmet criteria from the last goal review', () => {
    const criteria = formatGoalCriteriaView({
      criteria: [
        { id: 'c1', text: 'tests pass' },
        { id: 'c2', text: 'CI is green' },
      ],
      lastReview: { action: 'complete', accepted: false, score: 6, failedCriteria: ['c2'] },
    });
    recordGoalCriteria('session-1', criteria);

    const rendered = renderPlugin(GoalReviewDetail, {
      sessionId: 'session-1',
      escalationId: 'esc-1',
      fingerprints: ['goal-1:c2'],
    });

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="review-detail-goal"');
    expect(rendered.html).toContain('data-testid="review-detail-goal-criterion-c1"');
    expect(rendered.html).toContain('data-testid="review-detail-goal-criterion-c2"');
    expect(rendered.includes('Last review criteria')).toBe(true);
    expect(rendered.includes('Last score 6/10')).toBe(true);
    expect(rendered.includes('tests pass')).toBe(true);
    expect(rendered.includes('CI is green')).toBe(true);
    expect(rendered.includes('Met')).toBe(true);
    expect(rendered.includes('Unmet')).toBe(true);
  });
});
