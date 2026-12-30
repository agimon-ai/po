import { Cause, Data } from 'effect';
import { describe, expect, it } from 'vitest';

import { singleFailure } from '../../../src/services/effectBoundary';

class ForeignFailure extends Data.TaggedError('ForeignFailure')<{ readonly cause: unknown }> {}

const rejection = new ForeignFailure({ cause: undefined });
const typed = Cause.fail(rejection);
const defect = Cause.die(rejection);
const interrupted = Cause.interrupt(1);

describe('singleFailure', () => {
  it('preserves the sole typed wrapper, even when its rejection is undefined', () => {
    expect(singleFailure(typed)?.error).toBe(rejection);
  });

  it.each([
    ['empty', Cause.empty],
    ['defect with a tagged value', defect],
    ['interruption', interrupted],
    ['failure and defect', Cause.combine(typed, defect)],
    ['failure and interruption', Cause.combine(typed, interrupted)],
    ['multiple failures', Cause.combine(typed, Cause.fail(new ForeignFailure({ cause: 'other' })))],
  ])('does not extract a legacy rejection from %s', (_label, cause) => {
    expect(singleFailure(cause)).toBeUndefined();
  });
});
