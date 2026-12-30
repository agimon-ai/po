/**
 * What an MCP tool result carries beyond its text, shared by this package's
 * Pi adapter (which attaches it as the result's details) and its web plugin
 * (which renders it). Wire JSON only: images ride Pi's own content blocks,
 * so they are not repeated here.
 */
import type { ContextToolWarning } from '@agimon-ai/po-core/contextApi';
import type { McpServerSnapshot } from '@agimon-ai/po-core/mcpStatus';
import type { CallToolResult } from '@modelcontextprotocol/server';

/** Shared browser/server payload validated by the mcp.apps.open wire schema. */
export interface McpAppOpenResult {
  leaseId: string;
  html: string;
  resourceUri: string;
  protocol: 'mcp' | 'openai';
  resourceMeta: Record<string, unknown>;
  tool: {
    name: string;
    description: string;
    inputSchema: { type: 'object'; [key: string]: unknown };
    _meta: Record<string, unknown>;
  };
  args: Record<string, unknown>;
  result: { content: unknown[]; structuredContent?: unknown; _meta?: Record<string, unknown>; isError?: boolean };
  state: unknown;
  readOnly: boolean;
}

/** Private presentation payload, never appended to model content. */
export interface McpAppPresentation {
  version: 1;
  resourceUri?: string;
  protocol?: 'mcp' | 'openai';
  result: CallToolResult;
}
export type McpResultBlock =
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name: string; title?: string; description?: string; mimeType?: string }
  | { type: 'resource'; uri: string; mimeType?: string; text?: string; blob?: string }
  | { type: 'structured'; value: Record<string, unknown> };

export interface McpToolDetails {
  server: string;
  tool: string;
  /** Present only when the downstream result carried something beyond text and images. */
  blocks?: McpResultBlock[];
  app?: McpAppPresentation;
}

export const MCP_SESSION_AUTH_STATUS_KEY = 'po-mcp-session-auth';

/** Whether destructive MCP tools run without asking in this session, and why. */
export const MCP_SESSION_APPROVAL_STATUS_KEY = 'po-mcp-session-approval';

export interface McpSessionApprovalStatus {
  /** The host setting in Po's MCP settings. */
  host: boolean;
  /** This session's toggle, set with `/mcp approve on|off`. */
  session: boolean;
}

export function formatMcpSessionApprovalStatus(status: McpSessionApprovalStatus): string {
  return JSON.stringify({ host: status.host, session: status.session });
}

/** Strict: anything but exactly two booleans is unreadable, so the panel never shows a guessed state. */
export function parseMcpSessionApprovalStatus(raw: string | undefined): McpSessionApprovalStatus | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== 'host' || keys[1] !== 'session') return undefined;
  if (typeof record.host !== 'boolean' || typeof record.session !== 'boolean') return undefined;
  return { host: record.host, session: record.session };
}

const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'gu');
const MAX_SESSION_AUTH_SERVERS = 128;
const MAX_AUTHORIZATION_URL_LENGTH = 8192;
const MAX_SERVER_TOOLS = 512;
const MAX_TOOL_NAME_LENGTH = 256;
const MAX_MISSING_SECRETS = 64;
const SECRET_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
export const SESSION_AUTH_STATES = [
  'not-connected',
  'connecting',
  'connected',
  'degraded',
  'needs-auth',
  'failed',
  'closed',
  'disabled',
] as const;
export type McpSessionAuthState = (typeof SESSION_AUTH_STATES)[number];

function isSessionAuthState(value: unknown): value is McpSessionAuthState {
  return SESSION_AUTH_STATES.some((state) => state === value);
}

export const MCP_OAUTH_CALLBACK_MODES = ['loopback', 'hub', 'configured', 'non-interactive'] as const;
export type McpOAuthCallbackMode = (typeof MCP_OAUTH_CALLBACK_MODES)[number];

function isOAuthCallbackMode(value: unknown): value is McpOAuthCallbackMode {
  return MCP_OAUTH_CALLBACK_MODES.some((mode) => mode === value);
}

