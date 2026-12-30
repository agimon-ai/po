/**
 * Shared TypeScript Types
 *
 * DESIGN PATTERNS:
 * - Type-first development
 * - Interface segregation
 *
 * CODING STANDARDS:
 * - Export all shared types from this file
 * - Use descriptive names for types and interfaces
 */

import type {
  CallToolResult,
  GetPromptResult,
  ReadResourceResult,
  ServerCapabilities,
} from '@modelcontextprotocol/client';
import type { z } from 'zod';

/**
 * Tool definition for MCP
 * @property name - The unique name of the tool
 * @property description - Human-readable description of what the tool does
 * @property inputSchema - JSON Schema defining the tool's input parameters
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/**
 * Base tool interface following MCP SDK patterns
 * @template TInput - The type of input the tool accepts
 */
export interface Tool<TInput = unknown> {
  getDefinition(): ToolDefinition | Promise<ToolDefinition>;
  getInputSchema(): z.ZodObject<z.ZodRawShape>;
  execute(input: TInput): Promise<CallToolResult>;
}

/**
 * Transport mode constants
 */
export const TRANSPORT_MODE = {
  STDIO: 'stdio',
  HTTP: 'http',
  SSE: 'sse',
} as const;

/**
 * Transport mode type derived from TRANSPORT_MODE constants
 */
export type TransportMode = (typeof TRANSPORT_MODE)[keyof typeof TRANSPORT_MODE];

/**
 * How mcp-proxy exposes downstream MCP tools.
 */
export type ProxyMode = 'meta' | 'flat' | 'search' | 'group';

/**
 * Transport configuration options
 * @property mode - The transport mode to use (stdio, http, or sse)
 * @property port - Port number for HTTP/SSE modes (not used for STDIO)
 * @property host - Host address for HTTP/SSE modes (not used for STDIO)
 */
export interface TransportConfig {
  mode: TransportMode;
  port: number;
  host?: string;
}

/**
 * Base interface for all transport handlers
 */
export interface TransportHandler {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * HTTP transport specific types
 */
export interface HttpTransportHandler extends TransportHandler {
  getPort(): number;
  getHost(): string;
}

/**
 * Runtime state persisted for HTTP mcp-proxy instances.
 * @property serverId - Unique mcp-proxy server identifier
 * @property host - Host bound by the HTTP transport
 * @property port - Port bound by the HTTP transport
 * @property transport - Transport mode for the runtime record
 * @property shutdownToken - Secret token required for admin shutdown requests
 * @property startedAt - ISO timestamp when the runtime started
 * @property pid - Process ID of the running mcp-proxy process
 * @property configPath - Optional path to the config file used to start the server
 */
export interface RuntimeStateRecord {
  resourceKey?: string;
  processLeaseId?: string;
  serverId: string;
  host: string;
  port: number;
  transport: 'http';
  shutdownToken: string;
  startedAt: string;
  pid: number;
  configPath?: string;
  runtimeLifecycle?: RuntimeLifecycle;
}

/**
 * Internal lifecycle policy for HTTP runtimes.
 * - manual: runtime is stopped only by explicit stop/admin shutdown.
 * - stdio-http-managed: runtime may be stopped after the last stdio-http bridge exits.
 */
export type RuntimeLifecycle = 'manual' | 'stdio-http-managed';

/**
 * Optional admin settings for HTTP transport lifecycle actions.
 * @property serverId - Server identifier surfaced via health responses
 * @property shutdownToken - Secret token accepted by the admin shutdown endpoint
 * @property onShutdownRequested - Callback invoked after a valid shutdown request is received
 * @property idleShutdownMs - Shut down after this long with no sessions and no requests (0 or absent disables it)
 */
export interface HttpTransportAdminOptions {
  serverId?: string;
  shutdownToken?: string;
  onShutdownRequested?: () => Promise<void>;
  runtimeLifecycle?: RuntimeLifecycle;
  idleShutdownMs?: number;
}

/**
 * Health payload exposed by HTTP transport.
 * @property status - Health status string for liveness checks
 * @property transport - Transport mode for the serving endpoint
 * @property serverId - Optional server identifier for target verification
 */
export interface HttpTransportHealthResponse {
  status: 'ok';
  transport: 'http';
  serverId?: string;
  runtimeLifecycle?: RuntimeLifecycle;
}

/**
 * Admin shutdown response payload.
 * @property ok - Whether shutdown request handling succeeded
 * @property message - Human-readable outcome message
 * @property serverId - Optional server identifier associated with this response
 */
export interface HttpTransportShutdownResponse {
  ok: boolean;
  message: string;
  serverId?: string;
}

/**
 * Runtime record lookup filters.
 * @property host - Optional host filter for runtime discovery
 * @property port - Optional port filter for runtime discovery
 */
export interface RuntimeLookupOptions {
  host?: string;
  port?: number;
}

/**
 * Runtime service contract.
 */
export interface RuntimeStateManager {
  /**
   * Persist a runtime state record.
   * @param record - Runtime metadata to persist
   * @returns Promise that resolves when write completes
   */
  write(record: RuntimeStateRecord): Promise<void>;

