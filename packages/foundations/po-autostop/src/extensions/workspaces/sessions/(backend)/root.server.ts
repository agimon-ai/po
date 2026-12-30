import { PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Logger } from 'effect';

import { SERVER_SWEEPS_MAIN_SESSIONS } from '../../../../constants/serverSweep';
import { createAutostopDiagnostics } from '../../../../services/autostopDiagnostics';
import type { AutostopEventAttributes } from '../../../../services/autostopDiagnostics/type';
import { createBackgroundWorkGate } from '../../../../services/backgroundWorkGate';
import { createServerIdleShutdown } from '../../../../services/serverIdleShutdown';

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    // The server sweep owns main sessions, even when their preset includes this package.
    const session = agent.context.sessionContext;
    if (
      SERVER_SWEEPS_MAIN_SESSIONS &&
      !session?.parentSessionId?.trim() &&
      session?.provenance !== 'workflow-session'
    ) {
      const inactive: ReturnType<typeof createServerIdleShutdown> = {
        hooks: [
          { event: 'agent_start', handle: () => undefined },
          { event: 'agent_settled', handle: () => undefined },
          { event: 'session_tree', handle: () => undefined },
          { event: 'session_shutdown', handle: () => undefined },
        ],
        dispose: () => undefined,
      };
      return inactive;
    }
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const controller = new AbortController();
    const generationSignal = invocation.background?.signal
      ? AbortSignal.any([invocation.background.signal, controller.signal])
      : controller.signal;
    // Read on each check: the coordinator is optional and may rebind while the session runs.
    const backgroundWork = createBackgroundWorkGate(() => scope.resolve(PO_BACKGROUND_WORK_CONTRACT));
    const diagnostics = createAutostopDiagnostics({
      telemetry: {
        async recordEvent(event, { deferral_count, waited_ms, item_count, error_count }: AutostopEventAttributes = {}) {
          await invocation.runExit(
            Effect.logDebug(event).pipe(
              Effect.updateService(
                Logger.CurrentLoggers,
                (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
              ),
              Effect.annotateLogs({
                'service.name': 'po-autostop',
                deferral_count,
                waited_ms,
                item_count,
                error_count,
              }),
            ),
            { signal: generationSignal },
          );
        },
        // The host owns flushing and shutdown. Background work names and error strings stay local.
      },
      now: Date.now,
    });
    const watch = createServerIdleShutdown(
      invocation,
      agent,
      (expired) => backgroundWork.inspect(agent.context.sessionId, expired),
      undefined,
      diagnostics,
    );
    yield* Effect.addFinalizer(() => diagnostics.dispose);
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
    yield* Effect.addFinalizer(() => Effect.sync(watch.dispose));
    return watch;
  }),
  { id: '@agimon-ai/po-autostop/session', exclusive: false, inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT] },
);
