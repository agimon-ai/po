/**
 * @agimon-ai/po-mcp-proxy - Public API
 *
 * DESIGN PATTERNS:
 * - Barrel export pattern for clean public API
 * - Named exports only (no default exports)
 * - Organized by module type (server, types, transports)
 *
 * CODING STANDARDS:
 * - Export only public-facing interfaces and classes
 * - Group related exports with comments
 * - Use explicit named exports (no wildcard exports)
 * - Keep in sync with module structure
 *
 * AVOID:
 * - Default exports (use named exports)
 * - Wildcard exports (be explicit)
 * - Exporting internal implementation details
 * - Mixing CLI and library concerns
 */

export type {
  AuthEntry,
  LoginTokenStore,
  BrokeredResult,
  CallbackRendezvousOptions,
  CallbackResult,
  CreateOAuthProviderOptions,
  HostRecord,
  McpOAuthProviderOptions,
  OAuthCallbackServerOptions,
  OAuthCallbackSink,
  ResolvedAuthScheme,
  TokenStore,
} from './auth';
// Auth - OAuth support for URL-based downstream servers
export {
  acquireSharedCallbackServer,
  CALLBACK_BIND_WAIT_MS,
  CALLBACK_POLL_INTERVAL_MS,
  CALLBACK_PORT_SPAN,
  CALLBACK_TIMEOUT_MS,
  CallbackRendezvous,
  closeSharedCallbackServer,
  CoordinatedAuthProvider,
  createOAuthProvider,
  DEFAULT_CALLBACK_PATH,
  DEFAULT_CALLBACK_PORT,
  FileTokenStore,
  getDefaultRendezvousRoot,
  getDefaultTokenStoreDir,
  getSharedCallbackServer,
  McpOAuthProvider,
  MemoryTokenStore,
  OAuthCallbackServer,
  RESERVATION_STALE_MS,
  readAuthEntryForUrl,
  withTokenStoreLock,
  releaseSharedCallbackServer,
  resolveAuthScheme,
  resolveBearerToken,
  resolveCallbackPort,
  workspaceCallbackPort,
} from './auth';
export type {
  HealthProbeOptions,
  HealthProbeResult,
  PrestartHttpOptions,
  PrestartHttpResult,
  RuntimeHealthPayload,
} from './commands/http-runtime';
/**
 * Shared HTTP runtime discovery and startup.
 *
 * One runtime serves every session in a workspace, so an embedding host reuses a
 * healthy one instead of spawning duplicate downstream children per session.
 */
export {
  DEFAULT_HTTP_RUNTIME_TIMEOUT_MS,
  findHealthyExistingRuntime,
  prestartHttpRuntime,
  probeRuntimeHealth,
  resolveWorkspaceRoot,
} from './commands/http-runtime';
export type { ProxyContainer } from './container';
export {
  createHttpTransportHandler,
  createProxyContainer,
  createProxyIoCContainer,
  createStdioHttpTransportHandler,
  createStdioTransportHandler,
} from './container';
export type { ServerOptions, SharedServices } from './server';
// Server
export { createServer, createSessionServer, initializeSharedServices } from './server';
export type {
  ConfigFetcherOptions,
  ConfigMergeStrategy,
  ConfigSource,
  ConfigSourceFormat,
  LoggerLike,
  McpClientLifecycleState,
  McpClientManagerAuthOptions,
  McpServerState,
  McpServerStateChange,
  OutputGuardOptions,
  OutputGuardReport,
  ProxyLoggerHandle,
  ProxyLoggerOptions,
  StopServerRequest,
  StopServerResult,
} from './services';
// Services - Exported for library usage (e.g., Clawdbot plugin)
export {
  ConfigFetcherService,
  createProxyLogger,
  DefinitionsCacheService,
  isAuthError,
  McpClientManagerService,
  OutputGuardService,
  RuntimeStateService,
  resolveOutputGuardOptions,
  SkillService,
  StopServerService,
} from './services';
export { McpHttpPool } from './services/McpHttpPool';
export type { McpOutputSchemaWarning, OutputSchemaValidationOptions } from './services/OutputSchemaCompatibilityClient';
// Tools - Exported for library usage (e.g., Clawdbot plugin)
export { DescribeToolsTool, SearchListToolsTool, UseToolTool } from './tools';
// Transports
export { HttpTransportHandler, StdioHttpTransportHandler, StdioTransportHandler } from './transports';
// Types
export type {
  CachedCapabilityDiscoveryResult,
  CachedFileSkillInfo,
  CachedPromptSkillInfo,
  CachedServerDefinition,
  CapabilityDiscoveryState,
  DefinitionsCacheFile,
  HttpTransportAdminOptions,
  HttpTransportHealthResponse,
  HttpTransportShutdownResponse,
  McpApiKeyAuth,
  McpClientConnection,
  McpHttpConfig,
  McpPromptInfo,
  McpRequestOptions,
  McpResourceInfo,
  McpSecretTarget,
  McpServerConfig,
  McpServerTransportConfig,
  McpServerTransportType,
  McpSseConfig,
  McpStdioConfig,
  McpToolCallOptions,
  McpToolInfo,
  McpUrlAuthConfig,
  OAuthServerConfig,
  PromptConfig,
  PromptSkillConfig,
  ProxyMode,
  RemoteMcpConfiguration,
  RuntimeLifecycle,
  RuntimeLookupOptions,
  RuntimeStateManager,
  RuntimeStateRecord,
  Skill,
  SkillMetadata,
  SkillsConfig,
  Tool,
  ToolDefinition,
  TransportConfig,
  TransportHandler,
  TransportMode,
} from './types';
export { TRANSPORT_MODE } from './types';
// Utils
export {
  collectConfigPath,
  findConfigFile,
  generateServerId,
  hasVaultRef,
  parseMcpConfig,
  toConfigPaths,
  toConfigSources,
  VAULT_REF_ERROR_MESSAGE,
} from './utils';
// Host contract
export type {
  ProxyDirent,
  ProxyFileHandle,
  ProxyFileStats,
  ProxyFileSystem,
  ProxyFileWatchEvent,
  ProxyHostService,
} from './host';
export { ProxyHost, requireProxyHost } from './host';
