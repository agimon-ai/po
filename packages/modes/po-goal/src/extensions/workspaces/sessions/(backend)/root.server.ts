import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_MODE_CATALOG_CONTRACT, serverModes } from '@agimon-ai/po-mode';
import { Effect, Path } from 'effect';

import { createGoalIntelligenceContributor } from '../../../../services/intelligenceContribution';
import { publishGoalLatentOffers } from '../../../../services/latentOffers';
import runtime from './_lib/runtime.server';

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const fs = yield* PO_FS_CONTRACT;
    const hostProcess = yield* PO_HOST_PROCESS_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const server = runtime(
      agent,
      fs,
      yield* Path.Path,
      scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT),
      yield* PoInvocation,
      hostProcess,
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => server.dispose()));
    yield* server.restoreOnReload;
    yield* Effect.acquireRelease(
      Effect.sync(() => server.attach(scope)),
      (detach) => Effect.sync(detach),
    );
    const stopLatent = publishGoalLatentOffers(scope, () => agent.context.selection);
    yield* Effect.addFinalizer(() => Effect.sync(stopLatent));
    let active = true;
    // Optional registration: absent po/intelligence foundation leaves po-goal fully functional.
    const stopIntelligence = scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
      let bindingActive = true;
      const registration = intelligence.register(
        createGoalIntelligenceContributor({
          inspect: () => server.inspect(),
          isActive: () => active && bindingActive,
        }),
      );
      return () => {
        bindingActive = false;
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false;
        stopIntelligence();
      }),
    );
    yield* serverModes([server.mode], '@agimon-ai/po-goal');
    return server;
  }),
  {
    id: '@agimon-ai/po-goal/session',
    exclusive: true,
    inject: [
      PoHeadlessHost,
      PO_FS_CONTRACT,
      PO_HOST_PROCESS_CONTRACT,
      PO_SERVER_SCOPE_CONTRACT,
      PO_MODE_CATALOG_CONTRACT,
    ],
  },
);
