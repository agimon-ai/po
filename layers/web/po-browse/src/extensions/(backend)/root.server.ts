import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import {
  PO_FS_CONTRACT,
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, FiberSet, Layer, Path } from 'effect';

import { BROWSE_MANAGER_CONTRACT } from '../../schemas/contracts';
import { createBrowseManager } from '../../services/browseManager';
import { openBrowseHost, readContainedBrowse } from '../../services/browseRuntime';
import type { BrowseHost } from '../../services/browseRuntime/type';

const PACKAGE_NAME = '@agimon-ai/po-browse';

/** `po/fs` read when a launch or a manager needs it, so a mount never fails on it. */
function fsOf(scope: Pick<PoServerScopeService, 'resolve'>): FileSystem {
  const fs = scope.resolve(PO_FS_CONTRACT);
  if (!fs) throw new Error('Browser files need the host file system (po/fs).');
  return fs;
}

const Runtime = Context.Service<BrowseHost>('po-browse/host-runtime');
const runtimeLayer = Layer.effect(
  Runtime,
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return yield* Effect.acquireRelease(
      Effect.sync(() =>
        openBrowseHost(
          scope,
          host.context,
          readContainedBrowse(scope.resolve(PO_SANDBOX_IDENTITY_CONTRACT), () => fsOf(scope)),
        ),
      ),
      (opened) => Effect.promise(() => opened.shutdown()),
    );
  }),
);

// The host registry, not a session, owns each activation. Build a lease factory
// once per runtime, but resolve the filesystem from the elected activation.
const Leases =
  Context.Service<(scope: Pick<PoServerScopeService, 'resolve'>) => ReturnType<typeof createBrowseManager>>(
    'po-browse/leases',
  );
const leaseLayer = Layer.effect(
  Leases,
  Effect.gen(function* () {
    const browse = yield* Runtime;
    const paths = yield* Path.Path;
    const run = yield* FiberSet.makeRuntimePromise();
    return (activationScope: Pick<PoServerScopeService, 'resolve'>) =>
      createBrowseManager(paths, run, {
        requireGeneration: true,
        hubProfilesDirectory: () => browse.runtime.profileService.getProfilesDir(),
        canonicalDirectory: async (directory) => {
          const fs = fsOf(activationScope);
          getOrThrow(await fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
          return getOrThrow(await fs.canonicalPath(directory, BACKGROUND_CONTEXT));
        },
      });
  }),
);
const hostLayer = leaseLayer.pipe(Layer.provideMerge(runtimeLayer));
/**
 * The hub's browser runtime. Built here once, so it carries the global mount's server origin for the
 * extension link; each session reads this root's value. Nothing launches until a script asks.
 *
 * Also offers `po/browse-manager` to the host services registry, which picks one owner: the host
 * when po-browse is installed there, otherwise a workspace that selected it. The manager lives as
 * long as that activation, so a reload closes every bound browser before the next build opens one.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const services = yield* Layer.build(hostLayer);
    const browse = Context.get(services, Runtime);
    const leases = Context.get(services, Leases);
    if (host.scope !== 'session') {
      const stop = scope.follow(PO_HOST_SERVICES_CONTRACT, (registry) =>
        registry.register(host, {
          packageName: PACKAGE_NAME,
          activate: async (activation) => {
            const manager = leases(activation.scope);
            try {
              await activation.provide(BROWSE_MANAGER_CONTRACT, manager);
            } catch (error) {
              await manager.dispose();
              throw error;
            }
            return () => manager.dispose();
          },
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stop));
    }
    return { browse, scope: host.scope };
  }),
  { exclusive: false, id: `${PACKAGE_NAME}/host`, inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT] },
);
