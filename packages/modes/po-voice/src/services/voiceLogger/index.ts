import { Cause, type Context, Effect, Exit, type LogLevel } from 'effect';

import {
  VOICE_LOG_LEVELS,
  type VoiceEmitLogLevel,
  type VoiceLogAttributes,
  type VoiceLogLevel,
  type VoiceLogger,
} from './type';

export { VOICE_LOG_LEVELS };
export type { VoiceEmitLogLevel, VoiceLogAttributes, VoiceLogLevel, VoiceLogger };

export const VOICE_LOG_LEVEL_RANK: Readonly<Record<VoiceLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

const EFFECT_TO_VOICE_LOG_LEVEL: Readonly<Record<LogLevel.LogLevel, VoiceLogLevel>> = {
  All: 'trace',
  Trace: 'trace',
  Debug: 'debug',
  Info: 'info',
  Warn: 'warn',
  Error: 'error',
  Fatal: 'fatal',
  None: 'none',
};

const VOICE_TO_EFFECT_LOG_LEVEL: Readonly<Record<VoiceLogLevel, LogLevel.LogLevel>> = {
  trace: 'Trace',
  debug: 'Debug',
  info: 'Info',
  warn: 'Warn',
  error: 'Error',
  fatal: 'Fatal',
  none: 'None',
};

export function parseVoiceLogLevel(value: unknown): VoiceLogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'warning') return 'warn';
  if (normalized === 'silent' || normalized === 'off') return 'none';
  if (normalized === 'all') return 'trace';
  return (VOICE_LOG_LEVELS as readonly string[]).includes(normalized) ? (normalized as VoiceLogLevel) : undefined;
}

export function isVoiceLogLevelEnabled(candidate: VoiceEmitLogLevel, minimum: VoiceLogLevel): boolean {
  return minimum !== 'none' && VOICE_LOG_LEVEL_RANK[candidate] >= VOICE_LOG_LEVEL_RANK[minimum];
}

export function fromEffectLogLevel(level: LogLevel.LogLevel): VoiceLogLevel {
  return EFFECT_TO_VOICE_LOG_LEVEL[level];
}

export function toEffectLogLevel(level: VoiceLogLevel): LogLevel.LogLevel {
  return VOICE_TO_EFFECT_LOG_LEVEL[level];
}

export function createVoiceLogger(
  minimumLevel: VoiceLogLevel,
  emit: (level: VoiceEmitLogLevel, message: string, attributes?: VoiceLogAttributes) => void,
): VoiceLogger {
  const isEnabled = (level: VoiceEmitLogLevel): boolean => isVoiceLogLevelEnabled(level, minimumLevel);
  const log = (level: VoiceEmitLogLevel, message: string, attributes?: VoiceLogAttributes): void => {
    if (!isEnabled(level)) return;
    emit(level, message, attributes);
  };
  return {
    minimumLevel,
    isEnabled,
    trace: (message, attributes) => log('trace', message, attributes),
    debug: (message, attributes) => log('debug', message, attributes),
    info: (message, attributes) => log('info', message, attributes),
    warn: (message, attributes) => log('warn', message, attributes),
    error: (message, attributes) => log('error', message, attributes),
    fatal: (message, attributes) => log('fatal', message, attributes),
  };
}

function logEffectForLevel(
  level: VoiceEmitLogLevel,
  message: string,
  attributes?: VoiceLogAttributes,
): Effect.Effect<void> {
  const base =
    level === 'trace'
      ? Effect.logTrace(message)
      : level === 'debug'
        ? Effect.logDebug(message)
        : level === 'info'
          ? Effect.logInfo(message)
          : level === 'warn'
            ? Effect.logWarning(message)
            : level === 'error'
              ? Effect.logError(message)
              : Effect.logFatal(message);
  return attributes ? base.pipe(Effect.annotateLogs(attributes)) : base;
}

/** Pre-gated synchronous logger bound to a captured Effect logger context and minimum log level. */
export function createEffectVoiceLogger(
  logContext: Context.Context<never>,
  minimumLevel: LogLevel.LogLevel,
  onFailure?: (error: unknown) => void,
): VoiceLogger {
  const run = Effect.runSyncExitWith(logContext);
  return createVoiceLogger(fromEffectLogLevel(minimumLevel), (level, message, attributes) => {
    const exit = run(logEffectForLevel(level, message, attributes));
    if (Exit.isFailure(exit)) onFailure?.(Cause.squash(exit.cause));
  });
}

export const noopVoiceLogger: VoiceLogger = createVoiceLogger('none', () => undefined);

/** Fallback console adapter used only when a voice service runs outside a host telemetry scope. */
/* oxlint-disable no-console -- documented fallback console sink adapter */
function emitConsoleFallback(level: VoiceEmitLogLevel, message: string, attributes?: VoiceLogAttributes): void {
  // Keep worker protocol stdout free of diagnostics.
  const method = level === 'warn' ? console.warn : console.error;
  if (attributes) method(message, attributes);
  else method(message);
}
/* oxlint-enable no-console */

export function createConsoleVoiceLogger(minimumLevel: VoiceLogLevel = 'info'): VoiceLogger {
  return createVoiceLogger(minimumLevel, emitConsoleFallback);
}

export const defaultVoiceLogger: VoiceLogger = createConsoleVoiceLogger('info');
