import { Effect } from 'effect';

import { defineRoot } from '../../src/extensions/effectExtensionFile';
import {
  defineEffectServerPlugin,
  type PoEffectServerLevel,
  type PoEffectServerPlugin,
} from '../../src/extensions/effectServerPlugin';
import { PoHeadlessHost, type PoHeadlessHostService } from '../../src/schemas/headless';
import type { PoApiScope } from '../../src/schemas/packageApi';
import { PO_SERVER_HOST_CONTRACT, type PoServerHostService } from '../../src/schemas/serverPlugin';
import { PO_SERVER_SCOPE_CONTRACT, type PoServerScopeService } from '../../src/schemas/serverScope';
import type { AnyPoServiceTag } from '../../src/schemas/serviceTag';

type Cleanup = void | (() => void | Promise<void>);

export interface TestPluginOptions {
  /** The level (or levels) the root mounts at; defaults to `session`. */
  readonly level?: PoApiScope | readonly PoApiScope[];
  /** Contracts the level waits for; the plugin restarts when one changes. */
  readonly inject?: readonly AnyPoServiceTag[];
  /** Optional host capabilities admitted only when bound on the host at mount. */
  readonly optionalHostCapabilities?: readonly AnyPoServiceTag[];
  readonly provides?: Partial<Record<PoApiScope, readonly AnyPoServiceTag[]>>;
  /** Surfaces at the level, keyed by the host field they join. */
  readonly contributions?: PoEffectServerLevel['contributions'];
  readonly providerOverrides?: PoEffectServerPlugin['providerOverrides'];
}

/**
 * A plugin whose one root runs `apply` with the scope service it mounted in; what `apply` returns
 * runs when the root unwinds (unload, reload or scope close).
 */
export function scopePlugin(
  name: string,
  apply: (scope: PoServerScopeService, host: PoServerHostService) => Cleanup | Promise<Cleanup> = () => undefined,
  options: TestPluginOptions = {},
): PoEffectServerPlugin {
  const levels: readonly PoApiScope[] =
    options.level === undefined ? ['session'] : typeof options.level === 'string' ? [options.level] : options.level;
  const root = defineRoot(
    Effect.gen(function* () {
      const scope = (yield* PO_SERVER_SCOPE_CONTRACT) as PoServerScopeService;
      const host = (yield* PO_SERVER_HOST_CONTRACT) as PoServerHostService;
      const cleanup = yield* Effect.promise(async () => apply(scope, host));
      if (typeof cleanup === 'function') yield* Effect.addFinalizer(() => Effect.promise(async () => cleanup()));
    }),
    {
      inject: [...(options.inject ?? [])],
      ...(options.optionalHostCapabilities === undefined
        ? {}
        : { optionalHostCapabilities: [...options.optionalHostCapabilities] }),
    },
  );
  return defineEffectServerPlugin({
    name,
    ...(options.provides === undefined ? {} : { provides: options.provides }),
    ...(options.providerOverrides === undefined ? {} : { providerOverrides: options.providerOverrides }),
    ...Object.fromEntries(
      levels.map((level) => [level, { roots: [root], contributions: options.contributions ?? {} }]),
    ),
  });
}

/** A session plugin that receives its owner view of the headless host. */
export function headlessPlugin(
  name: string,
  apply: (host: PoHeadlessHostService, scope: PoServerScopeService) => Cleanup | Promise<Cleanup>,
  options: Omit<TestPluginOptions, 'level'> = {},
): PoEffectServerPlugin {
  const root = defineRoot(
    Effect.gen(function* () {
      const host = yield* PoHeadlessHost;
      const scope = (yield* PO_SERVER_SCOPE_CONTRACT) as PoServerScopeService;
      const cleanup = yield* Effect.promise(async () => apply(host, scope));
      if (typeof cleanup === 'function') yield* Effect.addFinalizer(() => Effect.promise(async () => cleanup()));
    }),
    { inject: [PoHeadlessHost, ...(options.inject ?? [])] },
  );
  return defineEffectServerPlugin({
    name,
    ...(options.provides === undefined ? {} : { provides: options.provides }),
    session: { roots: [root], contributions: options.contributions ?? {} },
  });
}
