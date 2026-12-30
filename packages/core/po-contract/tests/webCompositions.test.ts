import { describe, expect, it } from 'vitest';

import { diffPluginFingerprints } from '../src/services/webCompositions';

describe('diffPluginFingerprints', () => {
  it('splits slots into unchanged, changed, added and removed', () => {
    expect(
      diffPluginFingerprints({ a: '1', b: '2', c: '3' }, ['a', 'b', 'c'], { a: '1', b: '9', d: '4' }, ['a', 'b', 'd']),
    ).toEqual({ unchanged: ['a'], changed: ['b'], added: ['d'], removed: ['c'] });
  });

  it('treats a listed slot without a fingerprint as changed', () => {
    expect(diffPluginFingerprints({ a: '1' }, ['a'], {}, ['a'])).toEqual({
      unchanged: [],
      changed: ['a'],
      added: [],
      removed: [],
    });
  });

  it('returns undefined when either side comes from a legacy host', () => {
    expect(diffPluginFingerprints(undefined, ['a'], { a: '1' }, ['a'])).toBeUndefined();
    expect(diffPluginFingerprints({ a: '1' }, ['a'], undefined, ['a'])).toBeUndefined();
  });
});
