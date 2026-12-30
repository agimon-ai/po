export type VoiceFrontendLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'none';
export type VoiceFrontendEmitLogLevel = Exclude<VoiceFrontendLogLevel, 'none'>;

const LEVEL_RANK: Readonly<Record<VoiceFrontendLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

export function isVoiceFrontendLogLevelEnabled(
  candidate: VoiceFrontendEmitLogLevel,
  minimum: VoiceFrontendLogLevel,
): boolean {
  return minimum !== 'none' && LEVEL_RANK[candidate] >= LEVEL_RANK[minimum];
}

declare const __DEV__: boolean | undefined;
function defaultFrontendLogLevel(): VoiceFrontendLogLevel {
  return typeof __DEV__ === 'boolean' && __DEV__ ? 'debug' : 'info';
}

export interface VoiceFrontendLogger {
  readonly minimumLevel: VoiceFrontendLogLevel;
  isEnabled(level: VoiceFrontendEmitLogLevel): boolean;
  debug(message: string, detail?: string): void;
  info(message: string, detail?: string): void;
  warn(message: string, detail?: string): void;
  error(message: string, detail?: string): void;
}

/** Single frontend console sink adapter for Voice UI/runtime warnings across Web and React Native. */
/* oxlint-disable no-console -- documented frontend console sink adapter */
function emitFrontendConsole(level: VoiceFrontendEmitLogLevel, message: string, detail?: string): void {
  const method =
    level === 'error' || level === 'fatal'
      ? console.error
      : level === 'warn'
        ? console.warn
        : level === 'info'
          ? console.info
          : console.debug;
  if (detail !== undefined) method(message, detail);
  else method(message);
}
/* oxlint-enable no-console */

export function createVoiceFrontendLogger(
  minimumLevel: VoiceFrontendLogLevel = defaultFrontendLogLevel(),
  emit: (level: VoiceFrontendEmitLogLevel, message: string, detail?: string) => void = emitFrontendConsole,
): VoiceFrontendLogger {
  const isEnabled = (level: VoiceFrontendEmitLogLevel): boolean => isVoiceFrontendLogLevelEnabled(level, minimumLevel);
  const log = (level: VoiceFrontendEmitLogLevel, message: string, detail?: string): void => {
    if (!isEnabled(level)) return;
    emit(level, message, detail);
  };
  return {
    minimumLevel,
    isEnabled,
    debug: (message, detail) => log('debug', message, detail),
    info: (message, detail) => log('info', message, detail),
    warn: (message, detail) => log('warn', message, detail),
    error: (message, detail) => log('error', message, detail),
  };
}

export const voiceFrontendLogger: VoiceFrontendLogger = createVoiceFrontendLogger();

export function warnVoiceFrontend(message: string, detail?: string): void {
  voiceFrontendLogger.warn(message, detail);
}
