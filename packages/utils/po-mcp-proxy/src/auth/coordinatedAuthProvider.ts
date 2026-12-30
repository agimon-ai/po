import {
  auth,
  type AuthOptions,
  type AuthProvider,
  computeScopeUnion,
  extractWWWAuthenticateParams,
  InsufficientScopeError,
  refreshAuthorization,
  UnauthorizedError,
  validateAuthorizationResponseIssuer,
} from '@modelcontextprotocol/client';

import type { McpOAuthProvider } from './McpOAuthProvider';

/** The transport must not run an uncoordinated SDK refresh behind this facade. */
export class CoordinatedAuthProvider implements AuthProvider {
  private sentToken?: string;
  /** Nonempty OAuth credential handed to the transport, not proof of enforcement. */
  get suppliedToken(): boolean {
    return Boolean(this.sentToken?.trim());
  }

  private retryAfter = 0;
  private challenge: Partial<AuthOptions> = {};

  constructor(
    readonly provider: McpOAuthProvider,
    private readonly serverUrl: string,
    private readonly signal?: AbortSignal,
  ) {
    if (provider.serverUrl !== serverUrl) throw new Error('MCP OAuth destination mismatch.');
  }

  private async authorize(
    provider: McpOAuthProvider,
    options: Partial<AuthOptions> = {},
    signal = this.signal,
  ): Promise<void> {
    signal?.throwIfAborted();
    await provider.tokens(); // Capture the credential generation used by this transaction.
    const fetchFn = options.fetchFn ?? this.challenge.fetchFn ?? fetch;
    let exchanged = false;
    const result = await auth(provider, {
      serverUrl: this.serverUrl,
      ...this.challenge,
      ...options,
      fetchFn: async (input, init) => {
        signal?.throwIfAborted();
        if (this.provider.fenced && options.authorizationCode && init?.method === 'POST') {
          if (exchanged) throw new Error('Authorization code already exchanged.');
          exchanged = true;
          await this.provider.checkLogin();
          signal?.throwIfAborted();
        }
        return fetchFn(input, {
          ...init,
          ...(signal ? { signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal } : {}),
          ...(this.provider.fenced && init?.method === 'POST' ? { redirect: 'error' } : {}),
        });
      },
    });
    signal?.throwIfAborted();
    if (result !== 'AUTHORIZED') {
      throw new UnauthorizedError();
    }
  }

  /** Use the SDK refresh primitive, not auth()'s retry and interactive fallback. */
  private async refresh(provider: McpOAuthProvider): Promise<void> {
    if (!this.provider.fenced) return this.authorize(provider);
    const signal = this.signal;
    signal?.throwIfAborted();
    const discovery = await provider.discoveryState();
    const tokens = await provider.tokens();
    const issuer = tokens?.issuer;
    if (!discovery?.authorizationServerUrl || !tokens?.refresh_token || !issuer)
      throw new Error('Incomplete MCP refresh grant.');
    const clientInformation = await provider.clientInformation({ issuer });
    if (!clientInformation || clientInformation.issuer !== issuer) throw new Error('Missing MCP refresh client.');
    const send = this.challenge.fetchFn ?? fetch;
    let redeemed = false;
    const refreshed = await refreshAuthorization(discovery.authorizationServerUrl, {
      metadata: discovery.authorizationServerMetadata,
      resource: discovery.resourceMetadata?.resource,
      clientInformation,
      refreshToken: tokens.refresh_token,
      fetchFn: async (input, init) => {
        signal?.throwIfAborted();
        if (redeemed) throw new Error('Repeated MCP refresh request.');
        redeemed = true;
        await provider.beforeRefresh();
        signal?.throwIfAborted();
        return send(input, { ...init, signal, redirect: 'error' });
      },
    });
    signal?.throwIfAborted();
    await provider.saveTokens({ ...refreshed, issuer }, { issuer });
  }

