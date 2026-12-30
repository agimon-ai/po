import { defineServerTool, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Logger, Result } from 'effect';

import { PlanFailure } from '../../../../../dataTypes/planErrors';
import { PLAN_EVENT } from '../../../../../services/logSinkTelemetry';
import { planError } from '../../../../../services/planEffects';
import root from '../root.server';

function definitionOfDoneCount(details: unknown): number {
  const count = (details as { definitionOfDone?: unknown } | undefined)?.definitionOfDone;
  return typeof count === 'number' ? count : 0;
}

export default defineServerTool(
  Effect.gen(function* () {
    const value = yield* root.tag;
    const invocation = yield* PoInvocation;
    const tool = value.tools.find((candidate) => candidate.name === 'write_plan');
    if (!tool) throw new Error('Plan tool is missing: write_plan');
    return {
      ...tool,
      async execute(callId, parameters, signal, onUpdate, context) {
        const exit = await invocation.runExit(
          Effect.tryPromise({
            try: (invocationSignal) => tool.execute(callId, parameters, invocationSignal, onUpdate, context),
            catch: (cause) =>
              new PlanFailure({ message: cause instanceof Error ? cause.message : 'Plan write failed.', cause }),
          }),
          { signal },
        );
        if (Exit.isSuccess(exit)) {
          const result = exit.value;
          // Report through the non-exporting logger if delivery fails; never retry the record or the write.
          await invocation.runExit(
            (result.isError
              ? Effect.logWarning(PLAN_EVENT.writePlanFailed)
              : Effect.logInfo(PLAN_EVENT.planWritten).pipe(
                  Effect.annotateLogs({ definition_of_done_count: definitionOfDoneCount(result.details) }),
                )
            ).pipe(
              Effect.updateService(
                Logger.CurrentLoggers,
                (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
              ),
              Effect.catchCause(() =>
                Effect.logWarning('Plan write telemetry could not be recorded.').pipe(
                  Effect.provideService(Logger.CurrentLoggers, new Set([Logger.defaultLogger])),
                ),
              ),
            ),
          );
          return result;
        }
        const failure = Cause.findError(exit.cause);
        if (Result.isSuccess(failure)) throw planError(failure.success);
        return { isError: true, content: [{ type: 'text', text: 'Plan write was interrupted.' }] };
      },
    } satisfies typeof tool;
  }),
);
