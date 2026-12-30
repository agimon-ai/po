import {
  createPoLogger,
  isPoLogLevelEnabled,
  leveledLogger,
  resolvePoLogLevel,
  toEffectLogLevel,
  type PoEmitLogLevel,
  type PoLogLevel,
  type PoLogger,
} from '@agimon-ai/po-contract/observability';
import { Layer, Logger, References } from 'effect';

export interface EdgeLogBindings {
  readonly PO_LOG_LEVEL?: string;
  readonly PO_ENVIRONMENT?: string;
}

const NAMED_EDGE_ENVIRONMENTS = new Set(['dev', 'test', 'staging', 'local']);

export function resolveEdgeLogLevel(env?: EdgeLogBindings): PoLogLevel {
  const rawEnv = typeof env?.PO_ENVIRONMENT === 'string' ? env.PO_ENVIRONMENT.trim().toLowerCase() : '';
  const namedEnvironment = NAMED_EDGE_ENVIRONMENTS.has(rawEnv);
  return resolvePoLogLevel({
    env: env === undefined ? undefined : { PO_LOG_LEVEL: env.PO_LOG_LEVEL },
    namedEnvironment,
  }).level;
}

export interface EdgeConsoleLogger extends Pick<Console, 'debug' | 'info' | 'warn' | 'error'> {
  readonly minimumLevel: PoLogLevel;
  readonly isEnabled: (level: PoEmitLogLevel) => boolean;
  readonly poLogger: PoLogger;
}

function emitConsole(level: PoEmitLogLevel, message: string, details: readonly unknown[]): void {
  if (level === 'trace' || level === 'debug') {
    console.debug(message, ...details);
  } else if (level === 'info') {
    console.info(message, ...details);
  } else if (level === 'warn') {
    console.warn(message, ...details);
  } else {
    console.error(message, ...details);
  }
}

/**
 * Centralized leveled console adapter for Cloudflare Worker / Durable Object runtimes.
 * Zero Node builtins; defaults to 'info' in production and 'debug' in named environments.
 */
export function createEdgeLogger(envOrLevel?: EdgeLogBindings | PoLogLevel): EdgeConsoleLogger {
  const minimumLevel: PoLogLevel = typeof envOrLevel === 'string' ? envOrLevel : resolveEdgeLogLevel(envOrLevel);
  const isEnabled = (level: PoEmitLogLevel): boolean => isPoLogLevelEnabled(level, minimumLevel);
  const poLogger = createPoLogger(minimumLevel, (level, message, attributes) => {
    emitConsole(level, message, attributes === undefined ? [] : [attributes]);
  });
  return {
    minimumLevel,
    isEnabled,
    poLogger,
    debug(message?: unknown, ...details: unknown[]) {
      if (!isEnabled('debug')) return;
      console.debug(message, ...details);
    },
    info(message?: unknown, ...details: unknown[]) {
      if (!isEnabled('info')) return;
      console.info(message, ...details);
    },
    warn(message?: unknown, ...details: unknown[]) {
      if (!isEnabled('warn')) return;
      console.warn(message, ...details);
    },
    error(message?: unknown, ...details: unknown[]) {
      if (!isEnabled('error')) return;
      console.error(message, ...details);
    },
  };
}

export const defaultEdgeLogger: EdgeConsoleLogger = createEdgeLogger('info');

/**
 * Provides Effect Logger.CurrentLoggers (leveled) and References.MinimumLogLevel without
 * attaching HostTelemetry to CloudflarePlatformLive (preserving EDGE-TELEMETRY.md).
 */
export function edgeLogLevelLayer(envOrLevel?: EdgeLogBindings | PoLogLevel): Layer.Layer<never> {
  const minimumLevel: PoLogLevel = typeof envOrLevel === 'string' ? envOrLevel : resolveEdgeLogLevel(envOrLevel);
  const inner = Logger.withLeveledConsole(
    Logger.make(({ message }) => (Array.isArray(message) && message.length === 1 ? message[0] : message)),
  );
  return Layer.merge(
    Logger.layer([leveledLogger(minimumLevel, inner)]),
    Layer.succeed(References.MinimumLogLevel, toEffectLogLevel(minimumLevel)),
  );
}
