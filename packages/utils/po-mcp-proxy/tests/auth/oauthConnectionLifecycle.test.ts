import { UnauthorizedError } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OAuthCallbackServer } from '../../src/auth/callbackServer';
import type { CoordinatedAuthProvider } from '../../src/auth/coordinatedAuthProvider';
import { McpOAuthProvider } from '../../src/auth/McpOAuthProvider';
import { MemoryTokenStore } from '../../src/auth/tokenStore';
import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { McpClientManagerService } from '../../src/services/McpClientManagerService';

const host = createNodeProxyHost();

const mocks = vi.hoisted(() => ({ createOAuthProvider: vi.fn(), close: vi.fn(), finishAuth: vi.fn() }));
vi.mock('../../src/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/auth')>()),
  createOAuthProvider: mocks.createOAuthProvider,
}));
vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  auth: async (_provider: McpOAuthProvider, options: { authorizationCode?: string; iss?: string }) => {
    await mocks.finishAuth(new URLSearchParams({ code: options.authorizationCode ?? '', iss: options.iss ?? '' }));
    return 'AUTHORIZED';
  },
  validateAuthorizationResponseIssuer: vi.fn(),
  StreamableHTTPClientTransport: class {
    finishAuth = mocks.finishAuth;
    constructor(
      _url: URL,
      readonly options: { authProvider: CoordinatedAuthProvider },
    ) {}
  },
  Client: class {
    close = mocks.close;
    async connect(transport: { options: { authProvider: CoordinatedAuthProvider } }): Promise<void> {
      if (mocks.finishAuth.mock.calls.length > 0) return;
      const provider = transport.options.authProvider.provider;
      const state = provider.state();
      await provider.saveCodeVerifier('test-verifier');
      await provider.redirectToAuthorization(new URL(`https://auth.example.test/authorize?state=${state}`));
      throw new UnauthorizedError();
    }
  },
}));

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('OAuth connection lifecycle', () => {
  let callbackServer: OAuthCallbackServer;
  let store: MemoryTokenStore;
  let providers: McpOAuthProvider[];
  let onAuthorizationUrl: ReturnType<typeof vi.fn<(url: URL, serverName: string) => void | Promise<void>>>;
  let manager: McpClientManagerService;
  const config = {
    name: 'api',
    transport: 'http' as const,
    config: { url: 'https://api.example.test/mcp' },
    timeout: 100,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.close.mockResolvedValue(undefined);
    mocks.finishAuth.mockResolvedValue(undefined);
    callbackServer = new OAuthCallbackServer({ host });
    // Exercise actual reservations, without opening sockets or touching a broker/keychain.
    vi.spyOn(callbackServer, 'listen').mockResolvedValue(12345);
    store = new MemoryTokenStore();
    providers = [];
    onAuthorizationUrl = vi.fn();
    mocks.createOAuthProvider.mockImplementation((options) => {
      const provider = new McpOAuthProvider({
        ...options,
        serverUrl: config.config.url,
        store,
        callbackServer,
        callbackTimeoutMs: 1000,
      });
      providers.push(provider);
      return provider;
    });
    manager = new McpClientManagerService(console, process.cwd(), undefined, { tokenStore: store, onAuthorizationUrl });
  });

  afterEach(async () => {
    await callbackServer.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('publishes needs-auth while the host authorization callback is pending', async () => {
    const host = deferred();
    onAuthorizationUrl.mockReturnValue(host.promise);
    const states: string[] = [];
    manager.onServerStateChange(({ state }) => states.push(state));
    const connection = manager.connectToServer('api', config).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuthorizationUrl).toHaveBeenCalledOnce();
    expect(states).toEqual(['connecting', 'needs-auth']);
    await vi.advanceTimersByTimeAsync(100);
    host.resolve();
    await connection;
  });

  it('cancels the reservation on outer timeout, including a pending host callback', async () => {
    const host = deferred();
    onAuthorizationUrl.mockReturnValue(host.promise);
    const connection = manager.connectToServer('api', config);
    const failed = expect(connection).rejects.toThrow('Connection timeout');
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(providers[0].hasPendingAuthorization()).toBe(false);
    expect(mocks.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    host.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(providers[0].hasPendingAuthorization()).toBe(false);
  });

  it('does not surface an expired attempt after a deferred token-store write completes', async () => {
    const write = deferred();
    vi.spyOn(store, 'write').mockReturnValueOnce(write.promise);
    const connection = manager.connectToServer('api', config);
    const failed = expect(connection).rejects.toThrow('Connection timeout');
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(onAuthorizationUrl).not.toHaveBeenCalled();
    write.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(onAuthorizationUrl).not.toHaveBeenCalled();
    expect(providers[0].hasPendingAuthorization()).toBe(false);
  });

  it('allows human approval after the network deadline and then connects', async () => {
    const callbackParams = deferred<URLSearchParams>();
    vi.spyOn(McpOAuthProvider.prototype, 'waitForAuthorizationCallback').mockReturnValue(callbackParams.promise);
    const connection = manager.connectToServer('api', config);
    const settled = vi.fn();
    void connection.then(settled, settled);
    await vi.advanceTimersByTimeAsync(500);
    expect(onAuthorizationUrl).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    callbackParams.resolve(new URLSearchParams({ code: 'authorization-code', iss: 'https://issuer.test' }));
    await connection;
    expect(mocks.finishAuth).toHaveBeenCalledWith(
      new URLSearchParams({ code: 'authorization-code', iss: 'https://issuer.test' }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still bounds the human wait by the OAuth callback timeout', async () => {
    const connection = manager.connectToServer('api', config);
    const failed = expect(connection).rejects.toThrow('waiting for the OAuth redirect');
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(providers[0].hasPendingAuthorization()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restarts the network deadline for token exchange after human approval', async () => {
    const callbackParams = deferred<URLSearchParams>();
    vi.spyOn(McpOAuthProvider.prototype, 'waitForAuthorizationCallback').mockReturnValue(callbackParams.promise);
    mocks.finishAuth.mockReturnValueOnce(deferred().promise);
    const connection = manager.connectToServer('api', config);
    const failed = expect(connection).rejects.toThrow('Connection timeout');
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.finishAuth).not.toHaveBeenCalled();
    callbackParams.resolve(new URLSearchParams({ code: 'authorization-code', iss: 'https://issuer.test' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.finishAuth).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(mocks.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up after a rejected host callback and allows a fresh retry', async () => {
    onAuthorizationUrl.mockRejectedValueOnce(new Error('host unavailable'));
    await expect(manager.connectToServer('api', config)).rejects.toThrow('host unavailable');
    expect(providers[0].hasPendingAuthorization()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    const retry = manager.ensureConnected('api');
    const failed = expect(retry).rejects.toThrow('waiting for the OAuth redirect');
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(onAuthorizationUrl).toHaveBeenCalledTimes(2);
    expect(providers[1].hasPendingAuthorization()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
