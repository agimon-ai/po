// @scaffold-generated
/**
 * ProxyConfigService
 *
 * DESIGN PATTERNS:
 * - Service pattern for proxy configuration resolution
 * - Pure helper functions for validation and environment interpolation
 * - Fail fast with descriptive errors for invalid configuration
 *
 * CODING STANDARDS:
 * - Keep file-system reads scoped to the configured proxy directory
 * - Return concrete ProxyConfig objects to keep browser launchers simple
 * - Do not auto-load .env files; use process.env as provided by the caller
 *
 * AVOID:
 * - Storing proxy state on browser profiles
 * - Logging proxy credentials
 */

import type { Path } from 'effect';
import { parse as parseYaml } from 'yaml';

import type { ProxyConfig } from '../utils/proxyAuthExtension.js';

export const PROXY_CONFIG_DIR_ENV_VAR = 'BROWSE_TOOL_PROXY_CONFIG_DIR';

export type ProxyInput = ProxyConfig | true | undefined;

export interface ProxyResolutionOptions {
  proxy?: ProxyInput;
  profileName?: string;
  proxyConfigDir?: string;
  profilesDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface IProxyConfigService {
  resolve(options: ProxyResolutionOptions): Promise<ProxyConfig | undefined>;
  getProxyConfigDir(options?: Pick<ProxyResolutionOptions, 'proxyConfigDir' | 'profilesDir' | 'env'>): string;
}

export interface ProxyConfigHost {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  homedir(): string;
}
const PROXY_CONFIG_FILE_EXTENSION = '.yaml';
const SESSION_PROXY_NAME = 'session';
const DEFAULT_PROXY_NAME = 'default';
const ENV_REF_PATTERN = /\$\{([A-Z0-9_]+)\}/gi;

function getDefaultProfilesDir(
  env: Readonly<Record<string, string | undefined>>,
  paths: Pick<Path.Path, 'join'>,
  host: Pick<ProxyConfigHost, 'homedir'>,
): string {
  return env.PLAYWRIGHT_PROFILES_DIR || paths.join(host.homedir(), '.browse-tool', 'profiles');
}

function resolveProxyConfigDir(
  options: Pick<ProxyResolutionOptions, 'proxyConfigDir' | 'profilesDir' | 'env'>,
  paths: Pick<Path.Path, 'dirname' | 'join' | 'resolve'>,
  host: Pick<ProxyConfigHost, 'homedir'>,
): string {
  const env = options.env ?? {};
  const configuredDir = options.proxyConfigDir ?? env[PROXY_CONFIG_DIR_ENV_VAR];
  if (configuredDir) {
    return paths.resolve(configuredDir);
  }

  const profilesDir = options.profilesDir ?? getDefaultProfilesDir(env, paths, host);
  return paths.join(paths.dirname(paths.resolve(profilesDir)), 'proxy-config');
}

function assertSafeConfigName(name: string): void {
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new Error(`Invalid proxy config name: ${name}`);
  }
}

function getConfigPath(
  configDir: string,
  name: string,
  paths: Pick<Path.Path, 'isAbsolute' | 'relative' | 'resolve'>,
): string {
  assertSafeConfigName(name);
  const resolvedDir = paths.resolve(configDir);
  const configPath = paths.resolve(resolvedDir, `${name}${PROXY_CONFIG_FILE_EXTENSION}`);
  const relativePath = paths.relative(resolvedDir, configPath);
  if (relativePath.startsWith('..') || paths.isAbsolute(relativePath)) {
    throw new Error(`Proxy config path escapes configured directory: ${name}`);
  }
  return configPath;
}

function expandEnvRefs(value: string, env: Readonly<Record<string, string | undefined>>, filePath: string): string {
  return value.replace(ENV_REF_PATTERN, (_, envName: string) => {
    const envValue = env[envName];
    if (envValue === undefined) {
      throw new Error(`Missing environment variable "${envName}" referenced by proxy config ${filePath}`);
    }
    return envValue;
  });
}