export interface McpSessionAuthStatusItem {
  readonly management?: McpServerManagement;
  readonly oauthEligible?: boolean;
  readonly oauthAuthorized?: boolean;
  readonly callbackMode?: McpOAuthCallbackMode;
  readonly name: string;
  readonly state: McpSessionAuthState;
  readonly authorizationUrl?: string;
  /** Available tools and their estimated direct-schema cost, not a second context inventory. */
  readonly tools?: readonly McpSessionReachableTool[];
  /** `${vault:NAME}` secrets the server is waiting for. Names only, never values. */
  readonly missingSecrets?: readonly string[];
}

export interface McpSessionReachableTool {
  /** Original downstream name, used with the configured server for detail lookup. */
  readonly name: string;
  /** Actual registered name. Optional for older live-session status producers. */
  readonly piName?: string;
  readonly tokens?: number;
}

/** A session's view of one reachable tool: what the dialog shows when a row is opened. */
export interface McpSessionToolDetail {
  readonly server: string;
  readonly tool: string;
  readonly piName: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly tokens: number;
  readonly warnings?: readonly ContextToolWarning[];
  readonly _meta?: Record<string, unknown>;
}

export type McpSessionServerList = {
  enabled?: boolean;
  environmentId?: string;
  environmentLabel?: string;
  servers: Pick<McpSessionAuthStatusItem, 'name' | 'state' | 'tools' | 'oauthEligible'>[];
};

/** Session route for one reachable tool's description and schema. */
export const MCP_SESSION_TOOL_API_PATH = '/tool';
export const MCP_SESSION_TOOL_SERVER_QUERY = 'server';
export const MCP_SESSION_TOOL_NAME_QUERY = 'tool';
/** Session route that stores a `${vault:NAME}` secret the session reported missing. */
export const MCP_SESSION_SECRETS_API_PATH = '/secrets';

/** Body of the session secrets route. The value is sent once and never echoed back. */
export interface McpSupplySecretRequest {
  server: string;
  name: string;
  value: string;
}

export interface McpSupplySecretResult {
  server: string;
  name: string;
}

interface McpSessionServerStatusSource {
  readonly management?: McpServerManagement;
  readonly oauthEligible?: boolean;
  readonly oauthAuthorized?: boolean;
  readonly callbackMode?: string;
  readonly name: string;
  readonly state: string;
  readonly authorizationUrl?: unknown;
  readonly tools?: readonly {
    readonly toolName: string;
    readonly piName?: string;
    readonly active: boolean;
    readonly tokens?: number;
  }[];
  readonly missingSecrets?: readonly string[];
}

/** Keeps servers visible before discovery and after failures, without diagnostics or credentials. */
export function formatMcpSessionAuthStatus<T extends McpSessionServerStatusSource>(
  servers: readonly T[],
): string | undefined {
  const items: McpSessionAuthStatusItem[] = servers.flatMap((server) => {
    if (!isSessionAuthState(server.state)) return [];
    const tools = (server.tools ?? [])
      .filter((tool) => tool.active && isToolName(tool.toolName))
      .map((tool): McpSessionReachableTool => ({
        name: tool.toolName,
        ...(isToolName(tool.piName) ? { piName: tool.piName } : {}),
        ...(isTokenCount(tool.tokens) ? { tokens: tool.tokens } : {}),
      }))
      .slice(0, MAX_SERVER_TOOLS);
    const missingSecrets = (server.missingSecrets ?? []).filter(isSecretName).slice(0, MAX_MISSING_SECRETS);
    const item: McpSessionAuthStatusItem = {
      name: server.name,
      state: server.state,
      ...(isServerManagement(server.management) ? { management: server.management } : {}),
      ...(typeof server.oauthEligible === 'boolean' ? { oauthEligible: server.oauthEligible } : {}),
      ...(typeof server.oauthAuthorized === 'boolean' ? { oauthAuthorized: server.oauthAuthorized } : {}),
      ...(isOAuthCallbackMode(server.callbackMode) ? { callbackMode: server.callbackMode } : {}),
      ...(isAuthorizationUrl(server.authorizationUrl) ? { authorizationUrl: server.authorizationUrl } : {}),
      ...(tools.length === 0 ? {} : { tools }),
      ...(missingSecrets.length === 0 ? {} : { missingSecrets }),
    };
    return [item];
  });
  return items.length === 0 ? undefined : JSON.stringify(items);
}

