export type AuthorFrontendLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'none';
export type AuthorFrontendEmitLogLevel = Exclude<AuthorFrontendLogLevel, 'none'>;

export type AuthorFrontendLogEmit = (
  level: AuthorFrontendEmitLogLevel,
  message: string,
  details: readonly unknown[],
) => void;

export interface AuthorFrontendLogger {
  readonly minimumLevel: AuthorFrontendLogLevel;
  isEnabled(level: AuthorFrontendEmitLogLevel): boolean;
  trace(message: string, ...details: unknown[]): void;
  debug(message: string, ...details: unknown[]): void;
  info(message: string, ...details: unknown[]): void;
  warn(message: string, ...details: unknown[]): void;
  error(message: string, ...details: unknown[]): void;
  fatal(message: string, ...details: unknown[]): void;
}

const LEVEL_RANK: Readonly<Record<AuthorFrontendLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

export function isAuthorFrontendLogLevelEnabled(
  candidate: AuthorFrontendEmitLogLevel,
  minimum: AuthorFrontendLogLevel,
): boolean {
  return minimum !== 'none' && LEVEL_RANK[candidate] >= LEVEL_RANK[minimum];
}

declare const __DEV__: boolean | undefined;
export function defaultAuthorFrontendLogLevel(): AuthorFrontendLogLevel {
  return typeof __DEV__ === 'boolean' && __DEV__ ? 'debug' : 'info';
}

/** Single frontend leveled console sink adapter for Author UI/runtime diagnostics across Web and React Native. */
/* oxlint-disable no-console -- documented frontend console sink adapter */
const emitFrontendConsole: AuthorFrontendLogEmit = (level, message, details) => {
  const sink = console;
  const method =
    level === 'error' || level === 'fatal'
      ? sink.error
      : level === 'warn'
        ? sink.warn
        : level === 'info'
          ? sink.info
          : sink.debug;
  method.call(sink, message, ...details);
};
/* oxlint-enable no-console */

export function createAuthorFrontendLogger(
  minimumLevel: AuthorFrontendLogLevel = defaultAuthorFrontendLogLevel(),
  emit: AuthorFrontendLogEmit = emitFrontendConsole,
): AuthorFrontendLogger {
  const isEnabled = (level: AuthorFrontendEmitLogLevel): boolean =>
    isAuthorFrontendLogLevelEnabled(level, minimumLevel);
  const write = (level: AuthorFrontendEmitLogLevel, message: string, details: readonly unknown[]): void => {
    if (!isEnabled(level)) return;
    emit(level, message, details);
  };
  return {
    minimumLevel,
    isEnabled,
    trace: (message, ...details) => write('trace', message, details),
    debug: (message, ...details) => write('debug', message, details),
    info: (message, ...details) => write('info', message, details),
    warn: (message, ...details) => write('warn', message, details),
    error: (message, ...details) => write('error', message, details),
    fatal: (message, ...details) => write('fatal', message, details),
  };
}

export const authorFrontendLogger: AuthorFrontendLogger = createAuthorFrontendLogger();