async function readProxyConfigFile(
  configDir: string,
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  paths: Pick<Path.Path, 'isAbsolute' | 'relative' | 'resolve'>,
  host: Pick<ProxyConfigHost, 'readFile'>,
): Promise<ProxyConfig | undefined> {
  const filePath = getConfigPath(configDir, name, paths);
  const content = await host.readFile(filePath, 'utf8').catch((error: { readonly code?: string }) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (content === undefined) return undefined;

  const parsed = parseYaml(content) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Proxy config ${filePath} must be a YAML object`);
  }

  const source = parsed as Record<string, unknown>;
  const proxy: ProxyConfig = {
    server: readRequiredString(source, 'server', filePath, env),
  };
  const username = readOptionalString(source, 'username', filePath, env);
  const password = readOptionalString(source, 'password', filePath, env);
  const bypass = readOptionalString(source, 'bypass', filePath, env);

  if (username !== undefined) {
    proxy.username = username;
  }
  if (password !== undefined) {
    proxy.password = password;
  }
  if (bypass !== undefined) {
    proxy.bypass = bypass;
  }

  return proxy;
}

function readRequiredString(
  source: Record<string, unknown>,
  field: keyof ProxyConfig,
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const value = readOptionalString(source, field, filePath, env);
  if (!value) {
    throw new Error(`Proxy config ${filePath} must define a non-empty "${field}" string`);
  }
  return value;
}

function readOptionalString(
  source: Record<string, unknown>,
  field: keyof ProxyConfig,
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = source[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Proxy config ${filePath} field "${field}" must be a string`);
  }
  return expandEnvRefs(value, env, filePath);
}

function isProxyConfig(value: ProxyInput): value is ProxyConfig {
  return !!value && value !== true && typeof value === 'object';
}

export class ProxyConfigService implements IProxyConfigService {
  /** `defaults` apply when a call leaves the field unset. */
  constructor(
    private readonly defaults: Pick<ProxyResolutionOptions, 'proxyConfigDir' | 'profilesDir' | 'env'> = {},
    private readonly paths: Pick<Path.Path, 'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve'>,
    private readonly host: ProxyConfigHost,
  ) {}

  getProxyConfigDir(options: Pick<ProxyResolutionOptions, 'proxyConfigDir' | 'profilesDir' | 'env'> = {}): string {
    return resolveProxyConfigDir(this.withDefaults(options), this.paths, this.host);
  }

  async resolve(callOptions: ProxyResolutionOptions): Promise<ProxyConfig | undefined> {
    if (isProxyConfig(callOptions.proxy)) {
      return callOptions.proxy;
    }
    const options = this.withDefaults(callOptions);

    const env = options.env ?? {};
    const configDir = resolveProxyConfigDir(options, this.paths, this.host);

    if (options.profileName) {
      const profileProxy = await readProxyConfigFile(configDir, options.profileName, env, this.paths, this.host);
      if (profileProxy) {
        return profileProxy;
      }
    }

    if (options.proxy === true) {
      const sessionProxy = await readProxyConfigFile(configDir, SESSION_PROXY_NAME, env, this.paths, this.host);
      if (!sessionProxy) {
        throw new Error(
          `Proxy requested but ${getConfigPath(configDir, SESSION_PROXY_NAME, this.paths)} was not found`,
        );
      }
      return sessionProxy;
    }

    return readProxyConfigFile(configDir, DEFAULT_PROXY_NAME, env, this.paths, this.host);
  }

  private withDefaults<T extends Pick<ProxyResolutionOptions, 'proxyConfigDir' | 'profilesDir' | 'env'>>(
    options: T,
  ): T {
    return {
      ...options,
      proxyConfigDir: options.proxyConfigDir ?? this.defaults.proxyConfigDir,
      profilesDir: options.profilesDir ?? this.defaults.profilesDir,
      env: options.env ?? this.defaults.env,
    };
  }
}

export function resolveProxyConfig(
  options: ProxyResolutionOptions,
  paths: Pick<Path.Path, 'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve'>,
  host: ProxyConfigHost,
): Promise<ProxyConfig | undefined> {
  return new ProxyConfigService({}, paths, host).resolve(options);
}
