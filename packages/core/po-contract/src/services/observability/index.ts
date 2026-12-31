import { Cause, Effect, Exit, Layer, Logger, References, Scope, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { OtlpExporter, OtlpLogger, OtlpMetrics, OtlpSerialization, OtlpTracer } from 'effect/observability';

import { HostTelemetry, type PoHostTelemetryService } from '../../schemas/hostServices';
import { leveledLogger } from './logger';
import { isPoLogLevelEnabled, type PoEmitLogLevel, type PoLogLevel, toEffectLogLevel } from './logLevel';
import type { ObservabilityOptions, TelemetrySanitizer } from './type';

const MAX_MESSAGE_LENGTH = 512;

function errorType(sanitize: TelemetrySanitizer, error: unknown): string {
  return String(sanitize.error(error)['error.type'] ?? 'Error');
}

/** A failed exit keeps only its error class and an optional trusted diagnostic. */
function safeExit(sanitize: TelemetrySanitizer, exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return exit;
  const failure = Cause.squash(exit.cause);
  const type = errorType(sanitize, failure);
  const diagnostic = sanitize.callbackFailureMessage?.(failure);
  const error = new Error(diagnostic ?? type);
  error.name = type;
  error.stack = diagnostic === undefined ? type : error.toString();
  return Exit.fail(error);
}

/** Free text stays bounded and every non-string argument becomes its error class token. */
function safeMessage(sanitize: TelemetrySanitizer, message: unknown): string {
  const parts: unknown[] = Array.isArray(message) ? message : [message];
  return parts
    .map((part) => (typeof part === 'string' ? part : errorType(sanitize, part)))
    .join(' ')
    .slice(0, MAX_MESSAGE_LENGTH);
}

function sanitizedLinks(sanitize: TelemetrySanitizer, links: ReadonlyArray<Tracer.SpanLink>): Tracer.SpanLink[] {
  return links.map((link) => ({ ...link, attributes: sanitize.attributes(link.attributes) }));
}

function sanitizedSpan(sanitize: TelemetrySanitizer, span: Tracer.Span): Tracer.Span {
  return new Proxy(span, {
    get(target, key) {
      if (key === 'attribute')
        return (name: string, value: unknown) => {
          const safe = sanitize.attributes({ [name]: value })[name];
          if (safe !== undefined) target.attribute(name, safe);
        };
      if (key === 'event')
        return (name: string, startTime: bigint, attributes?: Record<string, unknown>) =>
          target.event(safeMessage(sanitize, name), startTime, attributes && sanitize.attributes(attributes));
      if (key === 'addLinks')
        return (links: ReadonlyArray<Tracer.SpanLink>) => target.addLinks(sanitizedLinks(sanitize, links));
      if (key === 'end')
        return (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => target.end(endTime, safeExit(sanitize, exit));
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Sanitizes span attributes, events and failures before the OTLP tracer can serialize them. */
export function sanitizedTracer(sanitize: TelemetrySanitizer, inner: Tracer.Tracer): Tracer.Tracer {
  return Tracer.make({
    span: (options) =>
      sanitizedSpan(sanitize, inner.span({ ...options, links: sanitizedLinks(sanitize, options.links) })),
  });
}

/** Sanitizes annotations, the message and the cause before the OTLP logger can serialize them. */
export function sanitizedLogger(
  sanitize: TelemetrySanitizer,
  inner: Logger.Logger<unknown, void>,
): Logger.Logger<unknown, void> {
  return Logger.make((options) => {
    const failure =
      options.cause.reasons.length > 0 && !Cause.hasInterruptsOnly(options.cause)
        ? sanitize.error(Cause.squash(options.cause))
        : {};
    const annotations = {
      ...sanitize.attributes(options.fiber.getRef(References.CurrentLogAnnotations)),
      ...failure,
    };
    // The OTLP logger reads annotations from the fiber, so only that read is redirected.
    const fiber = Object.create(options.fiber, {
      getRef: {
        value: (reference: unknown) =>
          reference === References.CurrentLogAnnotations
            ? annotations
            : options.fiber.getRef(reference as typeof References.CurrentLogAnnotations),
      },
    }) as typeof options.fiber;
    inner.log({ ...options, fiber, message: safeMessage(sanitize, options.message), cause: Cause.empty });
  });
}

/**
 * One host-owned OTLP pipeline: a tracer, a logger and the flusher draining both. It closes, with a bounded final
 * drain, only when the host runtime that built it is disposed.
 */
export function ObservabilityLive(options: ObservabilityOptions): Layer.Layer<HostTelemetry> {
  const resource = {
    serviceName: options.serviceName,
    ...(options.serviceVersion === undefined ? {} : { serviceVersion: options.serviceVersion }),
    attributes: { ...options.resourceAttributes },
  };
  const onDrop = (count: number) => options.notice?.(`Host telemetry dropped ${String(count)} queued records`);
  const shutdownTimeout = options.flushTimeout ?? '5 seconds';
  const transport = { resource, headers: options.headers, compression: 'none' as const, shutdownTimeout };
  const shared = {
    ...transport,
    onDrop,
    exportInterval: options.exportInterval,
    maxBatchSize: options.maxBatchSize,
    maxQueueSize: options.maxQueueSize,
  };
  // Exporter workers inherit this logger, so a failing collector reports on the raw notice channel, never itself.
  const exporterNotices = new Set([
    Logger.make<unknown, void>(({ message }) =>
      options.notice?.(`Host telemetry: ${safeMessage(options.sanitize, message)}`),
    ),
  ]);
  const minimumLogLevel: PoLogLevel = options.minimumLogLevel ?? 'info';
  const isLevelEnabled = (level: PoEmitLogLevel): boolean => isPoLogLevelEnabled(level, minimumLogLevel);
  return Layer.effect(
    HostTelemetry,
    Effect.gen(function* () {
      // Independent signal exporters share one shutdown budget, not one sequential budget per signal.
      const exporterScope = yield* Scope.fork(yield* Scope.Scope, 'parallel');
      const tracer =
        options.tracesUrl === undefined
          ? yield* Effect.tracer
          : sanitizedTracer(
              options.sanitize,
              yield* OtlpTracer.make({ ...shared, url: options.tracesUrl }).pipe(
                Effect.provideService(Logger.CurrentLoggers, exporterNotices),
                Effect.provideService(Scope.Scope, exporterScope),
              ),
            );
      const logger =
        options.logsUrl === undefined
          ? Logger.make<unknown, void>(() => undefined)
          : leveledLogger(
              minimumLogLevel,
              sanitizedLogger(
                options.sanitize,
                yield* OtlpLogger.make({ ...shared, url: options.logsUrl, excludeLogSpans: true }).pipe(
                  Effect.provideService(Logger.CurrentLoggers, exporterNotices),
                  Effect.provideService(Scope.Scope, exporterScope),
                ),
              ),
            );
      if (options.metricsUrl !== undefined) {
        yield* OtlpMetrics.make({
          ...transport,
          url: options.metricsUrl,
          exportInterval: options.exportInterval,
          temporality: 'cumulative',
        }).pipe(
          Effect.provideService(Logger.CurrentLoggers, exporterNotices),
          Effect.provideService(Scope.Scope, exporterScope),
        );
      }
      const flusher = yield* OtlpExporter.Flusher;
      return {
        minimumLogLevel,
        isLevelEnabled,
        tracer,
        logger,
        endpointSource: options.endpointSource,
        ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        flush: () => Effect.runPromise(flusher.flush.pipe(Effect.timeoutOption(shutdownTimeout), Effect.asVoid)),
      } satisfies PoHostTelemetryService;
    }),
  ).pipe(Layer.provide(Layer.mergeAll(OtlpExporter.layerFlusher, OtlpSerialization.layerJson, FetchHttpClient.layer)));
}

/** Binds host loggers (with unified `consoleLogs === true`) and `References.MinimumLogLevel`. */
export function ObservabilityLoggerLayer(host: PoHostTelemetryService): Layer.Layer<never> {
  const minimumLogLevel = host.minimumLogLevel ?? 'info';
  const loggers =
    host.consoleLogs === true
      ? new Set<Logger.Logger<unknown, unknown>>([Logger.defaultLogger, host.logger])
      : new Set<Logger.Logger<unknown, unknown>>([host.logger]);
  return Layer.mergeAll(
    Layer.succeed(Logger.CurrentLoggers, loggers),
    Layer.succeed(References.MinimumLogLevel, toEffectLogLevel(minimumLogLevel)),
  );
}

export * from './logger';
export * from './logLevel';
