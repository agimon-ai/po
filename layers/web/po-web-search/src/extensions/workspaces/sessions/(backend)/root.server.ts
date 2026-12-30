import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PO_WEB_SEARCH_CONTRACT,
  PoHeadlessHost,
  type PoHeadlessTool,
  type PoWebSearchService,
} from '@agimon-ai/po-core/headless';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import {
  CODEX_PROVIDER_ID,
  PO_CODEX_BACKEND_CONTRACT,
  PO_CODEX_CONNECTOR_SCOPES,
  PO_PROVIDER_CAPABILITIES_CONTRACT,
} from '@agimon-ai/po-core/sharedModels';
import { Cause, Effect, Exit, Result } from 'effect';

import { WEB_RUN_NAME } from '../../../../constants/webRun';
import { WebSearchUnavailableError } from '../../../../dataTypes/webSearchErrors';
import { createChatgptWebSearchClient } from '../../../../services/chatgptWebSearch';
import { createWebNamespace } from '../../../../services/webNamespace';
import { createWebRunTool, type WebSearchEffectRunner } from '../../../../services/webRunTool';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

interface WebSearchSessionRoot {
  readonly tool: PoHeadlessTool;
  readonly webSearch: PoWebSearchService;
}

// Core composes a root's `services` on top of its layer, so they read the root value. The cast only
// hides that self-reference from the compile gate, which checks services against enclosing grants.
const sessionValue = Effect.suspend(() => root.tag) as Effect.Effect<WebSearchSessionRoot>;

const webSearchService = Effect.map(sessionValue, (session): PoWebSearchService => session.webSearch);

/** Contributes `web` to code mode, provides `PO_WEB_SEARCH_CONTRACT`, and withdraws `web_run` once code mode binds. */
const root = defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const runEffect: WebSearchEffectRunner = async (effect, runSignal) => {
      const exit = await invocation.runExit(effect, { signal: runSignal });
      if (Exit.isSuccess(exit)) return exit.value;
      if (Cause.hasInterruptsOnly(exit.cause) && runSignal?.aborted) runSignal.throwIfAborted();
      if (!Cause.hasDies(exit.cause)) {
        const failure = Cause.findError(exit.cause);
        if (Result.isSuccess(failure)) {
          throw failure.success instanceof Error
            ? failure.success
            : new Error(String(failure.success), { cause: failure.success });
        }
      }
      throw new Error('Web search failed.', { cause: exit.cause });
    };
    const providerCapabilities = scope.resolve(PO_PROVIDER_CAPABILITIES_CONTRACT);
    if (providerCapabilities !== undefined) {
      const releaseScopes = providerCapabilities.requestScopes(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, {
        pluginId: '@agimon-ai/po-web-search',
        capability: 'connectors',
      });
      yield* Effect.addFinalizer(() => Effect.sync(releaseScopes));
    }
    const execution = agent.context;
    let closed = false;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
      }),
    );
    const resolveClient = (): PoWebSearchService | undefined => {
      if (closed) return undefined;
      const backend = scope.resolve(PO_CODEX_BACKEND_CONTRACT);
      if (backend === undefined) return undefined;
      return createChatgptWebSearchClient({
        backend,
        sessionId: execution.sessionId,
        model: () => (agent.context.model?.provider === CODEX_PROVIDER_ID ? agent.context.model.id : undefined),
      });
    };
    const webSearch: PoWebSearchService = {
      available: Effect.suspend(() => {
        const client = resolveClient();
        return client ? client.available : Effect.succeed(false);
      }),
      search: (request) =>
        Effect.suspend(() => {
          const client = resolveClient();
          if (!client)
            return Effect.fail(new WebSearchUnavailableError({ message: 'Web search is not available on this host.' }));
          return client.search(request);
        }),
    };
    const tool = createWebRunTool(resolveClient, runEffect);
    const namespace = createWebNamespace({
      context: execution,
      sessionId: execution.sessionId,
      webSearch: resolveClient,
      runEffect,
      assertAvailable: () => {
        if (closed) throw new Error('Web search session is unavailable.');
      },
    });
    // Codemode may bind after this package mounts; follow re-attaches whenever it appears or changes.
    const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const bindingAbort = new AbortController();
      const registration = codemode.register('@agimon-ai/po-web-search', namespace);
      let restriction: { dispose(): void };
      try {
        restriction = agent.registerToolRestriction({ excludedTools: [WEB_RUN_NAME] });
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
    const value: WebSearchSessionRoot = { tool, webSearch };
    return value;
  }),
  {
    id: '@agimon-ai/po-web-search/session',
    exclusive: false,
    inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT],
    services: [defineService(PO_WEB_SEARCH_CONTRACT, webSearchService)],
  },
);

export default root;
