/**
 * Auth Barrel Export
 *
 * OAuth support for URL-based downstream MCP servers. Protocol work (RFC 9728
 * discovery, RFC 8414 metadata, RFC 7591 registration, PKCE, exchange and refresh)
 * is performed by `@modelcontextprotocol/sdk`; this layer supplies credential
 * storage, the loopback redirect, and the policy for which servers use which scheme.
 */

import { type ProxyHostService, requireProxyHost } from '../host';
import type { McpHttpConfig, McpSseConfig } from '../types';
import { resolveWorkspaceRoot } from '../utils/workspaceRoot';
import {
  getSharedCallbackServer,
  OAuthCallbackServer,
  type OAuthCallbackSink,
  workspaceCallbackPort,
} from './callbackServer';
import { McpOAuthProvider, type McpOAuthProviderOptions } from './McpOAuthProvider';
import { FileTokenStore, type TokenStore } from './tokenStore';

let ephemeralCallbacks: OAuthCallbackServer | undefined;

export {
  type BrokeredResult,
  CallbackRendezvous,
  type CallbackRendezvousOptions,
  getDefaultRendezvousRoot,
  type HostRecord,
  RESERVATION_STALE_MS,
} from './callbackRendezvous';
export {
  acquireSharedCallbackServer,
  CALLBACK_BIND_WAIT_MS,
  CALLBACK_POLL_INTERVAL_MS,
  CALLBACK_PORT_SPAN,
  CALLBACK_TIMEOUT_MS,
  type CallbackResult,
  closeSharedCallbackServer,
  DEFAULT_CALLBACK_PATH,
  DEFAULT_CALLBACK_PORT,
  getSharedCallbackServer,
  OAuthCallbackServer,
  type OAuthCallbackServerOptions,
  type OAuthCallbackSink,
  releaseSharedCallbackServer,
  workspaceCallbackPort,
} from './callbackServer';
export { CoordinatedAuthProvider } from './coordinatedAuthProvider';
export { McpOAuthProvider, type McpOAuthProviderOptions } from './McpOAuthProvider';
export {
  type AuthEntry,
  type LoginTokenStore,
  FileTokenStore,
  getDefaultTokenStoreDir,
  MemoryTokenStore,
  readAuthEntryForUrl,
  withTokenStoreLock,
  type TokenStore,
} from './tokenStore';

/** Authentication scheme resolved for a single URL-based server. */
export type ResolvedAuthScheme = 'none' | 'bearer' | 'oauth' | 'api-key';

type UrlServerConfig = McpHttpConfig | McpSseConfig;

/**
 * Decide how a URL-based server should authenticate.
 *
 * OAuth is opt-out rather than opt-in: a server that declares no credentials of its
 * own is assumed to want OAuth, which matches how MCP servers advertise auth via a
 * 401 challenge. A configured bearer token or credential header (Authorization, API
 * key, token, secret, cookie) wins, because it indicates the operator already has a
 * credential and no browser flow is wanted. Non-credential headers do not.
 * @param config - Transport configuration for the server
 * @returns The scheme to use
 */
export function resolveAuthScheme(config: UrlServerConfig): ResolvedAuthScheme {
  if (typeof config.auth === 'object' && config.auth?.type === 'api-key') return 'api-key';
  if (config.auth === false || config.oauth === false) {
    return config.bearerToken || config.bearerTokenEnv ? 'bearer' : 'none';
  }
  if (config.auth === 'bearer' || config.bearerToken || config.bearerTokenEnv) {
    return 'bearer';
  }
  if (config.auth === 'oauth') {
    return 'oauth';
  }
  // A credential-looking header means the operator is supplying their own credential.
  // Other headers (client identification, tracing) leave OAuth in place.
  if (Object.keys(config.headers ?? {}).some((name) => CREDENTIAL_HEADER_PATTERN.test(name))) {
    return 'none';
  }
  return 'oauth';
}

/** Header names that carry a credential rather than metadata. */
const CREDENTIAL_HEADER_PATTERN = /authorization|api[-_]?key|token|secret|cookie/i;

