/**
 * McpClientManagerService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Connection pooling and lifecycle management
 * - Factory pattern for creating MCP clients
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import {
  type CallToolResult,
  Client,
  type ClientCapabilities,
  type GetPromptResult,
  isCallToolResult,
  InsufficientScopeError,
  type ReadResourceResult,
  type ServerCapabilities,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';

import {
  createOAuthProvider,
  type McpOAuthProvider,
  type McpOAuthProviderOptions,
  type OAuthCallbackSink,
  resolveAuthScheme,
  resolveBearerToken,
  type TokenStore,
} from '../auth';
import { CoordinatedAuthProvider } from '../auth/coordinatedAuthProvider';
import { McpServerRecoveryExhaustedError } from '../dataTypes/McpServerRecoveryExhaustedError';
import { type ProxyHostService, type ProxyReadableStream, requireProxyHost } from '../host';
import type {
  McpApiKeyAuth,
  McpClientConnection,
  McpHttpConfig,
  McpPromptInfo,
  McpResourceInfo,
  McpRequestOptions,
  McpSecretTarget,
  McpToolCallOptions,
  McpServerConfig,
  McpServerTransportType,
  McpSseConfig,
  McpStdioConfig,
  McpToolInfo,
  PromptConfig,
} from '../types';
import {
  assertNoVaultRefs,
  hasVaultRef,
  recordHasVaultRef,
  resolveVaultRefRecord,
  resolveVaultRefs,
  VAULT_REF_ERROR_MESSAGE,
} from '../utils/vaultRefs';
import { executeWebFetch } from './effectHttpFetch';
import type { LoggerLike } from './logger';
import type { DownstreamClient, McpHttpPool } from './McpHttpPool';
import { OutputGuardService } from './OutputGuardService';
import { OutputSchemaCompatibilityClient, type OutputSchemaValidationOptions } from './OutputSchemaCompatibilityClient';
import { registerProcess, type ProcessLease } from './registry';

/** Default connection timeout in milliseconds (30 seconds) */
const DEFAULT_CONNECTION_TIMEOUT_MS = 30000;
const RECONNECT_DELAYS_MS = [0, 100] as const;

async function waitForReconnect(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  try {
    await Effect.runPromise(Effect.sleep(delayMs), { signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  }
}

export type McpClientLifecycleState = 'connected' | 'reconnecting' | 'degraded' | 'closed';

/**
 * Server states published on the connection lifecycle stream.
 *
 * `connecting` covers both the first attempt and a reconnect. `needs-auth` is
 * reserved for the OAuth layer, which surfaces it when a 401 cannot be resolved by
 * refreshing. `disabled` is intentionally absent: disabled servers are filtered out
 * during config transform and never reach the client manager, so a consumer that
 * wants to display them reads that from configuration instead.
 */
export type McpServerState = 'connecting' | 'connected' | 'degraded' | 'needs-auth' | 'failed' | 'closed';

/**
 * Authentication collaborators injected into the client manager.
 * @property tokenStore - Credential persistence; defaults to an owner-only file store
 * @property onAuthorizationUrl - Receives the private authorization URL
 * @property callbackTimeoutMs - How long to wait for the user to complete a redirect
 * @property callbackServer - Where redirects land; defaults to the shared loopback listener
 */
export interface McpClientManagerAuthOptions {
  sharedHttp?: { pool: McpHttpPool; identity(name: string, url: string): Promise<string | undefined> };
  verifyIdentity?: McpOAuthProviderOptions['verifyIdentity'];
  beforeDispatch?: (serverName: string, transport?: { readonly url: string }) => Promise<void>;
  tokenStore?: TokenStore;
  onAuthorizationUrl?: McpOAuthProviderOptions['onAuthorizationUrl'];
  callbackTimeoutMs?: number;
  callbackServer?: OAuthCallbackSink;
  /** Resolve a declared API key for each connection attempt. Never persisted in configuration. */
  resolveUrlCredentials?: (target: {
    serverName: string;
    transport: 'http' | 'sse';
    url: string;
    auth: McpApiKeyAuth;
    signal?: AbortSignal;
  }) => Promise<Readonly<Record<string, string>> | undefined>;
  /**
   * Resolve one `${vault:NAME}` reference for a connection attempt. Returning undefined
   * fails the connection. The resolved value is used on a copy of the configuration only.
   */
  resolveSecret?: (target: McpSecretTarget) => Promise<string | undefined>;
}

export interface McpServerStateChange {
  /** Configuration permits OAuth, not evidence that the server requires it. */
  oauthEligible?: boolean;
  /** Live token-backed successful connection, not proof the server enforces OAuth. */
  oauthAuthorized?: boolean;
  serverName: string;
  state: McpServerState;
  /** Present on `failed` and `degraded`. */
  error?: string;
}

/** Maps an internal client lifecycle state onto the published stream vocabulary. */
function toServerState(lifecycle: McpClientLifecycleState): McpServerState {
  return lifecycle === 'reconnecting' ? 'connecting' : lifecycle;
}

/** True when a server's configuration carries a `${vault:NAME}` reference in a secret field. */
function configHasVaultRefs(config: McpServerConfig): boolean {
  if (config.transport === 'stdio') return recordHasVaultRef((config.config as McpStdioConfig).env);
  const urlConfig = config.config as McpHttpConfig | McpSseConfig;
  return recordHasVaultRef(urlConfig.headers) || hasVaultRef(urlConfig.bearerToken);
}

/** Credentials only travel to https, or to plain http on loopback, with no userinfo in the URL. */
function isCredentialEndpoint(endpoint: URL): boolean {
  return (
    !endpoint.username &&
    !endpoint.password &&
    (endpoint.protocol === 'https:' ||
      (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))
  );
}

/** A local package connection carries no credentials and cannot trigger authorization. */
function localEndpoint(config: McpServerConfig['config']): URL {
  if (!('url' in config)) throw new Error('Local-only MCP connections require a URL transport.');
  const endpoint = new URL(config.url);
  if (
    endpoint.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    config.oauth !== false ||
    config.auth !== undefined ||
    config.headers !== undefined ||
    config.bearerToken !== undefined ||
    config.bearerTokenEnv !== undefined
  )
    throw new Error(
      'Local-only MCP connections require credential-free HTTP on an explicit loopback port, with OAuth disabled.',
    );
  return endpoint;
}

/** A fetch that refuses any other origin and never follows a redirect, so a credential stays put. */
function pinnedCredentialFetch(endpoint: URL): typeof fetch {
  return async (input, init) => {
    const destination = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (destination.origin !== endpoint.origin || destination.username || destination.password) {
      throw new Error('MCP credential destination was rejected.');
    }
    return executeWebFetch(input, { ...init, redirect: 'error' });
  };
}

interface ClientConnectionResult {
  oauthAuthorized?: boolean;
  client: DownstreamClient;
  stdioTransport?: StdioClientTransport;
  processLease?: ProcessLease;
  recoverAuthorization?: (error: unknown, signal?: AbortSignal) => Promise<void>;
}

/** Retire late or cancelled connection results, including children created during negotiation. */
async function closeConnection(connection: ClientConnectionResult): Promise<void> {
  const results = await Promise.allSettled([
    Promise.resolve().then(() => connection.client.close()),
    Promise.resolve().then(() => connection.stdioTransport?.close()),
  ]);
  try {
    await connection.processLease?.release();
  } catch (reason) {
    results.push({ status: 'rejected', reason });
  }
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (errors.length) throw new AggregateError(errors, 'MCP connection cleanup failed');
}
/**
 * Checks if an error is a session-related error from an HTTP backend
 * (e.g., downstream server restarted and no longer recognizes the session ID).
 */
function isSessionError(error: unknown): boolean {
  const errorChain = getErrorChain(error);

  return errorChain.some(({ message, code }) => {
    const normalizedMessage = message.toLowerCase();
    const normalizedCode = normalizeErrorCode(code);

    return (
      normalizedMessage.includes('unknown session') ||
      normalizedMessage.includes('session not found') ||
      normalizedMessage.includes('transport closed') ||
      normalizedMessage.includes('connection closed') ||
      normalizedMessage.includes('socket hang up') ||
      normalizedMessage.includes('fetch failed') ||
      normalizedCode === 'econnreset'
    );
  });
}

/**
 * Detect an authentication failure that the OAuth layer could not resolve.
 *
 * The SDK throws `UnauthorizedError` once refresh has been attempted and a new
 * authorization is required, so this marks the point where a human has to approve
 * access rather than something a retry can fix.
 * @param error - Error raised by a transport or request
 * @returns True when the server rejected the call for authentication reasons
 */
export function isAuthError(error: unknown): boolean {
  if (error instanceof UnauthorizedError) {
    return true;
  }

  return getErrorChain(error).some(({ message, code }) => {
    const normalizedMessage = message.toLowerCase();
    return (
      code === '401' ||
      normalizedMessage.includes('unauthorized') ||
      normalizedMessage.includes('http 401') ||
      normalizedMessage.includes('invalid_token')
    );
  });
}

function isRecoverableTransportError(error: unknown): boolean {
  const errorChain = getErrorChain(error);

  return errorChain.some(({ message, code }) => {
    const normalizedMessage = message.toLowerCase();
    const normalizedCode = normalizeErrorCode(code);

    return (
      normalizedMessage.includes('transport closed') ||
      normalizedMessage.includes('connection closed') ||
      normalizedMessage.includes('premature close') ||
      normalizedMessage.includes('socket hang up') ||
      normalizedMessage.includes('write epipe') ||
      normalizedMessage.includes('read econnreset') ||
      normalizedMessage.includes('fetch failed') ||
      normalizedCode === 'epipe' ||
      normalizedCode === 'econnreset'
    );
  });
}

function normalizeErrorCode(code: unknown): string | undefined {
  return typeof code === 'string' ? code.toLowerCase() : undefined;
}

/**
 * Render an unknown value as a message string without relying on default
 * object stringification (which yields a useless "[object Object]").
 * @param value - Arbitrary thrown value
 * @returns Human-readable representation
 */
function stringifyUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value) ?? 'Unknown error';
    } catch {
      return 'Unknown error';
    }
  }
  return String(value);
}

