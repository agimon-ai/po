import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { ConeFolder, SparseProfile } from '../../src/schemas/index.js';

describe('SparseProfile', () => {
  it('accepts the CI profile format', () => {
    expect(Schema.decodeUnknownSync(SparseProfile)({ includeFolders: ['libs', '.release/demo'] })).toEqual({
      includeFolders: ['libs', '.release/demo'],
    });
  });

  it.each(['', '/abs', 'trailing/', 'a/../b', './a', 'a//b'])('rejects folder %j', (folder) => {
    expect(Schema.is(ConeFolder)(folder)).toBe(false);
  });

  it('requires includeFolders', () => {
    expect(Schema.is(SparseProfile)({})).toBe(false);
  });
});