/** Reads the live-session status defensively. Empty is the browser's active-session clear value. */
export function parseMcpSessionAuthStatus(raw: string | undefined): McpSessionAuthStatusItem[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  try {
    const value: unknown = JSON.parse(raw.replace(ANSI_ESCAPE_PATTERN, ''));
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SESSION_AUTH_SERVERS) return undefined;

    const names = new Set<string>();
    for (const item of value) {
      if (!isSessionAuthStatusItem(item) || names.has(item.name)) return undefined;
      names.add(item.name);
    }
    return value;
  } catch {
    return undefined;
  }
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 32 || (codePoint >= 127 && codePoint <= 159))) return true;
  }
  return false;
}

function isAuthorizationUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_AUTHORIZATION_URL_LENGTH || hasControlCharacter(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

function isToolName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= MAX_TOOL_NAME_LENGTH &&
    !hasControlCharacter(value)
  );
}

function isSecretName(value: unknown): value is string {
  return typeof value === 'string' && SECRET_NAME_PATTERN.test(value);
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isReachableTool(value: unknown): value is McpSessionReachableTool {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every((key) => key === 'name' || key === 'piName' || key === 'tokens') &&
    isToolName(record.name) &&
    (!('piName' in record) || isToolName(record.piName)) &&
    (!('tokens' in record) || isTokenCount(record.tokens))
  );
}

function isServerManagement(value: unknown): value is McpServerManagement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every((key) => ['owner', 'canEdit', 'canRemove', 'revision', 'target', 'kind'].includes(key)) &&
    ['host', 'repository', 'read-only'].includes(String(record.owner)) &&
    typeof record.canEdit === 'boolean' &&
    typeof record.canRemove === 'boolean' &&
    (!('revision' in record) || (typeof record.revision === 'string' && /^[a-f0-9]{64}$/u.test(record.revision))) &&
    (!('target' in record) ||
      (typeof record.target === 'string' && record.target.length <= 2048 && !hasControlCharacter(record.target))) &&
    (!('kind' in record) || record.kind === 'local' || record.kind === 'remote') &&
    (!(record.canEdit || record.canRemove) || (record.owner !== 'read-only' && typeof record.revision === 'string'))
  );
}

function isSessionAuthStatusItem(value: unknown): value is McpSessionAuthStatusItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every(
      (key) =>
        key === 'management' ||
        key === 'name' ||
        key === 'state' ||
        key === 'authorizationUrl' ||
        key === 'tools' ||
        key === 'missingSecrets' ||
        key === 'oauthEligible' ||
        key === 'oauthAuthorized' ||
        key === 'callbackMode',
    ) &&
    (!('management' in record) || isServerManagement(record.management)) &&
    (!('oauthEligible' in record) || typeof record.oauthEligible === 'boolean') &&
    (!('oauthAuthorized' in record) || typeof record.oauthAuthorized === 'boolean') &&
    (!('callbackMode' in record) || isOAuthCallbackMode(record.callbackMode)) &&
    (!('missingSecrets' in record) ||
      (Array.isArray(record.missingSecrets) &&
        record.missingSecrets.length <= MAX_MISSING_SECRETS &&
        record.missingSecrets.every(isSecretName))) &&
    (!('authorizationUrl' in record) || isAuthorizationUrl(record.authorizationUrl)) &&
    (!('tools' in record) ||
      (Array.isArray(record.tools) &&
        record.tools.length <= MAX_SERVER_TOOLS &&
        record.tools.every(isReachableTool))) &&
    typeof record.name === 'string' &&
    record.name.trim() !== '' &&
    !hasControlCharacter(record.name) &&
    isSessionAuthState(record.state)
  );
}

