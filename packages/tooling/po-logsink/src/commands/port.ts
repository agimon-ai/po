import { Command } from 'commander';

import type { LogSinkProcessHost } from '../container/index.js';
import {
  LOG_SINK_PACKAGE_NAME,
  type LogSinkConfigHost,
  resolveLogSinkInstance,
  type LogSinkScope,
  type ResolvedLogSinkInstance,
} from '../utils/logSinkConfig.js';
import { resolveLogSinkPort, type LogSinkPortResult } from '../utils/resolveLogSinkPort.js';
import { addLogSinkOptions, resolveCliInstanceOverride, type LogSinkCliOptions } from './logSinkOptions.js';

interface PortCommandOptions extends LogSinkCliOptions {
  all?: boolean;
  host?: LogSinkConfigHost;
  json?: boolean;
  healthCheck?: boolean;
}

interface ResolvedPortStatus {
  scope: LogSinkScope;
  registered: boolean;
  port?: number;
  host?: string;
  endpoint?: string;
  configPath?: string;
  dbPath: string;
  repositoryPath: string;
  registeredName?: string;
}

export interface PortCommandIO {
  stdout(message: string): void;
  stderr(message: string): void;
}

const defaultIO: PortCommandIO = {
  stdout: (message) => console.log(message),
  stderr: (message) => console.error(message),
};

function buildEnv(options: PortCommandOptions, scope?: LogSinkScope): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...options.host?.env };
  if (options.config) {
    env.LOG_SINK_CONFIG = options.config;
  }
  const instance = scope ?? resolveCliInstanceOverride(options);
  if (instance) {
    env.LOG_SINK_INSTANCE = instance;
  }

  return env;
}

async function resolvePortStatus(options: PortCommandOptions, scope?: LogSinkScope): Promise<ResolvedPortStatus> {
  const env = buildEnv(options, scope);
  const instance: ResolvedLogSinkInstance = resolveLogSinkInstance({
    configPath: options.config,
    env,
    host: options.host,
    packageName: LOG_SINK_PACKAGE_NAME,
  });
  const portResult: LogSinkPortResult | undefined = await resolveLogSinkPort({
    configPath: options.config,
    env,
    host: options.host,
    packageName: LOG_SINK_PACKAGE_NAME,
    healthCheck: options.healthCheck,
    throwOnRegistryError: true,
  });

  return {
    scope: instance.scope,
    registered: Boolean(portResult),
    port: portResult?.port,
    host: portResult?.host,
    endpoint: portResult?.endpoint,
    configPath: instance.configPath,
    dbPath: instance.dbPath,
    repositoryPath: instance.repositoryPath,
    registeredName: instance.registeredName,
  };
}

function renderStatus(status: ResolvedPortStatus, healthCheck: boolean | undefined): string {
  if (!status.registered) {
    return `${status.scope}: not registered${healthCheck === false ? '' : ' or unhealthy'}`;
  }

  return `${status.scope}: ${status.endpoint} (port ${status.port})`;
}

export async function executePortCommand(options: PortCommandOptions, io: PortCommandIO = defaultIO): Promise<number> {
  try {
    const statuses = options.all
      ? await Promise.all([resolvePortStatus(options, 'local'), resolvePortStatus(options, 'global')])
      : [await resolvePortStatus(options)];

    if (options.json) {
      io.stdout(JSON.stringify(options.all ? statuses : statuses[0], null, 2));
    } else {
      io.stdout(statuses.map((status) => renderStatus(status, options.healthCheck)).join('\n'));
    }

    return statuses.some((status) => status.registered) ? 0 : 1;
  } catch (error) {
    io.stderr(`Error resolving log-sink port: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export function createPortCommand(host?: LogSinkConfigHost, processHost?: LogSinkProcessHost): Command {
  return addLogSinkOptions(new Command('port'))
    .description('Show the registered log-sink HTTP port for the selected instance')
    .option('--all', 'Show both local and global log-sink ports', false)
    .option('--json', 'Print machine-readable JSON output', false)
    .option('--no-health-check', 'Read the registry without requiring a healthy HTTP server')
    .action(async (options: PortCommandOptions) => {
      const exitCode = await executePortCommand({ ...options, host });
      if (exitCode !== 0) {
        processHost?.exit(exitCode);
      }
    });
}

export const portCommand = createPortCommand();
