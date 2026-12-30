import {
  isPoLogLevelEnabled,
  leveledLogger,
  parsePoLogLevel,
  toEffectLogLevel,
  type PoEmitLogLevel,
  type PoLogLevel,
} from '@agimon-ai/po-contract/observability';
import { Layer, Logger, References } from 'effect';

function defaultClientLogLevel(): PoLogLevel {
  const configured = parsePoLogLevel((globalThis as { __PO_LOG_LEVEL__?: unknown }).__PO_LOG_LEVEL__);
  if (configured !== undefined) return configured;
  const metaEnv = (import.meta as { env?: { DEV?: boolean } }).env;
  return metaEnv?.DEV === true ? 'debug' : 'info';
}

let minimumLogLevel: PoLogLevel = defaultClientLogLevel();

export function getClientLogLevel(): PoLogLevel {
  return minimumLogLevel;
}

export function setClientLogLevel(level: PoLogLevel): void {
  minimumLogLevel = level;
}

export function isClientLogLevelEnabled(level: PoEmitLogLevel): boolean {
  return isPoLogLevelEnabled(level, minimumLogLevel);
}

export function createClientLoggerLayer(level: PoLogLevel = minimumLogLevel): Layer.Layer<never> {
  const inner = Logger.withLeveledConsole(
    Logger.make(({ message }) => (Array.isArray(message) && message.length === 1 ? message[0] : message)),
  );
  return Layer.merge(
    Logger.layer([leveledLogger(level, inner)]),
    Layer.succeed(References.MinimumLogLevel, toEffectLogLevel(level)),
  );
}

export interface ClientLogger {
  isEnabled(level: PoEmitLogLevel): boolean;
  trace(message: string, ...details: unknown[]): void;
  debug(message: string, ...details: unknown[]): void;
  info(message: string, ...details: unknown[]): void;
  warn(message: string, ...details: unknown[]): void;
  error(message: unknown, ...details: unknown[]): void;
  fatal(message: unknown, ...details: unknown[]): void;
}

/**
 * Centralized browser logger adapter for po-web.
 * Defaults to 'debug' in Vite DEV builds and 'info' in production builds.
 */
export const clientLogger: ClientLogger = {
  isEnabled: isClientLogLevelEnabled,
  trace(message, ...details) {
    if (!isClientLogLevelEnabled('trace')) return;
    console.debug(message, ...details);
  },
  debug(message, ...details) {
    if (!isClientLogLevelEnabled('debug')) return;
    console.debug(message, ...details);
  },
  info(message, ...details) {
    if (!isClientLogLevelEnabled('info')) return;
    console.info(message, ...details);
  },
  warn(message, ...details) {
    if (!isClientLogLevelEnabled('warn')) return;
    console.warn(message, ...details);
  },
  error(message, ...details) {
    if (!isClientLogLevelEnabled('error')) return;
    console.error(message, ...details);
  },
  fatal(message, ...details) {
    if (!isClientLogLevelEnabled('fatal')) return;
    console.error(message, ...details);
  },
};
