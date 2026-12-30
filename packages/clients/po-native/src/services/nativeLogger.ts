import { isNativeLogLevelEnabled, type NativeLogLevel } from './logExport';

export interface NativeLogger {
  isEnabled(level: NativeLogLevel): boolean;
  debug(message: string, ...details: unknown[]): void;
  info(message: string, ...details: unknown[]): void;
  warn(message: string, ...details: unknown[]): void;
  error(message: string, ...details: unknown[]): void;
}

/**
 * Centralized leveled console adapter for po-native.
 * Drops debug records in production (when __DEV__ is false and no override is set).
 */
export const nativeLogger: NativeLogger = {
  isEnabled: isNativeLogLevelEnabled,
  debug(message, ...details) {
    if (!isNativeLogLevelEnabled('debug')) return;
    console.debug(message, ...details);
  },
  info(message, ...details) {
    if (!isNativeLogLevelEnabled('info')) return;
    console.info(message, ...details);
  },
  warn(message, ...details) {
    if (!isNativeLogLevelEnabled('warn')) return;
    console.warn(message, ...details);
  },
  error(message, ...details) {
    if (!isNativeLogLevelEnabled('error')) return;
    console.error(message, ...details);
  },
};
