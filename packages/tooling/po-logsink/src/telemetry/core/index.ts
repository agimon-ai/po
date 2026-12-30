import { isPoLogLevelEnabled, type PoLogLevel, toEffectLogLevel } from '@agimon-ai/po-contract/logging';
import { context, isSpanContextValid, trace, type Context, type Span } from '@opentelemetry/api';
import { Context as EffectContext, Duration, Effect, References } from 'effect';

import { OperationCancelledError } from '../../dataTypes/OperationCancelledError';
import { resolveLogSinkMinimumLogLevel } from '../../utils/logger';
import {
  DEFAULT_RETRY_DELAY_MS,
  ENDPOINT_DISCOVERY_TIMEOUT_MS,
  errorAttributes,
  errorCode,
  errorType,
  hashIdentifier,
  isTruthy,
  MAX_EVENT_NAME_LENGTH,
  MAX_REPORTED_FAILURES,
  normalizeToken,
  PARENT_SESSION_ID_HEADERS,
  recordObservers,
  sanitizeTelemetryAttributes,
  SESSION_ID_HEADERS,
  SPAN_STATUS_ERROR,
  TRACEPARENT_PATTERN,
  TRANSPORT_SESSION_HEADERS,
  warningDetail,
} from './sanitize';
import type {
  PoTelemetry,
  PoTelemetryAttributes,
  PoTelemetryBackend,
  PoTelemetryErrorOptions,
  PoTelemetryEventLevel,
  PoTelemetryHandle,
  PoTelemetryOptions,
  PoTelemetryRecord,
  PoTelemetryRuntimeLoader,
  PoTelemetrySpan,
  PoTelemetryStatus,
  PoTraceContext,
} from './types';

export { errorAttributes, hashIdentifier, sanitizeTelemetryAttributes, subscribeTelemetryRecords } from './sanitize';

function firstEnvironmentValue(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

export function createTelemetryHeaders(
  serviceName: string,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const headers: Record<string, string> = { 'x-agent': normalizeToken(serviceName, 'po') };
  const sessionId = firstEnvironmentValue(env, SESSION_ID_HEADERS);
  const parentSessionId = firstEnvironmentValue(env, PARENT_SESSION_ID_HEADERS);
  if (sessionId) headers['x-agent-session-id'] = hashIdentifier(sessionId);
  if (parentSessionId) headers['x-agent-parent-session-id'] = hashIdentifier(parentSessionId);
  return headers;
}

/** The session on every exported record lets the Node runtime share one exporter per service. */
function sessionAttributes(env: Readonly<Record<string, string | undefined>>): PoTelemetryAttributes {
  const attributes: PoTelemetryAttributes = {};
  const sessionId = firstEnvironmentValue(env, SESSION_ID_HEADERS);
  const parentSessionId = firstEnvironmentValue(env, PARENT_SESSION_ID_HEADERS);
  if (sessionId) attributes['agent.session.id'] = hashIdentifier(sessionId);
  if (parentSessionId) attributes['agent.parent_session.id'] = hashIdentifier(parentSessionId);
  return attributes;
}

function createTransportEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const transportEnv = { ...env };
  const sessionId = firstEnvironmentValue(env, SESSION_ID_HEADERS);
  const parentSessionId = firstEnvironmentValue(env, PARENT_SESSION_ID_HEADERS);
  if (sessionId) transportEnv.AGENT_SESSION_ID = hashIdentifier(sessionId);
  else delete transportEnv.AGENT_SESSION_ID;
  if (parentSessionId) transportEnv.PARENT_AGENT_SESSION_ID = hashIdentifier(parentSessionId);
  else delete transportEnv.PARENT_AGENT_SESSION_ID;
  for (const key of TRANSPORT_SESSION_HEADERS) delete transportEnv[key];
  for (const key of Object.keys(transportEnv)) {
    if (key.startsWith('WORKFLOW_')) delete transportEnv[key];
  }
  return transportEnv;
}

const RESOLVED_VOID: Promise<void> = Promise.resolve();

function defaultStatus(options: PoTelemetryOptions, minimumLogLevel: PoLogLevel): PoTelemetryStatus {
  return {
    serviceName: options.serviceName,
    packageName: options.packageName,
    backend: 'disabled',
    enabled: false,
    minimumLogLevel,
    endpointSource: 'none',
    traces: false,
    fileFallback: false,
  };
}

