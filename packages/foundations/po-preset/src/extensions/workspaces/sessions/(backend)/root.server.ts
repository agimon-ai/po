// @scaffold-generated
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_LINT_VERDICT_CONTRACT } from '@agimon-ai/po-core/lintVerdict';
import { defineRoot, PoInvocation, type PoEffectRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_RUNTIME_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_MODE_CATALOG_CONTRACT } from '@agimon-ai/po-mode/mode';
import { Effect, type Scope } from 'effect';

import { createExtensionNamespace, listExtensions } from '../../../../services/extensionNamespace';
import { publishPresetLatentOffers } from '../../../../services/latentOffers';
import { createModeNamespace } from '../../../../services/modeNamespace';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

/**
 * Registers the extensions code-mode namespace that turns on approved workspace layers for this session, and the
 * modes namespace that asks the person to turn on an agent-requestable mode.
 * Soft injection: po-preset never waits for po-codemode, and registers once it mounts. The root value is
 * the session agent, which the command and route read.
 */
export default defineRoot(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const stop = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const registration = codemode.register(
        '@agimon-ai/po-preset',
        createExtensionNamespace({
          invocation,
          sessionId: agent.context.sessionId,
          agent,
          // Read on use: the lint verdict service is optional and may bind after this namespace.
          lintVerdict: () => scope.resolve(PO_LINT_VERDICT_CONTRACT),
        }),
      );
      return () => registration.dispose();
    });
    // The modes namespace needs both code mode and the session mode catalog; either may bind later.
    const stopModes = scope.follow(PO_MODE_CATALOG_CONTRACT, (catalog) =>
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const registration = codemode.register(
          // Code mode shows only what an active package registered, so this is the package name and nothing else.
          '@agimon-ai/po-preset',
          createModeNamespace({ invocation, sessionId: agent.context.sessionId, catalog }),
        );
        return () => registration.dispose();
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    yield* Effect.addFinalizer(() => Effect.sync(stopModes));
    const stopLatent = publishPresetLatentOffers(scope, () => ({
      layers: listExtensions({ invocation, sessionId: agent.context.sessionId, agent }),
      modesNamespaceActive:
        scope.resolve(PO_MODE_CATALOG_CONTRACT) !== undefined && scope.resolve(PO_CODEMODE_CONTRACT) !== undefined,
    }));
    yield* Effect.addFinalizer(() => Effect.sync(stopLatent));
    return agent;
  }),
  {
    exclusive: false,
    id: '@agimon-ai/po-preset/session',
    inject: [PoHeadlessHost, PO_FS_CONTRACT, PO_HOST_RUNTIME_CONTRACT],
  },
) as PoEffectRoot<
  PoHeadlessHostService,
  never,
  PoInvocation | typeof PoHeadlessHost.Identifier | typeof PO_SERVER_SCOPE_CONTRACT.Identifier | Scope.Scope,
  '@agimon-ai/po-preset/session',
  readonly [typeof PoHeadlessHost, typeof PO_FS_CONTRACT, typeof PO_HOST_RUNTIME_CONTRACT],
  readonly [],
  readonly [],
  readonly []
>;
