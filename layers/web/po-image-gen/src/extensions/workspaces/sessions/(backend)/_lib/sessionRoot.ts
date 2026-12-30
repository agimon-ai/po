import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import {
  CODEX_PROVIDER_ID,
  PO_CODEX_CONNECTOR_SCOPES,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
} from '@agimon-ai/po-core/sharedModels';
import { Effect } from 'effect';

import { IMAGEGEN_NAME } from '../../../../../constants/imagegen';
import { createImagegenNamespace } from '../../../../../services/imagegenNamespace';
import { sessionImages } from './sessionImages';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export interface ImagegenSessionRoot {
  readonly tool: PoHeadlessTool;
  readonly api: PoApi;
}

/** Builds the `imagegen` tool once; contributes it to code mode as `imagegen` and, once bound, withdraws the tool. */
const root = defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const signal = yield* Effect.abortSignal;
    const stopProvider = scope.follow(PO_PROVIDER_CAPABILITIES_CONTRACT, (provider) =>
      provider.requestScopes(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, {
        pluginId: '@agimon-ai/po-image-gen',
        capability: 'connectors',
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(stopProvider));
    const sessionId = host.context.sessionId ?? agent.context.sessionId;
    const { tool, api } = yield* sessionImages(sessionId, signal);
    const namespace = createImagegenNamespace({ context: agent.context, tool });
    // Codemode may bind after this package mounts; follow re-attaches whenever it appears or changes.
    const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const bindingAbort = new AbortController();
      const registration = codemode.register('@agimon-ai/po-image-gen', {
        ...namespace,
        bind(run) {
          agent.assertActive('@agimon-ai/po-image-gen');
          bindingAbort.signal.throwIfAborted();
          return namespace.bind({ ...run, signal: AbortSignal.any([run.signal, bindingAbort.signal]) });
        },
      });
      // The namespace covers the whole tool, so the model gets one surface, not two.
      let restriction: { dispose(): void };
      try {
        restriction = agent.registerToolRestriction({ excludedTools: [IMAGEGEN_NAME] });
      } catch (error) {
        bindingAbort.abort();
        registration.dispose();
        throw error;
      }
      return () => {
        bindingAbort.abort();
        restriction.dispose();
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopCodemode));
    const value: ImagegenSessionRoot = { tool, api };
    return value;
  }),
  {
    id: '@agimon-ai/po-image-gen/session',
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT],
  },
);

export default root;