/**
 * Resolve the bearer token for a server, preferring the environment variable form.
 * @param config - Transport configuration for the server
 * @returns The token, or undefined when none is configured or the variable is unset
 */
export function resolveBearerToken(config: UrlServerConfig, host?: ProxyHostService): string | undefined {
  if (config.bearerTokenEnv) {
    return requireProxyHost(host).process.env[config.bearerTokenEnv];
  }
  return config.bearerToken;
}

export interface CreateOAuthProviderOptions {
  serverName: string;
  config: UrlServerConfig;
  store?: TokenStore;
  verifyIdentity?: McpOAuthProviderOptions['verifyIdentity'];
  /**
   * Where redirects are received. Defaults to the shared loopback listener;
   * a host that serves its own browser-reachable callback injects that instead.
   */
  callbackServer?: OAuthCallbackSink;
  logger?: McpOAuthProviderOptions['logger'];
  callbackTimeoutMs?: number;
  workspaceRoot?: string;
  onAuthorizationUrl?: McpOAuthProviderOptions['onAuthorizationUrl'];
  /** Injected filesystem/path host service. */
  host?: import('../host').ProxyHostService;
}

/**
 * Build an OAuth provider for a server, or undefined when it does not use OAuth.
 * @param options - Server identity, configuration and injected collaborators
 * @returns A provider ready to hand to an SDK transport
 */
export async function createOAuthProvider(options: CreateOAuthProviderOptions): Promise<McpOAuthProvider | undefined> {
  if (resolveAuthScheme(options.config) !== 'oauth') {
    return undefined;
  }

  const oauthConfig = options.config.oauth === false ? undefined : options.config.oauth;

  return new McpOAuthProvider({
    serverName: options.serverName,
    serverUrl: options.config.url,
    store: options.store ?? new FileTokenStore(undefined, options.host, options.logger),
    callbackServer:
      options.callbackServer ??
      (options.store?.isEphemeral
        ? (ephemeralCallbacks ??= new OAuthCallbackServer({ rendezvous: false, host: options.host }))
        : getSharedCallbackServer(options.host)),
    config: oauthConfig,
    verifyIdentity: options.verifyIdentity,
    logger: options.logger,
    callbackPort:
      options.store?.isEphemeral && !oauthConfig?.redirectUri
        ? 0
        : await resolveCallbackPort(options.config, options.workspaceRoot, options.host),
    callbackTimeoutMs: options.callbackTimeoutMs,
    onAuthorizationUrl: options.onAuthorizationUrl,
  });
}

/**
 * Port the loopback listener must bind for this server.
 *
 * Never OS-assigned. The port would change on every start, and since the redirect URI
 * is registered with the authorization server — whether pre-registered or obtained
 * through RFC 7591 dynamic registration — the next run would replay a `client_id`
 * whose `redirect_uri` no longer matches and be rejected.
 *
 * Fixed per workspace rather than per machine. The callback listener is process-wide
 * and its port is honoured strictly, so a single machine-wide default means the first
 * checkout to authorize locks every other one out of authorizing at all. Deriving it
 * from the workspace root keeps the port stable across runs, which is what the
 * registration needs, while giving each checkout its own.
 *
 * A configured `redirectUri` always wins: its port is registered already, and
 * overriding it would guarantee the mismatch this exists to avoid.
 * @param config - Transport configuration for the server
 * @param workspaceRoot - Checkout the port belongs to
 * @returns The port to bind
 */
export async function resolveCallbackPort(
  config: UrlServerConfig,
  workspaceRoot?: string,
  host?: import('../host').ProxyHostService,
): Promise<number> {
  workspaceRoot ??= await resolveWorkspaceRoot(undefined, host);
  const oauthConfig = config.oauth === false ? undefined : config.oauth;
  if (oauthConfig?.redirectUri) {
    const port = Number.parseInt(new URL(oauthConfig.redirectUri).port, 10);
    return Number.isFinite(port) && port > 0 ? port : workspaceCallbackPort(workspaceRoot, host);
  }
  return workspaceCallbackPort(workspaceRoot, host);
}
