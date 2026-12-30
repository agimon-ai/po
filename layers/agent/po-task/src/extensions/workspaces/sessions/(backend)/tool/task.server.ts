import { defineServerTool, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Logger, Result } from 'effect';

import { createHeadlessTaskTool } from '../../../../../services/taskTool';
import root from '../root.server';

export default defineServerTool(
  Effect.gen(function* () {
    const task = yield* root.tag;
    const invocation = yield* PoInvocation;
    const tool = createHeadlessTaskTool(task.store, task.manager, task.maxTasks, task.timeZone, task.profileKey);
    return {
      ...tool,
      async execute(callId, parameters, signal, onUpdate, context) {
        const exit = await invocation.runExit(
          Effect.tryPromise({
            try: (invocationSignal) => tool.execute(callId, parameters, invocationSignal, onUpdate, context),
            catch: (error) => ({ error }),
          }).pipe(
            Effect.tap(() =>
              Effect.logDebug('po_task.tool_finished').pipe(
                Effect.updateService(
                  Logger.CurrentLoggers,
                  (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
                ),
                // The tool already settled. A failed host log must not replace or replay its outcome.
                Effect.catchCause((cause) =>
                  Effect.logError('po_task.tool_finished_log_failed').pipe(
                    Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                    Effect.updateService(
                      Logger.CurrentLoggers,
                      (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
                    ),
                    Effect.ignoreCause,
                  ),
                ),
              ),
            ),
          ),
          { signal },
        );
        if (Exit.isSuccess(exit)) return exit.value;
        const failure = Cause.findError(exit.cause);
        if (Result.isSuccess(failure)) {
          const { error } = failure.success;
          throw error instanceof Error ? error : new Error('Task tool execution failed.', { cause: error });
        }
        signal?.throwIfAborted();
        const interruption = new Error('Task invocation interrupted.');
        interruption.name = 'AbortError';
        throw interruption;
      },
    } satisfies typeof tool;
  }),
);
