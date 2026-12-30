import { Effect, Layer, Logger, type LogLevel, References } from 'effect';

export interface NativeComponentsLogger {
  warn(message: string, details?: Readonly<Record<string, unknown>>): void;
}

const GLOBAL_LOG_LEVEL_KEY = '__PO_LOG_LEVEL__';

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
  const configured = parseEffectLogLevel((globalThis as Record<string, unknown>)[GLOBAL_LOG_LEVEL_KEY]);
  if (configured !== undefined) return configured;
  return (globalThis as { __DEV__?: boolean }).__DEV__ === true ? 'Debug' : 'Info';
}

const leveledConsoleLogger = Logger.withLeveledConsole(
  Logger.make(({ message }) => (Array.isArray(message) && message.length === 1 ? message[0] : message)),
);

function emitDefaultWarning(message: string, details?: Readonly<Record<string, unknown>>): void {
  const layer = Layer.merge(
    Logger.layer([leveledConsoleLogger]),
    Layer.succeed(References.MinimumLogLevel, defaultMinimumLogLevel()),
  );
  const effect = details !== undefined ? Effect.logWarning(message, details) : Effect.logWarning(message);
  Effect.runSync(effect.pipe(Effect.provide(layer)));
}

let boundLogger: NativeComponentsLogger | undefined;

export function bindNativeComponentsLogger(logger: NativeComponentsLogger | undefined): () => void {
  const previous = boundLogger;
  boundLogger = logger;
  return () => {
    if (boundLogger === logger) {
      boundLogger = previous;
    }
  };
}

export const nativeComponentsLogger: NativeComponentsLogger = {
  warn(message, details) {
    if (boundLogger) {
      boundLogger.warn(message, details);
      return;
    }
    emitDefaultWarning(message, details);
  },
};
