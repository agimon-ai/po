import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import {
  createDisabledPoMcpProjection,
  createPoMcpProjectionService,
  PO_MCP_PROJECTION_CONTRACT,
  isPoMcpProjection,
} from '@agimon-ai/po-core/mcpProjection';
import { PO_NOTIFICATION_CONTRACT } from '@agimon-ai/po-core/notification';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { PACKAGE_SOURCE } from '../../constants/config';
import { ConfigInitializationError } from '../../dataTypes/configErrors';
import { PO_CONFIG_CONTRACT } from '../../schemas/configContract';
import { createPoReadinessCoordinator, type PoReadinessNotification } from '../readiness';
import { createNativePoConfigContext, createPoConfigService } from '../sessionConfig';
import type { ConfigEngine } from '../workspaceEngine';

function attempt<A>(run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (error) =>
      new ConfigInitializationError({ cause: error, message: error instanceof Error ? error.message : String(error) }),
  });
}

/** One session root generation owns initialization and every service it binds through `scope`. */
export const createConfigRuntime = Effect.fnUntraced(function* (
  scope: Pick<PoServerScopeService, 'provide' | 'resolve'>,
  execution: PoHeadlessExecutionContext,
  fs: FileSystem,
  engine?: ConfigEngine,
) {
  const path = yield* Path.Path;
  const generation = yield* Effect.sync(() => `${execution.sessionId}:${crypto.randomUUID()}`);
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const readiness = createPoReadinessCoordinator({
    runEffect: run,
    notify(notification: PoReadinessNotification) {
      const diagnostics = notification.diagnostics.join('; ');
      const detail = (notification.error?.message ?? diagnostics) || 'Initialization did not complete.';
      const body = `${notification.packageId} initialization ${notification.state}: ${detail}`;
      const service = scope.resolve(PO_NOTIFICATION_CONTRACT);
      // Both routes are best effort. The coordinator retains the failed outcome.
      try {
        void Promise.resolve(
          service ? service.request({ body, level: 'warning' }) : execution.client.notify({ body, level: 'warning' }),
        ).catch((error) => {
          void run(
            Effect.logWarning('Config warning delivery failed.').pipe(Effect.annotateLogs({ error: String(error) })),
          ).catch(() => {});
        });
      } catch (error) {
        void run(
          Effect.logWarning('Config warning delivery failed.').pipe(Effect.annotateLogs({ error: String(error) })),
        ).catch(() => {});
      }
    },
  });
  const initialize = Effect.fnUntraced(function* (signal: AbortSignal) {
    const config = yield* attempt(() =>
      createNativePoConfigContext(execution, fs, withAbortSignal(signal, BACKGROUND_CONTEXT), path, engine),
    );
    const release = yield* attempt(() => {
      signal.throwIfAborted();
      return scope.provide(PO_CONFIG_CONTRACT, createPoConfigService(config, `${generation}:config`));
    });
    const repoRoot = config.harness.root ?? execution.cwd;
    const stagingDirectory = config.harness.temporaryDirectory ?? execution.cwd;
    const projection =
      config.harness.mcp &&
      isPoMcpProjection(config.harness.mcpProjection) &&
      config.harness.mcpProjection.repoRoot === repoRoot
        ? config.harness.mcpProjection
        : createDisabledPoMcpProjection({ repoRoot, stagingDirectory });
    const publish = attempt(() => {
      signal.throwIfAborted();
      return scope.provide(
        PO_MCP_PROJECTION_CONTRACT,
        (engine?.projection ?? createPoMcpProjectionService)({
          sessionId: execution.sessionId,
          generation: `${generation}:mcp-projection`,
          projection,
        }),
      );
    });
    yield* publish.pipe(Effect.onError(() => Effect.promise(release)));
  });

  const ready = Effect.suspend(() => {
    const handle = readiness.start<void>(PACKAGE_SOURCE, generation, (signal) =>
      run(initialize(signal).pipe(Effect.as({ value: undefined }))),
    );
    return Effect.promise(() =>
      handle.wait().then(
        () => true,
        () => false,
      ),
    );
  }).pipe(Effect.uninterruptible);
  return { readiness, ready, dispose: () => readiness.dispose() };
});
