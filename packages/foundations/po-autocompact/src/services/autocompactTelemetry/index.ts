import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoTelemetryErrorOptions } from '@agimon-ai/po-core/telemetry';
import { Cause, type Context, Effect, Exit, Logger } from 'effect';

import { AutocompactSpanFailure } from '../../dataTypes/autocompactErrors';

export const SERVICE_NAME = 'po-autocompact';
export const AUTOCOMPACT_EVENT = {
  checkpointStarted: 'po_autocompact.checkpoint_started',
  checkpointCompleted: 'po_autocompact.checkpoint_completed',
  checkpointFailed: 'po_autocompact.checkpoint_failed',
  switchFailed: 'po_autocompact.switch_failed',
  checkpointInvalid: 'po_autocompact.checkpoint_invalid',
  configurationLoadFailed: 'po_autocompact.configuration_load_failed',
  contextContributionDegraded: 'po_autocompact.context_contribution_degraded',
  contextCommitted: 'po_autocompact.context_committed',
  contextApplied: 'po_autocompact.context_applied',
  contextMarkerInvalid: 'po_autocompact.context_marker_invalid',
  contextHookSlow: 'po_autocompact.context_hook_slow',
  nativeCompactionCompleted: 'po_autocompact.native_compaction_completed',
  historyWriteFailed: 'po_autocompact.history_write_failed',
  taggedHistoryFailed: 'po_autocompact.tagged_history_failed',
} as const;

export type AutocompactEventName = (typeof AUTOCOMPACT_EVENT)[keyof typeof AUTOCOMPACT_EVENT];
export type AutocompactEventAttributes = Record<string, string | number | boolean>;

export interface AutocompactTelemetry {
  recordError(
    event: AutocompactEventName,
    error: unknown,
    attributes?: AutocompactEventAttributes,
    options?: PoTelemetryErrorOptions,
  ): Promise<void>;
  recordWarning(event: AutocompactEventName, error: unknown, attributes?: AutocompactEventAttributes): Promise<void>;
  recordDebug?(event: AutocompactEventName, attributes?: AutocompactEventAttributes): Promise<void>;
  recordEvent(event: AutocompactEventName, attributes?: AutocompactEventAttributes): Promise<void>;
  runInSpan<T>(name: string, attributes: AutocompactEventAttributes, callback: () => Promise<T>): Promise<T>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

function switchFailureReason(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Required context unavailable:')) return 'Required context unavailable';
  const known = [
    'Required model context has not been prepared.',
    'Switch summary model unavailable.',
    'Headless capability preparation is not ready.',
    'Selection changed while preparing the switch summary.',
    'Summary requests require supported native messages.',
    'Summary input exceeds the serialization limit.',
    'Summarization returned an incomplete checkpoint.',
    'Summarization returned an empty checkpoint.',
    'Switch summary failed validation.',
    'Switch summary has no messages.',
    'Switch summary was superseded.',
  ];
  return known.find((reason) => reason === message) ?? 'Checkpoint generation failed';
}

/** The error's class and code, never its message. */
function errorLabels(error: unknown): AutocompactEventAttributes {
  if (error === undefined) return {};
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return {
    'error.type': error instanceof Error ? error.name : typeof error,
    ...(typeof code === 'string' || typeof code === 'number' ? { 'error.code': String(code) } : {}),
  };
}

/** Mounted diagnostics borrow the host pipeline; no local exporter or flush. */
export function borrowAutocompactTelemetry(
  invocation: Context.Service.Shape<typeof PoInvocation>,
): AutocompactTelemetry {
  const record = async (
    event: AutocompactEventName,
    level: 'Debug' | 'Info' | 'Warn' | 'Error',
    error?: unknown,
    attributes?: AutocompactEventAttributes,
  ) => {
    // Only fixed diagnostic labels may cross the host boundary. Provider errors can contain prompts.
    const reason = event === AUTOCOMPACT_EVENT.switchFailed ? switchFailureReason(error) : undefined;
    await invocation.runExit(
      Effect.logWithLevel(level)(reason ? event + ': ' + reason : event).pipe(
        Effect.annotateLogs({ ...attributes, ...errorLabels(error), 'service.name': SERVICE_NAME }),
        Effect.updateService(
          Logger.CurrentLoggers,
          (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
        ),
      ),
    );
  };
  return {
    recordError: (event, error, attributes) => record(event, 'Error', error, attributes),
    recordWarning: (event, error, attributes) => record(event, 'Warn', error, attributes),
    recordDebug: (event, attributes) => record(event, 'Debug', undefined, attributes),
    recordEvent: (event, attributes) => record(event, 'Info', undefined, attributes),
    async runInSpan(name, _attributes, callback) {
      const operation = Effect.tryPromise({
        try: async () => callback(),
        catch: (cause) => new AutocompactSpanFailure({ cause }),
      });
      const exit = await invocation.runExit(
        Effect.gen(function* () {
          let outcome: Exit.Exit<Effect.Success<typeof operation>, AutocompactSpanFailure> | undefined;
          // The span ends with void, never the operation's value or error.
          yield* Effect.gen(function* () {
            outcome = yield* Effect.exit(operation);
            yield* Effect.annotateCurrentSpan('outcome', Exit.isSuccess(outcome) ? 'success' : 'failure');
          }).pipe(Effect.withSpan(name, {}, { captureStackTrace: false }));
          return yield* outcome!;
        }),
      );
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        throw error instanceof AutocompactSpanFailure ? error.cause : error;
      }
      return exit.value;
    },
    flush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}
