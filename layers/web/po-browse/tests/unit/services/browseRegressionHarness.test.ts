import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createBrowseRuntime,
  createSessionView,
  runWithOwner,
  type BrowseRuntime,
  type SessionViewDeps,
} from '@agimon-ai/po-browse-tool';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface FakeCdpSession extends EventEmitter {
  send: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
}

interface FakePage extends EventEmitter {
  url: () => string;
  title: () => Promise<string>;
  isClosed: () => boolean;
  close: ReturnType<typeof vi.fn>;
  screenshot: ReturnType<typeof vi.fn>;
  context: () => {
    newCDPSession: ReturnType<typeof vi.fn>;
    newPage: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

function createFakeCdpSession(options?: { rejectAck?: boolean }): FakeCdpSession {
  const emitter = new EventEmitter() as FakeCdpSession;
  emitter.send = vi.fn(async (method: string) => {
    if (method === 'Page.screencastFrameAck' && options?.rejectAck) {
      throw new Error('session closed mid-frame');
    }
    return undefined;
  });
  emitter.detach = vi.fn(async () => undefined);
  return emitter;
}

function createFakePage(
  newCDPSession: ReturnType<typeof vi.fn>,
  options?: { newPage?: ReturnType<typeof vi.fn> },
): FakePage {
  const emitter = new EventEmitter() as FakePage;
  let closed = false;
  const context = {
    newCDPSession,
    newPage: options?.newPage ?? vi.fn(async () => emitter),
    close: vi.fn(async () => undefined),
  };
  emitter.url = () => 'https://example.test/';
  emitter.title = async () => 'Fixture';
  emitter.isClosed = () => closed;
  emitter.close = vi.fn(async () => {
    if (closed) return;
    closed = true;
    emitter.emit('close');
  });
  emitter.screenshot = vi.fn(async () => Buffer.from('synthetic-jpeg'));
  emitter.context = () => context;
  return emitter;
}

function parseToolJson<T>(result: { content: Array<{ type: string; text?: string }> }): T {
  const text = result.content.find((item) => item.type === 'text')?.text;
  if (!text) {
    throw new Error('Expected text content from browse-tool result');
  }
  return JSON.parse(text) as T;
}

describe('Phase 1A browse regression harness (listener detachment and bounded history)', () => {
  const tempRoots: string[] = [];
  const runtimes: BrowseRuntime[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('detaches SessionViewScreencast close listeners on idle restart with owner attribution', async () => {
    vi.useFakeTimers();
    const ownerId = 'po-session-a';
    const otherOwnerId = 'po-session-b';
    const pageId = 'page-screencast-1';
    const sessions: FakeCdpSession[] = [];
    const newCDPSession = vi.fn(async () => {
      const session = createFakeCdpSession();
      sessions.push(session);
      return session;
    });
    const page = createFakePage(newCDPSession);
    const deps: SessionViewDeps = {
      pageRegistry: {
        get: (id: string) =>
          id === pageId
            ? ({
                id: pageId,
                ownerId,
                browserId: 'browser-1',
                mode: 'playwright',
                url: 'https://example.test/',
                title: 'Fixture',
                lastAccessedAt: new Date(0),
                page,
              } as never)
            : undefined,
        findByOwner: () => [],
        updateMetadata: async () => undefined,
      } as never,
      browserService: {
        getBrowser: () => undefined,
        listRecentCrashes: () => [],
      } as never,
      telemetry: {
        log: () => undefined,
      } as never,
    };

    const view = createSessionView(deps);
    const denied = await view.fetchFrame(otherOwnerId, pageId, 'jpeg');
    expect(denied).toEqual({ state: 'closed' });
    expect(page.listenerCount('close')).toBe(0);

    const cycles = 5;
    for (let i = 0; i < cycles; i++) {
      const frame = await view.fetchFrame(ownerId, pageId, 'jpeg');
      expect(frame.state).toBe('ok');
      // Advance past DEFAULT_IDLE_MS (2000ms) so SessionViewScreencast stops and detaches its close listener.
      await vi.advanceTimersByTimeAsync(2_000);
    }

    const report = {
      processRole: 'headless-worker',
      defect: 'screencast-close-listener-accumulation',
      trigger: 'idle-timeout-restart',
      ownerId,
      pageId,
      cycles,
      closeListenerCount: page.listenerCount('close'),
      cdpSessionsCreated: sessions.length,
      cdpSessionsDetached: sessions.filter((s) => s.detach.mock.calls.length > 0).length,
      crossOwnerDenied: denied.state === 'closed',
    };

    expect(report.cdpSessionsCreated).toBe(cycles);
    expect(report.cdpSessionsDetached).toBe(cycles);
    // Phase 1A fix: close listener is detached on idle stop, preventing accumulation across restarts.
    expect(report.closeListenerCount).toBe(0);
    expect(JSON.stringify(report)).not.toContain('https://');
  });

  it('detaches SessionViewScreencast close listeners on ack-failure restart', async () => {
    const ownerId = 'po-session-ack';
    const pageId = 'page-screencast-ack';
    const sessions: FakeCdpSession[] = [];
    const newCDPSession = vi.fn(async () => {
      const session = createFakeCdpSession({ rejectAck: true });
      sessions.push(session);
      return session;
    });
    const page = createFakePage(newCDPSession);
    const view = createSessionView({
      pageRegistry: {
        get: (id: string) =>
          id === pageId
            ? ({
                id: pageId,
                ownerId,
                browserId: 'browser-1',
                mode: 'playwright',
                url: 'https://example.test/',
                title: 'Fixture',
                lastAccessedAt: new Date(0),
                page,
              } as never)
            : undefined,
        findByOwner: () => [],
        updateMetadata: async () => undefined,
      } as never,
      browserService: {
        getBrowser: () => undefined,
        listRecentCrashes: () => [],
      } as never,
      telemetry: {
        log: () => undefined,
      } as never,
    });

    const cycles = 4;
    for (let i = 0; i < cycles; i++) {
      const frame = await view.fetchFrame(ownerId, pageId, 'jpeg');
      expect(frame.state).toBe('ok');
      const session = sessions.at(-1)!;
      session.emit('Page.screencastFrame', {
        data: Buffer.from('frame-' + i).toString('base64'),
        sessionId: i + 1,
      });
      await vi.waitFor(() => expect(session.detach).toHaveBeenCalledTimes(1));
    }

    expect(sessions).toHaveLength(cycles);
    // Phase 1A fix: ack failure triggers stop() which detaches page's close listener.
    expect(page.listenerCount('close')).toBe(0);
  });

  it('bounds PageMonitorService network and console history with owner attribution', async () => {
    const root = await mkdtemp(join(tmpdir(), 'po-browse-phase0-'));
    tempRoots.push(root);
    const runtime = createBrowseRuntime({
      workspaceRoot: root,
      profilesDirectory: join(root, 'profiles'),
      proxyConfigDirectory: join(root, 'proxies'),
      env: { OTEL_SDK_DISABLED: 'true' },
      registryClient: { request: vi.fn() },
      settings: () => ({ engine: 'chrome-for-testing', fallback: false }),
    });
    runtimes.push(runtime);

    const ownerId = 'po-session-monitor';
    const fakeBrowser = Object.assign(new EventEmitter(), {
      isConnected: () => true,
      close: vi.fn(async () => undefined),
    });
    const page = createFakePage(vi.fn(async () => createFakeCdpSession()));
    const browserId = runtime.browserService.registerExternalBrowser(fakeBrowser as never);
    const instance = runtime.browserService.getBrowser(browserId)!;
    instance.context = page.context() as never;

    const { pageId } = await runWithOwner(ownerId, () => runtime.browserService.newPage(browserId));
    expect(runtime.pageRegistry.get(pageId)?.ownerId).toBe(ownerId);

    const emittedRequests = 1_200;
    const emittedConsoleMessages = 1_200;
    for (let i = 0; i < emittedRequests; i++) {
      const url = 'https://example.test/api/item/' + i;
      const request = {
        url: () => url,
        method: () => 'GET',
        resourceType: () => 'fetch',
        headers: () => ({}),
        postData: () => null,
        timing: () => ({ responseEnd: 1 }),
      };
      page.emit('request', request);
      page.emit('response', {
        request: () => request,
        status: () => 200,
        statusText: () => 'OK',
        headers: () => ({}),
      });
    }
    for (let i = 0; i < emittedConsoleMessages; i++) {
      page.emit('console', {
        type: () => 'log',
        text: () => 'msg-' + i,
        location: () => ({ url: 'https://example.test/app.js', lineNumber: 1, columnNumber: 1 }),
      });
    }

    const networkList = parseToolJson<{ requestCount: number; requests: unknown[] }>(
      await runtime.tools.browser_list_network_requests.execute({ pageId }),
    );
    const consoleList = parseToolJson<{ messageCount: number; messages: unknown[] }>(
      await runtime.tools.browser_list_console_messages.execute({ pageId }),
    );

    const report = {
      processRole: 'headless-worker',
      defect: 'page-monitor-unbounded-history',
      ownerId: runtime.pageRegistry.get(pageId)?.ownerId,
      pageId,
      requestsEmitted: emittedRequests,
      requestsRetained: networkList.requestCount,
      consoleEmitted: emittedConsoleMessages,
      consoleRetained: consoleList.messageCount,
      closeListenerCountBeforeClose: page.listenerCount('close'),
    };

    // Phase 1A fix: PageMonitorService caps network and console histories at 500 entries per page.
    expect(report.requestsRetained).toBe(500);
    expect(report.consoleRetained).toBe(500);
    // PageRegistry and PageMonitorService each own one close listener.
    expect(report.closeListenerCountBeforeClose).toBe(2);
    page.emit('close');
    expect(runtime.pageRegistry.get(pageId)).toBeUndefined();
    for (const event of ['request', 'response', 'console', 'close']) expect(page.listenerCount(event)).toBe(0);
    expect(JSON.stringify(report)).not.toContain('https://');
  });
});
