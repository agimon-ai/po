import { AGENT_PLUGIN_MCP_SCHEMA_URL, type PoMcpAgentPluginProjectionSource } from '@agimon-ai/po-core/mcpProjection';
/** Pure Agent Plugin MCP normalisation. */
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

type PluginPath = Pick<Path.Path, 'relative' | 'sep' | 'isAbsolute' | 'join' | 'dirname' | 'basename' | 'resolve'>;

/** Same token grammar as node:http `validateHeaderName` (RFC 9110 tchar). */
const HTTP_TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/u;
/** Same rejected characters as node:http `validateHeaderValue`. */
const INVALID_HEADER_VALUE_CHARACTER = /[^\t\x20-\x7e\x80-\xff]/u;
const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_ADDRESS = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`, 'u');

function isIPv4(value: string): boolean {
  return IPV4_ADDRESS.test(value);
}

export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIRECTORY_MODE = 0o700;
export const RESERVED_ENVIRONMENT_KEYS = new Set(['PLUGIN_ROOT', 'PLUGIN_DATA']);
export const PROXY_SERVER_ALIASES = new Set(['mcp-proxy', 'agiflow-proxy']);

export type JsonObject = Record<string, unknown>;

export interface AgentPluginMcpConfigSource {
  path: string;
  format: 'internal';
  cacheKey: string;
}

export interface NormalizedAgentPluginMcpSource {
  /** Owner-only, content-addressed layer that bypasses Claude env interpolation. */
  configSource?: AgentPluginMcpConfigSource;
  /** Claude-compatible definitions for an external merged config. */
  claudeConfig: { mcpServers: Record<string, JsonObject> };
  serverNames: string[];
  droppedServers: string[];
  diagnostics: string[];
}

export interface NormalizeAgentPluginMcpOptions {
  stagingDirectory: string;
  /** Empty and absent lists both mean keep every server. */
  allowedServers?: readonly string[];
  /** Po strips nested wrappers; external-only callers may opt out. */
  stripProxyWrappers?: boolean;
}

export interface NormalizedServer {
  internal: JsonObject;
  claude: JsonObject;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function onlyKeys(value: JsonObject, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected) throw new Error(`${label} contains unsupported field "${unexpected}"`);
}

export function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

export function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
  return value.map((item, index) => {
    if (typeof item !== 'string') throw new Error(`${label}[${index}] must be a string`);
    return item;
  });
}

function optionalStringRecord(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`${label} must be an object of string values`);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (typeof item !== 'string') throw new Error(`${label}.${key} must be a string`);
      return [key, item];
    }),
  );
}

export function expandPluginPlaceholders(value: string, pluginRoot: string, pluginDataDirectory: string): string {
  // The portable contract is a single, non-recursive replacement pass. An
  // unrecognised placeholder remains literal and mcp-proxy must not reinterpret it.
  return value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/gu, (placeholder) =>
    placeholder === '${PLUGIN_ROOT}' ? pluginRoot : pluginDataDirectory,
  );
}

export function isInside(path: PluginPath, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function normalizeEnvironment(
  path: PluginPath,
  value: unknown,
  pluginRoot: string,
  pluginDataDirectory: string,
): Record<string, string> {
  const declared = optionalStringRecord(value, 'env') ?? {};
  for (const key of Object.keys(declared)) {
    const reservedKey = path.sep === '\\' ? key.toUpperCase() : key;
    if (RESERVED_ENVIRONMENT_KEYS.has(reservedKey)) {
      throw new Error(`env key "${key}" is reserved by Agent Plugins`);
    }
  }
  return {
    ...Object.fromEntries(
      Object.entries(declared).map(([key, item]) => [
        key,
        expandPluginPlaceholders(item, pluginRoot, pluginDataDirectory),
      ]),
    ),
    PLUGIN_ROOT: pluginRoot,
    PLUGIN_DATA: pluginDataDirectory,
  };
}

function isLoopbackHost(hostname: string): boolean {
  const bareHostname = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (bareHostname.toLowerCase() === 'localhost') return true;
  if (isIPv4(bareHostname)) return bareHostname.split('.')[0] === '127';
  return bareHostname === '::1';
}

export function normalizeUrl(value: unknown): string {
  const raw = nonEmptyString(value, 'url');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('url must be an absolute HTTP(S) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('url must use http or https');
  }
  if (parsed.username || parsed.password) throw new Error('url must not contain user information');
  if (parsed.hash) throw new Error('url must not contain a fragment');
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('non-loopback MCP URLs must use https');
  }
  return raw;
}

export function normalizeHeaders(value: unknown): Record<string, string> | undefined {
  const headers = optionalStringRecord(value, 'headers');
  if (!headers) return undefined;
  const seen = new Set<string>();
  for (const [name, item] of Object.entries(headers)) {
    const canonical = name.toLowerCase();
    if (seen.has(canonical)) throw new Error(`headers contain duplicate name "${name}"`);
    seen.add(canonical);
    if (!HTTP_TOKEN.test(name) || INVALID_HEADER_VALUE_CHARACTER.test(item)) {
      throw new Error(`header "${name}" is invalid`);
    }
  }
  return headers;
}

export function stagedInternalPath(
  path: PluginPath,
  source: PoMcpAgentPluginProjectionSource,
  contents: string,
  stagingDirectory: string,
): string {
  const digest = sha256([source.sourceId, source.contentDigest, contents].join('\0')).slice(0, 20);
  return path.join(stagingDirectory, `agent-plugin-mcp-${digest}.internal.json`);
}

export function emptyResult(diagnostic: string): NormalizedAgentPluginMcpSource {
  return {
    claudeConfig: { mcpServers: {} },
    serverNames: [],
    droppedServers: [],
    diagnostics: [diagnostic],
  };
}

export function sourceLabel(source: PoMcpAgentPluginProjectionSource): string {
  return `Agent Plugin MCP source "${source.sourceId}"`;
}

/** Checks the projection identity before any file is touched. */
export function assertProjectionSource(path: PluginPath, source: PoMcpAgentPluginProjectionSource): void {
  if (source.mcpSchemaUrl !== AGENT_PLUGIN_MCP_SCHEMA_URL) {
    throw new Error(`unsupported schema "${String(source.mcpSchemaUrl)}"`);
  }
  if (!path.isAbsolute(source.pluginRoot) || !path.isAbsolute(source.pluginDataDirectory)) {
    throw new Error('pluginRoot and pluginDataDirectory must be absolute');
  }
}

export function assertRootConfigPath(path: PluginPath, configPath: string, pluginRoot: string): void {
  if (path.dirname(configPath) !== pluginRoot || path.basename(configPath) !== 'mcp.json') {
    throw new Error('portable plugin config must be root mcp.json');
  }
}

/** Verifies the digest and document shape of the raw mcp.json bytes; returns its server map. */
export function parseMcpDocument(
  source: PoMcpAgentPluginProjectionSource,
  bytes: Uint8Array,
  label: string,
): Record<string, unknown> {
  const digest = sha256(bytes);
  if (digest !== source.contentDigest) throw new Error('content digest does not match the projection');
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
  if (!isObject(parsed)) throw new Error('document must be an object');
  onlyKeys(parsed, ['$schema', 'mcpServers'], label);
  if (parsed.$schema !== source.mcpSchemaUrl) throw new Error('$schema does not match the projected schema');
  if (!isObject(parsed.mcpServers)) throw new Error('mcpServers must be an object');
  return parsed.mcpServers;
}

/** Whether a declared server is skipped (empty name), dropped by the allowlist or wrapper rule, or normalised. */
export function serverDisposition(name: string, options: NormalizeAgentPluginMcpOptions): 'empty' | 'dropped' | 'keep' {
  if (!name) return 'empty';
  const allowed = options.allowedServers;
  const keepAll = !allowed || allowed.length === 0;
  const stripProxyWrappers = options.stripProxyWrappers ?? true;
  if ((!keepAll && !allowed.includes(name)) || (stripProxyWrappers && PROXY_SERVER_ALIASES.has(name))) return 'dropped';
  return 'keep';
}

export function emptyServerDiagnostic(label: string): string {
  return `${label} contains an empty server name; that entry was skipped.`;
}

export function skippedServerDiagnostic(label: string, name: string, error: unknown): string {
  return `${label} skipped server "${name}": ${error instanceof Error ? error.message : String(error)}`;
}

export function disabledResult(label: string, error: unknown): NormalizedAgentPluginMcpSource {
  return emptyResult(`${label} was disabled: ${error instanceof Error ? error.message : String(error)}`);
}

/** The declared transport of one server; stdio declarations are also checked for unsupported fields. */
export function serverType(raw: unknown, name: string): string {
  if (!isObject(raw)) throw new Error('definition must be an object');
  const type = nonEmptyString(raw.type, 'type');
  if (type === 'stdio') onlyKeys(raw, ['type', 'command', 'args', 'env', 'cwd'], `server "${name}"`);
  return type;
}

export function stdioServer(
  name: string,
  config: { command: string; args?: string[]; env: Record<string, string>; cwd: string },
): NormalizedServer {
  return {
    internal: { name, transport: 'stdio', config },
    claude: { type: 'stdio', ...config },
  };
}

/** A streamable-http or sse server; any other type is unsupported. */
export function remoteServer(raw: JsonObject, name: string, type: string): NormalizedServer {
  if (type === 'streamable-http' || type === 'sse') {
    onlyKeys(raw, ['type', 'url', 'headers'], `server "${name}"`);
    const url = normalizeUrl(raw.url);
    const headers = normalizeHeaders(raw.headers);
    const transport = type === 'streamable-http' ? 'http' : 'sse';
    const config = { url, ...(headers ? { headers } : {}) };
    return {
      internal: { name, transport, config },
      claude: { type: transport, ...config },
    };
  }
  throw new Error(`unsupported transport type "${type}"`);
}

export function stagedContents(internalServers: Record<string, JsonObject>): string {
  return `${JSON.stringify({ mcpServers: internalServers }, null, 2)}\n`;
}

export function stagedCacheKey(source: PoMcpAgentPluginProjectionSource, configPath: string, contents: string): string {
  return sha256(['agent-plugin-v1', source.sourceId, source.contentDigest, configPath, contents].join('\0'));
}

/** The containment base and expanded path of a declared cwd, or undefined when the plugin root is the default. */
export function workingDirectoryCandidate(
  path: PluginPath,
  declared: unknown,
  pluginRoot: string,
  pluginDataDirectory: string,
): { base: string; candidate: string } | undefined {
  if (declared === undefined) return undefined;
  const cwd = nonEmptyString(declared, 'cwd');
  if (cwd.startsWith('./')) return { base: pluginRoot, candidate: path.resolve(pluginRoot, cwd) };
  const expanded = expandPluginPlaceholders(cwd, pluginRoot, pluginDataDirectory);
  if (cwd === '${PLUGIN_ROOT}' || cwd.startsWith('${PLUGIN_ROOT}/')) {
    return { base: pluginRoot, candidate: path.resolve(expanded) };
  }
  if (cwd === '${PLUGIN_DATA}' || cwd.startsWith('${PLUGIN_DATA}/')) {
    return { base: pluginDataDirectory, candidate: path.resolve(expanded) };
  }
  throw new Error('cwd must start with ./, ${PLUGIN_ROOT}, or ${PLUGIN_DATA}');
}

/** Rejects a command that is neither a bare executable name nor a ./ path; true when it must be resolved. */
export function isPluginRelativeCommand(command: string): boolean {
  if (command.startsWith('./')) return true;
  if (command === '.' || command === '..' || /[\s/\\]/u.test(command)) {
    throw new Error('command must be a bare executable name or a ./ path inside the plugin');
  }
  return false;
}
