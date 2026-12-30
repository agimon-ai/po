import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  defineEffectServerPlugin,
  defineRoot,
  type AnyPoServiceTag,
  type PoEffectServerPlugin,
} from '@agimon-ai/po-core/pluginAbi';
import {
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';

type Cleanup = void | (() => void | Promise<void>);

/**
 * A session plugin whose one root receives its owner view of the headless host and its scope service.
 * What `apply` returns runs when the root unwinds (unload, reload or scope close).
 */
export function headlessPlugin(
  name: string,
  apply: (host: PoHeadlessHostService, scope: PoServerScopeService) => Cleanup | Promise<Cleanup>,
  options: { readonly inject?: readonly AnyPoServiceTag[] } = {},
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
  return defineEffectServerPlugin({ name, session: { roots: [root], contributions: {} } });
}

/**
 * A served host scope, the parent a real hub gives a session: host-scoped contracts (po/db, profile
 * secrets) are bound or provided here, never from the session. Installs `packages` at the host level.
 */
export async function openHostScope(options: {
  readonly homeDirectory: string;
  readonly dbMigrationSources?: readonly import('@agimon-ai/po-db').MigrationSource[];
  readonly packages?: readonly PoEffectServerPlugin[];
}): Promise<PoServerScope> {
  const registration = () => ({ mounted: true, dispose() {} });
  const host = await PoServerScope.open('host');
  await host.serve({
    host: {
      scope: 'host',
      context: {
        scope: 'host',
        cwd: options.homeDirectory,
        homeDirectory: options.homeDirectory,
        onNotice: () => undefined,
      },
      registerApi: registration,
      registerChannel: registration,
      registerMethod: registration,
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService,
    platform: {
      ...createNodePlatform({ homeDirectory: options.homeDirectory, temporaryDirectory: options.homeDirectory }),
      dbMigrationSources: options.dbMigrationSources,
    },
  });
  if (options.packages !== undefined) {
    const notices: string[] = [];
    await host.install(options.packages, { onNotice: (message) => notices.push(message) });
    if (notices.length > 0) throw new Error(notices.join('\n'));
  }
  return host;
}