/** Hub API paths for repository-scoped MCP management. */
export const MCP_REPOSITORY_API_PATH = '/repository';
export const MCP_DISCOVERY_API_PATH = '/repository/discover';
export const MCP_AUTHORIZATION_API_PATH = '/repository/authorize';
/** Stores one key a configured server asks for, without a session. */
export const MCP_REPOSITORY_SECRETS_API_PATH = '/repository/secrets';
/** The repository every route is asked about, and the flow segment the two flow routes carry. */
export const MCP_REPOSITORY_ID_QUERY = 'repositoryId';
export const MCP_FLOW_ID_PARAM = 'flowId';
/** Adds one server to the repository's `.mcp.json` or to the person's own config. */
export const MCP_SERVERS_API_PATH = '/servers';
/** Lists the servers in the person's own config. */
export const MCP_HOST_SERVERS_API_PATH = '/servers/host';
/** Reads and saves Po-wide MCP preferences. */
export const MCP_SETTINGS_API_PATH = '/settings';

/** Host-reported MCP capabilities. Absent on older hosts. */
export interface McpHostCapabilities {
  /** Whether this host can run local command (stdio) MCP servers. */
  readonly localCommands: boolean;
  /** Whether removing a saved server notifies live sessions immediately. */
  readonly liveRemoval: boolean;
}

/** Po-wide MCP preferences. The PUT body is `{ autoApproveDestructiveTools }`. */
export interface McpHostSettingsView {
  /** Destructive MCP tools run without asking in every session. */
  autoApproveDestructiveTools: boolean;
  capabilities?: McpHostCapabilities;
}

/** Where a new server is written. */
export type McpServerScope = 'repository' | 'host';

/** Scope values on the host settings API. */
export type McpServerWireScope = 'repository' | 'host';

/** The scope as the wire carries it. */
export function mcpScopeToWire(scope: McpServerScope): McpServerWireScope {
  return scope;
}

/**
 * Which workspace file a repository-scope write goes to. Never a path: the hub resolves a plugin id
 * against the repository's live plugins and refuses one whose `.mcp.json` is not writable.
 */
export type McpServerTarget = { kind: 'repository' } | { kind: 'plugin'; pluginId: string };

/** A target the workspace add dialog can offer, with the plugin's display name. */
export type McpServerTargetOption = { kind: 'repository' } | { kind: 'plugin'; pluginId: string; pluginName: string };

/** Where a server's winning definition lives, as a label. Never a file path. */
export type McpServerSource =
  | { kind: 'repository' }
  | { kind: 'host' }
  | { kind: 'plugin'; pluginId: string; pluginName: string }
  | { kind: 'upstream' };

/** One `mcpServers` entry, in the shape Po already reads. */
export type McpServerEntry =
  | { type: 'http'; url: string; headers?: Record<string, string> }
  | { command: string; args: string[]; env?: Record<string, string> };

export interface McpAddServerRequest {
  environmentId?: string;
  scope: McpServerScope;
  /** Required for the repository scope. */
  repositoryId?: string;
  /** Repository scope only. Omitted means the repository's own `.mcp.json`. */
  target?: McpServerTarget;
  name: string;
  entry: McpServerEntry;
  /** A local command runs with the person's permissions, so the server asks for this confirmation too. */
  trusted?: boolean;
  /**
   * Header names (remote) or env names (local) whose values are kept in Po's vault. The config
   * gets `${vault:<name>-<field>}` in their place.
   */
  secretFields?: string[];
}

export interface McpAddServerResult {
  scope: McpServerWireScope;
  name: string;
}

