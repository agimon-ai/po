import type { LogLevel } from 'effect';

export const PO_LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'none'] as const;

export type PoLogLevel = (typeof PO_LOG_LEVELS)[number];
export type PoEmitLogLevel = Exclude<PoLogLevel, 'none'>;

export const PO_LOG_LEVEL_RANK: Readonly<Record<PoLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 100,
};

// Matches Effect 4.2.1: LogLevel.LogLevel includes 'All' and 'None'; LogLevel.Severity is concrete severities.
export const PO_TO_EFFECT_LOG_LEVEL: Readonly<Record<PoLogLevel, LogLevel.LogLevel>> = {
  trace: 'Trace',
  debug: 'Debug',
  info: 'Info',
  warn: 'Warn',
  error: 'Error',
  fatal: 'Fatal',
  none: 'None',
};

export const PO_TO_EFFECT_SEVERITY: Readonly<Record<PoEmitLogLevel, LogLevel.Severity>> = {
  trace: 'Trace',
  debug: 'Debug',
  info: 'Info',
  warn: 'Warn',
  error: 'Error',
  fatal: 'Fatal',
};

const PARSE_ALIASES: Readonly<Record<string, PoLogLevel>> = {
  trace: 'trace',
  all: 'trace',
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  warning: 'warn',
  error: 'error',
  fatal: 'fatal',
  none: 'none',
  silent: 'none',
  off: 'none',
};

const EFFECT_TO_PO_LOG_LEVEL: Readonly<Record<LogLevel.LogLevel, PoLogLevel>> = {
  All: 'trace',
  Trace: 'trace',
  Debug: 'debug',
  Info: 'info',
  Warn: 'warn',
  Error: 'error',
  Fatal: 'fatal',
  None: 'none',
};

export function parsePoLogLevel(value: unknown): PoLogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return Object.hasOwn(PARSE_ALIASES, normalized) ? PARSE_ALIASES[normalized] : undefined;
}

export function isPoLogLevelEnabled(candidate: PoEmitLogLevel, minimum: PoLogLevel): boolean {
  return minimum !== 'none' && PO_LOG_LEVEL_RANK[candidate] >= PO_LOG_LEVEL_RANK[minimum];
}

export function toEffectLogLevel(level: PoLogLevel): LogLevel.LogLevel {
  return PO_TO_EFFECT_LOG_LEVEL[level];
}

export function toEffectSeverity(level: PoEmitLogLevel): LogLevel.Severity {
  return PO_TO_EFFECT_SEVERITY[level];
}

export function fromEffectLogLevel(level: LogLevel.LogLevel): PoLogLevel {
  return EFFECT_TO_PO_LOG_LEVEL[level];
}

export interface ResolvePoLogLevelInput {
  /** Explicit CLI flag (--log-level <level>). Highest priority. */
  readonly cliLogLevel?: string | undefined;
  /** Admitted/injected environment map (never reads ambient process.env). */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Host-only config.yaml server.logLevel value. */
  readonly configLogLevel?: string | undefined;
  /** True only when a valid named PO_ENVIRONMENT (dev|test|staging|local) is active. */
  readonly namedEnvironment?: boolean | undefined;
}

export interface ResolvedPoLogLevel {
  readonly level: PoLogLevel;
  readonly source: 'cli' | 'env' | 'config' | 'default-env' | 'default-prod';
  readonly invalidEnvValue?: string | undefined;
}

export function resolvePoLogLevel(input: ResolvePoLogLevelInput = {}): ResolvedPoLogLevel {
  const cliLevel = parsePoLogLevel(input.cliLogLevel);
  if (cliLevel !== undefined) {
    return { level: cliLevel, source: 'cli' };
  }

  let invalidEnvValue: string | undefined;
  const rawEnv = input.env?.PO_LOG_LEVEL;
  if (typeof rawEnv === 'string' && rawEnv.trim().length > 0) {
    const envLevel = parsePoLogLevel(rawEnv);
    if (envLevel !== undefined) {
      return { level: envLevel, source: 'env' };
    }
    invalidEnvValue = rawEnv.trim();
  }

  const configLevel = parsePoLogLevel(input.configLogLevel);
  if (configLevel !== undefined) {
    return {
      level: configLevel,
      source: 'config',
      ...(invalidEnvValue === undefined ? {} : { invalidEnvValue }),
    };
  }

  const environment = input.env?.PO_ENVIRONMENT;
  const named = environment === 'dev' || environment === 'test' || environment === 'staging' || environment === 'local';
  if (input.namedEnvironment ?? named) {
    return {
      level: 'debug',
      source: 'default-env',
      ...(invalidEnvValue === undefined ? {} : { invalidEnvValue }),
    };
  }

  return {
    level: 'info',
    source: 'default-prod',
    ...(invalidEnvValue === undefined ? {} : { invalidEnvValue }),
  };
}
