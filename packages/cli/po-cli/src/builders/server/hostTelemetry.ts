import { globalPoConfigPath } from '@agimon-ai/po-config/config';
import { HostTelemetry, type PoHostTelemetryService } from '@agimon-ai/po-contract';
import {
  isPoLogLevelEnabled,
  leveledLogger,
  resolvePoLogLevel,
  type PoEmitLogLevel,
  type PoLogLevel,
} from '@agimon-ai/po-contract/observability';
import { createServerTelemetry, type ServerTelemetry } from '@agimon-ai/po-core/serverTelemetry';
import { createNodeTelemetryHost } from '@agimon-ai/po-logsink';
import {
  createTelemetryHeaders,
  errorAttributes,
  safeCallbackFailureMessage,
  sanitizeTelemetryAttributes,
} from '@agimon-ai/po-logsink/telemetry/core';
import { createNodeTelemetry, resolveNodeTelemetryEndpoints } from '@agimon-ai/po-logsink/telemetry/node';
import { Context, Data, Effect, Exit, Layer, Logger, References, Scope } from 'effect';
import { parse as parseYaml } from 'yaml';

import { type NodeObservabilityOptions, cliHost, path } from '../../bin/hostBootstrap';

const { sanitizedLogger } = cliHost.drivers;

class LocalTelemetrySinkFailure extends Data.TaggedError('LocalTelemetrySinkFailure')<{ readonly cause: unknown }> {}

const NAMED_PO_ENVIRONMENTS = new Set(['dev', 'test', 'staging', 'local']);

export function isNamedPoEnvironment(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.PO_ENVIRONMENT !== undefined && NAMED_PO_ENVIRONMENTS.has(env.PO_ENVIRONMENT);
}

/** Reads host-only `server.logLevel` from config.yaml before hostRuntime boots, tolerating missing or invalid files. */
export async function readHostServerLogLevel(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const file = globalPoConfigPath(homeDirectory, environment, path);
  try {
    const text = await cliHost.hostControlFiles.readFile(file, 'utf8');
    const document: unknown = parseYaml(text);
    if (typeof document !== 'object' || document === null) return undefined;
    const server = (document as Record<string, unknown>).server;
    if (typeof server !== 'object' || server === null) return undefined;
    const logLevel = (server as Record<string, unknown>).logLevel;
    return typeof logLevel === 'string' ? logLevel : undefined;
  } catch {
    return undefined;
  }
}
const SERVICE_NAME = 'po-server';
const ENABLED = /^(?:1|true|yes|on)$/iu;
// Leave time for the rest of the host's two-second shutdown step.
const TELEMETRY_DRAIN_TIMEOUT = '1 second';
const SANITIZE = {
  attributes: sanitizeTelemetryAttributes,
  error: errorAttributes,
  callbackFailureMessage: safeCallbackFailureMessage,
};

/**
 * Without the Effect backend, plugins still log through a borrowed host logger. This lends them the server's own
 * exporter, so their records are not dropped. Spans stay local and the server keeps flush and shutdown.
 */
export function legacyHostTelemetry(
  telemetry: ServerTelemetry,
  notice: (message: string) => void,
  options?: { readonly minimumLogLevel?: PoLogLevel; readonly consoleLogs?: boolean },
): PoHostTelemetryService {
  const minimumLogLevel: PoLogLevel = options?.minimumLogLevel ?? 'info';
  const isLevelEnabled = (level: PoEmitLogLevel): boolean => isPoLogLevelEnabled(level, minimumLogLevel);
  return {
    ...(options?.consoleLogs === undefined ? {} : { consoleLogs: options.consoleLogs }),
    minimumLogLevel,
    isLevelEnabled,
    tracer: cliHost.tracer,
    logger: leveledLogger(
      minimumLogLevel,
      sanitizedLogger(
        SANITIZE,
        Logger.make(({ message, logLevel, fiber }) => {
          const level: PoEmitLogLevel =
            logLevel === 'Fatal'
              ? 'fatal'
              : logLevel === 'Error'
                ? 'error'
                : logLevel === 'Warn'
                  ? 'warn'
                  : logLevel === 'Debug'
                    ? 'debug'
                    : logLevel === 'Trace'
                      ? 'trace'
                      : 'info';
          if (!isPoLogLevelEnabled(level, minimumLogLevel)) return;
          const event = String(message);
          const attributes = { ...fiber.getRef(References.CurrentLogAnnotations) };
          const written =
            level === 'fatal' || level === 'error'
              ? telemetry.recordError(event, undefined, attributes)
              : level === 'warn'
                ? telemetry.recordWarning(event, undefined, attributes)
                : level === 'debug' || level === 'trace'
                  ? telemetry.recordDebug(event, attributes)
                  : telemetry.recordEvent(event, attributes);
          void written.catch((error: unknown) => notice(`plugin telemetry failed: ${String(error)}`));
        }),
      ),
    ),
    endpointSource: 'none',
    flush: () => telemetry.flush(),
  };
}

