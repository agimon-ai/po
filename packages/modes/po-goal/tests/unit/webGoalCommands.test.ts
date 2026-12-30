import { describe, expect, it } from 'vitest';

import {
  budgetHintOf,
  CLEAR_GOAL_COMMAND,
  criteriaLineCount,
  editGoalCommand,
  formatCriteriaLines,
  goalActionAcknowledged,
  goalBudgetProgress,
  goalChecklistCommand,
  goalDraftCommand,
  goalObjectiveCommand,
  goalStateParts,
  goalStatusLabel,
  goalStatusTone,
  isLongObjective,
  lifecycleCommandOf,
  normalizeObjective,
  parseCriteriaLines,
  PAUSE_GOAL_COMMAND,
  RESUME_GOAL_COMMAND,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/goalCommands';
import { formatStatus, isResumableGoalStatus } from '../../src/models/stateMachine';
import { parseGoalCommand } from '../../src/services/parser';
import { type ActiveGoal, GOAL_STATUSES, MAX_OBJECTIVE_LENGTH } from '../../src/types/goal';
import { formatGoalCriteriaView } from '../../src/types/goalView';

/**
 * What the cockpit's edit form sends.
 *
 * The dialog previews the command it builds, so a command that does not parse
 * back to the edit the reader asked for is a lie told in the preview and caught
 * only on a live session. These assertions run the builder's output back
 * through the session's own parser to keep the two honest.
 */
describe('the goal edit command', () => {
  it('parses back to the edit the form describes', () => {
    const command = editGoalCommand('ship the release-group fix', '100k');

    expect(command).toBe('/goal edit --tokens 100k ship the release-group fix');
    expect(parseGoalCommand('edit --tokens 100k ship the release-group fix')).toEqual({
      kind: 'edit',
      objective: 'ship the release-group fix',
      tokenBudget: 100_000,
    });
  });

  it('collapses whitespace the way Pi would, so the preview matches the result', () => {
    expect(editGoalCommand('  ship   the\n  fix  ', '')).toBe('/goal edit ship the fix');
    expect(parseGoalCommand('edit ship the fix')).toMatchObject({ objective: 'ship the fix' });
  });

  it('omits --tokens for a blank budget, which is what keeps the current one', () => {
    expect(editGoalCommand('objective', '')).toBe('/goal edit objective');
    expect(editGoalCommand('objective', '   ')).toBe('/goal edit objective');
    expect(parseGoalCommand('edit objective')).toMatchObject({ tokenBudget: undefined });
  });

  it('accepts the budget wordings the session accepts', () => {
    expect(editGoalCommand('o', '1.5m')).toBe('/goal edit --tokens 1.5m o');
    expect(editGoalCommand('o', '500')).toBe('/goal edit --tokens 500 o');
    expect(editGoalCommand('o', '12.4k')).toBe('/goal edit --tokens 12.4k o');
  });

  it('refuses what the session would otherwise only reject after a round trip', () => {
    expect(editGoalCommand('', '')).toBeUndefined();
    expect(editGoalCommand('   \n ', '')).toBeUndefined();
    expect(editGoalCommand('objective', 'soon')).toBeUndefined();
    expect(editGoalCommand('objective', '9e3')).toBeUndefined();
    expect(editGoalCommand('x'.repeat(MAX_OBJECTIVE_LENGTH + 1), '')).toBeUndefined();
    expect(normalizeObjective('x'.repeat(MAX_OBJECTIVE_LENGTH))).toHaveLength(MAX_OBJECTIVE_LENGTH);
  });
});

describe('the budget hint', () => {
  it('takes the budget out of a state line as a value --tokens accepts', () => {
    expect(budgetHintOf('active 12.4k/100k')).toBe('100k');
    expect(budgetHintOf('budget 100k/100k')).toBe('100k');
    expect(editGoalCommand('o', budgetHintOf('active 12.4k/100k'))).toBe('/goal edit --tokens 100k o');
  });

  it('is empty for a goal with no budget, where the state carries elapsed time instead', () => {
    expect(budgetHintOf('active 4m')).toBe('');
    expect(budgetHintOf('paused')).toBe('');
  });
});

describe('the budget progress', () => {
  it('reads the abbreviated counts either side of the slash', () => {
    expect(goalBudgetProgress('active 52.1k/100k')).toEqual({ value: 52_100, max: 100_000 });
    expect(goalBudgetProgress('budget 1.5m/1.5m')).toEqual({ value: 1_500_000, max: 1_500_000 });
    expect(goalBudgetProgress('active 900/1k')).toEqual({ value: 900, max: 1_000 });
  });

  it('is absent when there is no usable budget to draw', () => {
    for (const state of ['active 4m', 'paused', 'active 1/2/3', 'active x/100k', 'active 1k/0'])
      expect(goalBudgetProgress(state)).toBeUndefined();
  });
});

describe('the goal screen drafts', () => {
  const rows = ['tests pass', 'CI is green'];
  const command = (draft: Parameters<typeof goalDraftCommand>[0]) => goalDraftCommand(draft, 'ship it', rows);

  it('changes only the named criterion, and one past the last adds a row', () => {
    expect(command({ kind: 'criterion', index: 1, text: 'main is green' })).toBe(
      '/goal edit --done "tests pass" --done "main is green"',
    );
    expect(command({ kind: 'criterion', index: 2, text: 'docs updated' })).toBe(
      '/goal edit --done "tests pass" --done "CI is green" --done "docs updated"',
    );
  });

  it('removes one criterion, and clears the list with its last', () => {
    expect(command({ kind: 'remove', index: 0 })).toBe('/goal edit --done "CI is green"');
    expect(goalDraftCommand({ kind: 'remove', index: 0 }, 'ship it', ['only'])).toBe('/goal edit --clear-done');
    expect(command({ kind: 'clear' })).toBe('/goal edit --clear-done');
  });

  it('edits the objective and removes the goal', () => {
    expect(command({ kind: 'objective', text: 'ship it today' })).toBe('/goal edit "ship it today"');
    expect(command({ kind: 'goal' })).toBe(CLEAR_GOAL_COMMAND);
  });

  it('sends nothing for an unchanged, blank or repeated value', () => {
    expect(command({ kind: 'objective', text: ' ship it ' })).toBeUndefined();
    expect(command({ kind: 'criterion', index: 0, text: 'tests pass' })).toBeUndefined();
    expect(command({ kind: 'criterion', index: 2, text: ' ' })).toBeUndefined();
    expect(command({ kind: 'criterion', index: 2, text: 'TESTS PASS' })).toBeUndefined();
  });
});

describe('the goal clear command', () => {
  it('is the verb the session already answers', () => {
    expect(CLEAR_GOAL_COMMAND).toBe('/goal clear');
    expect(parseGoalCommand('clear')).toEqual({ kind: 'clear' });
  });
});

const goal = (status: ActiveGoal['status'], tokenBudget?: number): ActiveGoal => ({
  id: 'g1',
  text: 'ship it',
  status,
  startedAt: 0,
  updatedAt: 0,
  iteration: 1,
  tokenBudget,
  tokensUsed: 12_400,
  timeUsedSeconds: 180,
  baselineTokens: 0,
  automaticModelTurns: 0,
  toolFreeRepeatCount: 0,
});

/**
 * The row's pause and resume, checked against the session's own status line
 * and transition rules, so the menu never offers a verb the session refuses.
 */
describe('the goal lifecycle commands', () => {
  it('are verbs the session parses', () => {
    expect(parseGoalCommand(PAUSE_GOAL_COMMAND.replace('/goal ', ''))).toEqual({ kind: 'pause' });
    expect(parseGoalCommand(RESUME_GOAL_COMMAND.replace('/goal ', ''))).toEqual({ kind: 'resume' });
  });

  it.each(GOAL_STATUSES.flatMap((status) => [goal(status), goal(status, 100_000)]))(
    'offers pause only to an active goal and resume only to a resumable one ($status)',
    (subject) => {
      const { status } = goalStateParts(formatStatus(subject) ?? '');
      const expected =
        subject.status === 'active'
          ? PAUSE_GOAL_COMMAND
          : isResumableGoalStatus(subject.status)
            ? RESUME_GOAL_COMMAND
            : undefined;

      expect(lifecycleCommandOf(status)).toBe(expected);
      // Every state the session can report has a worded, sentence-case label.
      expect(goalStatusLabel((_key, fallback) => fallback, status)).toMatch(/^[A-Z]/u);
    },
  );

  it('splits the state word from its detail and tones held goals', () => {
    expect(goalStateParts('active 12.4k/100k')).toEqual({ status: 'active', detail: '12.4k/100k' });
    expect(goalStateParts('paused')).toEqual({ status: 'paused', detail: '' });
    expect(goalStatusTone('active')).toBe('green');
    expect(goalStatusTone('budget')).toBe('yellow');
    expect(goalStatusTone('paused')).toBe('neutral');
    expect(goalStatusLabel((_key, fallback) => fallback, 'someday')).toBe('someday');
  });

  it('clamps only an objective long enough to crowd the dock', () => {
    expect(isLongObjective('ship it')).toBe(false);
    expect(isLongObjective('x'.repeat(161))).toBe(true);
  });
});

it('acknowledges goal actions only when status reflects the requested change', () => {
  expect(goalActionAcknowledged(PAUSE_GOAL_COMMAND, 'active 2k/100k · original')).toBe(false);
  expect(goalActionAcknowledged(PAUSE_GOAL_COMMAND, 'paused · original')).toBe(true);
  expect(goalActionAcknowledged(RESUME_GOAL_COMMAND, 'active 2k/100k · original')).toBe(true);
  expect(goalActionAcknowledged(CLEAR_GOAL_COMMAND, 'malformed')).toBe(false);
  expect(goalActionAcknowledged(CLEAR_GOAL_COMMAND, undefined)).toBe(true);
  const edit = '/goal edit --tokens 100000 revised';
  expect(goalActionAcknowledged(edit, 'active 2k/100k · original')).toBe(false);
  expect(goalActionAcknowledged(edit, 'active 2k/50k · revised')).toBe(false);
  expect(goalActionAcknowledged(edit, 'active 2k/100k · revised')).toBe(true);
});

describe('the Definition of Done in the edit command', () => {
  it('emits escaped --done flags that parse back to the same criteria', () => {
    const command = editGoalCommand('ship it', '', '- tests pass\nsay "done" in C:\\tmp\n\ntests pass', true);
    expect(command).toBe('/goal edit --done "tests pass" --done "say \\"done\\" in C:\\\\tmp" ship it');
    expect(parseGoalCommand(command!.slice('/goal '.length))).toMatchObject({
      kind: 'edit',
      objective: 'ship it',
      criteria: [
        { id: 'c1', text: 'tests pass' },
        { id: 'c2', text: 'say "done" in C:\\tmp' },
      ],
    });
  });

  it('clears criteria only when the goal had some, and refuses too many', () => {
    expect(editGoalCommand('ship it', '', '', true)).toBe('/goal edit --clear-done ship it');
    expect(editGoalCommand('ship it', '', '', false)).toBe('/goal edit ship it');
    const many = Array.from({ length: 13 }, (_, index) => 'criterion ' + index).join('\n');
    expect(editGoalCommand('ship it', '', many)).toBeUndefined();
    expect(criteriaLineCount(many)).toBe(13);
    expect(parseCriteriaLines('x'.repeat(301))).toBeUndefined();
    expect(formatCriteriaLines([{ text: 'a' }, { text: 'b' }])).toBe('a\nb');
  });

  it('acknowledges a Definition-of-Done-only edit once the criteria read back', () => {
    const status = 'active 2k/100k · ship it';
    const command = editGoalCommand('ship it', '', 'say "done"\nCI green', false)!;
    const held = formatGoalCriteriaView({
      criteria: [
        { id: 'c1', text: 'say "done"' },
        { id: 'c2', text: 'CI green' },
      ],
    });
    expect(goalActionAcknowledged(command, status)).toBe(false);
    expect(goalActionAcknowledged(command, status, held)).toBe(true);
    expect(goalActionAcknowledged('/goal edit --clear-done ship it', status, held)).toBe(false);
    expect(goalActionAcknowledged('/goal edit --clear-done ship it', status)).toBe(true);
  });
});

it('sends only the edited goal field and preserves literal quotes', () => {
  const objective = 'Ship "v2" today';
  expect(parseGoalCommand(goalObjectiveCommand(objective)!.slice(6))).toEqual({ kind: 'edit', objective });
  const criteria = goalChecklistCommand(['Tests pass', 'Check "v2"'])!;
  expect(parseGoalCommand(criteria.slice(6))).toEqual({
    kind: 'edit',
    criteria: [
      { id: 'c1', text: 'Tests pass' },
      { id: 'c2', text: 'Check "v2"' },
    ],
  });
  expect(goalChecklistCommand([])).toBe('/goal edit --clear-done');
  expect(goalChecklistCommand(['A', 'a'])).toBeUndefined();
  expect(goalChecklistCommand(['A\nB'])).toBeUndefined();
});
