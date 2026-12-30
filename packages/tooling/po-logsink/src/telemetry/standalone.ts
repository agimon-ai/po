import { HostTelemetry, type PoRuntimeMetricsService } from '@agimon-ai/po-contract';
import { isPoLogLevelEnabled, ObservabilityLive, toEffectLogLevel } from '@agimon-ai/po-contract/observability';
import { isSpanContextValid, type Context, type Span, SpanStatusCode, TraceFlags, trace } from '@opentelemetry/api';
import { Duration, Effect, Exit, Layer, Logger, ManagedRuntime, References, Scope, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { SpanCallbackFailure } from '../dataTypes/SpanCallbackFailure.js';
import { resolveLogSinkMinimumLogLevel } from '../utils/logger.js';
import { errorAttributes, sanitizeTelemetryAttributes } from './core/sanitize.js';
import type {
  NodeTelemetryLogger,
  NodeTelemetryOptions,
  NodeTelemetrySpanOptions,
  ResolvedNodeTelemetryEndpoints,
} from './node.js';

/** Standalone telemetry owns both observers until the provider finishes its final flush. */
export function startRuntimeObservers(
  host: PoRuntimeMetricsService,
  onGc: Parameters<NonNullable<PoRuntimeMetricsService['observeGc']>>[0],
) {
  const scope = Scope.makeUnsafe();
  const delay = host.eventLoopDelay?.bind(host);
  const gc = host.observeGc?.bind(host);
  return {
    delay:
      delay &&
      Effect.runPromise(
        Scope.provide(
          Effect.suspend(() => delay(20)),
          scope,
        ),
      ),
    gc:
      gc &&
      Effect.runPromise(
        Scope.provide(
          Effect.suspend(() => gc(onGc)),
          scope,
        ),
      ),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}
function externalParent(active: Context) {
  const parent = trace.getSpanContext(active);
  return parent && isSpanContextValid(parent)
    ? Tracer.externalSpan({
        traceId: parent.traceId,
        spanId: parent.spanId,
        sampled: Boolean(parent.traceFlags & TraceFlags.SAMPLED),
      })
    : undefined;
}

const kinds = ['internal', 'server', 'client', 'producer', 'consumer'] as const;

const levels = { trace: 'Trace', debug: 'Debug', info: 'Info', warn: 'Warn', error: 'Error', fatal: 'Fatal' } as const;

export async function createEffectSignals(
  options: NodeTelemetryOptions,
  endpoints: ResolvedNodeTelemetryEndpoints,
  signals: Record<'traces' | 'logs', { headers?: Record<string, string>; timeoutMillis?: number }>,
  getContext: () => Context,
  withContext: <T>(context: Context, f: () => T) => T,
  getTraceContext: NodeTelemetryLogger['getTraceContext'],
) {
  const traceUrl = endpoints.tracesEndpoint ? new URL(endpoints.tracesEndpoint).href : undefined;
  const logUrl = endpoints.logsEndpoint ? new URL(endpoints.logsEndpoint).href : undefined;
  const decoder = new TextDecoder();
  const baseFetch = FetchHttpClient.Fetch.defaultValue();
  const fetchOtlp: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input).href;
    let signal = url === traceUrl ? ('traces' as const) : url === logUrl ? ('logs' as const) : undefined;
    if (url === traceUrl && url === logUrl) {
      // Some deployments use one URL for both signals. Identify the portable
      // JSON envelope before attaching signal-specific credentials.
      const body = init?.body;
      const prefix =
        body instanceof Uint8Array
          ? decoder.decode(body.subarray(0, 32))
          : typeof body === 'string'
            ? body.slice(0, 32)
            : '';
      signal = prefix.startsWith('{"resourceSpans":')
        ? 'traces'
        : prefix.startsWith('{"resourceLogs":')
          ? 'logs'
          : undefined;
    }
    const config = signal ? signals[signal] : undefined;
    const requestHeaders = new Headers(init?.headers);
    for (const [key, value] of Object.entries(config?.headers ?? {})) requestHeaders.set(key, value);
    const timeout =
      config?.timeoutMillis === undefined ? undefined : AbortSignal.timeout(Math.ceil(config.timeoutMillis));
    const abort = timeout && init?.signal ? AbortSignal.any([timeout, init.signal]) : (timeout ?? init?.signal);
    return baseFetch(input, { ...init, signal: abort, headers: requestHeaders, redirect: 'error' });
  };
  let lastNotice = -Infinity;
  const notice = () => {
    if (performance.now() - lastNotice < 60_000) return;
    lastNotice = performance.now();
    const message = '[po telemetry] Standalone exporter could not deliver telemetry.\n';
    if (options.host?.writeStderr) {
      options.host.writeStderr(message);
    } else {
      options.logger?.error(message.trimEnd());
    }
  };
  const minimumLogLevel = resolveLogSinkMinimumLogLevel({
    minimumLogLevel: options.minimumLogLevel,
    env: options.env ?? options.host?.env,
  });
  const effectMinimumLogLevel = toEffectLogLevel(minimumLogLevel);
  const runtime = ManagedRuntime.make(
    ObservabilityLive({
      ...endpoints,
      tracesUrl: endpoints.tracesEndpoint,
      logsUrl: endpoints.logsEndpoint,
      serviceName: options.serviceName,
      serviceVersion: options.serviceVersion,
      minimumLogLevel,
      resourceAttributes: options.host?.processIdentity
        ? {
            'process.pid': options.host.processIdentity.pid,
            'process.parent_pid': options.host.processIdentity.parentPid,
          }
        : {},
      sanitize: {
        attributes: sanitizeTelemetryAttributes,
        error: (error) => errorAttributes(error instanceof SpanCallbackFailure ? error.original : error),
      },
      exportInterval: Duration.infinity,
      maxQueueSize: 2048,
      maxBatchSize: 256,
      flushTimeout: '2 seconds',
      notice,
    }).pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchOtlp))),
  );
  const host = await runtime.runPromise(HostTelemetry).catch(async (error: unknown) => {
    await runtime.dispose();
    throw error;
  });
  let closing: Promise<void> | undefined;
  const flush = () => closing ?? host.flush?.() ?? Promise.resolve();
  // A partially filled batch must not keep an otherwise finished CLI alive.
  let periodicDrain: Promise<void> | undefined;
  const timer = setInterval(() => {
    periodicDrain ??= flush()
      .catch(notice)
      .finally(() => {
        periodicDrain = undefined;
      });
  }, 1000);
  timer.unref();
  const shutdown = () => {
    clearInterval(timer);
    return (closing ??= runtime.dispose());
  };
  const fallbackEvent = `${options.serviceName}.diagnostic`;
  const emit =
    (level: keyof typeof levels): NodeTelemetryLogger[typeof level] =>
    (message, options) => {
      if (closing || !endpoints.logsEndpoint || !isPoLogLevelEnabled(level, minimumLogLevel)) return;
      const parent = externalParent(options?.context ?? getContext());
      const record = Effect.logWithLevel(levels[level])(
        message.length <= 96 && /^[a-z][a-z\d_-]*(?:\.[a-z\d_-]+)+$/u.test(message) ? message : fallbackEvent,
      ).pipe(
        Effect.annotateLogs({
          ...options?.attributes,
          ...(options?.exception === undefined ? {} : errorAttributes(options.exception)),
        }),
        Effect.provideService(Logger.CurrentLoggers, new Set([host.logger])),
        Effect.provideService(References.MinimumLogLevel, effectMinimumLogLevel),
      );
      runtime.runSyncExit(parent ? Effect.withParentSpan(record, parent) : record);
    };
  const logger: NodeTelemetryLogger = {
    trace: emit('trace'),
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    fatal: emit('fatal'),
    getTraceContext,
    flush,
    shutdown,
  };
  async function runInSpan<T>(
    name: string,
    options: NodeTelemetrySpanOptions,
    callback: (span: Span | undefined) => T | Promise<T>,
  ): Promise<T> {
    if (closing || !endpoints.tracesEndpoint) return await callback(undefined);
    const active = options.context ?? getContext();
    const outcome = await Effect.runPromise(
      Effect.useSpan(
        name,
        {
          attributes: options.attributes,
          kind: kinds[options.kind ?? 0],
          parent: externalParent(active),
        },
        (span) =>
          Effect.tryPromise({
            try: async () => {
              // Adapt the legacy callback surface; Effect alone owns the span lifetime.
              const context = {
                spanId: span.spanId,
                traceId: span.traceId,
                traceFlags: span.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
              };
              const facade: Span = {
                spanContext: () => context,
                setAttribute(key, value) {
                  span.attribute(key, value);
                  return this;
                },
                setAttributes(attributes) {
                  for (const [key, value] of Object.entries(attributes)) span.attribute(key, value);
                  return this;
                },
                setStatus(status) {
                  if (status.code === SpanStatusCode.ERROR) span.attribute('error.type', 'Error');
                  return this;
                },
                updateName() {
                  return this;
                },
                addEvent(event, attributes) {
                  span.event(
                    event,
                    BigInt(Date.now()) * 1_000_000n,
                    typeof attributes === 'object' && !Array.isArray(attributes) && !(attributes instanceof Date)
                      ? attributes
                      : undefined,
                  );
                  return this;
                },
                addLink() {
                  return this;
                },
                addLinks() {
                  return this;
                },
                recordException(error) {
                  for (const [key, value] of Object.entries(errorAttributes(error))) span.attribute(key, value);
                },
                end() {},
                isRecording: () => span.sampled,
              };
              return await withContext(trace.setSpan(active, facade), () => callback(facade));
            },
            catch: (original) => new SpanCallbackFailure({ original }),
          }),
      ).pipe(Effect.withTracer(host.tracer), Effect.result),
    );
    if (outcome._tag === 'Failure') throw outcome.failure.original;
    return outcome.success;
  }
  return { logger, flush, shutdown, runInSpan };
}