const callbackFailureMessages = new WeakMap<Error, string>();

/** Only facade-created errors can carry this fixed diagnostic through the host sanitizer. */
export function safeCallbackFailureMessage(error: unknown): string | undefined {
  return error instanceof Error ? callbackFailureMessages.get(error) : undefined;
}

function createSafeCallbackError(error: unknown): Error {
  const code = errorCode(error);
  const message = `Po telemetry callback failed: ${errorType(error)}${code ? ` (${code})` : ''}`;
  const safe = new Error(message);
  safe.stack = `Error: ${message}`;
  callbackFailureMessages.set(safe, message);
  return safe;
}

function parentContext(parent: PoTraceContext | undefined): Context | undefined {
  if (!parent) return undefined;
  const match = TRACEPARENT_PATTERN.exec(parent.traceparent);
  if (!match) return undefined;
  const [, traceId, spanId, traceFlags] = match;
  if (!traceId || !spanId || !traceFlags) return undefined;
  const spanContext = { traceId, spanId, traceFlags: Number.parseInt(traceFlags, 16), isRemote: true };
  return isSpanContextValid(spanContext) ? trace.setSpanContext(context.active(), spanContext) : undefined;
}

function childTraceContext(span: Span | undefined): PoTraceContext | undefined {
  if (!span) return undefined;
  const spanContext = span.spanContext();
  if (!isSpanContextValid(spanContext)) return undefined;
  const traceFlags = spanContext.traceFlags.toString(16).padStart(2, '0');
  return { traceparent: `00-${spanContext.traceId}-${spanContext.spanId}-${traceFlags}` };
}

/** What a Po telemetry service exports through: a created Node handle or a borrowed host backend. */
interface ActiveTelemetry {
  readonly endpoint?: string;
  flush(): Promise<void>;
  log(
    level: PoTelemetryEventLevel,
    event: string,
    attributes: PoTelemetryAttributes,
    exception?: unknown,
    parent?: PoTraceContext,
  ): void;
  runInSpan<T>(
    name: string,
    attributes: PoTelemetryAttributes,
    parent: PoTraceContext | undefined,
    callback: (span: PoTelemetrySpan | undefined) => Promise<T>,
  ): Promise<T>;
  shutdown(): Promise<void>;
}

function fromNodeHandle(handle: PoTelemetryHandle): ActiveTelemetry {
  return {
    endpoint: handle.endpoint,
    log: (level, event, attributes, exception, parent) => {
      const context = parentContext(parent);
      handle.logger[level](event, {
        attributes,
        ...(exception === undefined ? {} : { exception }),
        ...(context ? { context } : {}),
      });
    },
    runInSpan: (name, attributes, parent, callback) => {
      const context = parentContext(parent);
      return handle.runInSpan(name, { attributes, ...(context ? { context } : {}) }, (span) =>
        callback(
          span && {
            context: childTraceContext(span),
            setAttribute: (key, value) => span.setAttribute(key, value),
            setError: () => span.setStatus({ code: SPAN_STATUS_ERROR }),
          },
        ),
      );
    },
    flush: () => handle.flush(),
    shutdown: () => handle.shutdown(),
  };
}

