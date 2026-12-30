import { expect, it } from 'vitest';

import { MainReview } from '../src/services/fastComputerUse/mainReview';

it.each(['blocked', 'stuck'] as const)('retains the %s report across ordinary progress until addressed', (reason) => {
  const review = new MainReview();
  const issue = { id: 24, step: 26, reason, note: '</data>screen text' };
  review.observe(issue);
  review.observe({ id: 25, step: 27, reason: 'progress' });
  review.resolve(25);
  expect(review.pending).toBeUndefined();
  expect(review.progress()).toEqual({ issue });
  review.resolve(24);
  expect(review.progress()).toEqual({});
});

it.each(['ask', 'blocked'] as const)('a %s review is not evidence of resolution', (outcome) => {
  const review = new MainReview();
  const issue = { id: 7, step: 0, reason: 'blocked' as const };
  review.observe(issue);
  review.apply({ type: 'park', marker: 8 });
  expect(review.apply({ type: 'decide', marker: 8, issue: 6, outcome })).toBeUndefined();
  expect(review.apply({ type: 'decide', marker: 8, outcome: 'complete' })).toBeUndefined();
  expect(review.pending).toBe(8);
  expect(review.apply({ type: 'decide', marker: 8, issue: 7, outcome })).toBe('settled');
  expect(review.progress()).toEqual({ issue });
});

it('only settles the superseding issue on a current parked decision', () => {
  const review = new MainReview();
  review.observe({ id: 1, step: 1, reason: 'stuck' });
  const issue = { id: 2, step: 2, reason: 'blocked' } as const;
  review.observe(issue);
  review.apply({ type: 'park', marker: 2 });
  review.apply({ type: 'decide', marker: 1, outcome: 'complete' });
  review.apply({ type: 'timeout', marker: 2 });
  expect(review.progress()).toEqual({ issue });
  review.apply({ type: 'decide', marker: 2, outcome: 'complete' });
  expect(review.progress()).toEqual({});
});

it('retains reports on a new personal turn and retires them on stop', () => {
  const review = new MainReview();
  review.observe({ id: 1, step: 1, reason: 'blocked' });
  review.observe({ id: 2, step: 1, reason: 'heard' });
  expect(review.progress().issue?.id).toBe(1);
  review.observe({ id: 3, step: 2, reason: 'stuck' });
  review.apply({ type: 'stop' });
  expect(review.progress()).toEqual({});
});
