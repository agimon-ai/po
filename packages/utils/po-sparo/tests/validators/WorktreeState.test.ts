import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { WorktreeState } from '../../src/schemas/index.js';

const valid = {
  version: 1,
  profile: 'demo',
  full: false,
  coneFolders: ['libs'],
  extraFolders: [],
  base: 'abc',
  createdAt: '2026-10-31T00:00:00.000Z',
};

describe('WorktreeState', () => {
  it('accepts current state', () => {
    expect(Schema.decodeUnknownSync(WorktreeState)(valid)).toEqual(valid);
  });

  it('rejects other versions and bad folders', () => {
    expect(Schema.is(WorktreeState)({ ...valid, version: 2 })).toBe(false);
    expect(Schema.is(WorktreeState)({ ...valid, coneFolders: ['../x'] })).toBe(false);
  });
});
