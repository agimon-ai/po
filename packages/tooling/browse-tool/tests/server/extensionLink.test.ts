import { createHash, timingSafeEqual } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BrowseRuntime } from '../../src/container/index.js';
import { createExtensionLink, type PoApiSocketLike } from '../../src/server/extensionLink.js';
import {
  type ExtensionLinkTokenCrypto,
  ExtensionLinkTokens,
  redactLinkTokens,
} from '../../src/server/extensionLinkTokens.js';
import { WebSocketHub } from '../../src/services/WebSocketHub.js';
import { configureBrowseLogger, resetBrowseLogger } from '../../src/utils/logger.js';

const ORIGIN = 'http://po.local';
const LIVE = 'browser-live';
const OTHER = 'browser-other';

const nodeCrypto: ExtensionLinkTokenCrypto = {
  sha256Sync: (data) => createHash('sha256').update(data).digest(),
  timingSafeEqual: (left, right) => timingSafeEqual(left, right),
};

function createRuntime(live: Set<string>) {
  const linkTokens = new ExtensionLinkTokens({ crypto: nodeCrypto });
  const webSocketHub = new WebSocketHub();
  const browserService = {
    getBrowser: vi.fn((id: string) =>
      live.has(id) ? { id, mode: 'extension', pageIds: new Set<string>(), currentPageId: 'page-1' } : undefined,
    ),
    recordBrowserActivity: vi.fn(),
  };
  const extensionSessionRegistry = {
    register: vi.fn(() => ({ id: 'session-1', controlMode: 'ai' })),
    removeSession: vi.fn(),
  };
  const runtime = {
    linkTokens,
    webSocketHub,
    browserService,
    pageRegistry: { get: vi.fn(), findByBrowser: vi.fn(() => []) },
    extensionTaskQueue: {
      getConnectionStatus: vi.fn(() => ({ connected: false, pendingTasks: 0 })),
      queueSize: 0,
      failPendingTasksForBrowser: vi.fn(),
    },
    extensionSessionRegistry,
    telemetry: { log: vi.fn() },
    tools: {},
  } as unknown as BrowseRuntime;
  return { runtime, linkTokens, webSocketHub, extensionSessionRegistry };
}

function httpRequest(token?: string): Request {
  return new Request(`${ORIGIN}/extension/status`, token ? { headers: { 'x-browse-token': token } } : undefined);
}

function wsRequest(browserId: string, token?: string): Request {
  return new Request(`${ORIGIN}/ws/extension/${browserId}${token ? `?t=${token}` : ''}`);
}

function fakeSocket() {
  const sent: string[] = [];
  let message: ((data: string | Uint8Array) => void) | undefined;
  let close: ((code: number, reason: string) => void) | undefined;
  const socket: PoApiSocketLike & { isOpen: boolean } = {
    isOpen: true,
    send: (data) => sent.push(typeof data === 'string' ? data : new TextDecoder().decode(data)),
    close: vi.fn(),
    onMessage: (listener) => (message = listener),
    onClose: (listener) => (close = listener),
  };
  return {
    socket,
    sent,
    receive: (data: string) => message?.(data),
    closeFromPeer: () => close?.(1000, ''),
  };
}

