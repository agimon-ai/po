import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { OAuthTokens } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createOAuthProvider,
  DEFAULT_CALLBACK_PORT,
  FileTokenStore,
  McpOAuthProvider,
  MemoryTokenStore,
  OAuthCallbackServer,
  type OAuthCallbackSink,
} from '../../src/auth';
import { createNodeProxyHost } from '../../src/bin/nodeHost';

const host = createNodeProxyHost();

const SERVER_URL = 'https://api.example.test/mcp';
const OTHER_URL = 'https://attacker.example.test/mcp';

const tokens: OAuthTokens = { access_token: 'at-1', token_type: 'Bearer', refresh_token: 'rt-1' };

function createProvider(store = new MemoryTokenStore(), serverUrl = SERVER_URL): McpOAuthProvider {
  return new McpOAuthProvider({
    serverName: 'api',
    serverUrl,
    store,
    callbackServer: new OAuthCallbackServer({ host }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  });
}

describe('McpOAuthProvider', () => {
  describe('token persistence', () => {
    it('does not let a losing refresh clear or overwrite a peer generation', async () => {
      const store = new MemoryTokenStore();
      const winner = createProvider(store);
      await winner.saveTokens(tokens);
      const loser = createProvider(store);
      await loser.tokens();
      await winner.saveTokens({ ...tokens, access_token: 'rotated', refresh_token: 'rotated-refresh' });
      await loser.invalidateCredentials('tokens');
      await loser.saveTokens({ ...tokens, access_token: 'stale-result' });
      expect((await store.read('api'))?.tokens?.access_token).toBe('rotated');
      expect((await store.read('api'))?.generation).toBe(2);
    });

    it('protects a newer refresh generation even when the access token is unchanged', async () => {
      const store = new MemoryTokenStore();
      const winner = createProvider(store);
      await winner.saveTokens(tokens);
      const loser = createProvider(store);
      await loser.tokens();
      await winner.saveTokens({ ...tokens, refresh_token: 'rotated-refresh' });
      await loser.saveTokens({ ...tokens, refresh_token: 'stale-refresh' });
      expect((await store.read('api'))?.tokens?.refresh_token).toBe('rotated-refresh');
      expect((await store.read('api'))?.generation).toBe(2);
    });

    it('stamps finite absolute expiry without manufacturing expiry for old entries', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);
      await provider.saveTokens({ ...tokens, expires_in: 10 });
      expect((await store.read('api'))?.expiresAt).toBeGreaterThan(Date.now());
      await provider.saveTokens({ ...tokens, expires_in: Number.NaN });
      expect((await store.read('api'))?.expiresAt).toBeUndefined();
    });

    it('round-trips tokens through the store', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);

      await provider.saveTokens(tokens);

      expect(await provider.tokens()).toEqual(tokens);
    });

    it('binds stored credentials to the server URL they were issued for', async () => {
      const store = new MemoryTokenStore();
      await createProvider(store, SERVER_URL).saveTokens(tokens);

      // Config repointed the same server name at a different host.
      const rebound = createProvider(store, OTHER_URL);

      expect(await rebound.tokens()).toBeUndefined();
    });

    it('drops the PKCE verifier once tokens are saved', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);

      await provider.saveCodeVerifier('verifier-1');
      await provider.saveTokens(tokens);

      await expect(provider.codeVerifier()).rejects.toThrow('No PKCE code verifier stored');
    });

    it('throws a directive error when no verifier is stored', async () => {
      await expect(createProvider().codeVerifier()).rejects.toThrow('restart the authorization');
    });
  });

  describe('client information', () => {
    it('prefers a statically configured client over stored registration', async () => {
      const store = new MemoryTokenStore();
      await store.write('api', {
        serverUrl: SERVER_URL,
        clientInformation: { client_id: 'registered' } as never,
      });

      const provider = new McpOAuthProvider({
        serverName: 'api',
        serverUrl: SERVER_URL,
        store,
        callbackServer: new OAuthCallbackServer({ host }),
        config: { clientId: 'configured' },
      });

      expect((await provider.clientInformation())?.client_id).toBe('configured');
    });

    it('falls back to dynamically registered client information', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);

      await provider.saveClientInformation({ client_id: 'registered' } as never);

      expect((await provider.clientInformation())?.client_id).toBe('registered');
    });

    /**
     * Credentials are stored per server name and shared by every checkout on the
     * machine, while the callback port is per workspace. A registration made by one
     * checkout therefore names a redirect the next one is not listening on, and the
     * authorization server rejects that mismatch.
     */
    describe('when a stored registration names a different redirect', () => {
      function providerWithRegistration(redirectUris: string[], callbackPort: number) {
        const store = new MemoryTokenStore();
        const provider = new McpOAuthProvider({
          serverName: 'api',
          serverUrl: SERVER_URL,
          store,
          callbackServer: new OAuthCallbackServer({ host }),
          callbackPort,
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
        });
        return { store, provider };
      }

      it('keeps the issuing client for refresh, then replaces it for a new interactive grant', async () => {
        const { store, provider } = providerWithRegistration(['http://127.0.0.1:19876/callback'], 19901);
        await store.write('api', {
          serverUrl: SERVER_URL,
          tokens,
          clientInformation: {
            client_id: 'other-workspace',
            redirect_uris: ['http://127.0.0.1:19876/callback'],
          } as never,
        });

        expect(await provider.clientInformation()).toMatchObject({ client_id: 'other-workspace' });
        provider.prepareInteractiveGrant();
        expect(await provider.clientInformation()).toBeUndefined();
      });

      it('keeps the tokens, so an authorized session is not made to sign in again', async () => {
        const { store, provider } = providerWithRegistration(['http://127.0.0.1:19876/callback'], 19901);
        await store.write('api', {
          serverUrl: SERVER_URL,
          tokens,
          clientInformation: {
            client_id: 'other-workspace',
            redirect_uris: ['http://127.0.0.1:19876/callback'],
          } as never,
        });

        expect(await provider.tokens()).toEqual(tokens);
      });

      it('keeps a registration that names the current redirect', async () => {
        const { store, provider } = providerWithRegistration([], 19901);
        await store.write('api', {
          serverUrl: SERVER_URL,
          clientInformation: { client_id: 'mine', redirect_uris: ['http://127.0.0.1:19901/callback'] } as never,
        });

        expect((await provider.clientInformation())?.client_id).toBe('mine');
      });

      // A client-credentials client has no redirect to disagree about.
      it('keeps a registration that declares no redirects', async () => {
        const { store, provider } = providerWithRegistration([], 19901);
        await store.write('api', {
          serverUrl: SERVER_URL,
          clientInformation: { client_id: 'headless', redirect_uris: [] } as never,
        });

        expect((await provider.clientInformation())?.client_id).toBe('headless');
      });
    });
  });

  describe('v2 discovery and issuer binding', () => {
    it('persists discovery alongside the PKCE verifier for the callback leg', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);
      const discovery = { authorizationServerUrl: 'https://issuer.example.test' };
      await provider.saveDiscoveryState(discovery);
      await provider.saveCodeVerifier('verifier');
      expect(await createProvider(store).discoveryState()).toEqual(discovery);
      await provider.invalidateCredentials('discovery');
      expect(await createProvider(store).discoveryState()).toBeUndefined();
    });

    it('refuses credentials stamped for another issuer', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);
      await provider.saveTokens({ ...tokens, issuer: 'https://first.example.test' });
      await provider.saveClientInformation({ client_id: 'first', issuer: 'https://first.example.test' });
      expect(await provider.tokens({ issuer: 'https://second.example.test' })).toBeUndefined();
      expect(await provider.clientInformation({ issuer: 'https://second.example.test' })).toBeUndefined();
      expect((await provider.tokens())?.access_token).toBe(tokens.access_token);
    });
  });

  describe('credential invalidation', () => {
    it('clears only tokens when scoped to tokens', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);
      await provider.saveClientInformation({ client_id: 'registered' } as never);
      await provider.saveTokens(tokens);

      await provider.invalidateCredentials('tokens');

      expect(await provider.tokens()).toBeUndefined();
      expect((await provider.clientInformation())?.client_id).toBe('registered');
    });

    it('clears everything when scoped to all', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);
      await provider.saveTokens(tokens);

      await provider.invalidateCredentials('all');

      expect(await store.read('api')).toBeUndefined();
    });
  });

  describe('authorization URL delivery', () => {
    let callbackServer: OAuthCallbackServer;

    beforeEach(() => {
      callbackServer = new OAuthCallbackServer({ host });
    });

    afterEach(async () => {
      await callbackServer.close();
    });

    function authorizingProvider(onAuthorizationUrl?: (url: URL, serverName: string) => void): McpOAuthProvider {
      return new McpOAuthProvider({
        serverName: 'api',
        serverUrl: SERVER_URL,
        store: new MemoryTokenStore(),
        callbackServer,
        // 0 keeps the test off the fixed default port; production pins it so the
        // registered redirect URI survives a restart.
        callbackPort: 0,
        onAuthorizationUrl,
      });
    }

    it('hands the URL to the host when a handler is supplied', async () => {
      const onAuthorizationUrl = vi.fn();
      const provider = authorizingProvider(onAuthorizationUrl);
      provider.state();

      const url = new URL('https://auth.example.test/authorize?client_id=x');
      await provider.redirectToAuthorization(url);

      expect(onAuthorizationUrl).toHaveBeenCalledWith(url, 'api');
    });

    it('reserves the redirect before the URL reaches the host', async () => {
      const provider = authorizingProvider();
      const state = provider.state();
      // Asserted from inside the handler: once the user can click the URL the redirect
      // may land immediately, and an unreserved state is answered with a 400.
      let reservedWhenSurfaced = false;
      const withProbe = new McpOAuthProvider({
        serverName: 'api',
        serverUrl: SERVER_URL,
        store: new MemoryTokenStore(),
        callbackServer,
        callbackPort: 0,
        onAuthorizationUrl: () => {
          reservedWhenSurfaced = callbackServer.hasPendingAuthorizations();
        },
      });
      withProbe.state();

      await withProbe.redirectToAuthorization(new URL('https://auth.example.test/authorize'));

      expect(reservedWhenSurfaced).toBe(true);
      expect(state).toHaveLength(64);
    });

    it('returns the complete callback parameters including RFC 9207 issuer', async () => {
      const provider = authorizingProvider();
      const state = provider.state();
      await provider.redirectToAuthorization(new URL('https://auth.example.test/authorize'));
      const pending = provider.waitForAuthorizationCallback();
      const port = callbackServer.getPort();
      await fetch(
        `http://127.0.0.1:${port}/callback?state=${state}&code=granted-code&iss=https%3A%2F%2Fauth.example.test`,
      );
      const params = await pending;
      expect(params.get('code')).toBe('granted-code');
      expect(params.get('iss')).toBe('https://auth.example.test');
    });

    it('resolves the authorization code once the redirect arrives', async () => {
      const provider = authorizingProvider();
      const state = provider.state();
      await provider.redirectToAuthorization(new URL('https://auth.example.test/authorize'));

      const pending = provider.waitForAuthorizationCode();
      const port = callbackServer.getPort();
      await fetch(`http://127.0.0.1:${port}/callback?state=${state}&code=granted-code`);

      await expect(pending).resolves.toBe('granted-code');
      expect(provider.hasPendingAuthorization()).toBe(false);
    });

    it('refuses to surface a URL when no authorization state was reserved', async () => {
      const provider = authorizingProvider();

      await expect(provider.redirectToAuthorization(new URL('https://auth.example.test/authorize'))).rejects.toThrow(
        'No authorization state was reserved',
      );
    });
  });

  /**
   * The store is machine-wide and shared by every process authorizing the same
   * server, and its writes are last-writer-wins. Fixing the callback port alone would
   * make two concurrent flows the normal case, so each one has to stay self-consistent
   * against whatever a peer writes between the redirect and the exchange.
   */
  describe('concurrent flows against one shared store', () => {
    it('exchanges with the verifier this flow generated rather than a peer one', async () => {
      const store = new MemoryTokenStore();
      const mine = createProvider(store);
      const peer = createProvider(store);

      await mine.saveCodeVerifier('verifier-mine');
      // A second process reaches the same step and overwrites the shared entry.
      await peer.saveCodeVerifier('verifier-peer');

      expect(await mine.codeVerifier()).toBe('verifier-mine');
      expect(await peer.codeVerifier()).toBe('verifier-peer');
    });

    it('exchanges with the registration this flow obtained rather than a peer one', async () => {
      const store = new MemoryTokenStore();
      const mine = createProvider(store);
      const peer = createProvider(store);

      await mine.saveClientInformation({ client_id: 'client-mine' } as never);
      await peer.saveClientInformation({ client_id: 'client-peer' } as never);

      expect((await mine.clientInformation())?.client_id).toBe('client-mine');
      expect((await peer.clientInformation())?.client_id).toBe('client-peer');
    });

    it('still reads the store for a flow that registered nothing itself', async () => {
      const store = new MemoryTokenStore();
      await createProvider(store).saveClientInformation({
        client_id: 'client-stored',
        redirect_uris: [`http://127.0.0.1:${DEFAULT_CALLBACK_PORT}/callback`],
      } as never);

      expect((await createProvider(store).clientInformation())?.client_id).toBe('client-stored');
    });

    it('drops the pinned credentials when the SDK invalidates them', async () => {
      const store = new MemoryTokenStore();
      const provider = createProvider(store);
      await provider.saveCodeVerifier('verifier-mine');

      await provider.invalidateCredentials('verifier');

      await expect(provider.codeVerifier()).rejects.toThrow('No PKCE code verifier stored');
    });
  });

  describe('an injected callback sink', () => {
    const HOST_REDIRECT = 'https://tunnel.example.test/mcp-oauth/callback';

    /**
     * Stands in for a host that already serves a browser-reachable callback.
     * It binds nothing, which is the point: a loopback redirect cannot reach a
     * browser running on another machine.
     */
    function hostSink(): OAuthCallbackSink & { listened: number[]; reserved: string[]; cancelled: string[] } {
      return {
        listened: [] as number[],
        reserved: [] as string[],
        cancelled: [] as string[],
        getPort() {
          return undefined;
        },
        async listen(preferredPort: number) {
          this.listened.push(preferredPort);
          return preferredPort;
        },
        async reserve(state: string) {
          this.reserved.push(state);
        },
        waitForCallback(state: string) {
          // Delivered the way the host's own route would, not over a socket.
          return Promise.resolve({ code: `code-for-${state}`, state });
        },
        cancel(state: string) {
          this.cancelled.push(state);
        },
      };
    }

    function sinkProvider(sink: OAuthCallbackSink): McpOAuthProvider {
      return new McpOAuthProvider({
        serverName: 'api',
        serverUrl: SERVER_URL,
        store: new MemoryTokenStore(),
        callbackServer: sink,
        callbackPort: 0,
        config: { redirectUri: HOST_REDIRECT },
      });
    }

    it('drives the flow through the host without binding a port', async () => {
      const sink = hostSink();
      const provider = sinkProvider(sink);
      const state = provider.state();

      await provider.redirectToAuthorization(new URL('https://auth.example.test/authorize'));

      expect(sink.reserved).toEqual([state]);
      await expect(provider.waitForAuthorizationCode()).resolves.toBe(`code-for-${state}`);
      expect(sink.getPort()).toBeUndefined();
    });

    it('registers the host redirect rather than a loopback one', () => {
      const provider = sinkProvider(hostSink());

      expect(provider.redirectUrl).toBe(HOST_REDIRECT);
      expect(provider.clientMetadata.redirect_uris).toEqual([HOST_REDIRECT]);
    });

    it('releases the reservation when the flow is cancelled', async () => {
      const sink = hostSink();
      const provider = sinkProvider(sink);
      const state = provider.state();
      await provider.redirectToAuthorization(new URL('https://auth.example.test/authorize'));

      provider.cancelAuthorization();

      expect(sink.cancelled).toEqual([state]);
    });

    it('the built-in listener still satisfies the interface', () => {
      const sink: OAuthCallbackSink = new OAuthCallbackServer({ host });
      expect(sink.getPort()).toBeUndefined();
    });
  });
});

