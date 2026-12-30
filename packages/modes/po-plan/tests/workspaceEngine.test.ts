import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { PLAN_DOD_TRACKED_TASKS } from '../src/services/planDefinitionOfDone';
import { makeWorkspaceEngine } from '../src/services/workspaceEngine';

it('isolates criteria, decisions and task tracking across calls on one workspace engine', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const text = '## Definition of Done\n- Verify A';
  const first = engine.planReview(text, true, '## Definition of Done\n- Decision only');
  expect(first.dod.criteria).toEqual(['Verify A', PLAN_DOD_TRACKED_TASKS]);
  expect(first.content).toContain('Decision only');
  first.dod.criteria.push('mutated');
  const other = engine.planReview('Plan B', false, '');
  expect(other.content).toBe('Plan B');
  expect(other.dod.criteria).toEqual([]);
  expect(engine.planReview(text, false, '').dod.criteria).toEqual(['Verify A']);
});
