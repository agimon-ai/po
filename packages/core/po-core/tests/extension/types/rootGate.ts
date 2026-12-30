import { Context, Effect, Layer } from 'effect';

import { defineRoot, defineService, type PoRootIdentity } from '../../../src/extensions/effectExtensionFile';
import type { PoRootGate } from '../../../src/extensions/effectServerPlugin';
import { defineServiceContract } from '../../../src/schemas/serverScope';
import type { PoServiceRequirement } from '../../../src/schemas/serviceTag';

type Assert<T extends true> = T;
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const count = Context.Service<{ value: number }>('test/recovery-count');
const initial = Effect.succeed({ value: 1 });
defineService(count, initial, {
  backup: (state) => Effect.succeed({ count: state.value }),
  restore: (state, saved) =>
    Effect.sync(() => {
      state.value = saved.count;
    }),
});
defineRoot(initial, {
  backup: (state) => Effect.succeed(state.value),
  restore: (state, saved) =>
    Effect.sync(() => {
      state.value = saved.toFixed().length;
    }),
});
// @ts-expect-error Backup without restore cannot recover the saved value.
defineRoot(initial, { backup: () => Effect.succeed(1) });
// @ts-expect-error Restore requires a corresponding backup.
defineService(count, initial, { restore: () => Effect.void });
// @ts-expect-error Snapshot type comes from backup, not a conflicting restore annotation.
defineService(count, initial, { backup: () => Effect.succeed(1), restore: (_state, _saved: string) => Effect.void });

const ROOT_ID = 'test/root-gate-identity';
const RootTag = Context.Service<PoRootIdentity<typeof ROOT_ID>, { readonly value: string }>(ROOT_ID);
const ChildService = defineServiceContract<{ readonly value: string }>()('test/root-gate-child', {
  scope: 'session',
  description: 'Exercise child-only injection in the root compile gate.',
});
const OtherTag = Context.Service<{ readonly other: number }>('test/root-gate-other');

// Root services run on top of root.layer and may read the root identity (PoWake pattern).
const rootWithServiceReadingIdentity = defineRoot(Effect.succeed({ value: 'ok' }), {
  id: ROOT_ID,
  inject: [],
  services: [
    defineService(
      ChildService,
      Effect.map(RootTag, (root) => ({ value: root.value })),
    ),
  ],
});

// Root services may read their own root identity even on plain Layer-backed root objects.
const plainRoot = {
  tag: RootTag,
  layer: Layer.succeed(RootTag, { value: 'ok' }),
  inject: [] as const,
  services: [
    Layer.effect(
      ChildService,
      Effect.map(RootTag, (root) => ({ value: root.value })),
    ),
  ] as const,
};

// Root layer builds first and may NOT read its own services output.
const rootLayerReadingOwnService = {
  tag: RootTag,
  layer: Layer.effect(
    RootTag,
    Effect.map(ChildService, (service) => ({ value: service.value })),
  ),
  inject: [] as const,
  services: [Layer.succeed(ChildService, { value: 'ok' })] as const,
};

// Root services may NOT read an undeclared dependency.
const rootServiceReadingUndeclared = {
  tag: RootTag,
  layer: Layer.succeed(RootTag, { value: 'ok' }),
  inject: [] as const,
  services: [
    Layer.effect(
      ChildService,
      Effect.map(OtherTag, (other) => ({ value: String(other.other) })),
    ),
  ] as const,
};

type DefinedRootGate = PoRootGate<typeof rootWithServiceReadingIdentity, never, 'session'>;
type PlainRootGate = PoRootGate<typeof plainRoot, never, 'session'>;
type LayerReadsOwnServiceGate = PoRootGate<typeof rootLayerReadingOwnService, never, 'session'>;
type ServiceReadsUndeclaredGate = PoRootGate<typeof rootServiceReadingUndeclared, never, 'session'>;

type Checks = [
  Assert<Equal<DefinedRootGate, unknown>>,
  Assert<Equal<PlainRootGate, unknown>>,
  Assert<
    Equal<LayerReadsOwnServiceGate, { readonly _poRootReadsUndeclared: PoServiceRequirement<typeof ChildService> }>
  >,
  Assert<
    Equal<ServiceReadsUndeclaredGate, { readonly _poServiceReadsUndeclared: PoServiceRequirement<typeof OtherTag> }>
  >,
];
declare const checks: Checks;
export { checks };
