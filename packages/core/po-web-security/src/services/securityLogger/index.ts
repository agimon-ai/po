import { Effect, Layer, Logger, type LogLevel, References } from 'effect';

declare const __PO_LOG_LEVEL__: unknown;
declare const __DEV__: boolean | undefined;

export interface SecurityLogger {
  warn(message: string, details?: Readonly<Record<string, unknown>>): void;
}

interface BrowserImportMetaEnv {
  readonly DEV?: boolean;
}

function parseEffectLogLevel(value: unknown): LogLevel.LogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'trace':
    case 'all':
      return 'Trace';
    case 'debug':
      return 'Debug';
    case 'info':
      return 'Info';
    case 'warn':
    case 'warning':
      return 'Warn';
    case 'error':
      return 'Error';
    case 'fatal':
      return 'Fatal';
    case 'none':
    case 'silent':
    case 'off':
      return 'None';
    default:
      return undefined;
  }
}

function defaultMinimumLogLevel(): LogLevel.LogLevel {
  const configured = parseEffectLogLevel(typeof __PO_LOG_LEVEL__ === 'undefined' ? undefined : __PO_LOG_LEVEL__);
  if (configured !== undefined) return configured;
  const metaEnv = (import.meta as { env?: BrowserImportMetaEnv }).env;
  if (metaEnv?.DEV === true) return 'Debug';
  return typeof __DEV__ !== 'undefined' && __DEV__ === true ? 'Debug' : 'Info';
}

const leveledConsoleLogger = Logger.withLeveledConsole(
  Logger.make(({ message }) => (Array.isArray(message) && message.length === 1 ? message[0] : message)),
);

export const securityLogger: SecurityLogger = {
  warn(message, details) {
    const layer = Layer.merge(
      Logger.layer([leveledConsoleLogger]),
      Layer.succeed(References.MinimumLogLevel, defaultMinimumLogLevel()),
    );
    const effect = details !== undefined ? Effect.logWarning(message, details) : Effect.logWarning(message);
    Effect.runSync(effect.pipe(Effect.provide(layer)));
  },
};