/**
 * The boot-time selector: `PO_TELEMETRY_BACKEND=effect` gives this host one Effect pipeline every producer borrows.
 * Disabled or unconfigured Effect mode never falls through to legacy network exporters.
 */
interface HostTelemetryOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  notice: (message: string) => void;
  serviceName?: string;
  minimumLogLevel?: PoLogLevel;
  consoleLogs?: boolean;
}

export async function resolveHostTelemetry(
  options: HostTelemetryOptions,
): Promise<NodeObservabilityOptions | undefined> {
  return options.env.PO_TELEMETRY_BACKEND === 'effect' ? resolvePipeline(options) : undefined;
}

async function resolvePipeline(options: HostTelemetryOptions): Promise<NodeObservabilityOptions> {
  const { env } = options;
  const serviceName = options.serviceName ?? SERVICE_NAME;
  const minimumLogLevel = options.minimumLogLevel ?? resolvePoLogLevel({ env }).level;
  const settings = {
    serviceName,
    // Pipeline-wide identity only: sessions ride on each record, never on the exporter.
    headers: createTelemetryHeaders(serviceName, {}),
    notice: options.notice,
    flushTimeout: TELEMETRY_DRAIN_TIMEOUT,
    sanitize: SANITIZE,
    minimumLogLevel,
    ...(options.consoleLogs === undefined ? {} : { consoleLogs: options.consoleLogs }),
  } satisfies Omit<NodeObservabilityOptions, 'endpointSource'>;
  if (ENABLED.test(env.AGENT_TELEMETRY_DISABLED ?? '') || ENABLED.test(env.OTEL_SDK_DISABLED ?? '')) {
    return { ...settings, endpointSource: 'none' };
  }
  const endpoints = await resolveNodeTelemetryEndpoints({
    cwd: options.cwd,
    env,
    serviceName,
    // The post-listen launcher alone owns health-checked discovery.
    discoverEndpoint: false,
    healthCheck: true,
  });
  const localLogs =
    endpoints.endpointSource === 'none' && ENABLED.test(env.LOG_SINK_PI_FILE_FALLBACK ?? '')
      ? Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              createNodeTelemetry({
                serviceName,
                workspaceRoot: options.cwd,
                env,
                minimumLogLevel,
                enableTraces: false,
                resolvedEndpoints: { endpointSource: 'none' },
                host: createNodeTelemetryHost({ cwd: () => options.cwd, env }),
              }),
            catch: (cause) => new LocalTelemetrySinkFailure({ cause }),
          }).pipe(
            Effect.catch(() =>
              Effect.sync(() => {
                options.notice('Host telemetry could not open the local JSONL sink.');
                return undefined;
              }),
            ),
          ),
          (sink) =>
            sink
              ? Effect.promise(() => sink.shutdown()).pipe(Effect.timeoutOption(TELEMETRY_DRAIN_TIMEOUT))
              : Effect.void,
        ).pipe(
          Effect.map((sink) => ({
            logger: leveledLogger(
              minimumLogLevel,
              sanitizedLogger(
                settings.sanitize,
                Logger.make(({ message, logLevel, fiber }) => {
                  const level = logLevel.toLowerCase();
                  const attributes = fiber.getRef(References.CurrentLogAnnotations) as ReturnType<
                    typeof sanitizeTelemetryAttributes
                  >;
                  if (
                    level === 'fatal' ||
                    level === 'error' ||
                    level === 'warn' ||
                    level === 'debug' ||
                    level === 'trace'
                  ) {
                    sink?.logger[level](String(message), { attributes });
                  } else {
                    sink?.logger.info(String(message), { attributes });
                  }
                }),
              ),
            ),
            flush: () =>
              sink
                ? cliHost.run(
                    Effect.promise(() => sink.flush()).pipe(
                      Effect.timeoutOption(TELEMETRY_DRAIN_TIMEOUT),
                      Effect.asVoid,
                    ),
                  )
                : Promise.resolve(),
          })),
        )
      : undefined;
  return {
    ...(localLogs === undefined ? {} : { localLogs }),
    ...settings,
    endpointSource: endpoints.endpointSource,
    ...(endpoints.endpoint === undefined ? {} : { endpoint: endpoints.endpoint }),
    ...(endpoints.tracesEndpoint === undefined ? {} : { tracesUrl: endpoints.tracesEndpoint }),
    ...(endpoints.logsEndpoint === undefined ? {} : { logsUrl: endpoints.logsEndpoint }),
  };
}

