import { HostTelemetry, type PoHostTelemetryService } from '@agimon-ai/po-contract';
import { spanFromTraceContext } from '@agimon-ai/po-contract/context';
import { isPoLogLevelEnabled, toEffectLogLevel, toEffectSeverity } from '@agimon-ai/po-contract/observability';
import { Context, Effect, Logger, References, Tracer } from 'effect';

import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import type { PoTelemetryBackend, PoTelemetryEventLevel, PoTraceContext } from '../../types/telemetry';
/** The remote parent a validated W3C `traceparent` names; malformed or all-zero ones name none. */
export function remoteParent(parent: PoTraceContext | undefined): Tracer.ExternalSpan | undefined {
  return spanFromTraceContext(parent);
}

/**
 * Only the host's telemetry facade, tracer and logger, for a scope, generation or entry point to borrow; never the
 * host `Context`. The facade can flush but not shut down, so a borrower never closes the host exporter.
 * `tracerLogger` is left out on purpose: it copies raw log arguments and cause stacks onto exported spans.
 */
export function hostTelemetryContext(host: PoHostTelemetryService | undefined): Context.Context<never> {
  if (host === undefined) return Context.make(References.MinimumLogLevel, 'Info');
  const minimumLogLevel = toEffectLogLevel(host.minimumLogLevel ?? 'info');
  return Context.make(HostTelemetry, host).pipe(
    Context.add(Tracer.Tracer, host.tracer),
    Context.add(References.MinimumLogLevel, minimumLogLevel),
    Context.add(
      Logger.CurrentLoggers,
      host.consoleLogs === true ? new Set([Logger.defaultLogger, host.logger]) : new Set([host.logger]),
    ),
  );
}

/** Runs an Effect synchronously under the host telemetry context (defaulting to `'Info'` when unbound). */
export function runWithHostTelemetry<A, E>(host: PoHostTelemetryService | undefined, effect: Effect.Effect<A, E>): A {
  return Effect.runSyncWith(hostTelemetryContext(host))(effect);
}

/**
 * Lends one service's records to the host pipeline. `service.name` rides on each record, so one host exporter keeps
 * the `po-server`, `po` and `pi` streams apart; shutdown stays with the host runtime.
 */
export function hostTelemetryBackend(host: PoHostTelemetryService, serviceName: string): PoTelemetryBackend {
  const minimumLogLevel = host.minimumLogLevel ?? 'info';
  const effectMinimumLevel = toEffectLogLevel(minimumLogLevel);
  const loggers = host.consoleLogs === true ? new Set([Logger.defaultLogger, host.logger]) : new Set([host.logger]);
  const withHost = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.withTracer(host.tracer),
      Effect.provideService(Logger.CurrentLoggers, loggers),
      Effect.provideService(References.MinimumLogLevel, effectMinimumLevel),
    );
  return {
    endpointSource: host.endpointSource,
    ...(host.endpoint === undefined ? {} : { endpoint: host.endpoint }),
    log(level: PoTelemetryEventLevel, event, attributes, parent) {
      if (!isPoLogLevelEnabled(level, minimumLogLevel)) return;
      const remote = remoteParent(parent);
      const record = Effect.logWithLevel(toEffectSeverity(level))(event).pipe(
        Effect.annotateLogs({ ...attributes, 'service.name': serviceName }),
      );
      void runPoBoundaryPromise(withHost(remote === undefined ? record : Effect.withParentSpan(record, remote)));
    },
    runInSpan(name, attributes, parent, callback) {
      const remote = remoteParent(parent);
      const span = Effect.useSpan(
        name,
        {
          attributes: { ...attributes, 'service.name': serviceName },
          ...(remote === undefined ? {} : { parent: remote }),
        },
        (current) =>
          Effect.tryPromise({
            try: () =>
              callback({
                context: { traceparent: `00-${current.traceId}-${current.spanId}-${current.sampled ? '01' : '00'}` },
                setAttribute: (key, value) => current.attribute(key, value),
                // A thrown callback already ends this span as failed.
                setError: () => undefined,
              }),
            catch: poBoundaryFailure,
            // The span records the callback's own failure, never the po-core carrier.
          }).pipe(Effect.catch((error) => Effect.die(error.cause))),
      );
      return runPoBoundaryPromise(withHost(span));
    },
    flush: () => host.flush(),
  };
}