  private async startLogin(signal = this.signal): Promise<void> {
    const provider = await this.provider.beginLogin(signal);
    const cancel = () => this.provider.cancelAuthorization();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await this.authorize(provider, {}, signal);
      await this.provider.commitLogin(); // client_credentials has no redirect
    } catch (error) {
      if (!provider.hasPendingAuthorization()) this.provider.discardLogin();
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async token(): Promise<string | undefined> {
    const entry = await this.provider.readCredential();
    const expiresIn = entry?.tokens?.expires_in;
    const skew =
      typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
        ? Math.min(60000, expiresIn * 500)
        : 0;
    if (
      entry?.tokens?.refresh_token &&
      entry.expiresAt !== undefined &&
      Number.isFinite(entry.expiresAt) &&
      Date.now() >= entry.expiresAt - skew &&
      Date.now() >= this.retryAfter &&
      !this.provider.hasPendingAuthorization()
    ) {
      try {
        await this.provider.withRefresh(async (provider) => {
          const latest = await provider.readCredential();
          if (latest?.expiresAt !== undefined && Date.now() >= latest.expiresAt - skew) await this.refresh(provider);
        }, this.signal);
      } catch (error) {
        if (this.provider.fenced || error instanceof UnauthorizedError || this.signal?.aborted) throw error;
        // A transient refresh failure does not destroy a still-usable access token.
        this.retryAfter = Date.now() + 30000;
      }
    }
    this.sentToken = (await this.provider.tokens())?.access_token;
    return this.sentToken;
  }

  async onUnauthorized(context: Parameters<NonNullable<AuthProvider['onUnauthorized']>>[0]): Promise<void> {
    const sentToken = this.sentToken;
    this.challenge = { ...extractWWWAuthenticateParams(context.response), fetchFn: context.fetchFn };
    if (this.provider.fenced && (await this.provider.readCredential())?.tokens?.refresh_token) {
      await this.provider.withRefresh(async (provider) => {
        const latest = await provider.readCredential();
        if (latest?.tokens?.access_token !== sentToken) return;
        await this.refresh(provider);
      }, this.signal);
      return;
    }
    await this.provider.withCredentialLock(async () => {
      const latest = await this.provider.readCredential();
      if (latest?.tokens?.access_token && latest.tokens.access_token !== sentToken) return;
      if (this.provider.hasPendingAuthorization()) throw new UnauthorizedError();
      await this.startLogin();
    }, this.signal);
  }

  /** Called outside the transport after a redirect or a 403 scope challenge. */
  async recover(error: unknown, signal = this.signal, onExchange?: () => void): Promise<void> {
    signal?.throwIfAborted();
    if (error instanceof InsufficientScopeError) {
      await this.provider.withCredentialLock(async () => {
        const tokens = await this.provider.tokens();
        this.provider.prepareInteractiveGrant();
        this.challenge = {
          ...this.challenge,
          scope: computeScopeUnion(tokens?.scope, error.requiredScope),
          resourceMetadataUrl: error.resourceMetadataUrl,
          forceReauthorization: true,
        };
        try {
          await this.startLogin(signal);
        } catch (reason) {
          if (!(reason instanceof UnauthorizedError) || !this.provider.hasPendingAuthorization()) throw reason;
        }
      }, signal);
    }
    if (!this.provider.hasPendingAuthorization()) return;
    const cancel = () => this.provider.cancelAuthorization();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const provider = this.provider.stagedLogin ?? this.provider;
      const callback = await provider.waitForAuthorizationCallback();
      signal?.throwIfAborted();
      onExchange?.();
      await this.provider.withCredentialLock(async () => {
        await this.provider.checkLogin();
        const discovery = await provider.discoveryState();
        const metadata = discovery?.authorizationServerMetadata;
        validateAuthorizationResponseIssuer({
          iss: callback.get('iss') ?? undefined,
          expectedIssuer: metadata?.issuer ?? discovery?.authorizationServerUrl,
          issParameterSupported: metadata?.authorization_response_iss_parameter_supported === true,
        });
        await this.authorize(
          provider,
          {
            authorizationCode: callback.get('code') ?? undefined,
            iss: callback.get('iss') ?? undefined,
            forceReauthorization: false,
          },
          signal,
        );
        await this.provider.commitLogin();
      }, signal);
    } finally {
      this.provider.discardLogin();
      signal?.removeEventListener('abort', cancel);
    }
  }
}
