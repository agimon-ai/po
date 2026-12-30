import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { SCAFFOLD_SOURCE } from '../../constants/scaffold';
import { SCAFFOLD_REGISTRY_CONTRACT } from '../../schemas/contracts';
import { createScaffoldRegistry } from '../../services/scaffoldRegistry';

/**
 * Offers `po/scaffold`, the registry packages contribute template sets to. The
 * host services registry picks one owner: the host when po-scaffold is
 * installed there, otherwise the workspace that selected it. Without a registry
 * the host level binds it itself. The root value is the level's host and scope,
 * which the settings routes mount through.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (host.scope !== 'session') {
      const registry = createScaffoldRegistry();
      const hostServices = scope.resolve(PO_HOST_SERVICES_CONTRACT);
      if (hostServices) {
        const withdraw = hostServices.register(host, {
          packageName: SCAFFOLD_SOURCE,
          activate: async (activation) => {
            await activation.provide(SCAFFOLD_REGISTRY_CONTRACT, registry);
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(withdraw));
      } else if (host.scope === 'host') {
        const release = yield* Effect.promise(() => scope.provide(SCAFFOLD_REGISTRY_CONTRACT, registry));
        yield* Effect.addFinalizer(() => Effect.promise(release));
      }
    }
    return { host, scope };
  }),
  {
    id: '@agimon-ai/po-scaffold/host',
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    publishes: [SCAFFOLD_REGISTRY_CONTRACT],
  },
);
