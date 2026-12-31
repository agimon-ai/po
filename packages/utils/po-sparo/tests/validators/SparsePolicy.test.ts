import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { SparsePolicy, ProfileName } from '../../src/schemas/SparsePolicy.js';
import { ConeFolder } from '../../src/schemas/SparseProfile.js';

const policy = { profilePattern: 'profiles/{profile}.json', baseFolders: ['docs'], excludeFolders: ['private'] };

describe('SparsePolicy', () => {
  it('has no repository-specific defaults', () => {
    expect(Schema.decodeUnknownSync(SparsePolicy, { onExcessProperty: 'error' })(policy)).toEqual(policy);
    expect(Schema.is(SparsePolicy)({})).toBe(false);
  });
  it.each([
    '../{profile}.json',
    '/{profile}.json',
    'C:/{profile}.json',
    'profiles/{unknown}.json',
    'profiles/default.json',
    '.git/{profile}',
    'profiles\\{profile}.json',
  ])('rejects unsafe pattern %s', (profilePattern) => {
    expect(Schema.is(SparsePolicy)({ ...policy, profilePattern })).toBe(false);
  });
  it.each(['../demo', '/demo', 'demo/name', 'demo:main', '-option', '', '.git', 'a\\b'])(
    'rejects unsafe profile name %s',
    (name) => {
      expect(Schema.is(ProfileName)(name)).toBe(false);
    },
  );
  it.each(['C:/absolute', 'a\\b', '.git/config', 'a\nline', 'a*'])('rejects nonportable cone %s', (folder) => {
    expect(Schema.is(ConeFolder)(folder)).toBe(false);
  });
  it('rejects overlapping base and exclusion folders', () => {
    expect(Schema.is(SparsePolicy)({ ...policy, baseFolders: ['apps'], excludeFolders: ['apps/private'] })).toBe(false);
    expect(Schema.is(SparsePolicy)({ ...policy, baseFolders: ['private/app'] })).toBe(false);
  });
});
