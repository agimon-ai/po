/**
 * Network configuration utilities
 *
 * Centralizes default host and port handling for browse-tool services and clients.
 */

/** Default host used by browse-tool HTTP services */
export const DEFAULT_MCP_HOST = 'localhost';

/**
 * Environment variable keys used by browse-tool for server binding.
 */
export const MCP_HOST_ENV = 'PLAYWRIGHT_HOST';
export const MCP_PORT_ENV = 'PLAYWRIGHT_PORT';

/** Network configuration for browse-tool */
export interface PlaywrightNetworkConfig {
  /** Host name to bind the HTTP server to */
  host: string;
  /** Port to bind the HTTP server to */
  port: number;
}

/**
 * Returns the configured host for browse-tool.
 */
export function getPlaywrightHost(env: Readonly<Record<string, string | undefined>> = {}): string {
  const envHost = env[MCP_HOST_ENV];
  return envHost?.trim() || DEFAULT_MCP_HOST;
}

/**
 * Returns the configured port for browse-tool.
 */
export function getPlaywrightPort(env: Readonly<Record<string, string | undefined>> = {}): number {
  const envPort = env[MCP_PORT_ENV];

  if (!envPort) {
    throw new Error('An explicit PLAYWRIGHT_PORT is required');
  }

  const parsed = Number.parseInt(envPort, 10);
  if (Number.isNaN(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid ${MCP_PORT_ENV} value: ${envPort}`);
  }

  return parsed;
}

/**
 * Resolve full network config from environment and optional overrides.
 */
export function getPlaywrightNetworkConfig(
  overrides: Partial<PlaywrightNetworkConfig> = {},
  env: Readonly<Record<string, string | undefined>> = {},
): PlaywrightNetworkConfig {
  const resolvedHost = overrides.host ?? getPlaywrightHost(env);
  const resolvedPort = overrides.port ?? getPlaywrightPort(env);
  return {
    host: resolvedHost,
    port: resolvedPort,
  };
}

/**
 * Build a base URL for the server from host + port.
 */
export function buildPlaywrightBaseUrl(
  hostOrConfig?: string | PlaywrightNetworkConfig,
  maybePort?: number,
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  const host = typeof hostOrConfig === 'string' ? hostOrConfig : (hostOrConfig?.host ?? getPlaywrightHost(env));
  const port =
    hostOrConfig && typeof hostOrConfig !== 'string' ? hostOrConfig.port : (maybePort ?? getPlaywrightPort(env));
  const clientHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return `http://${clientHost}:${port}`;
}
