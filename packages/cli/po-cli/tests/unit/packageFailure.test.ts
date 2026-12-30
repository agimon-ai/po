import { describe, expect, it } from 'vitest';

import { nextPackageFailureReason } from '../../src/builders/server/packageFailure';

describe('nextPackageFailureReason', () => {
  const skipped = 'skipped: this package content failed to load earlier and retries only after it changes';

  it('keeps the real cause when a retry only says it was skipped', () => {
    expect(nextPackageFailureReason('SyntaxError: Unexpected token', skipped)).toBe('SyntaxError: Unexpected token');
  });

  it('records skipped when there is no earlier cause, and a new real cause replaces the old one', () => {
    expect(nextPackageFailureReason(undefined, skipped)).toBe(skipped);
    expect(nextPackageFailureReason('old', 'new')).toBe('new');
  });

  it('caps the reason length', () => {
    expect(nextPackageFailureReason(undefined, 'x'.repeat(600))).toHaveLength(512);
  });
});
