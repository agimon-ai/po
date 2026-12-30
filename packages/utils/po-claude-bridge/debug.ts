import {
  createStandaloneTelemetry,
  type NodeTelemetryHandle,
  type NodeTelemetryHost,
} from '@agimon-ai/po-logsink/telemetry/node';

import type { LoggerHost } from './host.js';

const SERVICE_NAME = 'po-claude-bridge';
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'object' && value !== null) {
    const seen = new WeakSet<object>();
    try {
      return JSON.stringify(value, (_key, v: unknown) => {
        if (typeof v === 'bigint') return `${v}n`;
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[Circular]';
          seen.add(v);
        }
        return v;
      });
    } catch {
      return '[JSON serialization failed]';
    }
  }
  return String(value);
}

function format(...args: unknown[]): string {
  return args.map(formatValue).join(' ');
}

export type BridgeLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'none';
type BridgeEmitLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVEL_RANK: Readonly<Record<BridgeLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

export function parseBridgeLogLevel(value: unknown): BridgeLogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized in LOG_LEVEL_RANK) return normalized as BridgeLogLevel;
  if (normalized === 'warning') return 'warn';
  if (normalized === 'silent' || normalized === 'off') return 'none';
  if (normalized === 'all') return 'trace';
  return undefined;
}

function isLogLevelEnabled(candidate: BridgeEmitLevel, minimum: BridgeLogLevel): boolean {
  return minimum !== 'none' && LOG_LEVEL_RANK[candidate] >= LOG_LEVEL_RANK[minimum];
}

function resolveMinimumLogLevel(env: Record<string, string | undefined>, explicit?: BridgeLogLevel): BridgeLogLevel {
  if (explicit) return explicit;
  const fromEnv = parseBridgeLogLevel(env.PO_LOG_LEVEL);
  if (fromEnv) return fromEnv;
  if (env.CLAUDE_BRIDGE_DEBUG === '1') return 'debug';
  return 'info';
}

export interface BridgeLoggerOptions {
  cwd?: () => string;
  emitWarning?: (message: string) => void;
  onBeforeExit?: (listener: () => void) => void;
  createTelemetryHost?: (options: { cwd?: () => string; env: Record<string, string | undefined> }) => NodeTelemetryHost;
  minimumLogLevel?: BridgeLogLevel;
}

