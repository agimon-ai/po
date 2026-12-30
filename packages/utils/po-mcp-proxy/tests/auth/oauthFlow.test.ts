/// <reference types="node" />
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  auth,
  type FetchLike,
  InsufficientScopeError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type AuthEntry,
  type TokenStore,
  withTokenStoreLock,
  McpOAuthProvider,
  MemoryTokenStore,
  OAuthCallbackServer,
} from '../../src/auth';
import { CoordinatedAuthProvider } from '../../src/auth/coordinatedAuthProvider';
import { createNodeProxyHost } from '../../src/bin/nodeHost';

const host = createNodeProxyHost();

/**
 * End-to-end OAuth against a local authorization server.
 *
 * Exercises the whole chain the SDK drives through our provider: RFC 9728 protected
 * resource metadata, RFC 8414 authorization server metadata, RFC 7591 dynamic client
 * registration, PKCE authorization, code exchange, and refresh.
 */

interface FakeAuthServer {
  origin: string;
  loseResponse?: boolean;
  close: () => Promise<void>;
  registrations: Array<Record<string, unknown>>;
  tokenRequests: Array<Record<string, string>>;
  lastAuthorizeQuery?: URLSearchParams;
}

async function startFakeAuthorizationServer(): Promise<FakeAuthServer> {
  const registrations: Array<Record<string, unknown>> = [];
  const tokenRequests: Array<Record<string, string>> = [];
  const state: { lastAuthorizeQuery?: URLSearchParams } = {};
  let origin = '';

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/.well-known/oauth-protected-resource') {
      json(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      return;
    }

    if (url.pathname === '/.well-known/oauth-authorization-server') {
      json(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
        code_challenge_methods_supported: ['S256'],
      });
      return;
    }

    if (url.pathname === '/register') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        registrations.push(parsed);
        json(201, { ...parsed, client_id: 'dynamic-client-id', client_secret: 'dynamic-secret' });
      });
      return;
    }

    if (url.pathname === '/authorize') {
      state.lastAuthorizeQuery = url.searchParams;
      json(200, { ok: true });
      return;
    }

    if (url.pathname === '/token') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const params = Object.fromEntries(new URLSearchParams(body));
        tokenRequests.push(params);
        if (fake.loseResponse) {
          res.destroy();
          return;
        }
        json(200, {
          access_token: params.grant_type === 'refresh_token' ? 'access-refreshed' : 'access-initial',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'refresh-1',
        });
      });
      return;
    }

    json(404, { error: 'not_found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;

  const fake: FakeAuthServer = {
    origin,
    registrations,
    tokenRequests,
    get lastAuthorizeQuery() {
      return state.lastAuthorizeQuery;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
  return fake;
}

describe('OAuth flow against a local authorization server', () => {
  let authServer: FakeAuthServer;
  let callbackServer: OAuthCallbackServer;
  let store: MemoryTokenStore;

  beforeEach(async () => {
    authServer = await startFakeAuthorizationServer();
    callbackServer = new OAuthCallbackServer({ host });
    store = new MemoryTokenStore();
  });

  afterEach(async () => {
    await callbackServer.close();
    await authServer.close();
  });

  /** Authorization URLs handed to the host, newest last. */
  let authorizationUrls: URL[];

  function createProvider(
    config?: ConstructorParameters<typeof McpOAuthProvider>[0]['config'],
    verifyIdentity?: ConstructorParameters<typeof McpOAuthProvider>[0]['verifyIdentity'],
  ): McpOAuthProvider {
    authorizationUrls = [];
    return new McpOAuthProvider({
      serverName: 'api',
      serverUrl: `${authServer.origin}/mcp`,
      store,
      callbackServer,
      config,
      verifyIdentity,
      // Ephemeral so concurrent runs never collide; production pins the port so the
      // registered redirect URI still matches on the next start.
      callbackPort: 0,
      // The client never fetches /authorize; it builds the URL and hands it to the
      // host to open, so assertions read it from here rather than from the server.
      onAuthorizationUrl: (url) => {
        authorizationUrls.push(url);
      },
    });
  }

  it('sends the configured MCP resource when resource discovery is unavailable', async () => {
    await callbackServer.listen(0);
    const provider = createProvider();
    const serverUrl = provider.serverUrl;
    const fetchFn = (input: string | URL, init?: RequestInit) =>
      String(input).includes('oauth-protected-resource')
        ? Promise.resolve(new Response(null, { status: 404 }))
        : fetch(input, init);
    await auth(provider, { serverUrl, fetchFn });
    expect(authorizationUrls.at(-1)?.searchParams.getAll('resource')).toEqual([serverUrl]);
    await auth(provider, { serverUrl, fetchFn, authorizationCode: 'code-from-redirect' });
    expect(authServer.tokenRequests.at(-1)?.resource).toBe(serverUrl);
    await expect(provider.validateResourceURL(serverUrl, 'https://other.example/mcp')).rejects.toThrow('mismatch');
  });
  it('discovers metadata, registers dynamically, and starts a PKCE authorization', async () => {
    await callbackServer.listen(0);
    const provider = createProvider();

    const result = await auth(provider, { serverUrl: `${authServer.origin}/mcp` });

    expect(result).toBe('REDIRECT');

    // RFC 7591 dynamic registration happened with our advertised metadata.
    expect(authServer.registrations).toHaveLength(1);
    expect(authServer.registrations[0].grant_types).toEqual(['authorization_code', 'refresh_token']);

    // PKCE challenge was built into the authorization URL and the verifier persisted.
    const query = authorizationUrls.at(-1)?.searchParams;
    expect(query?.getAll('resource')).toEqual([provider.serverUrl]);
    expect(query?.get('code_challenge_method')).toBe('S256');
    expect(query?.get('code_challenge')).toBeTruthy();
    expect(query?.get('client_id')).toBe('dynamic-client-id');
    expect(query?.get('state')).toBeTruthy();
    await expect(provider.codeVerifier()).resolves.toBeTruthy();
  });

  it('waits for token-store writes before delivering an authorization URL', async () => {
    await callbackServer.listen(0);
    const provider = createProvider();
    let releaseWrite!: () => void;
    let reportWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      reportWrite = resolve;
    });
    const writeReleased = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const originalWrite = store.write.bind(store);
    vi.spyOn(store, 'write').mockImplementationOnce(async (name, entry) => {
      reportWrite();
      await writeReleased;
      await originalWrite(name, entry);
    });

    const authorization = auth(provider, { serverUrl: `${authServer.origin}/mcp` });
    await writeStarted;
    expect(authorizationUrls).toHaveLength(0);
    releaseWrite();
    await expect(authorization).resolves.toBe('REDIRECT');
    expect(authorizationUrls).toHaveLength(1);
  });

  it('exchanges an authorization code for tokens', async () => {
    await callbackServer.listen(0);
    const provider = createProvider();
    await auth(provider, { serverUrl: `${authServer.origin}/mcp` });

    const result = await auth(provider, {
      serverUrl: `${authServer.origin}/mcp`,
      authorizationCode: 'code-from-redirect',
    });

    expect(result).toBe('AUTHORIZED');
    expect((await provider.tokens())?.access_token).toBe('access-initial');
    expect((await provider.tokens())?.issuer).toBe(authServer.origin);
    expect((await provider.clientInformation())?.issuer).toBe(authServer.origin);

    const exchange = authServer.tokenRequests.at(-1);
    expect(exchange?.grant_type).toBe('authorization_code');
    expect(exchange?.code).toBe('code-from-redirect');
    // PKCE verifier accompanies the exchange.
    expect(exchange?.code_verifier).toBeTruthy();
  });

  it('rejects a mismatched RFC 9207 callback issuer before sending a token request', async () => {
    await callbackServer.listen(0);
    const provider = createProvider();
    await auth(provider, { serverUrl: `${authServer.origin}/mcp` });
    const exchanges = authServer.tokenRequests.length;
    await expect(
      auth(provider, {
        serverUrl: `${authServer.origin}/mcp`,
        authorizationCode: 'code-from-redirect',
        iss: 'https://attacker.example.test',
      }),
    ).rejects.toThrow();
    expect(authServer.tokenRequests).toHaveLength(exchanges);
  });

  it('refreshes an expired access token without a new authorization', async () => {
    await callbackServer.listen(0);
    const provider = createProvider();
    await auth(provider, { serverUrl: `${authServer.origin}/mcp` });
    await auth(provider, { serverUrl: `${authServer.origin}/mcp`, authorizationCode: 'code-from-redirect' });

    // Simulate an access token that has aged out but retains its refresh token.
    await provider.saveTokens({ access_token: 'stale', token_type: 'Bearer', refresh_token: 'refresh-1' });

    const result = await auth(provider, { serverUrl: `${authServer.origin}/mcp` });

    expect(result).toBe('AUTHORIZED');
    expect((await provider.tokens())?.access_token).toBe('access-refreshed');
    expect(authServer.tokenRequests.at(-1)?.grant_type).toBe('refresh_token');
  });

  it('uses a pre-registered client without dynamic registration', async () => {
    await callbackServer.listen(0);
    const provider = createProvider({ clientId: 'preregistered', clientSecret: 'shh' });

    await auth(provider, { serverUrl: `${authServer.origin}/mcp` });

    expect(authServer.registrations).toHaveLength(0);
    expect(authorizationUrls.at(-1)?.searchParams.get('client_id')).toBe('preregistered');
  });

  it('runs client_credentials without a redirect', async () => {
    const provider = createProvider({ grantType: 'client_credentials', clientId: 'svc', clientSecret: 'secret' });

    const result = await auth(provider, { serverUrl: `${authServer.origin}/mcp` });

    expect(result).toBe('AUTHORIZED');
    expect(authServer.tokenRequests.at(-1)?.grant_type).toBe('client_credentials');
    expect((await provider.tokens())?.access_token).toBe('access-initial');
  });

  it('completes the browser round trip end to end', async () => {
    await callbackServer.listen(0);
    const provider = createProvider();

    // 1. The SDK builds the URL and hands it to the host, reserving the redirect.
    expect(await auth(provider, { serverUrl: `${authServer.origin}/mcp` })).toBe('REDIRECT');

    // 2. The user approves; the authorization server redirects to our loopback listener.
    const pendingCode = provider.waitForAuthorizationCode();
    const authorizationUrl = authorizationUrls.at(-1);
    const state = authorizationUrl?.searchParams.get('state');
    const redirectUri = authorizationUrl?.searchParams.get('redirect_uri');
    expect(redirectUri).toBe(`http://127.0.0.1:${callbackServer.getPort()}/callback`);
    await fetch(`${redirectUri}?state=${state}&code=code-from-browser`);

    // 3. The caller exchanges the code the listener captured.
    const code = await pendingCode;
    expect(code).toBe('code-from-browser');
    expect(await auth(provider, { serverUrl: `${authServer.origin}/mcp`, authorizationCode: code })).toBe('AUTHORIZED');
    expect((await provider.tokens())?.access_token).toBe('access-initial');
  });

  it('coalesces concurrent real HTTP transport 401 refreshes across providers', async () => {
    await store.write('api', {
      serverUrl: `${authServer.origin}/mcp`,
      generation: 1,
      tokens: { access_token: 'stale', token_type: 'Bearer', refresh_token: 'refresh-1', issuer: authServer.origin },
    });
    let rejected = 0;
    let bothRejected!: () => void;
    const rejectedTogether = new Promise<void>((resolve) => {
      bothRejected = resolve;
    });
    const transportFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.href;
      if (url.endsWith('/mcp')) {
        if (new Headers(init?.headers).get('authorization') === 'Bearer stale') {
          if (++rejected === 2) bothRejected();
          await rejectedTogether;
          return new Response(null, { status: 401 });
        }
        return new Response(null, { status: 202 });
      }
      return fetch(input, init);
    };
    const transports = [createProvider({ clientId: 'shared' }), createProvider({ clientId: 'shared' })].map(
      (provider) =>
        new StreamableHTTPClientTransport(new URL(`${authServer.origin}/mcp`), {
          authProvider: new CoordinatedAuthProvider(provider, `${authServer.origin}/mcp`),
          fetch: transportFetch,
        }),
    );
    try {
      await Promise.all(
        transports.map(async (transport) => {
          await transport.start();
          await transport.send({ jsonrpc: '2.0', method: 'notifications/test' });
        }),
      );
      expect(authServer.tokenRequests.filter((request) => request.grant_type === 'refresh_token')).toHaveLength(1);
      expect((await store.read('api'))?.tokens?.access_token).toBe('access-refreshed');
    } finally {
      await Promise.all(transports.map((transport) => transport.close()));
    }
  });

  it('refreshes near-expiry credentials once before requests and retains the issuing client', async () => {
    await store.write('api', {
      serverUrl: `${authServer.origin}/mcp`,
      generation: 1,
      expiresAt: Date.now() + 1000,
      clientInformation: { client_id: 'issued-for-hub', redirect_uris: ['https://hub.test/callback'] } as never,
      tokens: {
        access_token: 'stale',
        token_type: 'Bearer',
        refresh_token: 'refresh-1',
        expires_in: 3600,
        issuer: authServer.origin,
      },
    });
    const providers = [createProvider(), createProvider()].map(
      (provider) => new CoordinatedAuthProvider(provider, `${authServer.origin}/mcp`),
    );
    expect(await Promise.all(providers.map((provider) => provider.token()))).toEqual([
      'access-refreshed',
      'access-refreshed',
    ]);
    expect(authServer.tokenRequests).toHaveLength(1);
    expect(authServer.tokenRequests[0].client_id).toBe('issued-for-hub');
    expect((await store.read('api'))?.expiresAt).toBeGreaterThan(Date.now());
  });

  it('does not proactively refresh fresh or unknown-expiry entries', async () => {
    for (const expiresAt of [undefined, Date.now() + 3600000]) {
      await store.write('api', {
        serverUrl: `${authServer.origin}/mcp`,
        expiresAt,
        tokens: { access_token: 'fresh', token_type: 'Bearer', refresh_token: 'refresh', expires_in: 3600 },
      });
      expect(await new CoordinatedAuthProvider(createProvider(), `${authServer.origin}/mcp`).token()).toBe('fresh');
    }
    expect(authServer.tokenRequests).toHaveLength(0);
  });

  it('completes scope step-up and validates callback issuer through the coordinated facade', async () => {
    await callbackServer.listen(0);
    const provider = createProvider({ clientId: 'registered' });
    const coordinated = new CoordinatedAuthProvider(provider, `${authServer.origin}/mcp`);
    const recovery = coordinated.recover(new InsufficientScopeError({ requiredScope: 'read write' }));
    await vi.waitFor(() => expect(authorizationUrls).toHaveLength(1));
    const redirect = authorizationUrls[0].searchParams.get('redirect_uri');
    const state = authorizationUrls[0].searchParams.get('state');
    expect(authorizationUrls[0].searchParams.get('scope')).toContain('write');
    await fetch(`${redirect}?state=${state}&code=stepped-up&iss=${encodeURIComponent(authServer.origin)}`);
    await recovery;
    expect(authServer.tokenRequests.at(-1)?.code).toBe('stepped-up');
    expect((await store.read('api'))?.tokens?.access_token).toBe('access-initial');
  });

  async function stagedFlow(identityIssuer = authServer.origin) {
    await callbackServer.listen(0);
    const serverUrl = authServer.origin + '/mcp';
    const old = { serverUrl, tokens: { access_token: 'old', issuer: authServer.origin, token_type: 'Bearer' } };
    if (!(await store.read('api'))) await store.write('api', old);
    const draft = new MemoryTokenStore();
    const assertCurrent = vi.fn(async () => {});
    const cancel = vi.fn();
    const commit = vi.fn(async () => store.write('api', (await draft.read('api')) as AuthEntry));
    Object.assign(store, { beginLogin: async () => Object.assign(draft, { assertCurrent, cancel, commit }) });
    const controller = new AbortController();
    const provider = createProvider(undefined, async () => ({ issuer: identityIssuer, subject: 'provider-subject' }));
    const coordinator = new CoordinatedAuthProvider(provider, serverUrl);
    const recovery = coordinator.recover(new InsufficientScopeError({ requiredScope: 'read' }), controller.signal);
    await vi.waitFor(() => expect(authorizationUrls).toHaveLength(1));
    const query = authorizationUrls[0].searchParams;
    const callback = () => fetch(query.get('redirect_uri') + '?state=' + query.get('state') + '&code=approved');
    expect(await store.read('api')).toEqual(old);
    expect(await draft.read('api')).toMatchObject({
      codeVerifier: expect.any(String),
      clientInformation: { issuer: authServer.origin },
      discoveryState: { authorizationServerUrl: expect.any(String) },
    });
    return { serverUrl, controller, callback, recovery, old, assertCurrent, cancel, commit };
  }

  it('cancels a staged grant without changing credentials and rejects a late redirect', async () => {
    const flow = await stagedFlow();
    flow.controller.abort();
    await expect(flow.recovery).rejects.toThrow();
    expect(flow.cancel).toHaveBeenCalled();
    expect((await flow.callback()).ok).toBe(false);
    expect(await store.read('api')).toEqual(flow.old);
    expect(authServer.tokenRequests).toHaveLength(0);
  });

  it('rejects a replay during retry after losing the token response', async () => {
    const failed = await stagedFlow();
    authServer.loseResponse = true;
    const failure = expect(failed.recovery).rejects.toThrow();
    await failed.callback();
    await failure;
    expect(failed.commit).not.toHaveBeenCalled();
    expect(await store.read('api')).toEqual(failed.old);
    expect(authServer.tokenRequests).toHaveLength(1);

    authServer.loseResponse = false;
    const retry = await stagedFlow();
    expect((await failed.callback()).ok).toBe(false);
    expect(authServer.tokenRequests).toHaveLength(1);
    await retry.callback();
    await retry.recovery;
    expect(retry.commit).toHaveBeenCalledOnce();
    expect(authServer.tokenRequests).toHaveLength(2);
    expect((await store.read('api'))?.tokens?.access_token).toBe('access-initial');
  });

  it('does not publish a verified subject from another issuer', async () => {
    const flow = await stagedFlow('https://wrong.example.test');
    const failure = expect(flow.recovery).rejects.toThrow('identity mismatch');
    await flow.callback();
    await failure;
    expect(flow.commit).not.toHaveBeenCalled();
    expect(await store.read('api')).toEqual(flow.old);
  });

  it('rejects a coordinator bound to another path on the same origin', () => {
    expect(() => new CoordinatedAuthProvider(createProvider(), authServer.origin + '/other')).toThrow(
      'destination mismatch',
    );
  });

  it('checks stale authority before exchanging a staged code', async () => {
    const flow = await stagedFlow();
    flow.assertCurrent.mockRejectedValueOnce(new Error('stale login'));
    const failure = expect(flow.recovery).rejects.toThrow('stale login');
    await flow.callback();
    await failure;
    expect(flow.commit).not.toHaveBeenCalled();
    expect(await store.read('api')).toEqual(flow.old);
    expect(authServer.tokenRequests).toHaveLength(0);
  });

  it.each([true, false])('fences simultaneous refreshes after staged login, response lost=%s', async (lost) => {
    const flow = await stagedFlow();
    await flow.callback();
    await flow.recovery;
    expect(flow.commit).toHaveBeenCalledOnce();
    const entry = await store.read('api');
    expect(entry).toMatchObject({
      serverUrl: flow.serverUrl,
      tokens: { issuer: authServer.origin },
      verifiedIdentity: { issuer: authServer.origin, subject: 'provider-subject' },
    });
    expect(entry?.codeVerifier).toBeUndefined();
    await store.write('api', { ...entry, expiresAt: 0 });
    let uncertain = false;
    const beforeRefresh = vi.fn(async () => {
      if (uncertain) throw new Error('already redeemed');
      uncertain = true;
    });
    Object.assign(store, {
      withRefresh: <T>(name: string, _url: string, operation: (handle: TokenStore) => Promise<T>) =>
        withTokenStoreLock(store, name, async () => {
          const handle = Object.assign(new MemoryTokenStore(), { beforeRefresh });
          await handle.write(name, (await store.read(name)) as AuthEntry);
          const result = await operation(handle);
          await store.write(name, (await handle.read(name)) as AuthEntry);
          uncertain = false;
          return result;
        }),
    });
    authServer.loseResponse = lost;
    const token = () => new CoordinatedAuthProvider(createProvider(), flow.serverUrl).token();
    const results = await Promise.allSettled([token(), token()]);
    expect(results.map((result) => result.status)).toEqual(
      lost ? ['rejected', 'rejected'] : ['fulfilled', 'fulfilled'],
    );
    if (lost) await expect(token()).rejects.toThrow();
    expect(authServer.tokenRequests.filter((request) => request.grant_type === 'refresh_token')).toHaveLength(1);
    expect((await store.read('api'))?.verifiedIdentity).toEqual(entry?.verifiedIdentity);
    expect((await store.read('api'))?.tokens?.access_token).toBe(lost ? 'access-initial' : 'access-refreshed');
    expect(uncertain).toBe(lost);
  });

  it('surfaces UnauthorizedError as an auth failure the caller must resolve', () => {
    expect(new UnauthorizedError('nope')).toBeInstanceOf(Error);
  });
});
