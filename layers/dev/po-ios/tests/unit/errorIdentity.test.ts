import { describe, expect, it } from 'vitest';

import { IosError, isIosError } from '../../src/dataTypes/iosErrors';

describe('@agimon-ai/po-ios error identity', () => {
  it('preserves IosError identity, formatted message, code, details, and type guard', () => {
    const details = { maxBooted: 2 };
    const err = new IosError({
      code: 'IOS_POOL_BUSY',
      reason: 'All simulators are in use.',
      details,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(IosError);
    expect(err._tag).toBe('IosError');
    expect(err.name).toBe('IosError');
    expect(err.code).toBe('IOS_POOL_BUSY');
    expect(err.reason).toBe('All simulators are in use.');
    expect(err.message).toBe('IOS_POOL_BUSY: All simulators are in use.');
    expect(err.details).toEqual(details);
    expect(isIosError(err)).toBe(true);
    expect(isIosError(err, 'IOS_POOL_BUSY')).toBe(true);
    expect(isIosError(err, 'IOS_NO_LEASE')).toBe(false);
  });
});