function getErrorChain(error: unknown): Array<{ message: string; code?: string }> {
  const visited = new Set<unknown>();
  const chain: Array<{ message: string; code?: string }> = [];
  let current: unknown = error;

  while (current && !visited.has(current)) {
    visited.add(current);

    if (current instanceof Error) {
      const currentWithCode = current as Error & { code?: string; cause?: unknown };
      chain.push({ message: current.message, code: currentWithCode.code });
      current = currentWithCode.cause;
      continue;
    }

    if (typeof current === 'object') {
      const currentRecord = current as {
        message?: unknown;
        code?: unknown;
        cause?: unknown;
      };
      chain.push({
        message: typeof currentRecord.message === 'string' ? currentRecord.message : stringifyUnknown(current),
        code: typeof currentRecord.code === 'string' ? currentRecord.code : undefined,
      });
      current = currentRecord.cause;
      continue;
    }

    chain.push({ message: stringifyUnknown(current) });
    break;
  }

  return chain;
}

/**
 * MCP Client wrapper for managing individual server connections
 * This is an internal class used by McpClientManagerService
 */
class McpClient implements McpClientConnection {
  serverName: string;
  serverInstruction?: string;
  toolBlacklist?: string[];
  omitToolDescription?: boolean;
  prompts?: Record<string, PromptConfig>;
  transport: McpServerTransportType;
  private logger: LoggerLike;
  private client: DownstreamClient;
  private stdioTransport?: StdioClientTransport;
  private processLease?: ProcessLease;
  private connected = false;
  oauthAuthorized = false;
  private lifecycleState: McpClientLifecycleState = 'closed';
  private recoveryError?: McpServerRecoveryExhaustedError;
  private reconnectFn?: (signal?: AbortSignal) => Promise<ClientConnectionResult>;
  private reconnectPromise?: Promise<void>;
  private recoverAuthorization?: ClientConnectionResult['recoverAuthorization'];
  private authorizationRecovery?: Promise<void>;
  private pendingLeaseRelease?: Promise<void>;
  private onDisconnected?: (client: McpClient) => void;
  private onLifecycleChange?: (state: McpClientLifecycleState, error?: string) => void;
  private closing = false;
  private closePromise?: Promise<void>;
  private readonly lifetime = new AbortController();

  constructor(
    serverName: string,
    transport: McpServerTransportType,
    client: DownstreamClient,
    logger: LoggerLike,
    config: {
      instruction?: string;
      toolBlacklist?: string[];
      omitToolDescription?: boolean;
      prompts?: Record<string, PromptConfig>;
    },
    private readonly outputGuard?: OutputGuardService,
  ) {
    this.serverName = serverName;
    this.serverInstruction = config.instruction;
    this.toolBlacklist = config.toolBlacklist;
    this.omitToolDescription = config.omitToolDescription;
    this.prompts = config.prompts;
    this.transport = transport;
    this.logger = logger;
    this.client = client;
  }

  setAuthorizationRecovery(recover: ClientConnectionResult['recoverAuthorization']): void {
    this.recoverAuthorization = recover;
  }

  setStdioTransport(transport: StdioClientTransport): void {
    this.stdioTransport = transport;
  }

  setProcessLease(processLease: ProcessLease): void {
    this.processLease = processLease;
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    this.setLifecycleState(connected ? 'connected' : 'closed');
    if (connected) {
      this.recoveryError = undefined;
    }
  }

  getLifecycleState(): McpClientLifecycleState {
    return this.lifecycleState;
  }

  /** Registers an observer for lifecycle transitions on this connection. */
  setLifecycleChangeCallback(fn: (state: McpClientLifecycleState, error?: string) => void): void {
    this.onLifecycleChange = fn;
  }

  /**
   * Record a lifecycle transition and notify the observer.
   *
   * Repeat transitions to the same state are swallowed so a reconnect storm does not
   * flood consumers with identical events.
   * @param state - New lifecycle state
   * @param error - Failure detail, when the transition was caused by one
   */
  private setLifecycleState(state: McpClientLifecycleState, error?: string): void {
    if ((this.closing && state !== 'closed') || this.lifecycleState === state) {
      return;
    }
    if (state !== 'connected') this.oauthAuthorized = false;
    this.lifecycleState = state;
    this.onLifecycleChange?.(state, error);
  }

  async waitUntilReady(): Promise<void> {
    await this.ensureReady();
  }

  getServerCapabilities(): ServerCapabilities | undefined {
    return this.client.getServerCapabilities();
  }

  /**
   * Sets a reconnection function that creates a fresh Client and transport.
   * Called automatically by withSessionRetry when a session error is detected
   * (e.g., downstream HTTP server restarted and the old session ID is invalid).
   */
  setReconnectFn(fn: (signal?: AbortSignal) => Promise<ClientConnectionResult>): void {
    this.reconnectFn = fn;
  }

  setDisconnectedCallback(fn: (client: McpClient) => void): void {
    this.onDisconnected = fn;
  }

