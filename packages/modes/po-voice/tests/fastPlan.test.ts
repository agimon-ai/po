import { expect, it } from 'vitest';

import { MAX_PLAN_STEPS, planBrief, savedPlan, WorkPlan } from '../src/services/fastComputerUse/plan';
import { Timeline } from '../src/services/fastComputerUse/timeline';

/** The plan has no memory of its own. It stands in the history that everybody reads. */
const inHistory = (history = new Timeline()) =>
  new WorkPlan({ latest: () => history.plan, add: (plan) => history.planned(plan) });

const step = (text: string, owner: 'fast' | 'voice' | 'main' | 'person' = 'fast') => ({
  do: text,
  done: text + ' is visible.',
  owner,
});

it('has no plan until the main agent sends one, and none after new words', () => {
  const plan = inHistory();
  expect(plan.current).toBeUndefined();
  expect(plan.at).toBe(0);
  plan.replace([step('Open the report'), step('Read the total', 'voice')]);
  expect(plan.current?.do).toBe('Open the report');
  expect(plan.at).toBe(1);
  plan.clear();
  expect(plan.current).toBeUndefined();
  expect(plan.at).toBe(0);
});

it('only moves forward, and never past the last step', () => {
  const plan = inHistory();
  plan.replace([step('One'), step('Two'), step('Three')]);
  expect(plan.reach(3)).toBe(true);
  expect(plan.reach(1)).toBe(false);
  expect(plan.reach(4)).toBe(false);
  expect(plan.reach(1.5)).toBe(false);
  expect(plan.open.map(({ do: text }) => text)).toEqual(['Three']);
  expect(
    plan
      .text()
      .split('\n')
      .map((line) => line.split(' ')[0]),
  ).toEqual(['passed', 'passed', 'now']);
});

it('takes at most forty steps', () => {
  const plan = inHistory();
  plan.replace(Array(60).fill(step('One')));
  expect(plan.steps).toHaveLength(MAX_PLAN_STEPS);
});

it('comes back from the saved history at the step it had reached, or not at all', () => {
  const history = new Timeline();
  const plan = inHistory(history);
  plan.replace([step('One'), step('Two', 'voice')]);
  plan.reach(2);
  const saved: unknown = JSON.parse(JSON.stringify(history.plan));
  expect(savedPlan(saved)).toEqual(history.plan);
  const next = new Timeline();
  next.recall([], savedPlan(saved));
  expect(inHistory(next).current?.do).toBe('Two');
  // An older version also saved plans that Fast had made for itself.
  for (const broken of [
    null,
    {},
    { ...(saved as object), by: 'fast' },
    { ...(saved as object), at: 3 },
    { by: 'main', at: 1, steps: [step('One'), {}] },
  ])
    expect(savedPlan(broken)).toBeUndefined();
});

it('tells Live who does each step without the proofs', () => {
  const history = new Timeline();
  inHistory(history).replace([step('Open the list'), step('Say what it is for', 'voice')]);
  expect(planBrief(history.plan!)).toBe(
    'Plan by the main agent:\n1. [fast] Open the list\n2. [voice] Say what it is for',
  );
});

it('gives the Actors the next step that is theirs, and none that the voice or the main agent does', () => {
  const plan = inHistory();
  plan.replace([
    step('Say hello', 'voice'),
    step('Open the list'),
    step('Say what it is', 'voice'),
    step('Agree', 'person'),
  ]);
  expect(plan.current?.do).toBe('Say hello');
  expect(plan.task).toMatchObject({ at: 2, step: { do: 'Open the list' } });
  plan.reach(3);
  expect(plan.task).toMatchObject({ at: 4, step: { do: 'Agree' } });
  plan.replace([step('Say goodbye', 'voice')]);
  expect(plan.task).toBeUndefined();
});

it('goes on to the next step for the screen when a part is done, but never past one that the person has to take', () => {
  const plan = inHistory();
  plan.replace([
    step('Open Help', 'fast'),
    step('Explain it', 'voice'),
    step('Open Plugins', 'fast'),
    step('Allow Dark', 'person'),
  ]);
  expect(plan.pass()).toBe(true);
  expect(plan.task).toMatchObject({ at: 3, step: { do: 'Open Plugins' } });
  expect(plan.pass(2)).toBe(false);
  expect(plan.pass(3)).toBe(true);
  expect(plan.asksPerson()).toBe(true);
  expect(plan.pass()).toBe(false);
  expect(inHistory().pass()).toBe(false);
});

it('knows the lines that belong to a page, up to the next step for the screen or the person', () => {
  const plan = inHistory();
  plan.replace([
    step('Hello', 'voice'),
    step('Open Home'),
    step('This is Home.', 'voice'),
    step('Ask for Design', 'main'),
    step('I asked for Design.', 'voice'),
    step('Open Design'),
    step('May I?', 'person'),
    step('Goodbye.', 'voice'),
  ]);
  const said = (after: number) => plan.lines(after).map(({ at, say }) => at + ' ' + say);
  expect(said(0)).toEqual(['1 Hello']);
  expect(said(2)).toEqual(['3 This is Home.', '5 I asked for Design.']);
  expect(said(6)).toEqual([]);
  expect(said(7)).toEqual(['8 Goodbye.']);
  expect(plan.scripted).toBe(true);
  plan.replace([step('Open Home')]);
  expect(plan.scripted).toBe(false);
  expect(plan.lines(1)).toEqual([]);
});
