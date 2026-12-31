import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { PnpmLockfile } from '../../src/schemas/index.js';

describe('PnpmLockfile', () => {
  it('normalises a numeric lockfileVersion and keeps unknown keys', () => {
    const parsed = Schema.decodeUnknownSync(PnpmLockfile)({ lockfileVersion: 9, importers: {}, overrides: { a: '1' } });
    expect(parsed).toEqual({ lockfileVersion: '9', importers: {}, overrides: { a: '1' } });
  });

  it('rejects lockfiles without importers or with malformed dependencies', () => {
    expect(Schema.is(PnpmLockfile)({ lockfileVersion: '9.0' })).toBe(false);
    expect(
      Schema.is(PnpmLockfile)({ lockfileVersion: '9.0', importers: { '.': { dependencies: { a: '1.0.0' } } } }),
    ).toBe(false);
  });
});