  handleStdioClosed(transport: StdioClientTransport): void {
    if (this.stdioTransport !== transport || this.closing) return;

    const processLease = this.processLease;
    this.stdioTransport = undefined;
    this.processLease = undefined;
    this.connected = false;
    this.recoveryError = undefined;
    this.setLifecycleState('reconnecting');
    this.pendingLeaseRelease = this.releaseProcessLease(processLease);

    if (this.closing) return;
    this.logger.warn('mcp_proxy.server.disconnected', {
      'mcp.server.name': this.serverName,
      'mcp.server.transport': this.transport,
      'mcp.server.lifecycle': this.lifecycleState,
      'mcp.server.disconnect_reason': 'stdio transport closed',
      'mcp.server.recovery_mode': 'proactive',
    });
    this.onDisconnected?.(this);
    void this.reconnectClient('stdio transport closed').catch((error: unknown) => {
      // Shutdown is intentional and exhausted retries already published a degraded state.
      if (this.lifetime.signal.aborted || error instanceof McpServerRecoveryExhaustedError) return;
      this.logger.warn('mcp_proxy.server.reconnect_interrupted', { 'mcp.server.name': this.serverName });
    });
  }

  private async releaseProcessLease(processLease: ProcessLease | undefined): Promise<void> {
    try {
      await processLease?.release();
    } catch (error) {
      this.logger.warn(`Failed to release process lease for ${this.serverName}`, error);
    }
  }

  private async releaseOwnedResources(options: { killChild: boolean }): Promise<void> {
    const stdioTransport = this.stdioTransport;
    const processLease = this.processLease;
    const pendingLeaseRelease = this.pendingLeaseRelease;

    this.stdioTransport = undefined;
    this.processLease = undefined;
    this.pendingLeaseRelease = undefined;

    try {
      if (stdioTransport && options.killChild) await stdioTransport.close();
    } finally {
      await Promise.all([pendingLeaseRelease, processLease?.release()]);
    }
  }

  private async reconnectClient(trigger = 'recoverable transport error'): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    if (!this.reconnectFn) {
      throw new Error(`No reconnect function configured for ${this.serverName}`);
    }
    const reconnectFn = this.reconnectFn;

    if (!this.reconnectPromise) {
      this.reconnectPromise = (async () => {
        this.connected = false;
        this.setLifecycleState('reconnecting');
        this.recoveryError = undefined;
        await this.releaseOwnedResources({ killChild: true });
        try {
          await this.client.close();
        } catch (error) {
          // A broken transport must not prevent reconnection.
          this.logger.warn(`Failed to close stale client for ${this.serverName}`, error);
        }

        let latestError: unknown;
        for (const [attemptIndex, delayMs] of RECONNECT_DELAYS_MS.entries()) {
          if (delayMs > 0) await waitForReconnect(delayMs, this.lifetime.signal);
          this.lifetime.signal.throwIfAborted();

          try {
            const result = await reconnectFn(this.lifetime.signal);
            if (this.closing) {
              await closeConnection(result);
              this.lifetime.signal.throwIfAborted();
            }
            this.oauthAuthorized = result.oauthAuthorized === true;
            this.client = result.client;
            this.recoverAuthorization = result.recoverAuthorization;
            if (result.stdioTransport) {
              this.stdioTransport = result.stdioTransport;
            }
            if (result.processLease) {
              this.processLease = result.processLease;
            }
            this.connected = true;
            this.setLifecycleState('connected');
            this.logger.info('mcp_proxy.server.recovered', {
              'mcp.server.name': this.serverName,
              'mcp.server.transport': this.transport,
              'mcp.server.lifecycle': 'connected',
              'mcp.server.recovery_attempt': attemptIndex + 1,
              'mcp.server.recovery_trigger': trigger,
            });
            return;
          } catch (error) {
            this.lifetime.signal.throwIfAborted();
            latestError = error;
            this.logger.warn('mcp_proxy.server.reconnect_failed', {
              'mcp.server.name': this.serverName,
              'mcp.server.transport': this.transport,
              'mcp.server.recovery_attempt': attemptIndex + 1,
            });
          }
        }

        this.connected = false;
        this.recoveryError = new McpServerRecoveryExhaustedError({
          serverName: this.serverName,
          attempts: RECONNECT_DELAYS_MS.length,
          cause: latestError,
        });
        this.setLifecycleState('degraded', this.recoveryError.message);
        this.logger.error('mcp_proxy.server.degraded', {
          'mcp.server.name': this.serverName,
          'mcp.server.transport': this.transport,
          'mcp.server.lifecycle': 'degraded',
          'mcp.server.recovery_attempts': RECONNECT_DELAYS_MS.length,
        });
        throw this.recoveryError;
      })();
    }

