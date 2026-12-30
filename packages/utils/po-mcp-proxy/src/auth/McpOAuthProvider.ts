/**
 * MCP OAuth Client Provider
 *
 * DESIGN PATTERNS:
 * - Adapter: implements the SDK's `OAuthClientProvider` over a pluggable `TokenStore`
 * - The SDK owns the protocol (discovery, DCR, PKCE, exchange, refresh); this owns
 *   persistence, the redirect, and the URL binding
 *
 * CODING STANDARDS:
 * - Bind every persisted credential to the server URL it was issued for
 * - Surface the authorization URL before opening a browser so headless users can copy it
 *
 * AVOID:
 * - Re-implementing OAuth protocol steps the SDK already performs
 * - Logging token material or authorization codes
 */

import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/client';
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';

import type { LoggerLike } from '../services/logger';
import type { OAuthServerConfig } from '../types';
import {
  type CallbackResult,
  DEFAULT_CALLBACK_PATH,
  DEFAULT_CALLBACK_PORT,
  type OAuthCallbackSink,
} from './callbackServer';
import { type AuthEntry, type LoginTokenStore, type TokenStore, withTokenStoreLock } from './tokenStore';

/** Client name advertised during dynamic client registration. */
const DEFAULT_CLIENT_NAME = 'mcp-proxy';

/** How often a waiting flow checks whether another session already authorized. */
const PEER_AUTHORIZATION_POLL_MS = 1000;

/**
 * Identify a token set without retaining it.
 *
 * Only ever compared against another fingerprint of the same shape, so the access
 * token itself never has to be held for the length of a flow.
 */
function fingerprintTokens(tokens: StoredOAuthTokens | undefined): string | undefined {
  return tokens?.access_token;
}

/** SDK tolerates one trailing slash on the RFC 8414 issuer identifier. */
function issuersMatch(first: string, second: string): boolean {
  return first.replace(/\/$/, '') === second.replace(/\/$/, '');
}

export interface McpOAuthProviderOptions {
  serverName: string;
  serverUrl: string;
  store: TokenStore;
  callbackServer: OAuthCallbackSink;
  config?: OAuthServerConfig;
  /** Optional host verifier. A raw OIDC payload or a Vault owner is not an authenticated subject. */
  verifyIdentity?: (
    tokens: StoredOAuthTokens,
    issuer: string,
    serverUrl: string,
  ) => Promise<AuthEntry['verifiedIdentity']>;
  logger?: LoggerLike;
  /**
   * Loopback port the redirect URI points at.
   *
   * Fixed rather than OS-assigned: the redirect URI is registered with the
   * authorization server and must still match on the next run. `0` opts into an
   * OS-assigned port for callers that do not persist a registration (tests, ephemeral
   * runtimes) and requires the callback server to be listening before authorization
   * starts, since the redirect URI is built before this provider binds anything.
   */
  callbackPort?: number;
  /** How long a surfaced authorization URL stays valid before the wait gives up. */
  callbackTimeoutMs?: number;
  /**
   * Invoked with the authorization URL instead of opening a browser.
   *
   * mcp-proxy has no UI, so the host decides how the user sees the URL. Without a
   * handler only the need for authorization is logged.
   */
  onAuthorizationUrl?: (url: URL, serverName: string) => void | Promise<void>;
}

/**
 * Implements the MCP SDK's OAuth client contract for one downstream server.
 *
 * Instances are per-server: credentials, PKCE verifier and registration are all keyed
 * by the configured server name and pinned to its URL.
 */
export class McpOAuthProvider implements OAuthClientProvider {
  private readonly serverName: string;
  readonly serverUrl: string;
  private readonly store: TokenStore;
  private readonly callbackServer: OAuthCallbackSink;
  private readonly config: OAuthServerConfig;
  private readonly logger?: LoggerLike;
  private readonly callbackPort: number;
  private readonly callbackTimeoutMs?: number;
  private readonly onAuthorizationUrl?: McpOAuthProviderOptions['onAuthorizationUrl'];

  /** CSRF state for the flow currently in progress, if any. */
  private pendingState?: string;
  private authorizationCancelled = false;

  /** Reserved redirect for the flow currently in progress, if any. */
  private pendingCallback?: Promise<CallbackResult>;

