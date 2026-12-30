import { createNodeTelemetryHost } from '@agimon-ai/po-logsink';
import {
  createStandaloneTelemetry,
  type NodeTelemetryHandle,
  type NodeTelemetryLogOptions,
  type NodeTelemetrySpanOptions,
} from '@agimon-ai/po-logsink/telemetry/node';

type AttributeValue = NonNullable<NonNullable<NodeTelemetryLogOptions['attributes']>[string]>;

export interface LoggerLike {
  trace(message: string, data?: unknown): void;
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  getTraceContext?(): { traceId?: string; spanId?: string };
  runInSpan?<T>(
    name: string,
    options: NodeTelemetrySpanOptions,
    callback: (span: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export type ProxyLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'none';
type EmitLogLevel = Exclude<ProxyLogLevel, 'none'>;

const LOG_LEVEL_RANK: Readonly<Record<ProxyLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

export function parseProxyLogLevel(value: unknown): ProxyLogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized in LOG_LEVEL_RANK) return normalized as ProxyLogLevel;
  if (normalized === 'warning') return 'warn';
  if (normalized === 'silent' || normalized === 'off') return 'none';
  if (normalized === 'all') return 'trace';
  return undefined;
}

function isLogLevelEnabled(candidate: EmitLogLevel, minimum: ProxyLogLevel): boolean {
  return minimum !== 'none' && LOG_LEVEL_RANK[candidate] >= LOG_LEVEL_RANK[minimum];
}

function resolveMinimumLogLevel(explicit?: ProxyLogLevel, env?: Record<string, string | undefined>): ProxyLogLevel {
  if (explicit) return explicit;
  const fromEnv = parseProxyLogLevel(env?.PO_LOG_LEVEL);
  return fromEnv ?? 'info';
}

export interface StdioSafeLoggerOptions {
  minimumLogLevel?: ProxyLogLevel;
  env?: Record<string, string | undefined>;
  write?: (message: string, data?: unknown) => void;
}

/** Non-owning diagnostic sink for a stdio relay without an application container. */
export function createStdioSafeLogger(options?: StdioSafeLoggerOptions): LoggerLike {
  const minimumLevel = resolveMinimumLogLevel(options?.minimumLogLevel, options?.env);
  const sink =
    options?.write ??
    ((message: string, data?: unknown): void => {
      if (data === undefined) console.error(message);
      else console.error(message, data);
    });
  const write = (level: EmitLogLevel, message: string, data?: unknown): void => {
    if (!isLogLevelEnabled(level, minimumLevel)) return;
    sink(message, data);
  };
  return {
    trace: (message, data) => write('trace', message, data),
    debug: (message, data) => write('debug', message, data),
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
  };
}

export interface ProxyLoggerHandle extends LoggerLike {
  backend: NodeTelemetryHandle['backend'];
  enabled: boolean;
  endpoint?: string;
  tracesEndpoint?: string;
  logsEndpoint?: string;
  endpointSource: NodeTelemetryHandle['endpointSource'];
  filePath?: string;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface ProxyLoggerOptions {
  env?: Record<string, string | undefined>;
  workspaceRoot?: string;
  packageName?: string;
  serviceName?: string;
  serviceVersion?: string;
  logDir?: string;
  logFileName?: string;
  maxFileSizeBytes?: number;
  maxFileCount?: number;
  minimumLogLevel?: ProxyLogLevel;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toAttributeValue(value: unknown): AttributeValue {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'number')) return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'boolean')) return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '[JSON serialization failed]';
  }
}

function toAttributes(data: Record<string, unknown>): NonNullable<NodeTelemetryLogOptions['attributes']> {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, toAttributeValue(value)]));
}
function toLogOptions(data?: unknown): NodeTelemetryLogOptions | undefined {
  if (data === undefined) {
    return undefined;
  }

  if (data instanceof Error) {
    return { exception: data };
  }

  if (isRecord(data) && ('attributes' in data || 'exception' in data || 'context' in data)) {
    return data as NodeTelemetryLogOptions;
  }

  if (isRecord(data)) {
    return { attributes: toAttributes(data) };
  }

  return { attributes: { value: toAttributeValue(data) } };
}

function createLoggerFacade(handle: NodeTelemetryHandle, minimumLevel: ProxyLogLevel): ProxyLoggerHandle {
  const logger = handle.logger;

  return {
    backend: handle.backend,
    enabled: handle.enabled,
    endpoint: handle.endpoint,
    tracesEndpoint: handle.tracesEndpoint,
    logsEndpoint: handle.logsEndpoint,
    endpointSource: handle.endpointSource,
    filePath: handle.filePath,
    trace(message, data) {
      if (!isLogLevelEnabled('trace', minimumLevel)) return;
      logger.trace(message, toLogOptions(data));
    },
    debug(message, data) {
      if (!isLogLevelEnabled('debug', minimumLevel)) return;
      logger.debug(message, toLogOptions(data));
    },
    info(message, data) {
      if (!isLogLevelEnabled('info', minimumLevel)) return;
      logger.info(message, toLogOptions(data));
    },
    warn(message, data) {
      if (!isLogLevelEnabled('warn', minimumLevel)) return;
      logger.warn(message, toLogOptions(data));
    },
    error(message, data) {
      if (!isLogLevelEnabled('error', minimumLevel)) return;
      logger.error(message, toLogOptions(data));
    },
    getTraceContext() {
      return handle.getTraceContext();
    },
    runInSpan: (name, options, callback) => handle.runInSpan(name, options, callback),
    flush: () => handle.flush(),
    shutdown: () => handle.shutdown(),
  };
}

export async function createProxyLogger(options: ProxyLoggerOptions = {}): Promise<ProxyLoggerHandle> {
  const minimumLevel = resolveMinimumLogLevel(options.minimumLogLevel, options.env);
  const handle = await createStandaloneTelemetry({
    env: options.env,
    workspaceRoot: options.workspaceRoot,
    packageName: options.packageName ?? '@agimon-ai/po-mcp-proxy',
    serviceName: options.serviceName ?? '@agimon-ai/mcp-proxy',
    serviceVersion: options.serviceVersion,
    logDir: options.logDir,
    logFileName: options.logFileName,
    maxFileSizeBytes: options.maxFileSizeBytes,
    maxFileCount: options.maxFileCount,
    host: createNodeTelemetryHost({ env: options.env }),
  });

  return createLoggerFacade(handle, minimumLevel);
}
