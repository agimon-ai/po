import { describe, expect, it } from 'vitest';

import { GoalError, GoalHistoryError, GoalIoError, GoalReviewRejected } from '../../../src/dataTypes/goalErrors';

describe('po-goal tagged errors', () => {
  it('GoalHistoryError preserves tag, name, message, cause, and instanceof', () => {
    const cause = new Error('disk full');
    const err = new GoalHistoryError({ message: 'History failed.', cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(GoalHistoryError);
    expect(err._tag).toBe('GoalHistoryError');
    expect(err.name).toBe('GoalHistoryError');
    expect(err.message).toBe('History failed.');
    expect(err.cause).toBe(cause);
  });

  it('GoalIoError and GoalReviewRejected preserve subclass chain, tag, name, and getters', () => {
    const cause = Object.assign(new Error('enoent'), { code: 'ENOENT' });
    const io = new GoalIoError({ message: 'Read failed.', cause });
    expect(io).toBeInstanceOf(Error);
    expect(io).toBeInstanceOf(GoalIoError);
    expect(io._tag).toBe('GoalIoError');
    expect(io.name).toBe('GoalIoError');
    expect(io.code).toBe('ENOENT');

    const rejected = new GoalReviewRejected({
      score: 0.4,
      verdict: 'Needs more evidence.',
      failedCriteria: ['c1'],
    });
    expect(rejected).toBeInstanceOf(Error);
    expect(rejected).toBeInstanceOf(GoalIoError);
    expect(rejected).toBeInstanceOf(GoalReviewRejected);
    expect(rejected._tag).toBe('GoalReviewRejected');
    expect(rejected.name).toBe('GoalReviewRejected');
    expect(rejected.message).toBe('Needs more evidence.');
    expect(rejected.score).toBe(0.4);
    expect(rejected.verdict).toBe('Needs more evidence.');
    expect(rejected.failedCriteria).toEqual(['c1']);
  });

  it('GoalError preserves tag, name, code, message, and cause', () => {
    const cause = new Error('root');
    const err = new GoalError({ code: 'goal/not_eligible', message: 'Not eligible.', cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(GoalError);
    expect(err._tag).toBe('GoalError');
    expect(err.name).toBe('GoalError');
    expect(err.code).toBe('goal/not_eligible');
    expect(err.message).toBe('Not eligible.');
    expect(err.cause).toBe(cause);
  });
});
