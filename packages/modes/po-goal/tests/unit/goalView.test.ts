import { describe, expect, it, vi } from 'vitest';

import nativeGroup from '../../src/extensions/workspaces/sessions/(frontend)/activity-group/goal.native';
import webGroup from '../../src/extensions/workspaces/sessions/(frontend)/activity-group/goal.web';
import {
  formatGoalCriteriaView,
  formatGoalStatusView,
  goalCriterionState,
  parseGoalCriteriaView,
  parseGoalStatusView,
} from '../../src/types/goalView';

vi.mock('@agimon-ai/po-native-components', () => ({ SparklesIcon: () => null }));
/**
 * The wire format between the session and the activity dock.
 *
 * It travels on a status line, which is a plain string the host relays raw, so
 * everything the dock knows about the goal survives or dies here.
 */
describe('the goal status line', () => {
  it('keeps native Activity visibility and work semantics identical to web', () => {
    const { label: nativeLabel, icon: _nativeIcon, ...nativeBehavior } = nativeGroup;
    const { label: webLabel, icon: _webIcon, ...webBehavior } = webGroup;
    const fallback = (_key: string, english: string) => english;
    expect(nativeBehavior).toEqual(webBehavior);
    expect(typeof nativeLabel === 'function' ? nativeLabel(fallback) : nativeLabel).toBe('Goal');
    expect(typeof webLabel === 'function' ? webLabel(fallback) : webLabel).toBe('Goal');
  });
  it('round-trips the state and the objective', () => {
    const line = formatGoalStatusView('ship the release-group fix', 'active 12.4k/100k');

    expect(parseGoalStatusView(line)).toEqual({ state: 'active 12.4k/100k', objective: 'ship the release-group fix' });
  });

  it('keeps an objective that contains the separator whole', () => {
    // The split is on the first separator, not the last, so a goal worded with
    // one does not lose everything before its last occurrence.
    const objective = 'read a · then b · then c';

    expect(parseGoalStatusView(formatGoalStatusView(objective, 'paused'))).toEqual({ state: 'paused', objective });
  });

  it('reads a status the session themed, because the dock hands them over raw', () => {
    const line = `[33m${formatGoalStatusView('themed', 'active 4m')}[0m`;

    expect(parseGoalStatusView(line)).toEqual({ state: 'active 4m', objective: 'themed' });
  });

  it('reports no goal for an absent, empty, or objective-less line', () => {
    expect(parseGoalStatusView(undefined)).toBeUndefined();
    expect(parseGoalStatusView('')).toBeUndefined();
    // A state on its own is what the footer's own key already carries; without
    // an objective there is no row to draw.
    expect(parseGoalStatusView('active 4m')).toBeUndefined();
    expect(parseGoalStatusView('active 4m ·   ')).toBeUndefined();
  });
});

describe('the goal criteria status', () => {
  const criteria = [
    { id: 'c1', text: 'tests pass' },
    { id: 'c2', text: 'CI is green' },
  ];

  it('round-trips the checklist and the last review', () => {
    const view = {
      criteria,
      lastReview: { action: 'complete' as const, accepted: false, score: 6, verdict: 'no', failedCriteria: ['c2'] },
    };
    expect(parseGoalCriteriaView(formatGoalCriteriaView(view))).toEqual(view);
    expect(formatGoalCriteriaView({ criteria: [] })).toBeUndefined();
  });

  it('reads malformed input as no checklist and drops a malformed review', () => {
    expect(parseGoalCriteriaView(undefined)).toBeUndefined();
    expect(parseGoalCriteriaView('{not json')).toBeUndefined();
    expect(parseGoalCriteriaView('{"criteria":[{"id":"c1"}]}')).toBeUndefined();
    expect(parseGoalCriteriaView(JSON.stringify({ criteria, lastReview: { action: 'x' } }))).toEqual({ criteria });
    expect(parseGoalCriteriaView('x'.repeat(20_000))).toBeUndefined();
  });

  it('marks criteria met, unmet or unchecked from the last completion review', () => {
    expect(goalCriterionState({ criteria }, 'c1')).toBe('unchecked');
    const rejected = {
      criteria,
      lastReview: { action: 'complete' as const, accepted: false, failedCriteria: ['c2'] },
    };
    expect(goalCriterionState(rejected, 'c1')).toBe('met');
    expect(goalCriterionState(rejected, 'c2')).toBe('unmet');
    expect(goalCriterionState({ criteria, lastReview: { action: 'complete', accepted: true } }, 'c2')).toBe('met');
    expect(goalCriterionState({ criteria, lastReview: { action: 'block', accepted: true } }, 'c1')).toBe('unchecked');
  });
});
