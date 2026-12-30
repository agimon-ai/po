import { describe, expect, it } from 'vitest';

import { SparsePolicy, ProfileName } from '../../src/schemas/SparsePolicy.js';
import { ConeFolder } from '../../src/schemas/SparseProfile.js';

const policy = { profilePattern: 'profiles/{profile}.json', baseFolders: ['docs'], excludeFolders: ['private'] };

describe('SparsePolicy', () => {
  it('has no repository-specific defaults', () => {
    expect(SparsePolicy.parse(policy)).toEqual(policy);
    expect(SparsePolicy.safeParse({}).success).toBe(false);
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
    expect(SparsePolicy.safeParse({ ...policy, profilePattern }).success).toBe(false);
  });
  it.each(['../demo', '/demo', 'demo/name', 'demo:main', '-option', '', '.git', 'a\\b'])(
    'rejects unsafe profile name %s',
    (name) => {
      expect(ProfileName.safeParse(name).success).toBe(false);
    },
  );
  it.each(['C:/absolute', 'a\\b', '.git/config', 'a\nline', 'a*'])('rejects nonportable cone %s', (folder) => {
    expect(ConeFolder.safeParse(folder).success).toBe(false);
  });
  it('rejects overlapping base and exclusion folders', () => {
    expect(SparsePolicy.safeParse({ ...policy, baseFolders: ['apps'], excludeFolders: ['apps/private'] }).success).toBe(
      false,
    );
    expect(SparsePolicy.safeParse({ ...policy, baseFolders: ['private/app'] }).success).toBe(false);
  });
});
