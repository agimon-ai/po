import { isPoLogLevelEnabled, type PoEmitLogLevel, type PoLogLevel } from './logLevel';

export type PoLogAttributes = Readonly<Record<string, unknown>>;

export type PoLogEmit = (level: PoEmitLogLevel, message: string, attributes?: PoLogAttributes) => void;

export interface PoLogger {
  readonly minimumLevel: PoLogLevel;
  isEnabled(level: PoEmitLogLevel): boolean;
  trace(message: string, attributes?: PoLogAttributes): void;
  debug(message: string, attributes?: PoLogAttributes): void;
  info(message: string, attributes?: PoLogAttributes): void;
  warn(message: string, attributes?: PoLogAttributes): void;
  error(message: string, attributes?: PoLogAttributes): void;
  fatal(message: string, attributes?: PoLogAttributes): void;
}

/** Lightweight synchronous leveled logger facade for callbacks, sync.ts modules, and imperative adapters. */
export function createPoLogger(minimumLevel: PoLogLevel, emit: PoLogEmit): PoLogger {
  const isEnabled = (level: PoEmitLogLevel): boolean => isPoLogLevelEnabled(level, minimumLevel);
  const write = (level: PoEmitLogLevel, message: string, attributes?: PoLogAttributes): void => {
    if (!isEnabled(level)) return;
    emit(level, message, attributes);
  };
  return {
    minimumLevel,
    isEnabled,
    trace: (message, attributes) => write('trace', message, attributes),
    debug: (message, attributes) => write('debug', message, attributes),
    info: (message, attributes) => write('info', message, attributes),
    warn: (message, attributes) => write('warn', message, attributes),
    error: (message, attributes) => write('error', message, attributes),
    fatal: (message, attributes) => write('fatal', message, attributes),
  };
}
