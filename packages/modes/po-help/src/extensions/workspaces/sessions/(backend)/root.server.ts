import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_PACKAGE_HEALTH_CONTRACT } from '@agimon-ai/po-core/help';
import { PO_LATENT_CATALOG_CONTRACT } from '@agimon-ai/po-core/latentCatalog';
import { defineRoot, defineService, PoInvocation, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_TRANSACTION_FACTORY_CONTRACT } from '@agimon-ai/po-core/serverTransaction';
import { PO_MODE_CATALOG_CONTRACT, serverModes } from '@agimon-ai/po-mode';
import { Context, Effect, Option, Path } from 'effect';

import { HELP_PACKAGE_SOURCE } from '../../../../constants/help';
import { createBrain, sessionPeerGraph } from '../../../../services/brain';
import { provideBrainSimulation } from '../../../../services/brainSimulation';
import { createHelpServerSession } from '../../../../services/helpServerSession';
import { ImprovementBinding, improvementStoreContract } from '../../../../services/improvementStore';
import type { ImprovementStore } from '../../../../services/improvementStore/type';
import { createLatentCatalog } from '../../../../services/latentCatalog';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';

/** One in-memory latent catalog per session; owning packages register their readers into it. */
const services = [
  defineService(
    PO_LATENT_CATALOG_CONTRACT,
    Effect.map(Effect.serviceOption(PO_TRANSACTION_FACTORY_CONTRACT), (factory) =>
      createLatentCatalog({}, Option.getOrUndefined(factory)),
    ),
  ),
  defineService(
    improvementStoreContract,
    Effect.map(
      Context.Service<
        PoRootIdentity<'@agimon-ai/po-help/session'>,
        { proposals: { read(): ImprovementStore | undefined } }
      >('@agimon-ai/po-help/session'),
      (root) => root.proposals,
    ),
  ),
] as const;

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const serverHost = yield* PO_SERVER_HOST_CONTRACT;
    yield* provideBrainSimulation('session');
    let disposed = false;
    const brain = createBrain(
      {
        scope,
        assertActive() {
          if (disposed) throw new Error('Brain scope is disposed.');
        },
      },
      yield* WorkspaceEngine,
    );
    const binding = yield* ImprovementBinding;
    const read = () => (disposed ? undefined : binding.read());
    const session = createHelpServerSession(
      agent,
      scope,
      // Read per call: package health is host-owned and may rebind.
      () => scope.resolve(PO_PACKAGE_HEALTH_CONTRACT)?.failures() ?? [],
      // Followed live: a host whose self-improve service binds or rebinds keeps Help's namespace and guide in step.
      'follow',
      brain,
      (signal) =>
        sessionPeerGraph(
          scope,
          agent.context.sessionId,
          () => serverHost.context.sessionCommunication?.readPeerGraph?.(),
          signal,
        ),
      yield* PoInvocation,
      read,
      yield* Path.Path,
      'follow',
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
        session.dispose();
      }),
    );
    yield* serverModes(session.modes, HELP_PACKAGE_SOURCE);
    // A failed second registration must still release the first on mount rollback.
    for (const subscribe of session.subscriptions)
      yield* Effect.acquireRelease(Effect.sync(subscribe), (unsubscribe) => Effect.sync(unsubscribe));
    return { ...session, proposals: { read } };
  }),
  {
    id: '@agimon-ai/po-help/session',
    // The session registry accepts only one live owner of the Help mode.
    exclusive: true,
    inject: [
      PoHeadlessHost,
      PO_SERVER_HOST_CONTRACT,
      PO_SERVER_SCOPE_CONTRACT,
      PO_MODE_CATALOG_CONTRACT,
      WorkspaceEngine,
      ImprovementBinding,
    ],
    services,
  },
);
