import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Layer, Path } from 'effect';

import workspaceRoot from '../../(backend)/root.server';
import { CacheObserveFailure } from '../../../../dataTypes/cacheErrors';
import { PromptCacheTelemetry } from '../../../../models/promptCacheTelemetry';
import { createCacheRuntime } from '../../../../services/cacheRuntime';
import { cacheEnvironment } from '../../../../services/environment/sync';
import { createNativeOptimizer } from '../../../../services/nativeOptimizer';
import {
  createPromptCacheTelemetryService,
  PO_PROMPT_CACHE_TELEMETRY_CONTRACT,
} from '../../../../services/promptCacheTelemetry';
import { CacheServerRuntime } from './_lib/serverRuntime';

const buildRuntime = Effect.gen(function* () {
  const agent = yield* PoHeadlessHost;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const invocation = yield* PoInvocation;
  const telemetry = new PromptCacheTelemetry();
  const context = agent.context;
  const { configHomeDirectory, environment } = context;
  const runtime = createCacheRuntime(
    { telemetry, now: Date.now },
    environment,
    // Read at use time: the session config rebinds after a transition.
    () => scope.resolve(PO_CONFIG_CONTRACT)?.getSnapshot().harness,
    cacheEnvironment(environment),
  );
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const path = yield* Path.Path;
  const home = configHomeDirectory ?? host.context.homeDirectory ?? environment.HOME ?? environment.USERPROFILE;
  if (!home) return yield* Effect.die(new Error('Cache storage requires an admitted home directory.'));
  const directory = environment.PI_CODING_AGENT_DIR?.trim()
    ? piAgentDirectory(environment, home, path)
    : path.join(home, '.pi', 'agent');
  yield* Effect.addFinalizer(() => Effect.sync(() => runtime.dispose()));
  const optimizer = yield* createNativeOptimizer(
    invocation,
    context,
    fs,
    directory,
    path,
    home,
    () => {
      const language = scope.resolve(PO_LANG_CONTRACT);
      const locale = scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read();
      return (key, fallback, vars) => language?.t(locale, key, fallback, vars) ?? formatMessage(fallback, vars);
    },
    (yield* workspaceRoot.tag).reader,
  );
  const stopModes = runtime.followModes(scope);
  yield* Effect.addFinalizer(() => Effect.sync(stopModes));
  return {
    telemetry,
    hooks: optimizer.hooks.map((hook) => {
      if (hook.event === 'session_start')
        return {
          ...hook,
          async handle(event, context) {
            await runtime.events.session_start(event, context);
            await hook.handle(event, context);
          },
        } satisfies typeof hook;
      if (hook.event === 'message_end') {
        const messageEnd = hook.handle.bind(hook);
        return {
          ...hook,
          async handle(event, context) {
            const operation = Effect.tryPromise({
              try: async () => observe(),
              catch: (cause) => new CacheObserveFailure({ cause }),
            });
            const exit = await invocation.runExit(
              Effect.gen(function* () {
                let outcome: Exit.Exit<Effect.Success<typeof operation>, CacheObserveFailure> | undefined;
                // The span ends with void, never the operation's value or error.
                yield* Effect.gen(function* () {
                  outcome = yield* Effect.exit(operation);
                  yield* Effect.annotateCurrentSpan('outcome', Exit.isSuccess(outcome) ? 'success' : 'failure');
                }).pipe(Effect.withSpan('po_cache.observe_message', {}, { captureStackTrace: false }));
                return yield* outcome!;
              }),
            );
            if (Exit.isFailure(exit)) {
              const error = Cause.squash(exit.cause);
              throw error instanceof CacheObserveFailure ? error.cause : error;
            }

            async function observe() {
              runtime.events.message_end(event, context);
              await messageEnd(event, context);
            }
          },
        } satisfies typeof hook;
      }
      return hook;
    }),
  };
});

/** The runtime and the telemetry contract it publishes, built together so both share one recorder. */
const runtimeLayer = Layer.effect(CacheServerRuntime, buildRuntime);
const telemetryLayer = defineService(
  PO_PROMPT_CACHE_TELEMETRY_CONTRACT,
  Effect.map(CacheServerRuntime, (runtime) => createPromptCacheTelemetryService(runtime.telemetry)),
);

const services = [Layer.provideMerge(telemetryLayer, runtimeLayer)] as const;

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-cache/session',
  exclusive: false,
  inject: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT, PO_CONFIG_CONTRACT],
  services,
});
