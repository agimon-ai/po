import { parse } from 'yaml';

import { LogSinkConfigError } from '../dataTypes/LogSinkConfigError.js';
import { resolveDefaultDbPath, resolveWorkspaceRoot, type WorkspaceRootHost } from './resolveWorkspaceRoot.js';

export const LOG_SINK_PACKAGE_NAME = '@agimon-ai/po-logsink';
export const LOG_SINK_CONFIG_FILE_NAME = '.logsink.yaml';

export type LogSinkScope = 'local' | 'global';

export interface LogSinkConfigHost extends WorkspaceRootHost {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homedir: () => string;
  readonly mkdirSync: (dirPath: string, options: { recursive: true }) => unknown;
  readonly readFileSync: (filePath: string, encoding: 'utf-8') => string;
}

export function resolveLogSinkGlobalDir(host: Pick<LogSinkConfigHost, 'homedir' | 'path'>): string {
  return host.path.join(host.homedir(), '.log-sink-mcp', 'global');
}

export function resolveLogSinkGlobalDbPath(host: Pick<LogSinkConfigHost, 'homedir' | 'path'>): string {
  return host.path.join(host.homedir(), '.po-logsink', 'global', 'session.db');
}

export function resolveLogSinkEnvironment(
  scope: LogSinkScope,
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  return scope === 'global' ? 'development' : env.NODE_ENV || 'development';
}

export interface LogSinkGlobalConfig {
  port?: number;
  services: string[];
}

export interface LogSinkConfig {
  path: string;
  global: LogSinkGlobalConfig;
}

export interface ResolveLogSinkInstanceOptions {
  configPath?: string;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  host?: LogSinkConfigHost;
  packageName?: string;
  serviceName?: string;
  workspaceRoot?: string;
}

export interface ResolvedLogSinkInstance {
  configPath?: string;
  dbPath: string;
  globalServices: string[];
  port?: number;
  /** Registry scope for the shared HTTP service backing this instance. */
  repositoryPath: string;
  /** Registry scope for a client process, isolated to its actual workspace. */
  processRepositoryPath: string;
  registeredName?: string;
  scope: LogSinkScope;
  workspaceRoot: string;
}

function requireConfigHost(host: LogSinkConfigHost | undefined): LogSinkConfigHost {
  if (!host) {
    throw new Error('LogSinkConfigHost must be provided via options.host.');
  }

  return host;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandHome(filePath: string, host: LogSinkConfigHost): string {
  if (filePath === '~') {
    return host.homedir();
  }

  if (filePath.startsWith('~/')) {
    return host.path.join(host.homedir(), filePath.slice(2));
  }

  return filePath;
}

function findNearestConfig(startPath: string, host: LogSinkConfigHost): string | undefined {
  let current = host.path.resolve(startPath);

  while (true) {
    const candidate = host.path.join(current, LOG_SINK_CONFIG_FILE_NAME);
    if (host.existsSync(candidate)) {
      return candidate;
    }

    const parent = host.path.dirname(current);
    if (parent === current) {
      return undefined;
    }

    current = parent;
  }
}

export function resolveLogSinkConfigPath(options: ResolveLogSinkInstanceOptions = {}): string | undefined {
  const host = requireConfigHost(options.host);
  const env = options.env ?? host.env;
  const explicitConfigPath = options.configPath ?? env.LOG_SINK_CONFIG;
  if (explicitConfigPath) {
    return host.path.resolve(expandHome(explicitConfigPath, host));
  }

  const cwd = options.cwd ?? options.workspaceRoot ?? host.cwd();
  const nearestConfigPath = findNearestConfig(cwd, host);
  if (nearestConfigPath) {
    return nearestConfigPath;
  }

  const homeConfigPath = host.path.join(host.homedir(), LOG_SINK_CONFIG_FILE_NAME);
  return host.existsSync(homeConfigPath) ? homeConfigPath : undefined;
}

function parsePort(value: unknown, configPath: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > 65535) {
    throw new LogSinkConfigError({
      message: `Invalid ${LOG_SINK_CONFIG_FILE_NAME} at ${configPath}: global.port must be a TCP port`,
    });
  }

  return value as number;
}

