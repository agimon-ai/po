import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SESSION_STORAGE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Path } from 'effect';
import { Effect } from 'effect';

import { ARTIFACTS_CONTRACT } from '../../schemas/artifactsContract';
import { createArtifactLinks } from '../../services/artifactLinks';
import { createArtifactStorage } from '../../services/artifacts';

/** One artifact storage per host, published as `po/artifacts`; this package's surfaces read the same instance. */
const buildStorage = Effect.gen(function* () {
  const path = yield* Path.Path;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const environment = Object.freeze({ ...host.context.environment });
  const { sessionService } = host.context;
  // The platform store bound on the server scope.
  const sessionStorage = scope.resolve(PO_SESSION_STORAGE_CONTRACT);
  // The host's files, for hosts whose artifact folders are not on a local disk.
  const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
  const hostFs = scope.resolve(PO_FS_CONTRACT) ?? hostRuntime?.artifactFiles;
  const homeDirectory = environment.HOME ?? host.context.homeDirectory ?? hostRuntime?.homeDirectory;
  // Only a mount that lists its sessions can tell which ones a parent started.
  const linked =
    sessionService?.scopes && sessionStorage
      ? createArtifactLinks(path, { sessions: sessionService, sessionStorage, environment, homeDirectory })
      : undefined;
  return createArtifactStorage(path, environment, hostFs, linked, homeDirectory);
});

export default defineRoot(Effect.succeed(undefined), {
  id: '@agimon-ai/po-artifact/host',
  exclusive: false,
  inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
  services: [defineService(ARTIFACTS_CONTRACT, buildStorage)],
});
