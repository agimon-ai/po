import {
  createPoLogger,
  type PoLogAttributes,
  type PoLogger,
  type PoLogLevel,
  resolvePoLogLevel,
} from '@agimon-ai/po-contract/logging';

import { isNamedPoEnvironment } from './env.js';

export interface LogSinkLoggerOptions {
  readonly minimumLogLevel?: PoLogLevel;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writeStderr?: (message: string) => void;
}

function formatAttributes(attributes: PoLogAttributes | undefined): string {
  if (!attributes) return '';
  const entries = Object.entries(attributes).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return '';
  const parts = entries.map(([key, value]) => {
    if (value instanceof Error) return `${key}=${value.message}`;
    if (typeof value === 'string') return `${key}=${value}`;
    try {
      return `${key}=${JSON.stringify(value)}`;
    } catch {
      return `${key}=${String(value)}`;
    }
  });
  return ` ${parts.join(' ')}`;
}

export function resolveLogSinkMinimumLogLevel(options?: {
  readonly minimumLogLevel?: PoLogLevel;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): PoLogLevel {
  if (options?.minimumLogLevel !== undefined) return options.minimumLogLevel;
  return resolvePoLogLevel({
    env: options?.env,
    namedEnvironment: isNamedPoEnvironment(options?.env),
  }).level;
}

export function createLogSinkLogger(options?: LogSinkLoggerOptions): PoLogger {
  const minimumLevel = resolveLogSinkMinimumLogLevel(options);
  const writeStderr = options?.writeStderr;
  return createPoLogger(minimumLevel, (level, message, attributes) => {
    if (!writeStderr) return;
    writeStderr(`[po-logsink] [${level}] ${message}${formatAttributes(attributes)}\n`);
  });
}
