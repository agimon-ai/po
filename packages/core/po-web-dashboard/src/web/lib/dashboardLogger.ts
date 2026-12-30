import {
  createPoLogger,
  isPoLogLevelEnabled,
  parsePoLogLevel,
  type PoEmitLogLevel,
  type PoLogAttributes,
  type PoLogEmit,
  type PoLogLevel,
  type PoLogger,
} from '@agimon-ai/po-contract/observability';

const GLOBAL_LOG_LEVEL_KEY = '__PO_LOG_LEVEL__';

interface BrowserImportMetaEnv {
  readonly DEV?: boolean;
}

function defaultBrowserLogLevel(): PoLogLevel {
  const globalOverride = parsePoLogLevel((globalThis as Record<string, unknown>)[GLOBAL_LOG_LEVEL_KEY]);
  if (globalOverride !== undefined) return globalOverride;
  const metaEnv = (import.meta as { env?: BrowserImportMetaEnv }).env;
  return metaEnv?.DEV === true ? 'debug' : 'info';
}

let configuredMinimumLevel: PoLogLevel | undefined;

export function getDashboardLogLevel(): PoLogLevel {
  return configuredMinimumLevel ?? defaultBrowserLogLevel();
}

export function setDashboardLogLevel(level: PoLogLevel | undefined): void {
  configuredMinimumLevel = level;
}

export function resetDashboardLogLevel(): void {
  configuredMinimumLevel = undefined;
}

function resolveConsoleMethod(level: PoEmitLogLevel): ((...args: unknown[]) => void) | undefined {
  const target = globalThis.console;
  if (!target) return undefined;
  switch (level) {
    case 'trace':
    case 'debug':
      return target.debug ?? target.log;
    case 'info':
      return target.info ?? target.log;
    case 'warn':
      return target.warn ?? target.log;
    case 'error':
    case 'fatal':
      return target.error ?? target.warn ?? target.log;
  }
}

export function emitToBrowserConsole(level: PoEmitLogLevel, message: string, attributes?: PoLogAttributes): void {
  const method = resolveConsoleMethod(level);
  if (typeof method !== 'function') return;
  if (attributes !== undefined && Object.keys(attributes).length > 0) {
    method.call(globalThis.console, message, attributes);
    return;
  }
  method.call(globalThis.console, message);
}

export interface CreateDashboardLoggerOptions {
  readonly minimumLevel?: PoLogLevel;
  readonly emit?: PoLogEmit;
}

export function createDashboardLogger(options: CreateDashboardLoggerOptions = {}): PoLogger {
  return createPoLogger(options.minimumLevel ?? getDashboardLogLevel(), options.emit ?? emitToBrowserConsole);
}

function writeDashboardLog(level: PoEmitLogLevel, message: string, attributes?: PoLogAttributes): void {
  if (!isPoLogLevelEnabled(level, getDashboardLogLevel())) return;
  emitToBrowserConsole(level, message, attributes);
}

export const dashboardLogger: PoLogger = {
  get minimumLevel(): PoLogLevel {
    return getDashboardLogLevel();
  },
  isEnabled(level: PoEmitLogLevel): boolean {
    return isPoLogLevelEnabled(level, getDashboardLogLevel());
  },
  trace: (message, attributes) => writeDashboardLog('trace', message, attributes),
  debug: (message, attributes) => writeDashboardLog('debug', message, attributes),
  info: (message, attributes) => writeDashboardLog('info', message, attributes),
  warn: (message, attributes) => writeDashboardLog('warn', message, attributes),
  error: (message, attributes) => writeDashboardLog('error', message, attributes),
  fatal: (message, attributes) => writeDashboardLog('fatal', message, attributes),
};
