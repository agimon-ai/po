import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { PoHeadlessActivity } from '@agimon-ai/po-core/headless';
import { PO_FILE_ACCESS_CONTRACT } from '@agimon-ai/po-core/platform';
import { defineActivity, defineRoot, PoInvocation, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_AUDIT_TRAIL_CONTRACT,
  PO_ELECTRON_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Path } from 'effect';
import { Effect, Option } from 'effect';

import { ARTIFACTS_CONTRACT } from '../../../../schemas/artifactsContract';
import { createArtifactSession } from '../../../../services/artifactSession';
import { createArtifactAuditProviders } from '../../../../services/auditResource';
import { publishArtifactLatentOffers } from '../../../../services/latentOffers';

const ROOT_ID = '@agimon-ai/po-artifact/session';

// Annotated so the activity can name the root below without a circular initializer; it builds after the root.
const sessionActivity: Effect.Effect<PoHeadlessActivity, never, PoRootIdentity<typeof ROOT_ID>> = Effect.suspend(() =>
  Effect.map(artifactSessionRoot.tag, (runtime) => runtime.activity),
);

/** One session's artifact runtime over the host's storage. */
const artifactSessionRoot = defineRoot(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    // A standalone session may mount without the host package. Its own root can still supply storage.
    const storage = Option.getOrUndefined(yield* Effect.serviceOption(ARTIFACTS_CONTRACT));
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const agent = yield* PoHeadlessHost;
    // So a paired client can open what the agent saved here, as it can the session's own folder.
    const runtime = createArtifactSession(
      path,
      {
        invocation: yield* PoInvocation,
        host,
        agent,
        get fileAccess() {
          return scope.resolve(PO_FILE_ACCESS_CONTRACT);
        },
      },
      storage,
    );
    const stop = runtime.bind(scope);
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        stop();
        await runtime.onDispose();
      }),
    );
    const stopLatent = publishArtifactLatentOffers(scope, () => agent.context.selection);
    yield* Effect.addFinalizer(() => Effect.sync(stopLatent));
    const stopAuditResources = scope.follow(PO_AUDIT_RESOURCE_CONTRACT, (registry) => {
      const environment = Object.freeze({ ...host.context?.environment });
      const homeDirectory = environment.HOME ?? agent.context?.configHomeDirectory ?? host.context?.homeDirectory;
      const sessionId = agent.context?.sessionId ?? host.context?.sessionId ?? '';
      const workspaceId = host.context?.workspaceId;
      const providers = createArtifactAuditProviders(path, {
        sessionId,
        environment,
        homeDirectory,
        workflowVisible: storage?.workflowVisible,
        ...(storage?.linked && sessionId ? { linked: () => storage.linked!(sessionId, workspaceId) } : {}),
      });
      const offArtifact = registry.register(providers.artifactFile);
      const offHost = registry.register(providers.hostArtifact);
      return () => {
        offHost();
        offArtifact();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopAuditResources));
    // Read at use time: Electron may come and go while the session runs.
    const revealFile = () => {
      const current = scope.resolve(PO_ELECTRON_CONTRACT);
      if (!current || typeof current.revealFile !== 'function') return undefined;
      return (absolutePath: string, signal?: AbortSignal) => current.revealFile!(absolutePath, signal);
    };
    const auditTrail = () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT);
    return { ...runtime, storage, revealFile, auditTrail };
  }),
  {
    id: ROOT_ID,
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PoHeadlessHost],
    activities: [defineActivity(sessionActivity)],
  },
);

export default artifactSessionRoot;