/** Borrowers can capture loggers and tracers before listen. Never make a startup span wait for its own collector. */
export function createDeferredHostTelemetry(options: HostTelemetryOptions) {
  const minimumLogLevel = options.minimumLogLevel ?? resolvePoLogLevel({ env: options.env }).level;
  let active: PoHostTelemetryService | undefined;
  let dispose: (() => Promise<void>) | undefined;
  const host: PoHostTelemetryService = {
    minimumLogLevel,
    consoleLogs: options.consoleLogs,
    isLevelEnabled: (level) => isPoLogLevelEnabled(level, minimumLogLevel),
    logger: Logger.make((record) => active?.logger.log(record)),
    tracer: { span: (settings) => (active?.tracer ?? cliHost.tracer).span(settings) },
    get endpointSource() {
      return active?.endpointSource ?? 'none';
    },
    get endpoint() {
      return active?.endpoint;
    },
    flush: () => active?.flush() ?? Promise.resolve(),
  };
  const settings = { cwd: options.cwd, minimumLogLevel, warn: options.notice, serviceName: options.serviceName };
  let target = createServerTelemetry({ ...settings, env: options.env, host });
  // Legacy spans use the native server exporter directly, not the plugin logger adapter.
  const server: ServerTelemetry = {
    isLevelEnabled: (level) => target.isLevelEnabled(level),
    recordTrace: (...args) => target.recordTrace(...args),
    recordDebug: (...args) => target.recordDebug(...args),
    recordEvent: (...args) => target.recordEvent(...args),
    recordWarning: (...args) => target.recordWarning(...args),
    recordError: (...args) => target.recordError(...args),
    runInSpan: (name, attributes, callback, parent) => target.runInSpan(name, attributes, callback, parent),
    flush: () => target.flush(),
    shutdown: () => target.shutdown(),
  };
  async function bind(endpoint?: string): Promise<void> {
    const env = { ...options.env, LOG_SINK_ENDPOINT: options.env.LOG_SINK_ENDPOINT || endpoint };
    // Resolve only explicit destinations or the launcher's verified endpoint. Even legacy file-only fallback
    // must not construct an auto-discovering exporter when the registry is absent.
    const pipeline = await resolvePipeline({ ...options, env });
    if (options.env.PO_TELEMETRY_BACKEND !== 'effect' && pipeline.endpointSource !== 'none') {
      target = createServerTelemetry({ ...settings, env });
      active = {
        ...legacyHostTelemetry(target, options.notice, { minimumLogLevel, consoleLogs: options.consoleLogs }),
        endpointSource: pipeline.endpointSource,
        endpoint: pipeline.endpoint,
      };
      dispose = () => target.shutdown();
    } else if (pipeline.localLogs || pipeline.endpointSource !== 'none') {
      const scope = await cliHost.run(Scope.make());
      dispose = () => cliHost.run(Scope.close(scope, Exit.void));
      const services = await cliHost.run(Layer.buildWithScope(cliHost.drivers.NodeObservabilityLive(pipeline), scope));
      active = Context.get(services, HostTelemetry);
    }
  }
  let binding: Promise<void> | undefined;
  return {
    host,
    server,
    bind(endpoint?: string) {
      binding ??= bind(endpoint).catch(() => options.notice('Host telemetry could not bind the collector.'));
      return binding;
    },
    async [Symbol.asyncDispose]() {
      await binding;
      if (!dispose) return;
      const shutdown = dispose;
      await cliHost.run(
        Effect.promise(() => shutdown().catch(() => options.notice('Host telemetry shutdown failed.'))).pipe(
          Effect.timeoutOption('2 seconds'),
        ),
      );
    },
  };
}