export function createBridgeLogger(
  environment: Record<string, string | undefined>,
  telemetryFactory: typeof createStandaloneTelemetry = createStandaloneTelemetry,
  options?: BridgeLoggerOptions,
) {
  function reportTelemetryFailure(error: unknown): void {
    options?.emitWarning?.(`Claude bridge telemetry failed: ${error instanceof Error ? error.message : format(error)}`);
  }
  const env: Record<string, string | undefined> = {
    ...environment,
    LOG_SINK_INSTANCE: environment.LOG_SINK_INSTANCE ?? 'global',
  };
  const minimumLogLevel = resolveMinimumLogLevel(env, options?.minimumLogLevel);
  const debugEnabled = isLogLevelEnabled('debug', minimumLogLevel);
  const includeSensitiveDetails = env.AGENT_OTEL_REDACT === '0';
  const disabled = [env.AGENT_TELEMETRY_DISABLED, env.OTEL_SDK_DISABLED].some((value) =>
    TRUE_VALUES.has(value?.toLowerCase() ?? ''),
  );
  let telemetryPromise: Promise<NodeTelemetryHandle | undefined> | undefined;
  let closed = false;
  let beforeExitRegistered = false;

  function getTelemetry(): Promise<NodeTelemetryHandle | undefined> {
    if (closed || disabled) return Promise.resolve(undefined);
    const cwd = options?.cwd?.();
    if (!cwd) return Promise.resolve(undefined);
    const host = options?.createTelemetryHost?.({ cwd: options.cwd, env });
    if (!host && telemetryFactory === createStandaloneTelemetry) return Promise.resolve(undefined);
    if (!beforeExitRegistered && options?.onBeforeExit) {
      beforeExitRegistered = true;
      options.onBeforeExit(() => {
        void shutdown();
      });
    }
    telemetryPromise ??= telemetryFactory({
      serviceName: SERVICE_NAME,
      packageName: '@agimon-ai/po-claude-bridge',
      cwd,
      env,
      enableTraces: false,
      discoverEndpoint: true,
      ...(host ? { host } : {}),
    })
      .then(async (telemetry) => {
        if (telemetry.backend !== 'file') return telemetry;
        // Standalone Pi needs no collector and must not create fallback files.
        await telemetry.shutdown();
        telemetryPromise = undefined;
        return undefined;
      })
      .catch((error: unknown) => {
        telemetryPromise = undefined;
        reportTelemetryFailure(error);
        return undefined;
      });
    return telemetryPromise;
  }

  function emit(level: BridgeEmitLevel, message: string, attributes: Record<string, string | number | boolean>) {
    if (!isLogLevelEnabled(level, minimumLogLevel)) return;
    void getTelemetry()
      .then((telemetry) => telemetry?.logger[level](message, { attributes }))
      .catch(reportTelemetryFailure);
  }

  function debug(...args: unknown[]): void {
    if (!debugEnabled) return;
    emit('debug', includeSensitiveDetails ? format(...args) : 'claude_bridge.debug', {
      'bridge.argument_count': args.length,
    });
  }

  function info(...args: unknown[]): void {
    if (!isLogLevelEnabled('info', minimumLogLevel)) return;
    emit('info', format(...args), { 'bridge.argument_count': args.length });
  }

  function warn(...args: unknown[]): void {
    if (!isLogLevelEnabled('warn', minimumLogLevel)) return;
    emit('warn', format(...args), { 'bridge.argument_count': args.length });
  }

  function error(...args: unknown[]): void {
    if (!isLogLevelEnabled('error', minimumLogLevel)) return;
    emit('error', format(...args), { 'bridge.argument_count': args.length });
  }

  async function flush(): Promise<void> {
    try {
      const telemetry = await telemetryPromise;
      await telemetry?.flush();
    } catch (error) {
      reportTelemetryFailure(error);
    }
  }

  return {
    minimumLogLevel,
    debug,
    info,
    warn,
    error,
    diagDump(this: void, label: string, data: Record<string, unknown>): void {
      if (!debugEnabled) return;
      const attributes = Object.fromEntries(
        Object.entries(data).filter(
          ([key, value]) =>
            typeof value === 'boolean' ||
            (typeof value === 'number' && Number.isFinite(value)) ||
            // Only fixed diagnostic enums, opaque query ids and digests survive redaction.
            (typeof value === 'string' &&
              ((label === 'query_release' &&
                key === 'source' &&
                ['stale', 'context', 'policy', 'orphan', 'signal'].includes(value)) ||
                (label === 'cache_query' &&
                  ((key === 'syncPath' &&
                    ['clean-start', 'empty-rebuild', 'reuse', 'append', 'rebuild'].includes(value)) ||
                    (['hostPromptHash', 'toolsHash'].includes(key) && /^[a-f0-9]{64}$/.test(value)) ||
                    (['syncReason', 'liveDiffBlockType', 'liveDiffField'].includes(key) &&
                      /^[A-Za-z_-]{1,40}$/.test(value)) ||
                    (key === 'systemChangedSection' &&
                      /^(?:#{1,6} [\w .:/()-]{0,60}|<[A-Za-z][\w-]{0,40}>)?$/.test(value)))) ||
                (label.startsWith('cache_') &&
                  ((key === 'po.session.id' && /^[\w.:-]{1,128}$/.test(value)) ||
                    (key === 'queryId' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)))))),
        ),
      ) as Record<string, string | number | boolean>;
      if (includeSensitiveDetails) attributes['bridge.details'] = format(data);
      emit('debug', `claude_bridge.${label}`, attributes);
    },
    makeCliDebugOptions(this: void, tag: string): { debug?: boolean; stderr?: (data: string) => void } {
      if (!debugEnabled) return {};
      return {
        debug: includeSensitiveDetails,
        stderr(data) {
          for (const line of data.split(/\r?\n/)) {
            if (line) debug(`[cli-stderr ${tag}]`, line);
          }
        },
      };
    },
    flush,
    shutdown,
  };

  async function shutdown(): Promise<void> {
    closed = true;
    await flush();
    const telemetry = await telemetryPromise;
    telemetryPromise = undefined;
    await telemetry?.shutdown().catch(reportTelemetryFailure);
  }
}

export type BridgeLogger = ReturnType<typeof createBridgeLogger>;

export const NOOP_BRIDGE_LOGGER: BridgeLogger = {
  minimumLogLevel: 'info',
  debug() {},
  info() {},
  warn() {},
  error() {},
  diagDump() {},
  makeCliDebugOptions: () => ({}),
  flush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

/** Create a host-backed bridge logger and register its process exit shutdown hook. */
export function createBridgeLoggerFromHost(host: LoggerHost): BridgeLogger {
  return createBridgeLogger({ ...host.env() }, createStandaloneTelemetry, {
    cwd: host.cwd,
    emitWarning: host.emitWarning,
    onBeforeExit: host.onBeforeExit,
    createTelemetryHost: host.createTelemetryHost,
  });
}