describe('ephemeral callbacks', () => {
  it('recognizes ephemeral stores structurally across CJS and ESM module instances', async () => {
    const memory = new MemoryTokenStore();
    const store = {
      isEphemeral: true,
      read: memory.read.bind(memory),
      write: memory.write.bind(memory),
      clear: memory.clear.bind(memory),
    };
    const listen = vi.spyOn(OAuthCallbackServer.prototype, 'listen').mockResolvedValue(12345);
    try {
      const provider = await createOAuthProvider({ serverName: 'api', config: { url: SERVER_URL }, store, host });
      await provider!.prepareCallback();
      expect(listen).toHaveBeenCalledWith(0);
    } finally {
      listen.mockRestore();
    }
  });
  it('receives codes without creating any rendezvous directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-ephemeral-callback-'));
    const rendezvousRoot = join(root, 'never-created');
    const callback = new OAuthCallbackServer({ root: rendezvousRoot, rendezvous: false, host });
    try {
      const port = await callback.listen(0);
      await callback.reserve('ephemeral-state');
      const pending = callback.waitForCallback('ephemeral-state');
      await fetch(`http://127.0.0.1:${port}/callback?state=ephemeral-state&code=memory-only`);
      expect((await pending).code).toBe('memory-only');
      await expect(stat(rendezvousRoot)).rejects.toThrow();
    } finally {
      await callback.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('FileTokenStore', () => {
  it('serializes two process transactions and persists a token across restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mcp-lock-'));
    try {
      const store = new FileTokenStore(directory, host);
      await store.write('api', { generation: 0 });
      const moduleUrl = new URL('../../src/auth/tokenStore.ts', import.meta.url).href;
      const hostModuleUrl = new URL('../../src/bin/nodeHost.ts', import.meta.url).href;
      const script = `import {registerHooks} from 'node:module';
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === '../host') return nextResolve('../host/index.ts', context);
            return nextResolve(specifier, context);
          },
        });
        const {FileTokenStore} = await import(${JSON.stringify(moduleUrl)});
        const {createNodeProxyHost} = await import(${JSON.stringify(hostModuleUrl)});
        const store = new FileTokenStore(${JSON.stringify(directory)}, createNodeProxyHost());
        await store.withLock('api', async () => {
          const entry = await store.read('api');
          await new Promise(resolve => setTimeout(resolve, 50));
          await store.write('api', {...entry, generation: entry.generation + 1});
        });`;
      const run = promisify(execFile);
      await Promise.all(
        [1, 2].map(() => run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script])),
      );
      expect((await new FileTokenStore(directory, host).read('api'))?.generation).toBe(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mcp-proxy-tokens-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('persists entries owner-only', async () => {
    const store = new FileTokenStore(dir, host);

    await store.write('api', { serverUrl: SERVER_URL, tokens });

    expect(await store.read('api')).toEqual({ serverUrl: SERVER_URL, tokens });

    const files = await readdir(dir);
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(((await stat(join(dir, file))).mode & 0o777).toString(8)).toBe('600');
      expect(await readFile(join(dir, file), 'utf8')).not.toContain('at-1');
    }
  });

  it('does not leak the server name into the filename', async () => {
    const store = new FileTokenStore(dir, host);

    await store.write('../../escape', { serverUrl: SERVER_URL, tokens });

    const files = await readdir(dir);
    expect(files).toHaveLength(2);
    expect(files).toContain('key.bin');
    expect(files.find((file) => file !== 'key.bin')).toMatch(/^sha256-[0-9a-f]{64}\.json$/);
  });

  it('narrows a pre-existing world-readable directory', async () => {
    const nested = join(dir, 'oauth');
    // Simulates upgrading over a directory an earlier version created with mkdir's
    // default mode; mkdir's `mode` option would not touch it.
    await mkdir(nested, { recursive: true, mode: 0o755 });

    await new FileTokenStore(nested, host).write('api', { serverUrl: SERVER_URL, tokens });

    expect(((await stat(nested)).mode & 0o777).toString(8)).toBe('700');
  });

  it('treats a missing entry as unauthenticated rather than an error', async () => {
    await expect(new FileTokenStore(dir, host).read('absent')).resolves.toBeUndefined();
  });

  it('rejects corrupted ciphertext without leaking a plaintext fallback', async () => {
    const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const store = new FileTokenStore(dir, host, logger);
    await store.write('api', { serverUrl: SERVER_URL, tokens });
    const file = (await readdir(dir)).find((name) => name.endsWith('.json'));
    expect(file).toBeDefined();
    const path = join(dir, file as string);
    const entry = JSON.parse(await readFile(path, 'utf8'));
    entry.ciphertext = Buffer.from('tampered').toString('base64');
    await writeFile(path, JSON.stringify(entry));
    expect(await store.read('api')).toBeUndefined();
    expect(logger.warn.mock.calls).toEqual([
      ['Stored OAuth credentials could not be read; treating the session as unauthenticated.'],
    ]);
  });

  it('uses memory only when the encryption key is not owner-only', async () => {
    const first = new FileTokenStore(dir, host);
    await first.write('api', { serverUrl: SERVER_URL, tokens });
    await chmod(join(dir, 'key.bin'), 0o644);
    const second = new FileTokenStore(dir, host);
    expect(await second.read('api')).toBeUndefined();
    await second.write('api', { serverUrl: SERVER_URL, tokens: { ...tokens, access_token: 'memory-only' } });
    expect((await second.read('api'))?.tokens?.access_token).toBe('memory-only');
    expect(
      await readFile(
        (await readdir(dir)).map((file) => join(dir, file)).find((file) => file.endsWith('.json')) as string,
        'utf8',
      ),
    ).not.toContain('memory-only');
  });

  it('clears an entry', async () => {
    const store = new FileTokenStore(dir, host);
    await store.write('api', { serverUrl: SERVER_URL, tokens });

    await store.clear('api');

    expect(await store.read('api')).toBeUndefined();
  });
});