describe('createExtensionLink', () => {
  afterEach(() => vi.restoreAllMocks());

  it('declares the extension routes as public', () => {
    const { runtime } = createRuntime(new Set());
    expect(createExtensionLink(runtime).publicRoutes.paths).toEqual(['/extension', '/ws/extension']);
  });

  it('rejects a missing, wrong, revoked or other-browser token and accepts a valid one', () => {
    const { runtime, linkTokens } = createRuntime(new Set([LIVE, OTHER]));
    const { authenticate } = createExtensionLink(runtime).publicRoutes;
    const token = linkTokens.issue(LIVE);
    const otherToken = linkTokens.issue(OTHER);

    expect(authenticate(httpRequest())).toBe(false);
    expect(authenticate(httpRequest('wrong'))).toBe(false);
    expect(authenticate(wsRequest(LIVE))).toBe(false);
    expect(authenticate(wsRequest(LIVE, otherToken))).toBe(false);
    // The header is not read on the socket path, nor `?t=` on HTTP.
    expect(authenticate(new Request(`${ORIGIN}/extension/status?t=${token}`))).toBe(false);

    expect(authenticate(httpRequest(token))).toBe(true);
    expect(authenticate(wsRequest(LIVE, token))).toBe(true);

    linkTokens.revoke(LIVE);
    expect(authenticate(httpRequest(token))).toBe(false);
    expect(authenticate(wsRequest(LIVE, token))).toBe(false);
  });

  it('drops the token of a browser that has closed', () => {
    const live = new Set([LIVE]);
    const { runtime, linkTokens } = createRuntime(live);
    const { authenticate } = createExtensionLink(runtime).publicRoutes;
    const token = linkTokens.issue(LIVE);

    live.delete(LIVE);
    expect(authenticate(wsRequest(LIVE, token))).toBe(false);
    live.add(LIVE);
    expect(authenticate(wsRequest(LIVE, token))).toBe(false);
  });

  it('replaces the token when the same browserId is launched again', () => {
    const { runtime, linkTokens } = createRuntime(new Set([LIVE]));
    const { authenticate } = createExtensionLink(runtime).publicRoutes;
    const first = linkTokens.issue(LIVE);
    const second = linkTokens.issue(LIVE);

    expect(second).not.toBe(first);
    expect(authenticate(wsRequest(LIVE, first))).toBe(false);
    expect(authenticate(wsRequest(LIVE, second))).toBe(true);
  });

  it('serves the extension HTTP routes', async () => {
    const { runtime } = createRuntime(new Set());
    const response = await createExtensionLink(runtime).handler.fetch(httpRequest('ignored-here'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connected: false, pendingTasks: 0 });
  });

  it('feeds an upgraded socket into the hub and answers registration', () => {
    const { runtime, webSocketHub, extensionSessionRegistry } = createRuntime(new Set([LIVE]));
    const link = createExtensionLink(runtime);
    const peer = fakeSocket();

    link.handler.upgrade(wsRequest(LIVE, 'tok'), peer.socket);
    expect(webSocketHub.hasConnection(LIVE)).toBe(true);

    peer.receive(JSON.stringify({ type: 'session:register', id: 'm1', payload: { browserId: LIVE } }));
    expect(extensionSessionRegistry.register).toHaveBeenCalledWith(expect.objectContaining({ browserId: LIVE }));
    expect(peer.sent.map((data) => JSON.parse(data))).toContainEqual({
      type: 'session:ack',
      id: 'm1',
      payload: { sessionId: 'session-1', controlMode: 'ai' },
    });

    peer.closeFromPeer();
    expect(webSocketHub.hasConnection(LIVE)).toBe(false);
  });

  it('revokeAll clears every token and the hub handlers', () => {
    const { runtime, linkTokens, extensionSessionRegistry } = createRuntime(new Set([LIVE]));
    const link = createExtensionLink(runtime);
    const token = linkTokens.issue(LIVE);

    link.revokeAll();
    expect(link.publicRoutes.authenticate(wsRequest(LIVE, token))).toBe(false);

    const peer = fakeSocket();
    link.handler.upgrade(wsRequest(LIVE), peer.socket);
    peer.receive(JSON.stringify({ type: 'session:register', id: 'm1', payload: { browserId: LIVE } }));
    expect(extensionSessionRegistry.register).not.toHaveBeenCalled();
  });

  it('never logs the token', () => {
    const logged: unknown[] = [];
    configureBrowseLogger({ minimumLogLevel: 'debug' });
    try {
      for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
        vi.spyOn(console, level).mockImplementation((...args) => logged.push(...args));
      }
      const { runtime, linkTokens } = createRuntime(new Set([LIVE]));
      const link = createExtensionLink(runtime);
      const token = linkTokens.issue(LIVE);
      const peer = fakeSocket();

      link.publicRoutes.authenticate(wsRequest(LIVE, token));
      link.publicRoutes.authenticate(wsRequest(LIVE, 'bad'));
      link.handler.upgrade(wsRequest(LIVE, token), peer.socket);
      peer.receive(JSON.stringify({ type: 'session:register', id: 'm1', payload: { browserId: LIVE } }));
      peer.receive('not json');
      peer.closeFromPeer();

      expect(logged.length).toBeGreaterThan(0);
      expect(
        logged.map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry))).join('\n'),
      ).not.toContain(token);
    } finally {
      resetBrowseLogger();
    }
  });

  it('prunes closed-browser tokens during authenticated requests', () => {
    const live = new Set<string>([LIVE]);
    const { runtime, linkTokens } = createRuntime(live);
    const link = createExtensionLink(runtime);
    const liveToken = linkTokens.issue(LIVE);
    const closedToken = linkTokens.issue('browser-closed');

    expect(link.publicRoutes.authenticate(wsRequest(LIVE, liveToken))).toBe(true);
    expect(linkTokens.current(LIVE)).toBe(liveToken);
    expect(linkTokens.current('browser-closed')).toBeUndefined();
    expect(link.publicRoutes.authenticate(wsRequest('browser-closed', closedToken))).toBe(false);
  });
});

describe('ExtensionLinkTokens', () => {
  it('fails closed when host-native crypto is omitted and unbound', () => {
    expect(() => new ExtensionLinkTokens()).toThrow(/requires host-native crypto/i);
  });

  it('enforces maxTokens without evicting live tokens and frees capacity on revoke/prune', () => {
    const tokens = new ExtensionLinkTokens({ maxTokens: 2, crypto: nodeCrypto });
    const t1 = tokens.issue('b-1');
    const t2 = tokens.issue('b-2');

    // Reissuing for an existing browser replaces in place without exceeding capacity.
    const t1Replaced = tokens.issue('b-1');
    expect(t1Replaced).not.toBe(t1);
    expect(tokens.current('b-2')).toBe(t2);

    // New admission beyond maxTokens fails explicitly and preserves existing live tokens.
    expect(() => tokens.issue('b-3')).toThrow(/token limit reached/i);
    expect(tokens.current('b-1')).toBe(t1Replaced);
    expect(tokens.current('b-2')).toBe(t2);

    tokens.revoke('b-1');
    expect(() => tokens.issue('b-3')).not.toThrow();

    expect(tokens.prune((id) => id === 'b-3')).toBe(1);
    expect(tokens.current('b-2')).toBeUndefined();
    expect(() => tokens.issue('b-4')).not.toThrow();
  });

  it('enforces maxBytes without evicting live tokens', () => {
    const tokens = new ExtensionLinkTokens({ maxTokens: 10, maxBytes: 90, crypto: nodeCrypto });
    const t1 = tokens.issue('b-1');

    expect(() => tokens.issue('b-2')).toThrow(/byte budget exceeded/i);
    expect(tokens.current('b-1')).toBe(t1);

    tokens.revokeAll();
    expect(() => tokens.issue('b-2')).not.toThrow();
  });
});

describe('redactLinkTokens', () => {
  it('removes tokens from bootstrap URLs and headers', () => {
    const text = 'Launch URL: http://127.0.0.1:4400/api/plugins/browse?x=1#t=secret_1-2. x-browse-token: secret_3';
    const redacted = redactLinkTokens(text);

    expect(redacted).not.toContain('secret');
    expect(redacted).toContain('#t=[redacted]');
  });
});
