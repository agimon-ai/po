// Bridge diagnostics through the shared log sink. Debug lines are sent only with
// ANTIGRAVITY_BRIDGE_DEBUG=1, and their text only when AGENT_OTEL_REDACT=0.

import { createNodeTelemetryHost } from '@agimon-ai/po-logsink';
import { createStandaloneTelemetry, type NodeTelemetryHandle } from '@agimon-ai/po-logsink/telemetry/node';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
  return String(value);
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
  if (env.ANTIGRAVITY_BRIDGE_DEBUG === '1') return 'debug';
  return 'info';
}

export interface BridgeLoggerOptions {
  cwd?: () => string;
  onWarning?: (message: string) => void;
  minimumLogLevel?: BridgeLogLevel;
}

export interface BridgeLogger {
  readonly minimumLogLevel: BridgeLogLevel;
  debug(this: void, ...args: unknown[]): void;
  info(this: void, ...args: unknown[]): void;
  warn(this: void, ...args: unknown[]): void;
  error(this: void, ...args: unknown[]): void;
  flush(this: void): Promise<void>;
  shutdown(this: void): Promise<void>;
}

export function createBridgeLogger(
  environment: Record<string, string | undefined>,
  telemetryFactory: typeof createStandaloneTelemetry = createStandaloneTelemetry,
  options?: BridgeLoggerOptions,
): BridgeLogger {
  const env: Record<string, string | undefined> = {
    ...environment,
    LOG_SINK_INSTANCE: environment.LOG_SINK_INSTANCE ?? 'global',
  };
  const minimumLogLevel = resolveMinimumLogLevel(env, options?.minimumLogLevel);
  const includeSensitiveDetails = env.AGENT_OTEL_REDACT === '0';
  const disabled = [env.AGENT_TELEMETRY_DISABLED, env.OTEL_SDK_DISABLED].some((value) =>
    TRUE_VALUES.has(value?.toLowerCase() ?? ''),
  );
  const emitFailure = (error: unknown): void => {
    options?.onWarning?.(
      `Antigravity bridge telemetry failed: ${error instanceof Error ? error.message : formatValue(error)}`,
    );
  };
  let telemetryPromise: Promise<NodeTelemetryHandle | undefined> | undefined;
  let closed = false;

  function getTelemetry(): Promise<NodeTelemetryHandle | undefined> {
    if (closed || disabled) return Promise.resolve(undefined);
    telemetryPromise ??= telemetryFactory({
      serviceName: 'po-antigravity-bridge',
      packageName: '@agimon-ai/po-antigravity-bridge',
      cwd: options?.cwd ? options.cwd() : '.',
      env,
      enableTraces: false,
      discoverEndpoint: true,
      host: createNodeTelemetryHost({ cwd: options?.cwd, env }),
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
        emitFailure(error);
        return undefined;
      });
    return telemetryPromise;
  }

  const emit = (level: BridgeEmitLevel, args: unknown[]): void => {
    if (!isLogLevelEnabled(level, minimumLogLevel)) return;
    const message =
      level === 'debug' && !includeSensitiveDetails ? 'antigravity_bridge.debug' : args.map(formatValue).join(' ');
    void getTelemetry()
      .then((telemetry) => telemetry?.logger[level](message, { attributes: { 'bridge.argument_count': args.length } }))
      .catch(emitFailure);
  };

  return {
    minimumLogLevel,
    debug(this: void, ...args: unknown[]): void {
      emit('debug', args);
    },
    info(this: void, ...args: unknown[]): void {
      emit('info', args);
    },
    warn(this: void, ...args: unknown[]): void {
      emit('warn', args);
    },
    error(this: void, ...args: unknown[]): void {
      emit('error', args);
    },
    async flush(this: void): Promise<void> {
      try {
        await (await telemetryPromise)?.flush();
      } catch (error) {
        emitFailure(error);
      }
    },
    async shutdown(this: void): Promise<void> {
      closed = true;
      const telemetry = await telemetryPromise;
      telemetryPromise = undefined;
      await telemetry?.shutdown().catch(emitFailure);
    },
  };
}

let bridgeLogger = createBridgeLogger({});

export function configureBridgeLogger(
  environment: Record<string, string | undefined>,
  telemetryFactory: typeof createStandaloneTelemetry = createStandaloneTelemetry,
  options?: BridgeLoggerOptions,
): void {
  void bridgeLogger.shutdown();
  bridgeLogger = createBridgeLogger(environment, telemetryFactory, options);
}

export function debug(...args: unknown[]): void {
  bridgeLogger.debug(...args);
}

export function info(...args: unknown[]): void {
  bridgeLogger.info(...args);
}

export function warn(...args: unknown[]): void {
  bridgeLogger.warn(...args);
}

export function error(...args: unknown[]): void {
  bridgeLogger.error(...args);
}

export async function flushBridgeLogs(): Promise<void> {
  await bridgeLogger.flush();
}

export async function shutdownBridgeLogs(): Promise<void> {
  await bridgeLogger.shutdown();
}