  /**
   * Credentials this flow issued, held in memory until the exchange consumes them.
   *
   * The store is machine-wide and shared by every process authorizing the same
   * server, and its writes are last-writer-wins. Two concurrent flows would otherwise
   * overwrite each other's PKCE verifier and dynamic registration between the redirect
   * and the exchange, and whichever lost would fail `invalid_grant` against a client
   * id it never used. Pinning what this instance saved keeps each flow self-consistent
   * whatever the interleaving; the store write stays as crash recovery.
   */
  private flowCodeVerifier?: string;
  private flowClientInformation?: StoredOAuthClientInformation;
  private flowDiscoveryState?: OAuthDiscoveryState;

  /**
   * The stored tokens as they were when this flow began.
   *
   * A different value later means some other session finished authorizing this server
   * and the credentials are already shared, so waiting for this flow's own redirect is
   * pointless.
   */
  private flowTokenFingerprint?: string;
  private tokenGeneration?: number;
  private tokenFingerprint?: string;
  private interactiveGrant = false;

  private login?: { draft: LoginTokenStore; provider: McpOAuthProvider };

  constructor(
    private readonly options: McpOAuthProviderOptions,
    private readonly transaction?: 'refresh' | 'login',
  ) {
    this.options = { ...options, config: { ...options.config } };
    this.serverName = options.serverName;
    this.serverUrl = options.serverUrl;
    this.store = options.store;
    this.callbackServer = options.callbackServer;
    this.config = this.options.config ?? {};
    this.logger = options.logger;
    this.callbackPort = options.callbackPort ?? DEFAULT_CALLBACK_PORT;
    this.callbackTimeoutMs = options.callbackTimeoutMs;
    this.onAuthorizationUrl = options.onAuthorizationUrl;
  }

  get stagedLogin(): McpOAuthProvider | undefined {
    return this.login?.provider;
  }

  async beginLogin(signal?: AbortSignal): Promise<McpOAuthProvider> {
    if (!this.store.beginLogin) {
      if (this.fenced) throw new Error('Missing MCP login stage.');
      return this;
    }
    const draft = await this.store.beginLogin(this.serverName, this.serverUrl, signal);
    try {
      this.assertAuthorizationActive();
      signal?.throwIfAborted();
      if (this.login) throw new Error('OAuth sign-in already in progress.');
      const provider = new McpOAuthProvider({ ...this.options, store: draft }, 'login');
      this.login = { draft, provider };
      return provider;
    } catch (error) {
      draft.cancel();
      throw error;
    }
  }

  async checkLogin(): Promise<void> {
    this.assertAuthorizationActive();
    await this.login?.draft.assertCurrent();
    this.assertAuthorizationActive();
  }

  async commitLogin(): Promise<void> {
    const login = this.login;
    if (!login) return;
    await this.checkLogin();
    await login.draft.commit();
    this.login = undefined;
  }

  discardLogin(): void {
    this.login?.provider.cancelAuthorization();
    this.login?.draft.cancel();
    this.login = undefined;
  }

  get fenced(): boolean {
    return typeof this.store.withRefresh === 'function' || typeof this.store.beginLogin === 'function';
  }

