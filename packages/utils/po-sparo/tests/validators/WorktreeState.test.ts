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
    expect(WorktreeState.parse(valid)).toEqual(valid);
  });

  it('rejects other versions and bad folders', () => {
    expect(WorktreeState.safeParse({ ...valid, version: 2 }).success).toBe(false);
    expect(WorktreeState.safeParse({ ...valid, coneFolders: ['../x'] }).success).toBe(false);
  });
});
