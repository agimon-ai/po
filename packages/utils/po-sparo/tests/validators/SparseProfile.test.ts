import { describe, expect, it } from 'vitest';

import { ConeFolder, SparseProfile } from '../../src/schemas/index.js';

describe('SparseProfile', () => {
  it('accepts the CI profile format', () => {
    expect(SparseProfile.parse({ includeFolders: ['libs', '.release/demo'] })).toEqual({
      includeFolders: ['libs', '.release/demo'],
    });
  });

  it.each(['', '/abs', 'trailing/', 'a/../b', './a', 'a//b'])('rejects folder %j', (folder) => {
    expect(ConeFolder.safeParse(folder).success).toBe(false);
  });

  it('requires includeFolders', () => {
    expect(SparseProfile.safeParse({}).success).toBe(false);
  });
});
