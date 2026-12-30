import { describe, expect, it } from 'vitest';

import { defaultModelCandidates, isPoModelTier } from '../src/schemas/modelSettings';

describe('default model candidates', () => {
  it('recognizes only the three tier names', () => {
    expect(['fast', 'standard', 'strong'].every(isPoModelTier)).toBe(true);
    expect(isPoModelTier('huge')).toBe(false);
    expect(isPoModelTier(undefined)).toBe(false);
  });

  it('lists the default tier in order, then models.default, without repeats', () => {
    expect(
      defaultModelCandidates({
        default: 'b/two',
        defaultTier: 'strong',
        tiers: { strong: { models: ['a/one:high', 'b/two', 'c/three'], thinking: 'low' } },
      }),
    ).toEqual([
      { provider: 'a', id: 'one', thinking: 'high', source: 'tier' },
      { provider: 'b', id: 'two', thinking: 'low', source: 'tier' },
      { provider: 'c', id: 'three', thinking: 'low', source: 'tier' },
    ]);
  });

  it('falls back to models.default when no tier is the default or the tier is empty', () => {
    const fallback = [{ provider: 'b', id: 'two', source: 'default' }];
    expect(defaultModelCandidates({ default: 'b/two' })).toEqual(fallback);
    expect(defaultModelCandidates({ default: 'b/two', defaultTier: 'fast', tiers: {} })).toEqual(fallback);
    expect(defaultModelCandidates({})).toEqual([]);
  });
});
