import { Console } from 'effect';

import type { AuthorEmitLogLevel, AuthorLogEmit, AuthorLogger, AuthorLogLevel } from './type';

const LEVEL_RANK: Readonly<Record<AuthorLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

export function parseAuthorLogLevel(value: unknown): AuthorLogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'warning') return 'warn';
  if (normalized === 'off') return 'none';
  if (
    normalized === 'trace' ||
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error' ||
    normalized === 'fatal' ||
    normalized === 'none'
  ) {
    return normalized;
  }
  return undefined;
}

export function isAuthorLogLevelEnabled(candidate: AuthorEmitLogLevel, minimum: AuthorLogLevel): boolean {
  return minimum !== 'none' && LEVEL_RANK[candidate] >= LEVEL_RANK[minimum];
}

declare const __DEV__: boolean | undefined;
export function defaultAuthorLogLevel(): AuthorLogLevel {
  return typeof __DEV__ === 'boolean' && __DEV__ ? 'debug' : 'info';
}

const defaultSink = Console.Console.defaultValue();

const emitDefaultConsole: AuthorLogEmit = (level, message, details) => {
  if (level === 'error' || level === 'fatal') {
    defaultSink.error(message, ...details);
    return;
  }
  if (level === 'warn') {
    defaultSink.warn(message, ...details);
    return;
  }
  if (level === 'info') {
    defaultSink.info(message, ...details);
    return;
  }
  defaultSink.debug(message, ...details);
};

/** Shared cross-platform leveled logger for Po Author (Node, Browser, React Native, Edge). */
export function createAuthorLogger(
  minimumLevel: AuthorLogLevel = defaultAuthorLogLevel(),
  emit: AuthorLogEmit = emitDefaultConsole,
): AuthorLogger {
  const isEnabled = (level: AuthorEmitLogLevel): boolean => isAuthorLogLevelEnabled(level, minimumLevel);
  const write = (level: AuthorEmitLogLevel, message: string, details: readonly unknown[]): void => {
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

export const authorLogger: AuthorLogger = createAuthorLogger();

export type { AuthorEmitLogLevel, AuthorLogEmit, AuthorLogger, AuthorLogLevel } from './type';
