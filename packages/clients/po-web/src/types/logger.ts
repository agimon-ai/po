import { Effect, Layer, Logger, References } from 'effect';

export interface WebLogger {
  readonly warn: (message: string, ...details: readonly unknown[]) => void;
  readonly error: (message: unknown, ...details: readonly unknown[]) => void;
}

const defaultLoggerLayer = Layer.merge(
  Logger.layer([
    Logger.withLeveledConsole(
      Logger.make(({ message }) => (Array.isArray(message) && message.length === 1 ? message[0] : message)),
    ),
  ]),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

export const defaultWebLogger: WebLogger = Object.freeze({
  warn(message: string, ...details: readonly unknown[]) {
    Effect.runSync(Effect.provide(Effect.logWarning(message, ...details), defaultLoggerLayer));
  },
  error(message: unknown, ...details: readonly unknown[]) {
    Effect.runSync(Effect.provide(Effect.logError(message, ...details), defaultLoggerLayer));
  },
});
