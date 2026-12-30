import type { PoAsyncContextService } from '@agimon-ai/po-contract';
import { isPoLogLevelEnabled, type PoEmitLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/logging';
import { type Attributes, type Context, context, type Span, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { logs, type Logger as OtelLogger, SeverityNumber } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';

import { discoverTelemetryEndpoint } from '../bin/telemetryHost.js';
import { createLogSinkLogger, resolveLogSinkMinimumLogLevel } from '../utils/logger.js';
export { discoverTelemetryEndpoint as getLogSinkOtelEndpoint };
const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'nx.json', '.git'];
const DEFAULT_LOG_DIR_SEGMENTS = ['logs', 'telemetry'] as const;
const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILE_COUNT = 5;

export type TelemetryLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
export type NodeTelemetryBackend = 'otel' | 'logsink' | 'file' | 'disabled';
export type NodeTelemetryEndpointSource = 'env' | 'logsink' | 'none';

export interface NodeTelemetryLogOptions {
  attributes?: Attributes;
  context?: Context;
  exception?: unknown;
}

export interface NodeTelemetrySpanOptions {
  attributes?: Attributes;
  context?: Context;
  kind?: SpanKind;
}

export interface NodeTelemetryLogger {
  trace(message: string, options?: NodeTelemetryLogOptions): void;
  debug(message: string, options?: NodeTelemetryLogOptions): void;
  info(message: string, options?: NodeTelemetryLogOptions): void;
  warn(message: string, options?: NodeTelemetryLogOptions): void;
  error(message: string, options?: NodeTelemetryLogOptions): void;
  fatal(message: string, options?: NodeTelemetryLogOptions): void;
  getTraceContext(): { traceId?: string; spanId?: string };
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface NodeTelemetryOptions {
  configPath?: string;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  serviceName: string;
  packageName?: string;
  serviceVersion?: string;
  workspaceRoot?: string;
  minimumLogLevel?: PoLogLevel;
  enableTraces?: boolean;
  enableLogs?: boolean;
  logDir?: string;
  logFileName?: string;
  maxFileSizeBytes?: number;
  maxFileCount?: number;
  /**
   * Attempt to discover a running log-sink endpoint even when the workspace does
   * not contain the log-sink package source. Discovery still health-checks, so
   * this stays a no-op when no healthy server is registered. Use this from
   * published consumers that depend on log-sink but run inside arbitrary repos.
   */
  discoverEndpoint?: boolean;
  /**
   * Endpoints resolved by the caller. When supplied, endpoint discovery is
   * skipped entirely so several telemetry providers can share one registry and
   * health-check result while retaining their own service identity.
   */
  resolvedEndpoints?: ResolvedNodeTelemetryEndpoints;
  /**
   * Extra headers attached to every OTLP export request (e.g. ingest-enrichment
   * headers used to scope telemetry by agent session / workflow).
   */
  headers?: Record<string, string>;
  /**
   * Host capabilities for async context, filesystem, path, and process metadata.
   * Required at runtime; no built-in Node fallback is created inside this module.
   */
  host?: NodeTelemetryHost;
  logger?: { warn(message: string): void; error(message: string, error?: unknown): void };
}

export interface NodeTelemetryHandle {
  backend: NodeTelemetryBackend;
  enabled: boolean;
  trace: typeof trace;
  log: typeof logs;
  logger: NodeTelemetryLogger;
  endpointSource: NodeTelemetryEndpointSource;
  endpoint?: string;
  tracesEndpoint?: string;
  logsEndpoint?: string;
  filePath?: string;
  getTraceContext(): { traceId?: string; spanId?: string };
  runInSpan<T>(
    name: string,
    options: NodeTelemetrySpanOptions,
    callback: (span: Span | undefined) => Promise<T> | T,
  ): Promise<T>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface ResolvedNodeTelemetryEndpoints {
  endpointSource: NodeTelemetryEndpointSource;
  endpoint?: string;
  tracesEndpoint?: string;
  logsEndpoint?: string;
}

export interface NodeTelemetryProcessIdentity {
  pid: number;
  parentPid: number;
  startedAt: string;
}

export interface NodeTelemetryFs {
  access(path: string): Promise<void>;
  appendFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  stat(path: string): Promise<{ size: number }>;
}

export interface NodeTelemetryPath {
  join(...paths: string[]): string;
  dirname(path: string): string;
  resolve(...paths: string[]): string;
}

export interface NodeTelemetryHost {
  readonly asyncContext: PoAsyncContextService;
  readonly fs: NodeTelemetryFs;
  readonly path: NodeTelemetryPath;
  readonly cwd?: () => string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly processIdentity?: NodeTelemetryProcessIdentity;
  readonly writeStderr?: (message: string) => void;
}

function requireTelemetryHost(host: NodeTelemetryHost | undefined): NodeTelemetryHost {
  if (!host) {
    throw new Error(
      'Node telemetry requires a NodeTelemetryHost; pass createNodeTelemetryHost() from @agimon-ai/po-logsink bin/telemetryHost (or provide asyncContext, fs, and path).',
    );
  }
  return host;
}

export function buildNodeTelemetryResourceAttributes(
  serviceName: string,
  serviceVersion?: string,
  processIdentity?: NodeTelemetryProcessIdentity,
): Attributes {
  return {
    'service.name': serviceName,
    ...(serviceVersion ? { 'service.version': serviceVersion } : {}),
    ...(processIdentity
      ? {
          'process.pid': processIdentity.pid,
          'process.parent_pid': processIdentity.parentPid,
          'process.start_time': processIdentity.startedAt,
        }
      : {}),
  };
}

interface SignalExporterConfig {
  url?: string;
  headers?: Record<string, string>;
  timeoutMillis?: number;
}

interface FileSinkOptions {
  filePath: string;
  maxFileSizeBytes: number;
  maxFileCount: number;
  fs: NodeTelemetryFs;
  path: NodeTelemetryPath;
  logger: { error(message: string, error?: unknown): void };
}

async function resolveWorkspaceRoot(fs: NodeTelemetryFs, paths: NodeTelemetryPath, startPath: string): Promise<string> {
  let currentDir = paths.resolve(startPath);

  while (true) {
    for (const marker of WORKSPACE_MARKERS) {
      try {
        await fs.access(paths.join(currentDir, marker));
        return currentDir;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }

    const parentDir = paths.dirname(currentDir);
    if (parentDir === currentDir) {
      return startPath;
    }

    currentDir = parentDir;
  }
}

function withSignalPath(baseUrl: string, signal: 'traces' | 'logs'): string {
  const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  if (normalizedBaseUrl.endsWith(`/v1/${signal}/`) || normalizedBaseUrl.endsWith(`/v1/${signal}`)) {
    return baseUrl;
  }

  return new URL(`v1/${signal}`, normalizedBaseUrl).toString();
}

function isTruthyEnvValue(value: string | undefined): boolean {
  return (
    value === '1' || value?.toLowerCase() === 'true' || value?.toLowerCase() === 'yes' || value?.toLowerCase() === 'on'
  );
}

function parseHeaders(rawHeaders: string | undefined): Record<string, string> | undefined {
  if (!rawHeaders) {
    return undefined;
  }

  const headers: Record<string, string> = {};
  for (const pair of rawHeaders.split(',')) {
    const [rawKey, ...rawValueParts] = pair.split('=');
    const key = rawKey?.trim();
    const value = rawValueParts.join('=').trim();
    if (!key || !value) {
      continue;
    }
    headers[key] = value;
  }

  return Object.keys(headers).length > 0 ? headers : undefined;
}

function parseTimeout(rawTimeout: string | undefined): number | undefined {
  if (!rawTimeout) {
    return undefined;
  }

  const timeout = Number(rawTimeout);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
}

function mergeHeaders(...headersList: Array<Record<string, string> | undefined>): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  for (const headers of headersList) {
    if (!headers) {
      continue;
    }

    Object.assign(merged, headers);
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function resolveExplicitSignalEndpoint(
  env: Readonly<Record<string, string | undefined>>,
  signal: 'traces' | 'logs',
): string | undefined {
  const signalEndpoint =
    signal === 'traces' ? env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT : env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
  if (signalEndpoint) {
    return signalEndpoint;
  }

  return env.OTEL_EXPORTER_OTLP_ENDPOINT ? withSignalPath(env.OTEL_EXPORTER_OTLP_ENDPOINT, signal) : undefined;
}

export function resolveSignalExporterConfig(
  env: Readonly<Record<string, string | undefined>>,
  signal: 'traces' | 'logs',
  optionHeaders?: Record<string, string>,
): SignalExporterConfig {
  const signalHeaders =
    signal === 'traces' ? env.OTEL_EXPORTER_OTLP_TRACES_HEADERS : env.OTEL_EXPORTER_OTLP_LOGS_HEADERS;
  const signalTimeout =
    signal === 'traces' ? env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT : env.OTEL_EXPORTER_OTLP_LOGS_TIMEOUT;

  const workflowHeaders = Object.fromEntries(
    [
      ['x-agent-session-id', env.AGENT_SESSION_ID],
      ['x-agent-parent-session-id', env.PARENT_AGENT_SESSION_ID],
      ['x-workflow-run-id', env.WORKFLOW_RUN_ID],
      ['x-workflow-run-key', env.WORKFLOW_RUN_KEY],
      ['x-workflow-id', env.WORKFLOW_ID],
      ['x-workflow-name', env.WORKFLOW_NAME],
      ['x-workflow-workspace', env.WORKFLOW_WORKSPACE],
      ['x-workflow-job-id', env.WORKFLOW_JOB_ID],
      ['x-workflow-job-name', env.WORKFLOW_JOB_NAME],
      ['x-workflow-step-name', env.WORKFLOW_STEP_NAME],
      ['x-workflow-phase', env.WORKFLOW_PHASE],
      ['x-workflow-runner', env.WORKFLOW_RUNNER],
    ].filter((entry): entry is [string, string] => Boolean(entry[1])),
  );

  return {
    headers: mergeHeaders(
      workflowHeaders,
      parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
      parseHeaders(signalHeaders),
      optionHeaders,
    ),
    timeoutMillis: parseTimeout(signalTimeout ?? env.OTEL_EXPORTER_OTLP_TIMEOUT),
  };
}

export async function resolveNodeTelemetryEndpoints(options: {
  configPath?: string;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  host?: Pick<NodeTelemetryHost, 'env'>;
  packageName?: string;
  serviceName?: string;
  workspaceRoot?: string;
  discoverEndpoint?: boolean;
  healthCheck?: boolean;
}): Promise<ResolvedNodeTelemetryEndpoints> {
  const env = options.env ?? options.host?.env ?? {};
  const explicitTracesEndpoint = resolveExplicitSignalEndpoint(env, 'traces');
  const explicitLogsEndpoint = resolveExplicitSignalEndpoint(env, 'logs');
  if (explicitTracesEndpoint || explicitLogsEndpoint) {
    return {
      endpointSource: 'env',
      endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
      tracesEndpoint: explicitTracesEndpoint,
      logsEndpoint: explicitLogsEndpoint,
    };
  }

  if (env.LOG_SINK_ENDPOINT) {
    const sinkEndpoint = env.LOG_SINK_ENDPOINT;
    return {
      endpointSource: 'logsink',
      endpoint: sinkEndpoint,
      tracesEndpoint: withSignalPath(sinkEndpoint, 'traces'),
      logsEndpoint: withSignalPath(sinkEndpoint, 'logs'),
    };
  }

  if (options.discoverEndpoint === false) {
    return { endpointSource: 'none' };
  }

  const sinkEndpoint = await discoverTelemetryEndpoint({
    configPath: options.configPath,
    cwd: options.cwd,
    env,
    packageName: options.packageName,
    serviceName: options.serviceName,
    workspaceRoot: options.workspaceRoot,
    healthCheck: options.healthCheck,
  });
  if (!sinkEndpoint) {
    return { endpointSource: 'none' };
  }

  return {
    endpointSource: 'logsink',
    endpoint: sinkEndpoint,
    tracesEndpoint: withSignalPath(sinkEndpoint, 'traces'),
    logsEndpoint: withSignalPath(sinkEndpoint, 'logs'),
  };
}

function toAttributeValue(value: unknown): string | number | boolean {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (value == null) {
    return '';
  }

  return JSON.stringify(value);
}

function sanitizeAttributes(attributes?: Attributes): Attributes | undefined {
  if (!attributes) {
    return undefined;
  }

  const sanitized: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null) {
      continue;
    }

    sanitized[key] = toAttributeValue(value);
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function getTraceContextFromContext(activeContext: Context): { traceId?: string; spanId?: string } {
  const activeSpan = trace.getSpan(activeContext);
  if (!activeSpan) {
    return {};
  }

  const spanContext = activeSpan.spanContext();
  return {
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
  };
}

function serializeLogRecord(
  level: TelemetryLevel,
  message: string,
  options: NodeTelemetryLogOptions = {},
  fallbackContext: Context = context.active(),
): string {
  const activeSpan = trace.getSpan(options.context ?? fallbackContext);
  const spanContext = activeSpan?.spanContext();

  return JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    message,
    traceId: spanContext?.traceId,
    spanId: spanContext?.spanId,
    attributes: options.attributes ? sanitizeAttributes(options.attributes) : undefined,
    exception:
      options.exception instanceof Error
        ? { name: options.exception.name, message: options.exception.message, stack: options.exception.stack }
        : options.exception,
  });
}

class RotatingFileSink {
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly options: FileSinkOptions) {}

  write(level: TelemetryLevel, message: string, options?: NodeTelemetryLogOptions): void {
    this.pending = this.pending
      .then(async () => {
        const entry = `${serializeLogRecord(level, message, options)}\n`;
        await this.ensureDirectory();
        await this.rotateIfNeeded(new TextEncoder().encode(entry).byteLength);
        await this.options.fs.appendFile(this.options.filePath, entry, 'utf8');
      })
      .catch((error) => {
        this.options.logger.error(`[po-logsink telemetry] Failed to write log file ${this.options.filePath}:`, error);
      });
  }

  async flush(): Promise<void> {
    await this.pending;
  }

  async shutdown(): Promise<void> {
    await this.flush();
  }

  private async ensureDirectory(): Promise<void> {
    await this.options.fs.mkdir(this.options.path.dirname(this.options.filePath), { recursive: true });
  }

  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    let currentSize = 0;
    try {
      currentSize = (await this.options.fs.stat(this.options.filePath)).size;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      return;
    }

    if (currentSize + incomingBytes <= this.options.maxFileSizeBytes) {
      return;
    }

    const rotate = async (source: string, target: string) => {
      try {
        await this.options.fs.rename(source, target);
      } catch (error) {
        // The archive sequence can have gaps, especially on the first rotation.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    };
    const { filePath, maxFileCount } = this.options;
    for (let index = maxFileCount - 1; index >= 1; index -= 1) {
      await rotate(`${filePath}.${index}`, `${filePath}.${index + 1}`);
    }
    await rotate(filePath, filePath + '.1');
  }
}

const OTEL_SEVERITY: Readonly<Record<PoEmitLogLevel, { number: SeverityNumber; text: string }>> = {
  trace: { number: SeverityNumber.TRACE, text: 'TRACE' },
  debug: { number: SeverityNumber.DEBUG, text: 'DEBUG' },
  info: { number: SeverityNumber.INFO, text: 'INFO' },
  warn: { number: SeverityNumber.WARN, text: 'WARN' },
  error: { number: SeverityNumber.ERROR, text: 'ERROR' },
  fatal: { number: SeverityNumber.FATAL, text: 'FATAL' },
};

function createOtelLogger(
  logger: OtelLogger,
  sink: { flush(): Promise<void>; shutdown(): Promise<void> },
  getActiveContext: () => Context,
  minimumLogLevel: PoLogLevel,
): NodeTelemetryLogger {
  const emit = (level: PoEmitLogLevel, message: string, options?: NodeTelemetryLogOptions): void => {
    if (!isPoLogLevelEnabled(level, minimumLogLevel)) return;
    const severity = OTEL_SEVERITY[level];
    logger.emit({
      severityNumber: severity.number,
      severityText: severity.text,
      body: message,
      attributes: sanitizeAttributes(options?.attributes),
      context: options?.context ?? getActiveContext(),
      exception: options?.exception,
    });
  };
  return {
    trace: (message, options) => emit('trace', message, options),
    debug: (message, options) => emit('debug', message, options),
    info: (message, options) => emit('info', message, options),
    warn: (message, options) => emit('warn', message, options),
    error: (message, options) => emit('error', message, options),
    fatal: (message, options) => emit('fatal', message, options),
    getTraceContext: () => getTraceContextFromContext(getActiveContext()),
    flush: () => sink.flush(),
    shutdown: () => sink.shutdown(),
  };
}

function createFileLogger(
  sink: RotatingFileSink,
  getActiveContext: () => Context,
  minimumLogLevel: PoLogLevel,
): NodeTelemetryLogger {
  const write = (level: PoEmitLogLevel, message: string, options?: NodeTelemetryLogOptions): void => {
    if (!isPoLogLevelEnabled(level, minimumLogLevel)) return;
    sink.write(level, message, { ...options, context: options?.context ?? getActiveContext() });
  };
  return {
    trace: (message, options) => write('trace', message, options),
    debug: (message, options) => write('debug', message, options),
    info: (message, options) => write('info', message, options),
    warn: (message, options) => write('warn', message, options),
    error: (message, options) => write('error', message, options),
    fatal: (message, options) => write('fatal', message, options),
    getTraceContext: () => getTraceContextFromContext(getActiveContext()),
    flush: () => sink.flush(),
    shutdown: () => sink.shutdown(),
  };
}

function createNoopLogger(getActiveContext: () => Context): NodeTelemetryLogger {
  const noop = (_message: string, _options?: NodeTelemetryLogOptions) => undefined;
  return {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    getTraceContext: () => getTraceContextFromContext(getActiveContext()),
    flush: async () => undefined,
    shutdown: async () => undefined,
  };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Force-flush both providers and surface every failure as a real Error.
 *
 * OpenTelemetry's BasicTracerProvider.forceFlush() rejects with an *array* of
 * errors rather than an Error, which callers reasonably assume is an Error and
 * then stringify into something useless. Flatten those into an AggregateError so
 * the underlying export failure survives.
 *
 * allSettled rather than Promise.all: with Promise.all a second rejection lands
 * after the first has already rejected the combined promise, surfacing as an
 * unhandled rejection.
 */
async function flushProviders(
  tracerProvider: { forceFlush(): Promise<void> } | undefined,
  loggerProvider: { forceFlush(): Promise<void> } | undefined,
): Promise<void> {
  const results = await Promise.allSettled([tracerProvider?.forceFlush(), loggerProvider?.forceFlush()]);
  const reasons = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .flatMap((result) => (Array.isArray(result.reason) ? result.reason : [result.reason]));

  if (reasons.length === 0) {
    return;
  }

  throw new AggregateError(reasons, `log-sink telemetry flush failed: ${reasons.map(getErrorMessage).join('; ')}`);
}

function recordSpanException(span: Span, error: unknown): void {
  const exception = error instanceof Error ? error : new Error(getErrorMessage(error));
  span.recordException(exception);
  span.setStatus({ code: SpanStatusCode.ERROR, message: exception.message });
}

export function createNodeTelemetry(options: NodeTelemetryOptions): Promise<NodeTelemetryHandle> {
  return createTelemetry(options, false);
}

/** Composition-root factory; local fallback stays identical to the legacy client. */
export function createStandaloneTelemetry(options: NodeTelemetryOptions): Promise<NodeTelemetryHandle> {
  return createTelemetry(options, true);
}

async function createTelemetry(options: NodeTelemetryOptions, standalone: boolean): Promise<NodeTelemetryHandle> {
  const host = requireTelemetryHost(options.host);
  const env = options.env ?? host.env ?? {};
  const minimumLogLevel = resolveLogSinkMinimumLogLevel({
    minimumLogLevel: options.minimumLogLevel,
    env,
  });
  const diagnostics = options.logger ?? createLogSinkLogger({ minimumLogLevel, env, writeStderr: host.writeStderr });
  let workspaceRoot = options.workspaceRoot;
  if (!workspaceRoot) {
    const startPath = options.cwd ?? host.cwd?.();
    if (!startPath) {
      throw new Error('Node telemetry requires options.workspaceRoot, options.cwd, or host.cwd().');
    }
    workspaceRoot = await resolveWorkspaceRoot(host.fs, host.path, startPath);
  }
  const serviceName = options.serviceName || env.OTEL_SERVICE_NAME || 'unknown-service';
  const serviceVersion = options.serviceVersion ?? env.npm_package_version;
  const enableTraces = options.enableTraces !== false;
  const enableLogs = options.enableLogs !== false;
  const contextStore = host.asyncContext.create<Context>();
  const getActiveContext = () => contextStore.current() ?? context.active();
  const getTraceContext = () => getTraceContextFromContext(getActiveContext());
  const runWithoutSpan = async <T>(
    _name: string,
    _spanOptions: NodeTelemetrySpanOptions,
    callback: (span: Span | undefined) => Promise<T> | T,
  ) => await callback(undefined);

  if (isTruthyEnvValue(env.OTEL_SDK_DISABLED)) {
    const logger = createNoopLogger(getActiveContext);
    return {
      backend: 'disabled',
      enabled: false,
      trace,
      log: logs,
      logger,
      endpointSource: 'none',
      getTraceContext,
      runInSpan: runWithoutSpan,
      flush: () => logger.flush(),
      shutdown: () => logger.shutdown(),
    };
  }

  const maxFileSizeBytes =
    options.maxFileSizeBytes ?? Number(env.LOG_SINK_FILE_MAX_BYTES ?? DEFAULT_MAX_FILE_SIZE_BYTES);
  const maxFileCount = options.maxFileCount ?? Number(env.LOG_SINK_FILE_MAX_FILES ?? DEFAULT_MAX_FILE_COUNT);
  const logDir = options.logDir ?? host.path.join(workspaceRoot, ...DEFAULT_LOG_DIR_SEGMENTS);
  const logFileName = options.logFileName ?? `${serviceName}.jsonl`;
  const filePath = host.path.join(logDir, logFileName);

  const endpoints: ResolvedNodeTelemetryEndpoints =
    options.resolvedEndpoints ??
    (await resolveNodeTelemetryEndpoints({
      configPath: options.configPath,
      cwd: options.cwd,
      env,
      packageName: options.packageName,
      serviceName,
      workspaceRoot,
      discoverEndpoint: options.discoverEndpoint ?? true,
    }).catch((error) => {
      diagnostics.warn(
        `[po-logsink telemetry] Failed to resolve log-sink endpoint, falling back to file logging: ${getErrorMessage(error)}`,
      );
      return { endpointSource: 'none' };
    }));
  const tracesEndpoint = enableTraces ? endpoints.tracesEndpoint : undefined;
  const logsEndpoint = enableLogs ? endpoints.logsEndpoint : undefined;

  if (standalone && (tracesEndpoint || logsEndpoint)) {
    try {
      const { createEffectSignals } = await import('./standalone.js');
      const traces = resolveSignalExporterConfig(env, 'traces', options.headers);
      const logConfig = resolveSignalExporterConfig(env, 'logs', options.headers);
      const signals = await createEffectSignals(
        { ...options, serviceName, serviceVersion, minimumLogLevel },
        { ...endpoints, tracesEndpoint, logsEndpoint },
        { traces, logs: logConfig },
        getActiveContext,
        (active, callback) => contextStore.run(active, callback),
        getTraceContext,
      );
      return {
        ...endpoints,
        ...signals,
        tracesEndpoint,
        logsEndpoint,
        backend: endpoints.endpointSource === 'env' ? 'otel' : 'logsink',
        enabled: true,
        trace,
        log: logs,
        getTraceContext,
      };
    } catch (error) {
      // Exporter messages can contain credentials from endpoint URLs and headers.
      const reason =
        error instanceof TypeError ? 'type error' : error instanceof RangeError ? 'range error' : 'startup failure';
      diagnostics.error(`[po telemetry] Standalone exporter could not start (${reason}); using local fallback.`);
    }
  }

  if (!standalone && (tracesEndpoint || logsEndpoint)) {
    const resource = resourceFromAttributes(
      buildNodeTelemetryResourceAttributes(serviceName, serviceVersion, host.processIdentity),
    );
    const tracerConfig = resolveSignalExporterConfig(env, 'traces', options.headers);
    const loggerConfig = resolveSignalExporterConfig(env, 'logs', options.headers);
    const tracerProvider = tracesEndpoint
      ? new NodeTracerProvider({
          resource,
          spanProcessors: [
            new BatchSpanProcessor(
              new OTLPTraceExporter({
                url: tracesEndpoint,
                headers: tracerConfig.headers,
                timeoutMillis: tracerConfig.timeoutMillis,
              }),
            ),
          ],
        })
      : undefined;
    const tracer = tracerProvider?.getTracer(serviceName, serviceVersion);

    const loggerProvider = logsEndpoint
      ? new LoggerProvider({
          resource,
          processors: [
            new BatchLogRecordProcessor({
              exporter: new OTLPLogExporter({
                url: logsEndpoint,
                headers: loggerConfig.headers,
                timeoutMillis: loggerConfig.timeoutMillis,
              }),
            }),
          ],
        })
      : undefined;

    const sinkLogger = loggerProvider?.getLogger(serviceName, serviceVersion);
    const logger = sinkLogger
      ? createOtelLogger(
          sinkLogger,
          {
            flush: async () => {
              await flushProviders(tracerProvider, loggerProvider);
            },
            shutdown: async () => {
              await Promise.allSettled([tracerProvider?.shutdown(), loggerProvider?.shutdown()]);
            },
          },
          getActiveContext,
          minimumLogLevel,
        )
      : createNoopLogger(getActiveContext);

    const runInSpan = async <T>(
      name: string,
      spanOptions: NodeTelemetrySpanOptions,
      callback: (span: Span | undefined) => Promise<T> | T,
    ): Promise<T> => {
      if (!tracer) {
        return await callback(undefined);
      }

      const parentContext = spanOptions.context ?? getActiveContext();
      const span = tracer.startSpan(
        name,
        {
          attributes: sanitizeAttributes(spanOptions.attributes),
          kind: spanOptions.kind ?? SpanKind.INTERNAL,
        },
        parentContext,
      );
      const activeContext = trace.setSpan(parentContext, span);

      return await contextStore.run(activeContext, async () => {
        try {
          return await callback(span);
        } catch (error) {
          recordSpanException(span, error);
          throw error;
        } finally {
          span.end();
        }
      });
    };

    return {
      backend: endpoints.endpointSource === 'env' ? 'otel' : 'logsink',
      enabled: true,
      trace,
      log: logs,
      logger,
      endpointSource: endpoints.endpointSource,
      endpoint: endpoints.endpoint,
      tracesEndpoint,
      logsEndpoint,
      getTraceContext,
      runInSpan,
      flush: async () => {
        await flushProviders(tracerProvider, loggerProvider);
      },
      shutdown: async () => {
        await Promise.allSettled([tracerProvider?.shutdown(), loggerProvider?.shutdown()]);
      },
    };
  }

  const fileSink = new RotatingFileSink({
    filePath,
    maxFileSizeBytes,
    maxFileCount,
    fs: host.fs,
    path: host.path,
    logger: diagnostics,
  });
  const logger = enableLogs
    ? createFileLogger(fileSink, getActiveContext, minimumLogLevel)
    : createNoopLogger(getActiveContext);

  return {
    backend: 'file',
    enabled: enableLogs,
    trace,
    log: logs,
    logger,
    endpointSource: 'none',
    filePath,
    getTraceContext,
    runInSpan: runWithoutSpan,
    flush: () => fileSink.flush(),
    shutdown: () => fileSink.shutdown(),
  };
}

export { logs as log, SpanKind, SpanStatusCode, trace };