  /**
   * Read a runtime state record by server ID.
   * @param serverId - Target mcp-proxy server identifier
   * @returns Matching runtime record, or null when no record exists
   */
  read(serverId: string): Promise<RuntimeStateRecord | null>;

  /**
   * List all persisted runtime records.
   * @returns Array of runtime records
   */
  list(): Promise<RuntimeStateRecord[]>;

  /**
   * Remove a runtime state record by server ID.
   * @param serverId - Target mcp-proxy server identifier
   * @returns Promise that resolves when delete completes
   */
  remove(serverId: string): Promise<void>;

  /**
   * Remove runtime records whose recorded process is no longer alive.
   * @returns Runtime records removed during pruning
   */
  pruneStale?(): Promise<RuntimeStateRecord[]>;
}

/**
 * Remote MCP server configuration types
 */
export type McpServerTransportType = 'stdio' | 'http' | 'sse';

/**
 * Configuration for stdio-based MCP server connections
 * @property command - The command to execute to start the server
 * @property args - Optional arguments to pass to the command
 * @property env - Optional environment variables for the subprocess
 * @property cwd - Optional working directory for the subprocess
 */
export interface McpStdioConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/**
 * Configuration for HTTP-based MCP server connections
 * @property url - The URL of the HTTP endpoint
 * @property headers - Optional HTTP headers to include in requests
 */
/**
 * Per-server OAuth configuration.
 *
 * All fields are optional: with none set, the client registers dynamically (RFC 7591)
 * and the loopback redirect uses an OS-assigned port.
 * @property grantType - `authorization_code` (default) or `client_credentials`
 * @property clientId - Pre-registered client id; skips dynamic registration
 * @property clientSecret - Pre-registered client secret, for confidential clients
 * @property scope - Space-separated scopes to request
 * @property redirectUri - Pre-registered redirect URI; forces a fixed callback port
 * @property clientName - Client name advertised during registration
 * @property clientUri - Client URI advertised during registration
 */
export interface OAuthServerConfig {
  grantType?: 'authorization_code' | 'client_credentials';
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  redirectUri?: string;
  clientName?: string;
  clientUri?: string;
}

/**
 * One `${vault:NAME}` reference a connection needs, handed to the host's secret resolver.
 * @property field - Where the reference sits: a header value, an env value, or `bearerToken`
 * @property key - The header or env name, absent for `bearerToken`
 * @property name - The referenced secret name
 * @property origin - The URL origin the secret is sent to (http and sse)
 * @property command - The child command the secret is given to (stdio)
 * @property args - The child arguments (stdio)
 */
export interface McpSecretTarget {
  serverName: string;
  field: 'header' | 'env' | 'bearerToken';
  key?: string;
  name: string;
  transport: McpServerTransportType;
  origin?: string;
  command?: string;
  args?: string[];
  signal?: AbortSignal;
}

/**
 * Authentication options shared by every URL-based transport.
 * @property auth - `oauth`, `bearer`, `false`, or non-secret API-key header mapping
 * @property bearerToken - Literal bearer token; prefer `bearerTokenEnv`
 * @property bearerTokenEnv - Environment variable holding the bearer token
 * @property oauth - OAuth tuning, or `false` to disable OAuth for this server
 */
export type McpApiKeyAuth = { type: 'api-key'; mode: 'bearer' } | { type: 'api-key'; mode: 'header'; name: string };

export interface McpUrlAuthConfig {
  auth?: 'oauth' | 'bearer' | false | McpApiKeyAuth;
  bearerToken?: string;
  bearerTokenEnv?: string;
  oauth?: OAuthServerConfig | false;
}

export interface McpHttpConfig extends McpUrlAuthConfig {
  url: string;
  headers?: Record<string, string>;
}

/**
 * Configuration for SSE-based MCP server connections
 * @property url - The URL of the SSE endpoint
 * @property headers - Optional HTTP headers to include in requests
 */
export interface McpSseConfig extends McpUrlAuthConfig {
  url: string;
  headers?: Record<string, string>;
}

/**
 * Union type for MCP server transport configurations
 * - McpStdioConfig: Used for local subprocess communication via stdio (has 'command' property)
 * - McpHttpConfig: Used for HTTP-based remote connections (has 'url' property)
 * - McpSseConfig: Used for Server-Sent Events streaming connections (has 'url' property)
 *
 * Note: McpHttpConfig and McpSseConfig have identical structure. Discrimination between
 * them should be done using the transport type field in McpServerConfig, not by
 * structural inspection of the config object.
 */
export type McpServerTransportConfig = McpStdioConfig | McpHttpConfig | McpSseConfig;

/**
 * Configuration for an MCP server connection
 * @property name - Unique identifier for the server
 * @property instruction - Optional instruction text describing the server's purpose
 * @property toolBlacklist - Optional list of tool names to exclude from this server
 * @property omitToolDescription - Whether to omit tool descriptions in listings
 * @property prompts - Optional prompts configuration for skill conversion
 * @property transport - The transport type (stdio, http, or sse)
 * @property config - Transport-specific configuration options
 * @property timeout - Optional connection timeout in milliseconds (default: 30000)
 * @property disabled - Whether this server is disabled and should not be started
 */
export interface McpServerConfig {
  name: string;
  instruction?: string;
  toolBlacklist?: string[];
  omitToolDescription?: boolean;
  prompts?: Record<string, PromptConfig>;
  transport: McpServerTransportType;
  config: McpServerTransportConfig;
  timeout?: number;
  /** Optional per-request timeout in milliseconds for tool calls (default: 60000 from MCP SDK) */
  requestTimeout?: number;
  disabled?: boolean;
}

/**
 * Skills configuration
 * @property paths - Array of paths to skills directories
 */
export interface SkillsConfig {
  paths: string[];
}

/**
 * Prompt skill configuration for converting prompts to executable skills
 * @property name - Skill name identifier
 * @property description - Skill description shown in describe_tools
 * @property folder - Optional folder path for skill resources
 */
export interface PromptSkillConfig {
  name: string;
  description: string;
  folder?: string;
}

/**
 * Prompt configuration that can be converted to a skill
 * @property skill - Optional skill conversion configuration
 */
export interface PromptConfig {
  skill?: PromptSkillConfig;
}

/**
 * Remote configuration response containing MCP server definitions
 * @property id - Optional unique server identifier
 * @property mcpServers - Map of server names to their configurations
 * @property skills - Optional skills configuration with paths
 */
export interface RemoteMcpConfiguration {
  id?: string;
  proxy?: {
    type?: string;
    port?: number;
    host?: string;
    keepAlive?: boolean;
    /** `false` disables the output guard; an object tunes its size caps. */
    outputGuard?: boolean | { maxBytes?: number; maxLines?: number; structuredMaxBytes?: number };
  };
  mcpServers: Record<string, McpServerConfig>;
  skills?: SkillsConfig;
}

/**
 * MCP tool information returned from listTools
 * @property name - The tool name
 * @property description - Human-readable description
 * @property inputSchema - JSON Schema for tool inputs
 */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/**
 * MCP resource information returned from listResources
 * @property uri - Resource URI
 * @property name - Display name
 * @property description - Human-readable description
 * @property mimeType - Optional MIME type
 */
export interface McpResourceInfo {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

/**
 * MCP prompt information returned from listPrompts
 * @property name - Prompt name
 * @property description - Human-readable description
 * @property arguments - Optional argument definitions
 */
export interface McpPromptInfo {
  name: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

/**
 * MCP client connection interface for communicating with remote MCP servers
 * @property serverName - The name identifier for this server connection
 * @property serverInstruction - Optional instruction text for the server
 * @property toolBlacklist - Optional list of tool names to exclude
 * @property omitToolDescription - Whether to omit tool descriptions
 * @property prompts - Optional prompts configuration for skill conversion
 * @property transport - The transport type used for this connection
 */
export interface McpRequestOptions {
  timeout?: number;
  signal?: AbortSignal;
}

export interface McpToolCallOptions extends McpRequestOptions {
  /** Observes an independent raw result snapshot before model-output guarding. */
  onResult?: (result: CallToolResult) => void | Promise<void>;
}

export interface McpClientConnection {
  serverName: string;
  serverInstruction?: string;
  toolBlacklist?: string[];
  omitToolDescription?: boolean;
  prompts?: Record<string, PromptConfig>;
  transport: McpServerTransportType;
  /** Return capabilities advertised by the server during initialization when available. */
  getServerCapabilities?(): ServerCapabilities | undefined;
  /** List available tools from the server */
  listTools(): Promise<McpToolInfo[]>;
  /** List available resources from the server */
  listResources(): Promise<McpResourceInfo[]>;
  /** List available prompts from the server */
  listPrompts(): Promise<McpPromptInfo[]>;
  /** Call a tool with the given name and arguments */
  callTool(name: string, args: Record<string, unknown>, options?: McpToolCallOptions): Promise<CallToolResult>;
  /** Read a resource by URI */
  readResource(uri: string, options?: McpRequestOptions): Promise<ReadResourceResult>;
  /** Get a prompt by name with optional arguments */
  getPrompt(name: string, args?: Record<string, unknown>): Promise<GetPromptResult>;
  /** Close the connection */
  close(): Promise<void>;
}

/**
 * Cached prompt-based skill metadata.
 * Used to avoid re-fetching prompt front matter during startup discovery.
 */
export interface CachedPromptSkillInfo {
  promptName: string;
  skill: PromptSkillConfig;
  autoDetected?: boolean;
}

/**
 * Cached server metadata used for startup-time capability discovery.
 */
export interface CachedServerDefinition {
  serverName: string;
  serverInstruction?: string;
  omitToolDescription?: boolean;
  toolBlacklist?: string[];
  tools: McpToolInfo[];
  resources: McpResourceInfo[];
  prompts: McpPromptInfo[];
  promptSkills: CachedPromptSkillInfo[];
  capabilityDiscovery?: {
    resources: CachedCapabilityDiscoveryResult;
    prompts: CachedCapabilityDiscoveryResult;
  };
}

export type CapabilityDiscoveryState = 'available' | 'unsupported' | 'degraded' | 'unknown';

export interface CachedCapabilityDiscoveryResult {
  state: CapabilityDiscoveryState;
  error?: string;
}

/**
 * Cached file-based skill metadata.
 */
export interface CachedFileSkillInfo {
  name: string;
  description: string;
  location: 'project' | 'user';
  basePath: string;
}

/**
 * Cache file storing precomputed definitions for mcp-proxy startup.
 */
export interface DefinitionsCacheFile {
  /** Older entries are readable for diagnostics but never reusable as modern definitions. */
  version: 1 | 2;
  oneMcpVersion?: string;
  generatedAt: string;
  configPath?: string;
  configHash?: string;
  serverId?: string;
  servers: Record<string, CachedServerDefinition>;
  skills: CachedFileSkillInfo[];
  failures: Array<{
    serverName: string;
    error: string;
  }>;
}

/**
 * Skill metadata from YAML frontmatter in SKILL.md files
 * @property name - Skill identifier used with skill__ prefix
 * @property description - Short description shown in describe_tools
 * @property license - Optional license information
 */
export interface SkillMetadata {
  name: string;
  description: string;
  license?: string;
}

/**
 * Skill definition loaded from skill files
 * @property name - Skill identifier used with skill__ prefix
 * @property description - Short description shown in describe_tools
 * @property location - Where the skill was loaded from ('project' or 'user')
 * @property content - The markdown content of the skill (without frontmatter)
 * @property basePath - The directory path where the skill is located
 */
export interface Skill {
  name: string;
  description: string;
  location: 'project' | 'user';
  content: string;
  basePath: string;
}