  async withRefresh(operation: (provider: McpOAuthProvider) => Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!this.store.withRefresh) {
      if (this.fenced) throw new Error('Missing MCP refresh fence.');
      return this.withCredentialLock(() => operation(this), signal);
    }
    return this.store.withRefresh(
      this.serverName,
      this.serverUrl,
      (store) => operation(new McpOAuthProvider({ ...this.options, store }, 'refresh')),
      signal,
    );
  }

  async beforeRefresh(): Promise<void> {
    if (!this.store.beforeRefresh && !this.store.isEphemeral) throw new Error('Missing MCP refresh lease.');
    await this.store.beforeRefresh?.();
  }

  /** Ephemeral clients must know their actual port before dynamic registration. */
  async prepareCallback(): Promise<void> {
    if (this.callbackPort === 0) await this.callbackServer.listen(0);
  }

  /**
   * Redirect URI presented to the authorization server.
   *
   * Returns undefined for `client_credentials`, which the SDK treats as a
   * non-interactive flow requiring no redirect.
   *
   * Computed from the configured port rather than from the live listener, so it is
   * stable before the listener binds and identical on every run — a dynamically
   * registered client would otherwise replay a `client_id` whose registered
   * `redirect_uri` no longer matches.
   */
  get redirectUrl(): string | undefined {
    if (this.config.grantType === 'client_credentials') {
      return undefined;
    }
    if (this.config.redirectUri) {
      return this.config.redirectUri;
    }
    // A sink serving its own reachable callback knows an address no loopback
    // port can express, which is the only kind a browser on another machine
    // can reach.
    const sinkRedirect = this.callbackServer.redirectUri?.();
    if (sinkRedirect) {
      return sinkRedirect;
    }
    // Port 0 means "whatever the listener was given"; reading it back keeps the URI a
    // real address instead of the literal :0 the configured value would produce.
    const port = this.callbackPort > 0 ? this.callbackPort : (this.callbackServer.getPort() ?? DEFAULT_CALLBACK_PORT);
    return `http://127.0.0.1:${port}${DEFAULT_CALLBACK_PATH}`;
  }

  get clientMetadata(): OAuthClientMetadata {
    const isClientCredentials = this.config.grantType === 'client_credentials';
    const redirectUris = isClientCredentials ? [] : [this.redirectUrl as string];

    return {
      client_name: this.config.clientName ?? DEFAULT_CLIENT_NAME,
      ...(this.config.clientUri ? { client_uri: this.config.clientUri } : {}),
      redirect_uris: redirectUris,
      grant_types: isClientCredentials ? ['client_credentials'] : ['authorization_code', 'refresh_token'],
      response_types: isClientCredentials ? [] : ['code'],
      token_endpoint_auth_method: this.config.clientSecret ? 'client_secret_post' : 'none',
      ...(this.config.scope ? { scope: this.config.scope } : {}),
    };
  }

  /** Fresh CSRF state, retained so `redirectToAuthorization` can await the matching redirect. */
  state(): string {
    this.pendingState = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    return this.pendingState;
  }

  async clientInformation(ctx?: OAuthClientInformationContext): Promise<StoredOAuthClientInformation | undefined> {
    // A statically configured client always wins over anything previously registered,
    // so editing config takes effect without clearing stored state first.
    if (this.config.clientId) {
      return {
        client_id: this.config.clientId,
        ...(this.config.clientSecret ? { client_secret: this.config.clientSecret } : {}),
        ...(ctx ? { issuer: ctx.issuer } : {}),
      };
    }

    // Whatever this flow registered outranks the store, which a concurrent process
    // authorizing the same server may have overwritten since.
    if (
      this.flowClientInformation &&
      (!ctx || !this.flowClientInformation.issuer || issuersMatch(this.flowClientInformation.issuer, ctx.issuer))
    ) {
      return this.flowClientInformation;
    }

    const entry = await this.readBoundEntry();
    const info =
      (entry?.tokens?.refresh_token && !this.interactiveGrant) || this.registrationMatchesRedirect(entry ?? {})
        ? entry?.clientInformation
        : undefined;
    return ctx && info?.issuer && !issuersMatch(info.issuer, ctx.issuer) ? undefined : info;
  }

  async saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    if (ctx && clientInformation.issuer && !issuersMatch(clientInformation.issuer, ctx.issuer)) {
      throw new Error('OAuth client information issuer does not match the discovered issuer.');
    }
    this.flowClientInformation = clientInformation;
    await this.mergeEntry({ clientInformation });
  }

  async tokens(ctx?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
    const entry = await this.readBoundEntry();
    const tokens = entry?.tokens;
    this.tokenGeneration = entry?.generation;
    this.tokenFingerprint = fingerprintTokens(tokens);
    return ctx && tokens?.issuer && !issuersMatch(tokens.issuer, ctx.issuer) ? undefined : tokens;
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: OAuthClientInformationContext): Promise<void> {
    if (ctx && tokens.issuer && !issuersMatch(tokens.issuer, ctx.issuer)) {
      throw new Error('OAuth token issuer does not match the discovered issuer.');
    }
    this.flowCodeVerifier = undefined;
    const existing = await this.readBoundEntry();
    if (existing?.generation !== this.tokenGeneration || existing?.tokens?.access_token !== this.tokenFingerprint) {
      if (this.transaction) throw new Error('Stale MCP OAuth grant.');
      return;
    }
    let verifiedIdentity = this.transaction === 'refresh' ? existing?.verifiedIdentity : undefined;
    if (this.transaction) {
      const discovery = existing?.discoveryState;
      const issuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
      if (!issuer || issuer !== tokens.issuer || issuer !== ctx?.issuer || !tokens.access_token)
        throw new Error('Incomplete MCP OAuth grant.');
      const identity = await this.options.verifyIdentity?.(tokens, issuer, this.serverUrl);
      if (identity) {
        if (
          identity.issuer !== issuer ||
          !identity.subject?.trim() ||
          (verifiedIdentity && verifiedIdentity.subject !== identity.subject)
        )
          throw new Error('MCP OAuth identity mismatch.');
        verifiedIdentity = { issuer, subject: identity.subject };
      }
    }
    const expiresIn = tokens.expires_in;
    // The verifier is single-use; dropping it here keeps a spent secret off disk.
    await this.mergeEntry({
      tokens,
      ...(this.transaction ? { verifiedIdentity } : {}),
      generation: (existing?.generation ?? 0) + 1,
      expiresAt:
        typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
          ? Date.now() + expiresIn * 1000
          : undefined,
      codeVerifier: undefined,
    });
    this.tokenGeneration = (existing?.generation ?? 0) + 1;
    this.tokenFingerprint = tokens.access_token;
    this.interactiveGrant = false;
  }

  async validateResourceURL(serverUrl: string | URL, resource?: string): Promise<URL | undefined> {
    const requestedResource = resourceUrlFromServerUrl(serverUrl);
    if (requestedResource.href !== resourceUrlFromServerUrl(this.serverUrl).href)
      throw new Error('MCP OAuth destination mismatch.');
    // Without protected resource metadata the SDK omits the audience. Never copy
    // credentials or query parameters from a transport URL into a browser redirect.
    if (resource === undefined) {
      if (requestedResource.username || requestedResource.password || requestedResource.search) return undefined;
      return requestedResource;
    }
    if (!checkResourceAllowed({ requestedResource, configuredResource: resource }))
      throw new Error('MCP OAuth protected resource mismatch.');
    return new URL(resource);
  }
  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    this.flowDiscoveryState = state;
    await this.mergeEntry({ discoveryState: state });
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return this.flowDiscoveryState ?? (await this.readBoundEntry())?.discoveryState;
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.flowCodeVerifier = codeVerifier;
    await this.mergeEntry({ codeVerifier });
  }

  async codeVerifier(): Promise<string> {
    // The verifier this flow generated, not whichever one reached the shared store
    // last: exchanging with another process's verifier fails PKCE.
    if (this.flowCodeVerifier) return this.flowCodeVerifier;

    const entry = await this.readBoundEntry();
    if (!entry?.codeVerifier) {
      throw new Error(`No PKCE code verifier stored for MCP server "${this.serverName}"; restart the authorization.`);
    }
    return entry.codeVerifier;
  }

  /**
   * Bind the loopback listener, reserve the redirect, then hand the URL to the host.
   *
   * Ordering is the whole point: the moment the URL is surfaced the user can complete
   * the flow, and a redirect whose state was not reserved is answered with a 400. The
   * SDK calls this and then throws `UnauthorizedError`; the caller drives the rest by
   * awaiting {@link waitForAuthorizationCode}.
   * @param authorizationUrl - URL the user must visit to approve access
   */
  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.assertAuthorizationActive();
    const state = this.pendingState;
    if (!state) {
      throw new Error(`No authorization state was reserved for MCP server "${this.serverName}".`);
    }

    try {
      this.flowTokenFingerprint = this.tokenFingerprint;
      this.assertAuthorizationActive();
      await this.callbackServer.listen(this.callbackPort);
      this.assertAuthorizationActive();
      // Reserve before handing the URL to the host: the redirect can arrive immediately.
      await this.callbackServer.reserve(state, this.callbackTimeoutMs);
      if (this.authorizationCancelled) this.callbackServer.cancel(state);
      this.assertAuthorizationActive();
      this.pendingCallback = this.callbackServer.waitForCallback(state, this.callbackTimeoutMs);
      this.pendingCallback.catch(() => undefined);

      if (this.onAuthorizationUrl) {
        await this.onAuthorizationUrl(authorizationUrl, this.serverName);
        this.assertAuthorizationActive();
        return;
      }
      this.logger?.info('[oauth] MCP server requires authorization.');
    } catch (error) {
      this.cancelAuthorization();
      throw error;
    }
  }

  /** Release this attempt's callback reservation without changing persisted credentials. */
  cancelAuthorization(): void {
    this.authorizationCancelled = true;
    this.discardLogin();
    if (this.pendingState) this.callbackServer.cancel(this.pendingState);
    this.pendingCallback = undefined;
    this.pendingState = undefined;
  }

  private assertAuthorizationActive(): void {
    if (this.authorizationCancelled) throw new Error('Authorization cancelled.');
  }

  /**
   * Await the authorization code for the redirect reserved by the current flow.
   * @returns The authorization code to exchange
   */
  async waitForAuthorizationCode(): Promise<string> {
    return (await this.waitForAuthorizationCallback()).get('code') as string;
  }

  /** Preserve RFC 9207 `iss` through the manager into the SDK finishAuth overload. */
  async waitForAuthorizationCallback(): Promise<URLSearchParams> {
    const pending = this.pendingCallback;
    const state = this.pendingState;
    if (!pending) {
      throw new Error(`No authorization is in progress for MCP server "${this.serverName}".`);
    }

    const superseded = this.watchForPeerAuthorization();
    try {
      const result = await Promise.race([pending, superseded.result]);
      if (result.state !== state) throw new Error('OAuth callback state mismatch.');
      const params = new URLSearchParams({ code: result.code, state: result.state });
      if (result.iss !== undefined) params.set('iss', result.iss);
      return params;
    } catch (error) {
      // The reservation outlives a rejected race; take it down so it stops holding a
      // peer's listener open for a flow that will never be completed.
      if (state) this.callbackServer.cancel(state);
      throw error;
    } finally {
      superseded.stop();
      this.pendingCallback = undefined;
      this.pendingState = undefined;
    }
  }

  /**
   * Watch for another process completing this server's authorization.
   *
   * Every process in a workspace shares one token store, so one user approving one
   * browser tab authorizes all of them. Without this the other flows sit on a redirect
   * that will never arrive until the full callback timeout expires, when reconnecting
   * would already have worked.
   * @returns A promise that only ever rejects, and the way to stop watching
   */
  private watchForPeerAuthorization(): { result: Promise<never>; stop: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const stop = (): void => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };

    const failed = Deferred.makeUnsafe<never, unknown>();
    const baseline = this.flowTokenFingerprint;
    let warned = false;
    const poll = async (): Promise<void> => {
      if (stopped) return;
      const entry = await this.readBoundEntry().catch(() => {
        // A temporary read failure is not evidence of peer authorization. Keep polling.
        if (!stopped && !warned) this.logger?.warn('[oauth] Could not check peer authorization. Retrying.');
        warned = true;
        return undefined;
      });
      const current = fingerprintTokens(entry?.tokens);
      if (current !== undefined && current !== baseline) {
        const error = new Error(
          `MCP server "${this.serverName}" was authorized by another session; reconnect to use the shared credentials.`,
        );
        Deferred.doneUnsafe(failed, Exit.fail(error));
        return;
      }
      schedule();
    };
    const schedule = (): void => {
      if (stopped) return;
      timer = setTimeout(() => void poll(), PEER_AUTHORIZATION_POLL_MS);
      timer.unref?.();
    };
    schedule();
    const result = Effect.runPromise(Deferred.await(failed));
    // The race's winner leaves this rejection unobserved when the redirect lands first.
    result.catch(() => undefined);

    return { result, stop };
  }

  /** True once an authorization URL has been surfaced and its redirect reserved. */
  hasPendingAuthorization(): boolean {
    return this.pendingCallback !== undefined || Boolean(this.stagedLogin?.hasPendingAuthorization());
  }

  /**
   * Supply grant-specific token request parameters.
   *
   * Only `client_credentials` needs this: the SDK has no default for it, and without
   * an override it fails with "Either provider.prepareTokenRequest() or
   * authorizationCode is required". Returning undefined keeps the SDK's built-in
   * authorization_code behaviour for every other flow.
   * @param scope - Scope the SDK resolved for this request
   * @returns Token request parameters, or undefined to use the default
   */
  prepareTokenRequest(scope?: string): URLSearchParams | undefined {
    if (this.config.grantType !== 'client_credentials') {
      return undefined;
    }

    const params = new URLSearchParams({ grant_type: 'client_credentials' });
    const requestedScope = scope ?? this.config.scope;
    if (requestedScope) {
      params.set('scope', requestedScope);
    }
    return params;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    // The in-memory pins outrank the store on every read, so clearing only the store
    // would leave this flow replaying exactly what it was told to discard.
    if (scope === 'all' || scope === 'client') {
      this.flowClientInformation = undefined;
      this.flowCodeVerifier = undefined;
      this.flowDiscoveryState = undefined;
      await this.store.clear(this.serverName);
      return;
    }
    if (scope === 'tokens') {
      const current = await this.readBoundEntry();
      if (current?.generation !== this.tokenGeneration || current?.tokens?.access_token !== this.tokenFingerprint)
        return;
      await this.mergeEntry({ tokens: undefined, expiresAt: undefined });
      return;
    }
    if (scope === 'verifier') {
      this.flowCodeVerifier = undefined;
      await this.mergeEntry({ codeVerifier: undefined });
    }
    if (scope === 'discovery') {
      this.flowDiscoveryState = undefined;
      await this.mergeEntry({ discoveryState: undefined });
    }
  }

  /**
   * Read the stored entry, refusing anything issued for a different URL.
   * @returns The entry when it is bound to the current server URL
   */
  private async readBoundEntry(): Promise<AuthEntry | undefined> {
    const entry = await this.store.read(this.serverName);
    if (!entry) return undefined;
    if (entry.serverUrl !== this.serverUrl) {
      // Configuration repointed this server; credentials issued for the old endpoint
      // must never be replayed against the new one.
      this.logger?.warn(
        `[oauth] Stored credentials for "${this.serverName}" were issued for a different URL and were ignored.`,
      );
      return undefined;
    }
    if ((this.fenced || this.transaction) && entry.tokens) {
      const issuer = entry.tokens.issuer;
      const discovery = entry.discoveryState;
      const discovered = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
      if (
        !issuer ||
        !entry.tokens.access_token ||
        !entry.tokens.token_type ||
        (discovery && !issuersMatch(issuer, discovery.authorizationServerUrl)) ||
        (discovered && discovered !== issuer) ||
        (entry.clientInformation && entry.clientInformation.issuer !== issuer) ||
        (entry.verifiedIdentity &&
          (entry.verifiedIdentity.issuer !== issuer || !entry.verifiedIdentity.subject?.trim()))
      )
        return undefined;
    }
    return entry;
  }

  /**
   * Whether a stored registration still names this process's redirect URI.
   *
   * A registration without redirect URIs belongs to a client-credentials client,
   * which has no redirect to disagree about.
   */
  private registrationMatchesRedirect(entry: AuthEntry): boolean {
    const registered =
      entry.clientInformation && 'redirect_uris' in entry.clientInformation
        ? entry.clientInformation.redirect_uris
        : undefined;
    if (!Array.isArray(registered) || registered.length === 0) return true;
    const current = this.redirectUrl;
    return current === undefined || registered.includes(current);
  }

  private async mergeEntry(patch: Partial<AuthEntry>): Promise<void> {
    const existing = (await this.readBoundEntry()) ?? {};
    await this.store.write(this.serverName, {
      ...existing,
      ...patch,
      serverUrl: this.serverUrl,
      updatedAt: Date.now(),
    });
  }

  /** Unlocked reads for the outer auth coordinator. SDK persistence callbacks must not relock. */
  readCredential(): Promise<AuthEntry | undefined> {
    return this.readBoundEntry();
  }

  prepareInteractiveGrant(): void {
    this.interactiveGrant = true;
    this.flowClientInformation = undefined;
  }

  withCredentialLock<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withTokenStoreLock(this.store, this.serverName, operation, signal);
  }
}