function parseServices(value: unknown, configPath: string): string[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new LogSinkConfigError({
      message: `Invalid ${LOG_SINK_CONFIG_FILE_NAME} at ${configPath}: global.services must be a string array`,
    });
  }

  const services = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new LogSinkConfigError({
        message: `Invalid ${LOG_SINK_CONFIG_FILE_NAME} at ${configPath}: global.services must only contain strings`,
      });
    }

    services.add(item.trim());
  }

  return Array.from(services);
}

export function loadLogSinkConfig(options: ResolveLogSinkInstanceOptions = {}): LogSinkConfig | undefined {
  const host = requireConfigHost(options.host);
  const configPath = resolveLogSinkConfigPath({ ...options, host });
  if (!configPath) {
    return undefined;
  }

  try {
    const rawConfig = host.readFileSync(configPath, 'utf-8');
    const parsed = parse(rawConfig);
    if (parsed == null) {
      return {
        path: configPath,
        global: { services: [] },
      };
    }

    if (!isRecord(parsed)) {
      throw new LogSinkConfigError({
        message: `Invalid ${LOG_SINK_CONFIG_FILE_NAME} at ${configPath}: root must be an object`,
      });
    }

    const globalConfig = parsed.global;
    if (globalConfig !== undefined && !isRecord(globalConfig)) {
      throw new LogSinkConfigError({
        message: `Invalid ${LOG_SINK_CONFIG_FILE_NAME} at ${configPath}: global must be an object`,
      });
    }

    return {
      path: configPath,
      global: {
        port: parsePort(globalConfig?.port, configPath),
        services: parseServices(globalConfig?.services, configPath),
      },
    };
  } catch (error) {
    if (error instanceof LogSinkConfigError) {
      throw error;
    }

    throw new LogSinkConfigError({
      message: `Failed to read ${LOG_SINK_CONFIG_FILE_NAME} at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
}

function resolveForcedScope(env: Readonly<Record<string, string | undefined>>): LogSinkScope | undefined {
  const rawScope = env.LOG_SINK_INSTANCE?.trim().toLowerCase();
  if (!rawScope) {
    return undefined;
  }

  if (rawScope === 'local' || rawScope === 'global') {
    return rawScope;
  }

  throw new LogSinkConfigError({ message: 'LOG_SINK_INSTANCE must be either "local" or "global"' });
}

function ensureGlobalDirectory(host: LogSinkConfigHost): string {
  const globalDir = resolveLogSinkGlobalDir(host);
  host.mkdirSync(globalDir, { recursive: true });
  return globalDir;
}

export function resolveLogSinkInstance(options: ResolveLogSinkInstanceOptions = {}): ResolvedLogSinkInstance {
  const host = requireConfigHost(options.host);
  const env = options.env ?? host.env;
  const workspaceRoot = options.workspaceRoot
    ? host.path.resolve(options.workspaceRoot)
    : resolveWorkspaceRoot(options.cwd ?? env.PROJECT_PATH ?? host.cwd(), host);
  const registeredName = options.packageName?.trim() || options.serviceName?.trim() || env.npm_package_name?.trim();
  const config = loadLogSinkConfig({ ...options, env, host, cwd: options.cwd ?? workspaceRoot, workspaceRoot });
  const globalServices = config?.global.services ?? [];
  const forcedScope = resolveForcedScope(env);
  // Keep existing .logsink.yaml registrations working after the package rename.
  const registeredGlobally =
    registeredName &&
    (globalServices.includes(registeredName) ||
      (registeredName === LOG_SINK_PACKAGE_NAME && globalServices.includes('@agimon-ai/log-sink-mcp')));
  const scope: LogSinkScope = forcedScope ?? (registeredGlobally ? 'global' : 'local');
  const repositoryPath = scope === 'global' ? ensureGlobalDirectory(host) : workspaceRoot;

  return {
    configPath: config?.path,
    dbPath: scope === 'global' ? resolveLogSinkGlobalDbPath(host) : resolveDefaultDbPath(workspaceRoot, host),
    globalServices,
    port: scope === 'global' ? config?.global.port : undefined,
    processRepositoryPath: workspaceRoot,
    registeredName,
    repositoryPath,
    scope,
    workspaceRoot,
  };
}
