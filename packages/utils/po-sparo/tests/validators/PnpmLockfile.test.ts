import { describe, expect, it } from 'vitest';

import { PnpmLockfile } from '../../src/schemas/index.js';

describe('PnpmLockfile', () => {
  it('normalises a numeric lockfileVersion and keeps unknown keys', () => {
    const parsed = PnpmLockfile.parse({ lockfileVersion: 9, importers: {}, overrides: { a: '1' } });
    expect(parsed).toEqual({ lockfileVersion: '9', importers: {}, overrides: { a: '1' } });
  });

  it('rejects lockfiles without importers or with malformed dependencies', () => {
    expect(PnpmLockfile.safeParse({ lockfileVersion: '9.0' }).success).toBe(false);
    expect(
      PnpmLockfile.safeParse({ lockfileVersion: '9.0', importers: { '.': { dependencies: { a: '1.0.0' } } } }).success,
    ).toBe(false);
  });
});
