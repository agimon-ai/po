import { hostArtifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_SPACE_CONTRACT, PO_SPACE_COORDINATOR_CONTRACT } from '@agimon-ai/po-core/platform';
import { defineRoot, defineService, PoInvocation, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_TRANSACTION_FACTORY_CONTRACT } from '@agimon-ai/po-core/serverTransaction';
import { Effect, Option, Path } from 'effect';

import { createSpaceService, spaceUsersRoot } from '../../services/space';

const ROOT_ID = '@agimon-ai/po-space/host';

/**
 * `po/space` at host level. The owner's Personal is the existing host Artifacts shelf, so nothing moves on disk.
 * Sessions inherit the binding through the server scope.
 */
const spaceRoot = defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const path = yield* Path.Path;
    const environment = Object.freeze({ ...host.context.environment });
    const homeDirectory =
      environment.HOME ?? host.context.homeDirectory ?? scope.resolve(PO_HOST_RUNTIME_CONTRACT)?.homeDirectory;
    const artifactEnvironment =
      environment.HOME || !homeDirectory ? environment : Object.freeze({ ...environment, HOME: homeDirectory });
    // The host's files, read lazily so late binds are observed and hosts without po/fs still mount.
    const space = createSpaceService(
      {
        path,
        personal: { root: hostArtifactRoot(path, artifactEnvironment) },
        usersRoot: spaceUsersRoot(path, environment, homeDirectory),
        // Kept disabled pending host policy approval (Plan 0C).
        personalPartitions: { enabled: false },
      },
      () => scope.resolve(PO_FS_CONTRACT),
      () => scope.resolve(PO_SPACE_COORDINATOR_CONTRACT),
      yield* PoInvocation,
      Option.getOrUndefined(yield* Effect.serviceOption(PO_TRANSACTION_FACTORY_CONTRACT)),
    );
    return { space, host, scope };
  }),
  {
    id: ROOT_ID,
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    services: [
      defineService(
        PO_SPACE_CONTRACT,
        Effect.suspend(
          (): Effect.Effect<ReturnType<typeof createSpaceService>, never, PoRootIdentity<typeof ROOT_ID>> =>
            Effect.map(spaceRoot.tag, ({ space }) => space),
        ),
      ),
    ],
  },
);

export default spaceRoot;
