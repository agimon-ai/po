import type { Command } from 'commander';

import {
  LOG_SINK_PACKAGE_NAME,
  type LogSinkConfigHost,
  resolveLogSinkInstance,
  type ResolvedLogSinkInstance,
} from '../utils/logSinkConfig.js';

export interface LogSinkCliOptions {
  config?: string;
  global?: boolean;
  instance?: string;
}

export function addLogSinkOptions<T extends Command>(command: T): T {
  return command
    .option('--config <path>', 'Path to .logsink.yaml')
    .option('--global', 'Use the global log-sink instance')
    .option('--instance <scope>', 'Force log-sink instance: local or global');
}

export function resolveCliInstanceOverride(options: LogSinkCliOptions): string | undefined {
  const instance = options.instance?.trim();
  if (options.global && instance && instance.toLowerCase() !== 'global') {
    throw new Error('Use either --global or --instance local, not both');
  }

  return options.global ? 'global' : instance;
}

export function resolveCliLogSinkInstance(
  options: LogSinkCliOptions,
  packageName = LOG_SINK_PACKAGE_NAME,
  host?: LogSinkConfigHost,
  processEnv?: Record<string, string | undefined>,
): ResolvedLogSinkInstance {
  const env: Record<string, string | undefined> | undefined = processEnv ?? (host?.env ? { ...host.env } : undefined);
  if (options.config && env) {
    env.LOG_SINK_CONFIG = options.config;
  }

  const instance = resolveCliInstanceOverride(options);
  if (instance && env) {
    env.LOG_SINK_INSTANCE = instance;
  }

  return resolveLogSinkInstance({
    configPath: options.config,
    env,
    host,
    packageName,
  });
}
