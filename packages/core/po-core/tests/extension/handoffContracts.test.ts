import { Effect, Layer } from 'effect';
import { expect, expectTypeOf, it } from 'vitest';

import { defineRoot } from '../../src/extensions/effectExtensionFile';
import { hostContributionExclusive } from '../../src/schemas/hostServices';

it('only promises service tuples supplied by the root', () => {
  const empty = defineRoot(Effect.void);
  expectTypeOf(empty.inject).toEqualTypeOf<readonly []>();
  expect(empty.services).toEqual([]);
  const supplied = defineRoot(Effect.void, { services: [Layer.empty] });
  expectTypeOf(supplied.services).toEqualTypeOf<readonly [typeof Layer.empty]>();
  // @ts-expect-error An explicit nonempty tuple requires the corresponding options.
  defineRoot<void, never, never, string, readonly [], readonly [typeof Layer.empty]>(Effect.void);
});
it('distinguishes deliberate overlap from the legacy non-exclusive default', () => {
  const legacy = defineRoot(Effect.void);
  expect(legacy.exclusive).toBe(false);
  expect(legacy).not.toHaveProperty('handoffMode');
  expect(defineRoot(Effect.void, { exclusive: false })).toMatchObject({ exclusive: false, handoffMode: 'overlap' });
  expect(defineRoot(Effect.void, { exclusive: true })).toMatchObject({ exclusive: true, handoffMode: 'exclusive' });
});

it('defaults host offers to exclusive and rejects malformed consent', () => {
  const offer = { packageName: 'example', activate: () => {} };
  expect(hostContributionExclusive(offer)).toBe(true);
  expect(hostContributionExclusive({ ...offer, exclusive: false })).toBe(false);
  // @ts-expect-error Untrusted JavaScript offers can violate the declaration.
  expect(() => hostContributionExclusive({ ...offer, exclusive: 'false' })).toThrow(TypeError);
});