    const reconnectPromise = this.reconnectPromise;
    try {
      await reconnectPromise;
    } finally {
      if (this.reconnectPromise === reconnectPromise) {
        this.reconnectPromise = undefined;
      }
    }
  }

  private async ensureReady(): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    if (this.connected) {
      return;
    }
    if (this.recoveryError) {
      throw this.recoveryError;
    }
    await this.reconnectClient('operation requested while disconnected');
  }

  /**
   * Reconnect on session errors. Only reads can be replayed on ambiguous failures.
   */
  private async withSessionRetry<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
    kind: 'read' | 'tool' = 'read',
  ): Promise<T> {
    signal?.throwIfAborted();
    await this.ensureReady();
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      if (
        (error instanceof UnauthorizedError || error instanceof InsufficientScopeError) &&
        this.recoverAuthorization
      ) {
        this.setLifecycleState('reconnecting');
        this.authorizationRecovery ??= this.recoverAuthorization(
          error,
          signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
        )
          .then(() => this.reconnectClient('authorization recovered'))
          .catch((error: unknown) => {
            this.setLifecycleState('degraded');
            throw error;
          })
          .finally(() => {
            this.authorizationRecovery = undefined;
          });
        await this.authorizationRecovery;
        signal?.throwIfAborted();
        // Only an explicit HTTP authorization rejection is replayable here. Network
        // failures and ambiguous tool execution errors never enter this path.
        try {
          return await operation();
        } catch (rejection) {
          if (rejection instanceof UnauthorizedError || rejection instanceof InsufficientScopeError) {
            this.setLifecycleState('degraded');
          }
          throw rejection;
        }
      }
      if (error instanceof UnauthorizedError || error instanceof InsufficientScopeError) {
        this.setLifecycleState('degraded');
      }
      if (!this.reconnectFn || (!isSessionError(error) && !isRecoverableTransportError(error))) {
        throw error;
      }
      this.logger.warn('MCP session interrupted, reconnecting.');
      // The server may have run a tool before losing its response. Recover the
      // connection for future calls without submitting the action again.
      await this.reconnectClient();
      if (kind === 'tool') throw error;
      signal?.throwIfAborted();
      return await operation();
    }
  }

  async listTools(): Promise<McpToolInfo[]> {
    return this.withSessionRetry(async () => {
      const response = await this.client.listTools();
      return response.tools;
    });
  }

  async listResources(): Promise<McpResourceInfo[]> {
    return this.withSessionRetry(async () => {
      const response = await this.client.listResources();
      return response.resources;
    });
  }

  async listPrompts(): Promise<McpPromptInfo[]> {
    return this.withSessionRetry(async () => {
      const response = await this.client.listPrompts();
      return response.prompts;
    });
  }

  async callTool(name: string, args: Record<string, unknown>, options?: McpToolCallOptions): Promise<CallToolResult> {
    const signal = options?.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    const result = await this.withSessionRetry(
      async () => {
        const requestOptions = { signal, ...(options?.timeout === undefined ? {} : { timeout: options.timeout }) };
        const response = await this.client.callTool({ name, arguments: args }, requestOptions);
        if (!isCallToolResult(response)) {
          throw new Error(
            `Unexpected interactive response from MCP tool '${name}': this call requires a context-aware relay`,
          );
        }
        return response;
      },
      signal,
      'tool',
    );
    signal.throwIfAborted();
    // Observers cannot mutate the ordinary result or bypass model-output guarding.
    if (options?.onResult) {
      try {
        await options.onResult(structuredClone(result));
      } catch (error) {
        this.logger.warn(`MCP result observer failed for ${this.serverName}.${name}`, error);
      }
    }
    signal.throwIfAborted();

    // Single choke point for every tool call: guarding here covers UseToolTool,
    // the use-tool command and flat mode without touching any of them.
    return this.outputGuard ? await this.outputGuard.guard(result) : result;
  }

  async readResource(uri: string, options?: McpRequestOptions): Promise<ReadResourceResult> {
    const signal = options?.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    const result = await this.withSessionRetry(async () => {
      return await this.client.readResource(
        { uri },
        {
          signal,
          ...(options?.timeout === undefined ? {} : { timeout: options.timeout }),
        },
      );
    }, signal);
    signal.throwIfAborted();
    return result;
  }

  async getPrompt(name: string, args?: Record<string, unknown>): Promise<GetPromptResult> {
    return this.withSessionRetry(async () => {
      return await this.client.getPrompt({ name, arguments: args as Record<string, string> | undefined });
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.lifetime.abort(new Error(`MCP client '${this.serverName}' is closed`));
    this.connected = false;
    this.setLifecycleState('closed');
    this.closePromise = (async () => {
      const results = await Promise.allSettled([
        this.releaseOwnedResources({ killChild: true }),
        Promise.resolve().then(() => this.client.close()),
      ]);
      const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      if (errors.length) throw new AggregateError(errors, `Failed to close MCP client '${this.serverName}'`);
    })();
    return this.closePromise;
  }
}

/**
 * Service for managing MCP client connections to remote servers
 */
export class McpClientManagerService {
  private clients: Map<string, McpClient> = new Map();
  private serverConfigs: Map<string, McpServerConfig> = new Map();
  private connectionPromises: Map<string, Promise<McpClient>> = new Map();
  private readonly connectionControllers = new Map<string, AbortController>();
  private disposed = false;
  private disposePromise?: Promise<void>;
  private logger: LoggerLike;
  private readonly repositoryPath: string;
  private readonly workspaceRoot?: string;
  private readonly executionCwd?: string;
  private readonly env?: Record<string, string | undefined>;
  private outputGuard: OutputGuardService;
  private readonly stateListeners = new Set<(change: McpServerStateChange) => void>();
  /** Latest published state per server, replayed to listeners that subscribe later. */
  private readonly serverStates = new Map<string, McpServerStateChange>();
  private readonly verifyIdentity?: McpOAuthProviderOptions['verifyIdentity'];
  private readonly beforeDispatch?: McpClientManagerAuthOptions['beforeDispatch'];
  private readonly tokenStore?: TokenStore;
  private readonly sharedHttp?: McpClientManagerAuthOptions['sharedHttp'];
  private readonly serverTokenStores = new Map<string, TokenStore>();
  private readonly localOnlyOrigins = new Map<string, string>();
  private readonly serverRemovals = new Map<string, Promise<void>>();
  private readonly onAuthorizationUrl?: McpOAuthProviderOptions['onAuthorizationUrl'];
  private readonly callbackTimeoutMs?: number;
  private readonly callbackServer?: OAuthCallbackSink;
  private readonly resolveUrlCredentials?: McpClientManagerAuthOptions['resolveUrlCredentials'];
  private readonly resolveSecret?: McpClientManagerAuthOptions['resolveSecret'];

  constructor(
    logger: LoggerLike = console,
    repositoryPath?: string,
    outputGuard?: OutputGuardService,
    authOptions: McpClientManagerAuthOptions = {},
    workspaceRoot?: string,
    env?: Record<string, string | undefined>,
    executionCwd?: string,
    private readonly outputSchemaValidation?: OutputSchemaValidationOptions,
    private readonly clientCapabilities: ClientCapabilities = {},
    private readonly host?: ProxyHostService,
  ) {
    this.logger = logger;
    this.repositoryPath = repositoryPath ?? requireProxyHost(this.host).process.cwd();
    this.workspaceRoot = workspaceRoot;
    this.executionCwd = executionCwd;
    this.env = env;
    this.outputGuard = outputGuard ?? new OutputGuardService({ host });
    this.verifyIdentity = authOptions.verifyIdentity;
    this.beforeDispatch = authOptions.beforeDispatch;
    this.tokenStore = authOptions.tokenStore;
    this.sharedHttp = authOptions.sharedHttp;
    this.onAuthorizationUrl = authOptions.onAuthorizationUrl;
    this.callbackTimeoutMs = authOptions.callbackTimeoutMs;
    this.callbackServer = authOptions.callbackServer;
    this.resolveUrlCredentials = authOptions.resolveUrlCredentials;
    this.resolveSecret = authOptions.resolveSecret;
  }

  /**
   * Subscribe to downstream server lifecycle transitions.
   *
   * Intended for hosts that register tools up front from a cache and fold live
   * servers in as they land, so startup never blocks on a slow or unreachable
   * server. Listener exceptions are contained: one bad subscriber cannot break a
   * connection or starve the others.
   *
   * The current state of every server seen so far is replayed to the new listener
   * before any further transitions. `background` startup begins connecting before
   * `createProxyContainer` returns, so a host that subscribes afterwards would
   * otherwise miss those servers entirely and show them as absent forever.
   * @param listener - Called on every state transition
   * @returns Disposer that removes the listener
   */
  onServerStateChange(listener: (change: McpServerStateChange) => void): () => void {
    this.stateListeners.add(listener);

    for (const [serverName, change] of this.serverStates) {
      this.notifyListener(listener, { ...change, serverName });
    }

    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /** Latest published state for a server, or undefined if it has never been seen. */
  getServerState(serverName: string): McpServerState | undefined {
    return this.serverStates.get(serverName)?.state;
  }

  private emitServerState(change: McpServerStateChange): void {
    const config = this.serverConfigs.get(change.serverName);
    const oauthEligible = Boolean(
      config &&
      (config.transport === 'http' || config.transport === 'sse') &&
      !this.localOnlyOrigins.has(change.serverName) &&
      resolveAuthScheme(config.config as McpHttpConfig | McpSseConfig) === 'oauth',
    );
    change = {
      ...change,
      oauthEligible,
      oauthAuthorized: oauthEligible && change.state === 'connected' && change.oauthAuthorized === true,
    };
    this.serverStates.set(change.serverName, change);
    for (const listener of this.stateListeners) {
      this.notifyListener(listener, change);
    }
  }

  private notifyListener(listener: (change: McpServerStateChange) => void, change: McpServerStateChange): void {
    try {
      listener(change);
    } catch (error) {
      this.logger.warn(
        `[mcp-proxy] Server state listener threw for ${change.serverName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Replace the output guard.
   *
   * The manager is constructed before the configuration is loaded, so callers that
   * want config-declared size caps apply them here. Clients receive the guard when
   * they connect, which always happens after configuration, so no live client can
   * be left holding the previous guard.
   * @param outputGuard - Guard to apply to subsequent tool results
   */
  setOutputGuard(outputGuard: OutputGuardService): void {
    this.outputGuard = outputGuard;
  }

  /**
   * Kill all stdio MCP server child processes.
   * Delegates to disconnectAll() so each client closes its child process and
   * releases the corresponding process-registry lease before shutdown exits.
   */
  async cleanupChildProcesses(): Promise<void> {
    await this.disconnectAll();
  }

  /**
   * Connect to an MCP server based on its configuration with timeout
   * Uses the timeout from server config, falling back to default (30s)
   */
  async connectToServer(
    serverName: string,
    config: McpServerConfig,
    options?: { tokenStore?: TokenStore; signal?: AbortSignal; localOnly?: true },
  ): Promise<void> {
    await this.serverRemovals.get(serverName);
    options?.signal?.throwIfAborted();
    if (this.disposed) throw new Error('The MCP client manager is disposed');
    if (options?.localOnly || this.localOnlyOrigins.has(serverName)) {
      if (config.transport !== 'http' && config.transport !== 'sse')
        throw new Error('Local-only MCP connections require HTTP or SSE.');
      const endpoint = localEndpoint(config.config);
      const previous = this.localOnlyOrigins.get(serverName);
      if (
        (previous && previous !== endpoint.origin) ||
        (!previous && (this.clients.has(serverName) || this.connectionPromises.has(serverName)))
      )
        throw new Error('Remove the existing MCP connection before changing its local-only policy.');
      this.localOnlyOrigins.set(serverName, endpoint.origin);
    }
    this.registerServerConfigs({ [serverName]: config });
    if (options?.tokenStore) {
      if (
        (this.clients.has(serverName) || this.connectionPromises.has(serverName)) &&
        this.serverTokenStores.get(serverName) !== options.tokenStore
      )
        throw new Error('Disconnect before changing MCP credentials.');
      this.serverTokenStores.set(serverName, options.tokenStore);
    }
    const cancel = () => {
      void this.removeServer(serverName).catch(() =>
        this.logger.warn(`Failed to remove cancelled MCP server '${serverName}'.`),
      );
    };
    options?.signal?.addEventListener('abort', cancel, { once: true });
    try {
      await this.ensureConnected(serverName);
      options?.signal?.throwIfAborted();
    } finally {
      options?.signal?.removeEventListener('abort', cancel);
    }
  }

  /** Terminal removal, unlike disconnectServer which permits a later reconnect. */
  async removeServer(serverName: string): Promise<void> {
    const existing = this.serverRemovals.get(serverName);
    if (existing) return existing;
    const store = this.serverTokenStores.get(serverName);
    this.serverConfigs.delete(serverName);
    const removal = (async () => {
      try {
        await this.disconnectServer(serverName);
      } finally {
        if (this.serverTokenStores.get(serverName) === store) this.serverTokenStores.delete(serverName);
        this.localOnlyOrigins.delete(serverName);
        if (!store?.beginLogin) await store?.clear(serverName);
        this.serverStates.delete(serverName);
      }
    })();
    this.serverRemovals.set(serverName, removal);
    try {
      await removal;
    } finally {
      if (this.serverRemovals.get(serverName) === removal) this.serverRemovals.delete(serverName);
    }
  }

  registerServerConfigs(configs: Record<string, McpServerConfig>): void {
    for (const [serverName, config] of Object.entries(configs)) {
      const oldUrl = this.getServerUrl(serverName);
      this.serverConfigs.set(serverName, config);
      if (oldUrl !== undefined && oldUrl !== this.getServerUrl(serverName)) {
        // disconnectServer synchronously aborts a pending callback and retires the cached client.
        void this.disconnectServer(serverName).catch(() =>
          this.logger.warn('Failed to close a replaced MCP connection.'),
        );
      }
    }
  }

  getKnownServerNames(): string[] {
    return Array.from(this.serverConfigs.keys());
  }

  getServerRequestTimeout(serverName: string): number | undefined {
    return this.serverConfigs.get(serverName)?.requestTimeout;
  }

  getServerUrl(serverName: string): string | undefined {
    const config = this.serverConfigs.get(serverName);
    return config?.transport === 'http' || config?.transport === 'sse'
      ? (config.config as McpHttpConfig | McpSseConfig).url
      : undefined;
  }

  async ensureConnected(serverName: string, options?: { tokenStore: TokenStore }): Promise<McpClientConnection> {
    if (this.disposed) throw new Error('The MCP client manager is disposed');
    if (
      options &&
      (this.clients.has(serverName) || this.connectionPromises.has(serverName) || this.serverRemovals.has(serverName))
    )
      throw new Error('Disconnect before changing MCP credentials.');
    const existingClient = this.clients.get(serverName);
    if (existingClient) {
      await existingClient.waitUntilReady();
      return existingClient;
    }

    const inflightConnection = this.connectionPromises.get(serverName);
    if (inflightConnection) {
      return await inflightConnection;
    }

    const config = this.serverConfigs.get(serverName);
    if (!config) {
      throw new Error(`No configuration found for server "${serverName}"`);
    }

    const connectionPromise = this.createConnection(serverName, config, options?.tokenStore);
    this.connectionPromises.set(serverName, connectionPromise);

    try {
      return await connectionPromise;
    } finally {
      if (this.connectionPromises.get(serverName) === connectionPromise) this.connectionPromises.delete(serverName);
    }
  }

  private async createConnection(
    serverName: string,
    config: McpServerConfig,
    loginStore?: TokenStore,
  ): Promise<McpClient> {
    const timeoutMs = config.timeout ?? DEFAULT_CONNECTION_TIMEOUT_MS;

    const controller = new AbortController();
    this.connectionControllers.set(serverName, controller);
    this.emitServerState({ serverName, state: 'connecting' });
    const abortedDeferred = Deferred.makeUnsafe<never, unknown>();
    const rejectAborted = () => {
      Deferred.doneUnsafe(abortedDeferred, Exit.fail(controller.signal.reason));
    };
    controller.signal.addEventListener('abort', rejectAborted, { once: true });
    if (controller.signal.aborted) rejectAborted();
    const aborted = Effect.runPromise(Deferred.await(abortedDeferred));
    aborted.catch(() => undefined);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadlineDeferred = Deferred.makeUnsafe<never, Error>();
    let setAuthorizationWaiting: ((waiting: boolean) => void) | undefined = (waiting) => {
      clearTimeout(timeout);
      if (waiting || controller.signal.aborted) return;
      timeout = setTimeout(() => {
        const error = new Error(`Connection timeout after ${timeoutMs}ms`);
        controller.abort(error);
        Deferred.doneUnsafe(deadlineDeferred, Exit.fail(error));
      }, timeoutMs);
    };
    setAuthorizationWaiting(false);
    const deadline = Effect.runPromise(Deferred.await(deadlineDeferred));
    deadline.catch(() => undefined);
    let connection: ClientConnectionResult;
    try {
      connection = await Promise.race([
        this.createSdkClientConnection(
          serverName,
          config,
          controller.signal,
          (waiting) => setAuthorizationWaiting?.(waiting),
          loginStore,
        ),
        deadline,
        aborted,
      ]);
    } catch (error) {
      // Transport and resolver failures may echo request headers. Never publish a saved key.
      const urlAuth =
        config.transport === 'http' || config.transport === 'sse'
          ? (config.config as McpHttpConfig | McpSseConfig).auth
          : undefined;
      const apiKey = typeof urlAuth === 'object' && urlAuth?.type === 'api-key';
      const vaultSecrets = configHasVaultRefs(config);
      const safeKeyError =
        error instanceof Error &&
        [
          'Invalid MCP API-key configuration.',
          'MCP API-key credential is unavailable.',
          'MCP credential destination was rejected.',
          VAULT_REF_ERROR_MESSAGE,
        ].includes(error.message);
      const failure =
        (apiKey || vaultSecrets) && !safeKeyError
          ? new Error(apiKey ? 'MCP API-key connection failed.' : 'MCP connection with a vault secret failed.')
          : error;
      this.emitServerState({
        serverName,
        state:
          this.disposed || (controller.signal.aborted && !String(controller.signal.reason).includes('timeout'))
            ? 'closed'
            : isAuthError(failure)
              ? 'needs-auth'
              : 'failed',
        error: failure instanceof Error ? failure.message : String(failure),
      });
      throw failure;
    } finally {
      setAuthorizationWaiting = undefined;
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', rejectAborted);
      if (this.connectionControllers.get(serverName) === controller) this.connectionControllers.delete(serverName);
    }

    const mcpClient = new McpClient(
      serverName,
      config.transport,
      connection.client,
      this.logger,
      {
        instruction: config.instruction,
        toolBlacklist: config.toolBlacklist,
        omitToolDescription: config.omitToolDescription,
        prompts: config.prompts,
      },
      this.outputGuard,
    );
    mcpClient.setDisconnectedCallback(() => undefined);
    mcpClient.oauthAuthorized = connection.oauthAuthorized === true;
    mcpClient.setAuthorizationRecovery(connection.recoverAuthorization);
    // Republish this connection's lifecycle on the manager-wide stream so a host can
    // follow every server from one subscription.
    mcpClient.setLifecycleChangeCallback((state, error) => {
      this.emitServerState({
        serverName,
        state: toServerState(state),
        oauthAuthorized: mcpClient.oauthAuthorized,
        ...(error ? { error } : {}),
      });
    });

    try {
      if (connection.stdioTransport) {
        mcpClient.setStdioTransport(connection.stdioTransport);
      }
      if (connection.processLease) {
        mcpClient.setProcessLease(connection.processLease);
      }

      controller.signal.throwIfAborted();
      if (this.disposed) throw new Error('The MCP client manager is disposed');
      mcpClient.setConnected(true);

      mcpClient.setReconnectFn(async (signal) => {
        try {
          if (this.disposed) throw new Error('The MCP client manager is disposed');
          return await this.createSdkClientConnection(serverName, config, signal);
        } catch (error) {
          this.logger.warn(`Failed to reconnect to ${serverName}`, 'transport unavailable');
          throw error;
        }
      });

      // Get server instruction from MCP server if config instruction is not provided
      if (!mcpClient.serverInstruction) {
        try {
          const serverInstruction = mcpClient['client'].getInstructions();
          if (serverInstruction) {
            mcpClient.serverInstruction = serverInstruction;
          }
        } catch {
          // Instructions are optional. Keep the client without logging provider data.
          this.logger.warn(`Failed to get server instruction from ${serverName}`);
        }
      }

      this.clients.set(serverName, mcpClient);
      return mcpClient;
    } catch (error) {
      await mcpClient.close();
      throw error;
    }
  }

  private createSdkClient(
    serverName: string,
    mode: 'auto' | 'legacy' = 'auto',
    validation = this.outputSchemaValidation,
  ): Client {
    const info = { name: '@agimon-ai/po-mcp-proxy-client', version: '0.1.0' };
    const options = {
      capabilities: structuredClone(this.clientCapabilities),
      versionNegotiation:
        mode === 'legacy'
          ? { mode: 'legacy' as const }
          : { mode: 'auto' as const, probe: { timeoutMs: 10_000, maxRetries: 0 } },
    };
    return validation
      ? new OutputSchemaCompatibilityClient(info, options, serverName, validation, this.host)
      : new Client(info, options);
  }

  private async createSdkClientConnection(
    serverName: string,
    config: McpServerConfig,
    signal?: AbortSignal,
    setAuthorizationWaiting?: (waiting: boolean) => void,
    loginStore?: TokenStore,
  ): Promise<ClientConnectionResult> {
    signal?.throwIfAborted();
    let connection: ClientConnectionResult;
    if (config.transport === 'stdio') {
      connection = await this.connectStdioSdkClient(
        serverName,
        this.createSdkClient(serverName),
        config.config as McpStdioConfig,
        signal,
      );
    } else if (config.transport === 'http' || config.transport === 'sse') {
      connection = await this.connectUrlSdkClient(
        serverName,
        config.transport,
        config.config as McpHttpConfig | McpSseConfig,
        true,
        signal,
        setAuthorizationWaiting,
        loginStore,
      );
    } else {
      const { transport } = config as unknown as { transport: string };
      throw new Error(`Unsupported transport type: ${transport}`);
    }
    if (signal?.aborted || this.disposed) {
      await closeConnection(connection);
      signal?.throwIfAborted();
      throw new Error('The MCP client manager is disposed');
    }
    return connection;
  }

  /**
   * Connect to an HTTP or SSE server, running the OAuth flow if the server demands one.
   *
   * Configured headers are handed to the SDK through `requestInit` only. The SDK folds
   * them into every request, including the SSE GET, alongside the headers it computes
   * itself (`Accept`, `mcp-protocol-version`, the bearer token); supplying an
   * `eventSourceInit.fetch` here instead would replace those rather than add to them.
   * @param serverName - Configured MCP server name
   * @param transportKind - Which URL transport to open
   * @param transportConfig - HTTP or SSE transport configuration
   * @param allowAuthorization - False on the post-authorization retry, so a server that
   *   still rejects us fails instead of prompting again
   * @returns The connected client
   */
  private async connectUrlSdkClient(
    serverName: string,
    transportKind: 'http' | 'sse',
    transportConfig: McpHttpConfig | McpSseConfig,
    allowAuthorization = true,
    signal?: AbortSignal,
    setAuthorizationWaiting?: (waiting: boolean) => void,
    loginStore?: TokenStore,
  ): Promise<ClientConnectionResult> {
    signal?.throwIfAborted();
    const localOrigin = this.localOnlyOrigins.get(serverName);
    if (localOrigin && localEndpoint(transportConfig).origin !== localOrigin)
      throw new Error('Local-only MCP destination changed. Remove and reattach the server.');
    const auth = transportConfig.auth;
    const apiKey = typeof auth === 'object' && auth?.type === 'api-key' ? auth : undefined;
    assertNoVaultRefs([transportConfig.url]);
    const vaultSecrets = recordHasVaultRef(transportConfig.headers) || hasVaultRef(transportConfig.bearerToken);
    let resolvedConfig = transportConfig;
    if (vaultSecrets) {
      const endpoint = new URL(transportConfig.url);
      if (!isCredentialEndpoint(endpoint)) throw new Error('MCP credential destination was rejected.');
      const target = { serverName, transport: transportKind, origin: endpoint.origin, signal };
      const resolvedHeaders = await resolveVaultRefRecord(
        transportConfig.headers,
        { ...target, field: 'header' },
        this.resolveSecret,
      );
      const resolvedBearer =
        transportConfig.bearerToken === undefined
          ? undefined
          : await resolveVaultRefs(
              transportConfig.bearerToken,
              { ...target, field: 'bearerToken' },
              this.resolveSecret,
            );
      // A connection-local copy: the stored configuration keeps the reference.
      resolvedConfig = {
        ...transportConfig,
        ...(resolvedHeaders ? { headers: resolvedHeaders } : {}),
        ...(resolvedBearer === undefined ? {} : { bearerToken: resolvedBearer }),
      };
    }
    let headers = this.resolveAuthHeaders(resolvedConfig);
    let credentialFetch: typeof fetch | undefined = localOrigin
      ? pinnedCredentialFetch(new URL(localOrigin))
      : undefined;
    if (apiKey) {
      const endpoint = new URL(transportConfig.url);
      const header = apiKey.mode === 'bearer' ? 'Authorization' : apiKey.name;
      const forbidden =
        /^(?:host|cookie|set-cookie|connection|keep-alive|te|trailer|upgrade|transfer-encoding|content-length|accept|origin|referer|forwarded|x-forwarded-.*|proxy-.*|sec-.*|mcp-session-id)$/i;
      if (
        (apiKey.mode !== 'bearer' && apiKey.mode !== 'header') ||
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header) ||
        (apiKey.mode === 'header' && (header.toLowerCase() === 'authorization' || forbidden.test(header))) ||
        !isCredentialEndpoint(endpoint) ||
        transportConfig.bearerToken ||
        transportConfig.bearerTokenEnv ||
        transportConfig.oauth !== undefined ||
        Object.keys(headers ?? {}).some((name) => ['authorization', header.toLowerCase()].includes(name.toLowerCase()))
      )
        throw new Error('Invalid MCP API-key configuration.');
      let resolved: Readonly<Record<string, string>> | undefined;
      try {
        resolved = await this.resolveUrlCredentials?.({
          serverName,
          transport: transportKind,
          url: endpoint.href,
          auth: apiKey,
          signal,
        });
      } catch {
        throw new Error('MCP API-key credential is unavailable.');
      }
      signal?.throwIfAborted();
      const value = resolved?.[header];
      if (
        !value ||
        Object.keys(resolved ?? {}).length !== 1 ||
        Array.from(value).some((character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127) ||
        (apiKey.mode === 'bearer' && !/^Bearer [^\s]+$/.test(value))
      )
        throw new Error('MCP API-key credential is unavailable.');
      headers = { ...headers, [header]: value };
      credentialFetch = pinnedCredentialFetch(endpoint);
    }
    // NOTE: the pinned fetch also covers OAuth discovery, so a server mixing vault references with
    // OAuth on another origin fails closed. Split the fetch per request kind if that combination appears.
    if (vaultSecrets && !credentialFetch) credentialFetch = pinnedCredentialFetch(new URL(transportConfig.url));
    const beforeDispatch = this.beforeDispatch;
    const binding = { url: transportConfig.url };
    if (beforeDispatch) {
      // Bind the transport before the SDK can read OAuth credentials, not after discovery.
      await beforeDispatch(serverName, binding);
      signal?.throwIfAborted();
      const send = credentialFetch ?? fetch;
      credentialFetch = async (input, init) => {
        await beforeDispatch(serverName, binding);
        signal?.throwIfAborted();
        return send(input, { ...init, redirect: 'error' });
      };
    }
    const shared = this.sharedHttp;
    const requestInit = headers ? { headers } : undefined;
    const authProvider = await this.createAuthProvider(serverName, transportConfig, signal, loginStore);
    signal?.throwIfAborted();
    const coordinatedAuth = authProvider
      ? new CoordinatedAuthProvider(authProvider, transportConfig.url, signal)
      : undefined;
    // An explicit sign-in and every temporary server stay local to the requesting manager.
    if (
      shared &&
      transportKind === 'http' &&
      !localOrigin &&
      !loginStore &&
      !this.serverTokenStores.has(serverName) &&
      !headers &&
      !apiKey &&
      !vaultSecrets &&
      !transportConfig.bearerTokenEnv &&
      !transportConfig.bearerToken &&
      !transportConfig.oauth &&
      (!auth || auth === 'oauth') &&
      new URL(binding.url).protocol === 'https:'
    ) {
      // Refresh a near-expiry grant before pinning its revision, even on a warm lease.
      await coordinatedAuth?.token();
      const identity = await shared.identity(serverName, binding.url);
      if (identity) {
        const check = async () => {
          await beforeDispatch?.(serverName, binding);
          if (identity !== (await shared.identity(serverName, binding.url))) throw new Error('MCP credential changed.');
          signal?.throwIfAborted();
        };
        const key = JSON.stringify([
          identity,
          serverName,
          binding.url,
          !!coordinatedAuth,
          this.clientCapabilities,
          this.outputSchemaValidation?.mode,
        ]);
        const lease = await shared.pool.lease(
          key,
          binding.url,
          {
            check,
            auth: coordinatedAuth,
            warnings: this.outputSchemaValidation,
          },
          (warnings) => this.createSdkClient(serverName, 'auto', warnings),
        );
        if (lease) return { client: lease, oauthAuthorized: coordinatedAuth?.suppliedToken === true };
      }
    }
    const client = this.createSdkClient(serverName, transportKind === 'sse' ? 'legacy' : 'auto');
    await authProvider?.prepareCallback();
    signal?.throwIfAborted();
    const options = {
      requestInit,
      authProvider: coordinatedAuth,
      ...(credentialFetch ? { fetch: credentialFetch } : {}),
    };
    const transport =
      transportKind === 'http'
        ? new StreamableHTTPClientTransport(new URL(transportConfig.url), options)
        : new SSEClientTransport(new URL(transportConfig.url), options);

    let cancellationClose: Promise<boolean> | undefined;
    const cancel = (): void => {
      authProvider?.cancelAuthorization();
      // The abort callback cannot reject. A failed close requests one retry in finally.
      cancellationClose = client.close().then(
        () => true,
        () => {
          this.logger.warn(`Failed to close cancelled client ${serverName}`, 'retrying during cleanup');
          return false;
        },
      );
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let connected = false;
    try {
      await client.connect(transport);
      signal?.throwIfAborted();
      connected = true;
      return {
        client,
        oauthAuthorized: coordinatedAuth?.suppliedToken === true,
        ...(coordinatedAuth
          ? {
              recoverAuthorization: (error: unknown, recoverySignal?: AbortSignal) =>
                coordinatedAuth.recover(error, recoverySignal),
            }
          : {}),
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (apiKey) throw new Error('MCP API-key connection failed.');
      if (
        !authProvider ||
        !coordinatedAuth ||
        !allowAuthorization ||
        (!(error instanceof InsufficientScopeError) && (!isAuthError(error) || !authProvider.hasPendingAuthorization()))
      ) {
        throw error;
      }

      this.logger.info(`[oauth] Waiting for authorization of MCP server "${serverName}"`);
      // The callback reservation owns the human approval deadline. Network work
      // before URL delivery and after the redirect still uses the connection timeout.
      setAuthorizationWaiting?.(true);
      await coordinatedAuth.recover(error, signal, () => {
        setAuthorizationWaiting?.(false);
        this.emitServerState({ serverName, state: 'connecting' });
      });
      signal?.throwIfAborted();

      // Reconnect on a fresh client and transport rather than reusing these: a transport
      // that already attempted a start cannot be started again, and the tokens
      // finishAuth just persisted are picked up by the new provider anyway.
      return await this.connectUrlSdkClient(
        serverName,
        transportKind,
        transportConfig,
        false,
        signal,
        setAuthorizationWaiting,
        loginStore,
      );
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (!connected) {
        authProvider?.cancelAuthorization();
        if (!(await cancellationClose)) {
          // Preserve the connection error and avoid logging transport credentials.
          await client.close().catch(() => this.logger.warn(`Failed to close client ${serverName}`, 'cleanup failed'));
        }
      }
    }
  }

  /**
   * Merge configured headers with a resolved bearer token.
   *
   * A `bearerTokenEnv` that is not set in the environment yields no Authorization
   * header rather than the literal string `undefined`, so the server reports a normal
   * 401 instead of a confusing parse error.
   * @param transportConfig - HTTP or SSE transport configuration
   * @returns Headers to send, or undefined when there are none
   */
  private resolveAuthHeaders(transportConfig: McpHttpConfig | McpSseConfig): Record<string, string> | undefined {
    const headers = { ...transportConfig.headers };

    if (resolveAuthScheme(transportConfig) === 'bearer') {
      const token =
        transportConfig.bearerTokenEnv && this.env
          ? this.env[transportConfig.bearerTokenEnv]
          : resolveBearerToken(transportConfig, this.host);
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      } else {
        this.logger.warn(
          `[oauth] Bearer auth configured for an MCP server but no token was resolved${
            transportConfig.bearerTokenEnv ? ` (env ${transportConfig.bearerTokenEnv} is unset)` : ''
          }.`,
        );
      }
    }

    return Object.keys(headers).length > 0 ? headers : undefined;
  }

  /**
   * Build the OAuth provider for a server, when it uses OAuth.
   *
   * No loopback listener is bound here. Most URL servers never challenge for
   * authorization, and binding a port for each of them on connect would be pure waste;
   * the provider binds on demand when it actually surfaces an authorization URL.
   * @param serverName - Configured MCP server name
   * @param transportConfig - HTTP or SSE transport configuration
   * @returns A provider for the SDK transport, or undefined
   */
  private async createAuthProvider(
    serverName: string,
    transportConfig: McpHttpConfig | McpSseConfig,
    signal?: AbortSignal,
    loginStore?: TokenStore,
  ): Promise<McpOAuthProvider | undefined> {
    return createOAuthProvider({
      serverName,
      config: transportConfig,
      verifyIdentity: this.verifyIdentity,
      store: loginStore ?? this.serverTokenStores.get(serverName) ?? this.tokenStore,
      logger: this.logger,
      callbackTimeoutMs: this.callbackTimeoutMs,
      workspaceRoot: this.repositoryPath,
      host: this.host,
      ...(this.callbackServer ? { callbackServer: this.callbackServer } : {}),
      onAuthorizationUrl: (url, name) => {
        signal?.throwIfAborted();
        this.emitServerState({ serverName: name, state: 'needs-auth' });
        if (this.onAuthorizationUrl) return this.onAuthorizationUrl(url, name);
        this.logger.info('[oauth] MCP server requires authorization.');
      },
    });
  }

  /**
   * Forward a downstream server's stderr to the log instead of this terminal.
   *
   * Servers routinely announce themselves on stderr, and an embedding host cannot
   * afford that reaching its own output. Draining also matters on its own: an
   * unread pipe fills and blocks the child once it has written enough.
   */
  private relayChildStderr(serverName: string, stderr: ProxyReadableStream | null): void {
    if (!stderr) return;
    stderr.on('data', (chunk: Uint8Array | string) => {
      const text = (
        typeof chunk === 'string' ? chunk : new TextDecoder('utf-8', { ignoreBOM: true }).decode(chunk)
      ).trimEnd();
      if (text) this.logger.debug(`[${serverName}] ${text}`);
    });
    // A child that dies mid-write must not take the proxy with it.
    stderr.on('error', () => this.logger.warn('mcp_proxy.server.stderr_failed', { serverName }));
  }

  private async connectStdioSdkClient(
    serverName: string,
    client: Client,
    config: McpStdioConfig,
    signal?: AbortSignal,
  ): Promise<ClientConnectionResult> {
    assertNoVaultRefs([config.command, ...(config.args ?? []), config.cwd]);
    // Resolved values go only into this child's environment, never into `this.env` or the stored config.
    const childEnv = await resolveVaultRefRecord(
      config.env,
      { serverName, field: 'env', transport: 'stdio', command: config.command, args: [...(config.args ?? [])], signal },
      this.resolveSecret,
    );
    signal?.throwIfAborted();
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      cwd: this.executionCwd
        ? requireProxyHost(this.host).path.resolve(this.executionCwd, config.cwd ?? '.')
        : this.workspaceRoot
          ? requireProxyHost(this.host).path.resolve(this.workspaceRoot, config.cwd ?? '.')
          : config.cwd,
      env: {
        ...(this.env ?? requireProxyHost(this.host).process.env),
        ...childEnv,
        // Give nested MCP servers the same checkout identity used for their
        // parent lease, even when the proxy itself was launched elsewhere.
        PROJECT_PATH: this.repositoryPath,
      } as Record<string, string>,
      // The SDK defaults child stderr to `inherit`. That is harmless for a proxy
      // running as its own process, but an embedding host shares this terminal:
      // a downstream server announcing itself on stderr would print straight
      // through a TUI and corrupt the frame. Piped here and relayed to the log.
      stderr: 'pipe',
    });

    const abort = () => {
      void closeConnection({ client, stdioTransport: transport }).catch((error) =>
        this.logger.warn(`Failed to close cancelled stdio connection for ${serverName}`, error),
      );
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      await client.connect(transport);
      signal?.throwIfAborted();
      this.relayChildStderr(serverName, transport.stderr);

      // v2 probes legacy children in a disposable sibling process. Only the
      // final session child's public pid is leased; never touch SDK internals.
      const sessionPid = transport.pid;
      if (typeof sessionPid !== 'number' || sessionPid <= 0) {
        throw new Error(`Failed to capture pid for stdio child process on server "${serverName}"`);
      }

      const host = requireProxyHost(this.host);
      const processLease = await registerProcess({
        host,
        pid: sessionPid,
        resourceKey:
          'child:' +
          host.crypto.sha256Hex(JSON.stringify([this.repositoryPath, serverName])) +
          ':' +
          crypto.randomUUID(),
      });

      // The SDK owns the child process. Observe its public connection callback
      // rather than relying on a private `_process` field (not exposed in v2).
      client.onclose = () => {
        const connection = this.clients.get(serverName);
        if (connection instanceof McpClient) connection.handleStdioClosed(transport);
      };
      return { client, processLease, stdioTransport: transport };
    } catch (error) {
      try {
        await closeConnection({ client, stdioTransport: transport });
      } catch (cleanupError) {
        this.logger.warn(`Failed to clean up incomplete stdio connection for ${serverName}`, cleanupError);
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  /**
   * Get a connected client by server name
   */
  getClient(serverName: string): McpClientConnection | undefined {
    return this.clients.get(serverName);
  }

  /**
   * Get all connected clients
   */
  getAllClients(): McpClientConnection[] {
    return Array.from(this.clients.values());
  }

  /**
   * Disconnect from a specific server
   */
  async disconnectServer(serverName: string): Promise<void> {
    this.connectionControllers.get(serverName)?.abort(new Error(`MCP connection '${serverName}' was closed`));
    const pending = this.connectionPromises.get(serverName);
    this.connectionPromises.delete(serverName);
    const client = this.clients.get(serverName);
    this.clients.delete(serverName);
    await Promise.all([pending?.catch(() => undefined), client?.close()]);
  }

  /**
   * Disconnect from all servers
   */
  async disconnectAll(): Promise<void> {
    const clients = [...this.clients.values()];
    const pending = [...this.connectionPromises.values()];
    this.clients.clear();
    this.connectionPromises.clear();
    for (const controller of this.connectionControllers.values()) {
      controller.abort(new Error('MCP connections were closed'));
    }
    this.connectionControllers.clear();
    const results = await Promise.allSettled([
      ...clients.map((client) => client.close()),
      ...pending.map((connection) => connection.catch(() => undefined)),
    ]);
    const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
    if (errors.length) throw new AggregateError(errors, 'Failed to close MCP connections');
  }

  /** Terminal, idempotent container disposal. Unlike disconnectAll, this cannot reconnect. */
  dispose(): Promise<void> {
    this.disposed = true;
    this.disposePromise ??= this.disconnectAll();
    return this.disposePromise;
  }

  /**
   * Check if a server is connected
   */
  isConnected(serverName: string): boolean {
    return this.clients.get(serverName)?.getLifecycleState() === 'connected';
  }

  getConnectionState(serverName: string): McpClientLifecycleState | undefined {
    return this.clients.get(serverName)?.getLifecycleState();
  }
}