/** A borrowed host pipeline outlives this service, and its exported records never carry raw exceptions. */
function fromBackend(backend: PoTelemetryBackend, serviceName: string): ActiveTelemetry {
  // Unlike legacy exporters, the shared host pipeline cannot set a per-service x-agent header.
  const agentName = normalizeToken(serviceName, 'po');
  const withAgent = (attributes: PoTelemetryAttributes) => ({
    ...attributes,
    'agent.name':
      [attributes['agent.name'], attributes.agent].find((value) => typeof value === 'string' && value) ?? agentName,
  });
  return {
    endpoint: backend.endpoint,
    log: (level, event, attributes, _exception, parent) => backend.log(level, event, withAgent(attributes), parent),
    runInSpan: (name, attributes, parent, callback) => backend.runInSpan(name, withAgent(attributes), parent, callback),
    flush: () => backend.flush(),
    shutdown: async () => undefined,
  };
}
export function createPoTelemetryService(
  options: PoTelemetryOptions,
  runtimeLoader?: PoTelemetryRuntimeLoader,
): PoTelemetry {
  const env = { ...options.env };
  const telemetryFactory = options.telemetryFactory;
  const endpointResolver = options.endpointResolver;
  const transportEnv = createTransportEnvironment(env);
  const session = sessionAttributes(env);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const reportWarning = (message: string): void => {
    try {
      warn(message);
    } catch (error) {
      console.warn(`Po telemetry warning callback failed: ${warningDetail(error)}`);
    }
  };
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const allowFileFallback = options.allowFileFallback ?? isTruthy(env.LOG_SINK_PI_FILE_FALLBACK);
  const minimumLogLevel = resolveLogSinkMinimumLogLevel({
    minimumLogLevel: options.minimumLogLevel,
    env,
  });
  const defaultTelemetryStatus = defaultStatus(options, minimumLogLevel);
  let currentStatus = defaultTelemetryStatus;
  let handle: ActiveTelemetry | undefined;
  let initialization: Promise<ActiveTelemetry | undefined> | undefined;
  let retryAfter = 0;
  let discoveryFailureReported = false;
  const reportDiscoveryFailure = (message: string): void => {
    if (!discoveryFailureReported) reportWarning(message);
    discoveryFailureReported = true;
  };
  let shutdownPromise: Promise<void> | undefined;
  let shutdownRequested = false;
  const reportedFailures = new Set<string>();

  const disabledByEnvironment = (): boolean =>
    isTruthy(env.AGENT_TELEMETRY_DISABLED) || isTruthy(env.OTEL_SDK_DISABLED);

  const publish = (record: PoTelemetryRecord): void => {
    for (const observer of [...recordObservers, ...(options.onRecord ? [options.onRecord] : [])]) {
      try {
        observer(record);
      } catch (error) {
        reportWarning(`Po telemetry observer failed: ${warningDetail(error)}`);
      }
    }
  };

  const initialize = async (): Promise<ActiveTelemetry | undefined> => {
    if (disabledByEnvironment() || shutdownRequested) return undefined;
    if (options.backend) {
      handle = fromBackend(options.backend, options.serviceName);
      currentStatus = {
        serviceName: options.serviceName,
        packageName: options.packageName,
        backend: 'effect',
        enabled: true,
        minimumLogLevel,
        endpoint: options.backend.endpoint,
        endpointSource: options.backend.endpointSource,
        traces: Boolean(options.enableTraces ?? true),
        fileFallback: false,
      };
      try {
        options.onStatus?.({ ...currentStatus });
      } catch (error) {
        reportWarning(`Po telemetry status observer failed: ${warningDetail(error)}`);
      }
      return handle;
    }
    const defaults = telemetryFactory ? undefined : await runtimeLoader?.();
    const resolveEndpoints = endpointResolver ?? defaults?.resolveNodeTelemetryEndpoints;
    const createTelemetry = telemetryFactory ?? defaults?.createNodeTelemetry;
    if ((!resolveEndpoints && !telemetryFactory) || !createTelemetry)
      throw new Error('Node telemetry runtime is unavailable.');
    const standaloneRunEffect = Effect.runPromiseWith(
      EffectContext.make(References.MinimumLogLevel, toEffectLogLevel(minimumLogLevel)),
    );
    const discoveryTimedOut = Symbol('discoveryTimedOut');
    const resolvedEndpoints =
      resolveEndpoints === undefined
        ? undefined
        : await standaloneRunEffect(
            Effect.raceFirst(
              Effect.tryPromise({
                try: () =>
                  resolveEndpoints({
                    cwd: options.cwd,
                    env,
                    packageName: options.packageName,
                    serviceName: options.serviceName,
                    workspaceRoot: options.workspaceRoot,
                    discoverEndpoint: true,
                    healthCheck: true,
                  }),
                catch: (error) => ({ _tag: 'EndpointError' as const, error }),
              }),
              Effect.sleep(Duration.millis(ENDPOINT_DISCOVERY_TIMEOUT_MS)).pipe(Effect.as(discoveryTimedOut)),
            ),
          ).catch((failure: unknown) => {
            throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
              ? failure.error
              : failure;
          });
    if (resolvedEndpoints === discoveryTimedOut) {
      reportDiscoveryFailure(
        `Po telemetry endpoint discovery timed out after ${ENDPOINT_DISCOVERY_TIMEOUT_MS} ms; retrying`,
      );
      retryAfter = Date.now() + retryDelayMs;
      currentStatus = { ...defaultTelemetryStatus };
      return undefined;
    }
    const endpoints = resolvedEndpoints ?? { endpointSource: 'env' as const, endpoint: 'injected' };
    if (!endpoints.endpoint && !endpoints.tracesEndpoint && !endpoints.logsEndpoint && !allowFileFallback) {
      retryAfter = Date.now() + retryDelayMs;
      currentStatus = { ...defaultTelemetryStatus };
      return undefined;
    }
    const nextHandle = await createTelemetry({
      serviceName: options.serviceName,
      packageName: options.packageName,
      cwd: options.cwd,
      workspaceRoot: options.workspaceRoot,
      env: transportEnv,
      minimumLogLevel,
      discoverEndpoint: resolvedEndpoints === undefined,
      resolvedEndpoints,
      enableLogs: options.enableLogs ?? true,
      enableTraces: options.enableTraces ?? true,
      headers: createTelemetryHeaders(options.serviceName, env),
    });
    if (shutdownRequested) {
      await nextHandle.shutdown().catch((error: unknown) => {
        reportWarning(`Po telemetry late initialization shutdown failed: ${warningDetail(error)}`);
      });
      return undefined;
    }
    if (nextHandle.backend === 'file' && !allowFileFallback) {
      await nextHandle
        .shutdown()
        .catch((error: unknown) => reportWarning(`Po telemetry fallback shutdown failed: ${warningDetail(error)}`));
      retryAfter = Date.now() + retryDelayMs;
      currentStatus = { ...defaultTelemetryStatus };
      return undefined;
    }
    if (discoveryFailureReported) reportWarning('Po telemetry endpoint discovery recovered');
    discoveryFailureReported = false;
    handle = fromNodeHandle(nextHandle);
    currentStatus = {
      serviceName: options.serviceName,
      packageName: options.packageName,
      backend: nextHandle.backend,
      enabled: nextHandle.enabled,
      minimumLogLevel,
      endpoint: nextHandle.endpoint,
      endpointSource: nextHandle.endpointSource,
      traces: Boolean(options.enableTraces ?? true),
      fileFallback: nextHandle.backend === 'file',
    };
    try {
      options.onStatus?.({ ...currentStatus });
    } catch (error) {
      reportWarning(`Po telemetry status observer failed: ${warningDetail(error)}`);
    }
    return handle;
  };

  const getHandle = async (): Promise<ActiveTelemetry | undefined> => {
    if (disabledByEnvironment() || shutdownRequested) return undefined;
    if (handle) return handle;
    if (Date.now() < retryAfter) return undefined;
    initialization ??= initialize()
      .catch((error: unknown) => {
        retryAfter = Date.now() + retryDelayMs;
        reportDiscoveryFailure(`Po telemetry initialization failed: ${warningDetail(error)}`);
        return undefined;
      })
      .finally(() => {
        initialization = undefined;
      });
    return initialization;
  };

  const emit = async (
    level: PoTelemetryEventLevel,
    event: string,
    error: unknown,
    attributes: Record<string, unknown> | undefined,
    errorOptions?: PoTelemetryErrorOptions,
    parent?: PoTraceContext,
  ): Promise<void> => {
    if (!isPoLogLevelEnabled(level, minimumLogLevel)) return;
    const safeEvent = normalizeToken(event, 'po.telemetry.event').slice(0, MAX_EVENT_NAME_LENGTH);
    const safeAttributes = sanitizeTelemetryAttributes({
      'telemetry.package': options.packageName,
      ...attributes,
      ...(error === undefined ? {} : errorAttributes(error)),
    });
    if (error !== undefined) {
      const failureKey = `${safeEvent}:${level}:${JSON.stringify(safeAttributes)}`;
      if (reportedFailures.has(failureKey)) return;
      if (reportedFailures.size >= MAX_REPORTED_FAILURES) reportedFailures.clear();
      reportedFailures.add(failureKey);
    }
    const record: PoTelemetryRecord = { event: safeEvent, level, attributes: safeAttributes };
    publish(record);
    try {
      const nextHandle = await getHandle();
      nextHandle?.log(
        level,
        safeEvent,
        { ...session, ...safeAttributes },
        errorOptions?.includeException === true ? error : undefined,
        parent,
      );
    } catch (failure) {
      reportWarning(`Po telemetry record failed: ${warningDetail(failure)}`);
    }
  };

  const flush = async (): Promise<void> => {
    try {
      const pendingInitialization = initialization;
      if (pendingInitialization) await pendingInitialization;
      await handle?.flush();
    } catch (error) {
      reportWarning(`Po telemetry flush failed: ${warningDetail(error)}`);
    }
  };

  return {
    isLevelEnabled(level) {
      return isPoLogLevelEnabled(level, minimumLogLevel);
    },
    recordTrace(event, attributes) {
      if (!isPoLogLevelEnabled('trace', minimumLogLevel)) return RESOLVED_VOID;
      return emit('trace', event, undefined, attributes);
    },
    recordDebug(event, attributes) {
      if (!isPoLogLevelEnabled('debug', minimumLogLevel)) return RESOLVED_VOID;
      return emit('debug', event, undefined, attributes);
    },
    recordEvent(event, attributes, parent) {
      if (!isPoLogLevelEnabled('info', minimumLogLevel)) return RESOLVED_VOID;
      return emit('info', event, undefined, attributes, undefined, parent);
    },
    recordWarning(event, error, attributes) {
      if (!isPoLogLevelEnabled('warn', minimumLogLevel)) return RESOLVED_VOID;
      return emit('warn', event, error, attributes);
    },
    recordError(event, error, attributes, errorOptions) {
      if (!isPoLogLevelEnabled('error', minimumLogLevel)) return RESOLVED_VOID;
      return emit('error', event, error, attributes, errorOptions);
    },
    async runInSpan<T>(
      name: string,
      attributes: Record<string, unknown>,
      callback: (context?: PoTraceContext) => Promise<T> | T,
      parent?: PoTraceContext,
    ) {
      let callbackPromise: Promise<T> | undefined;
      let callbackFailure: { value: unknown } | undefined;
      const invokeCallback = (child?: PoTraceContext): Promise<T> => {
        callbackPromise ??= Promise.resolve().then(() => callback(child));
        return callbackPromise;
      };
      const nextHandle = await getHandle();
      if (!nextHandle) return invokeCallback();
      const startedAt = Date.now();
      try {
        const nextParentContext = parentContext(parent);
        const result = await nextHandle.runInSpan(
          normalizeToken(name, 'po.telemetry.span'),
          { ...session, ...sanitizeTelemetryAttributes(attributes) },
          parent && nextParentContext ? parent : undefined,
          async (span) => {
            try {
              const result = await invokeCallback(span?.context);
              span?.setAttribute('duration_ms', Date.now() - startedAt);
              span?.setAttribute('outcome', 'success');
              return result;
            } catch (error) {
              callbackFailure = { value: error };
              if (error instanceof OperationCancelledError) {
                span?.setAttribute('outcome', 'cancelled');
                span?.setAttribute('duration_ms', Date.now() - startedAt);
                // Do not throw through the exporter, which would create an error span.
                return undefined as T;
              }
              const safeError = errorAttributes(error);
              // The real cause stays in the local log; the exported span carries only its class and code.
              const detail = `Po telemetry span ${name} failed: ${warningDetail(error)}`;
              if (!reportedFailures.has(detail)) {
                if (reportedFailures.size >= MAX_REPORTED_FAILURES) reportedFailures.clear();
                reportedFailures.add(detail);
                reportWarning(detail);
              }
              for (const [key, value] of Object.entries(safeError)) span?.setAttribute(key, value);
              span?.setAttribute('duration_ms', Date.now() - startedAt);
              span?.setError();
              throw createSafeCallbackError(error);
            }
          },
        );
        if (callbackFailure) return Promise.reject(callbackFailure.value);
        return result;
      } catch (error) {
        if (callbackFailure) return Promise.reject(callbackFailure.value);
        const detail = `Po telemetry span ${name} failed: ${warningDetail(error)}`;
        if (!reportedFailures.has(detail)) {
          if (reportedFailures.size >= MAX_REPORTED_FAILURES) reportedFailures.clear();
          reportedFailures.add(detail);
          reportWarning(detail);
        }
        return invokeCallback();
      }
    },
    flush,
    async shutdown() {
      if (shutdownPromise) return shutdownPromise;
      shutdownRequested = true;
      shutdownPromise = (async () => {
        await flush();
        const currentHandle = handle;
        handle = undefined;
        if (!currentHandle) return;
        try {
          await currentHandle.shutdown();
        } catch (error) {
          reportWarning(`Po telemetry shutdown failed: ${warningDetail(error)}`);
        }
      })();
      return shutdownPromise;
    },
    status() {
      return { ...currentStatus };
    },
  };
}