/** One server in a config file, as the settings page lists it. Credentials and environment never leave the hub. */
/** Saved ownership, never a caller-supplied file path or credential scope. */
export interface McpServerManagement {
  owner: 'host' | 'repository' | 'plugin' | 'read-only';
  /** Where the winning definition lives. Present in the repository catalog. */
  source?: McpServerSource;
  /** Why a definition cannot be changed here, when its source is known. */
  readOnlyReason?: string;
  /** Safe edit prefill only. Header/env values and local arguments are never returned. */
  target?: string;
  kind?: 'local' | 'remote';
  canEdit: boolean;
  canRemove: boolean;
  revision?: string;
}

export interface McpMutateServerRequest {
  scope: McpServerScope;
  repositoryId?: string;
  /** Repository scope only: required for a plugin-owned definition, omitted for the repository's `.mcp.json`. */
  target?: McpServerTarget;
  name: string;
  revision: string;
  /** Edit only. Headers/env merge. Omitted args preserve saved args; changing args requires a credential decision. */
  entry?: McpServerEntry;
  trusted?: boolean;
}

export interface McpMutateServerResult extends McpAddServerResult {
  credentialsPreserved: true;
  /** True after a removal: live sessions whose copy came from that file drop the server's tools. */
  liveSessionsChanged: boolean;
  /**
   * True when the change reaches agents only after `po sync`. False on a host whose sessions read the saved
   * config themselves, where no agent config is generated.
   */
  syncRequired: boolean;
  /** Host removal can expose different definitions in different repositories. */
  shadowedDefinition: 'present' | 'possible' | 'none';
}

export interface McpConfiguredServer {
  management?: McpServerManagement;
  name: string;
  kind: 'remote' | 'local';
  /** The URL, or the command without its arguments. */
  target: string;
}

export interface McpHostServers {
  servers: McpConfiguredServer[];
}

export type McpRepositoryServerState =
  | 'not-connected'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'needs-auth'
  | 'failed'
  | 'closed';

export interface McpRepositoryTool {
  name: string;
  piName: string;
  description?: string;
}

export interface McpSessionSignIn {
  environmentId: string;
  grant?: McpSignInGrant;
  fallback?: McpSignInGrant;
  confirmation?: string;
  uncertainty?: 'refresh' | 'run';
}
export interface McpSignInGrant {
  issuer?: string;
  environmentId: string;
  holderId: string;
  holder: 'device' | 'account';
  generation: number;
  revision: number;
  verifiedIdentity?: { issuer: string; subject: string };
}
export interface McpRepositoryServer {
  oauthEligible?: boolean;
  signIn?: { environmentId: string; grant: McpSignInGrant; fallback?: McpSignInGrant; confirmation?: string };
  /** Also signals support for guarded credential requests. Not inferred from editability. */
  pluginOwner?: NonNullable<McpServerSnapshot['pluginOwner']>;
  management?: McpServerManagement;
  name: string;
  state: McpRepositoryServerState;
  source: 'cached' | 'live' | 'configured';
  credentialPresent: boolean;
  tools: McpRepositoryTool[];
  error?: string;
  /** Keys the server's config asks for that Po's vault cannot answer for its destination. Absent without a vault. */
  missingSecrets?: string[];
}

/** Body of the repository secrets route. The value is sent once and never echoed back. */
export interface McpRepositorySecretRequest {
  environmentId?: string;
  expectedPluginOwner?: NonNullable<McpServerSnapshot['pluginOwner']>;
  repositoryId: string;
  serverName: string;
  name: string;
  value: string;
}

export interface McpRepositoryCatalog {
  repositoryId: string;
  sync: {
    fresh: boolean;
    reasons: string[];
  };
  servers: McpRepositoryServer[];
  droppedServers: string[];
  diagnostics: string[];
  /** Files a new server can be written to from this workspace: its `.mcp.json`, then each writable plugin. */
  targets?: McpServerTargetOption[];
}

export type McpAuthorizationStatus = 'starting' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'expired';

export interface McpAuthorizationFlow {
  environmentId?: string;
  id: string;
  repositoryId: string;
  serverName: string;
  status: McpAuthorizationStatus;
  authorizationUrl?: string;
  error?: string;
  expiresAt: number;
}
