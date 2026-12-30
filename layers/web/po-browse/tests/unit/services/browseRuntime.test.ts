import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createBrowseRuntime,
  readSensitiveInputPolicy,
  type BrowseOptions,
  type BrowseRuntime,
  type SensitiveInputPolicy,
} from '@agimon-ai/po-browse-tool';
import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerResources } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import {
  acquireBrowseHost,
  BROWSE_RUNTIME_RESOURCE,
  browseRuntimeOptions,
  CONTAINED_CLOAK_BINARY,
  CONTAINED_MISSING_BINARY,
  CONTAINED_REFUSAL,
  containedLaunchInput,
  createBrowseHost,
  readContainedBrowse,
} from '../../../src/services/browseRuntime';

const PROCESS_EVENTS = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'uncaughtException', 'unhandledRejection'] as const;
const HUB_BUDGET_MS = 2000;

interface FakePageEntry {
  readonly id: string;
  readonly ownerId?: string;
  readonly mode?: 'extension' | 'vm';
  readonly browserId?: string;
  readonly page?: { isClosed(): boolean; close(): Promise<void> };
  readonly context?: { close(): Promise<void> };
}

function tool(name: string, execute: (input: Record<string, unknown>) => Promise<unknown>) {
  return {
    getDefinition: () => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }),
    getInputSchema: () => ({ shape: {}, parse: (value: unknown) => value }),
    execute,
  };
}

/** A runtime whose one browser never finishes closing, as a hung Chrome does. */
function fakeRuntime(overrides: { closeBrowser?: () => Promise<void> } = {}) {
  const launch = vi.fn();
  const browser = {
    id: 'browser-1',
    pid: 4242,
    pageIds: new Set<string>(),
    currentPageId: null as string | null,
    profileName: undefined as string | undefined,
  };
  const runtime = {
    tools: {
      browser_echo: tool('browser_echo', async (input) => ({
        content: [{ type: 'text', text: JSON.stringify(input) }],
      })),
      browser_hang: tool('browser_hang', () => new Promise(() => undefined)),
      browser_launch: tool('browser_launch', async (input) => ({
        content: [{ type: 'text', text: JSON.stringify(input) }],
      })),
    },
    pageRegistry: {
      findByOwner: vi.fn((_owner: string) => [] as FakePageEntry[]),
      get: vi.fn<(_id: string) => FakePageEntry | undefined>(() => undefined),
      remove: vi.fn(),
      findByBrowser: vi.fn<(_id: string) => FakePageEntry[]>(() => []),
      touchPage: vi.fn(),
    },
    extensionTaskQueue: {
      queueTask: vi.fn<BrowseRuntime['extensionTaskQueue']['queueTask']>(async () => ({
        taskId: 'fixture',
        success: true,
        result: { content: [] },
      })),
    },
    browserService: {
      launch,
      recordBrowserActivity: vi.fn(),
      getBrowser: vi.fn((_id: string) => browser),
      finalizeExtensionRecording: vi.fn(async (_browserId: string, _pageId: string) => undefined),
      closeExtensionPage: vi.fn(async (_pageId: string, _timeoutMs?: number) => undefined),
      listBrowsers: () => [browser],
      closeBrowser: vi.fn(overrides.closeBrowser ?? (() => new Promise<void>(() => undefined))),
      releaseBrowser: vi.fn(async (_instance: typeof browser, held: () => boolean) => {
        return !held();
      }),
    },
    stealthLauncher: { touch: vi.fn(), listBrowsers: () => [], close: vi.fn(async () => undefined) },
    browserProcessRegistry: {
      findBrowserProcess: vi.fn(async () => ({ pid: 4242 })),
      releaseBrowserProcess: vi.fn(async () => undefined),
    },
    idleCleanup: { start: vi.fn(), stop: vi.fn() },
    webSocketHub: { stopLivenessSweep: vi.fn() },
    webServerManager: { stopServer: vi.fn(async () => undefined) },
    dispose: vi.fn(() => new Promise<void>(() => undefined)),
  };
  return { runtime: runtime as unknown as BrowseRuntime, fake: runtime, launch, browser };
}

function listenerCounts(): number[] {
  return PROCESS_EVENTS.map((event) => process.listenerCount(event));
}

/** The hub's resource store, reduced to one shared value per key with reference counts. */
function fakeResources() {
  const values = new Map<string, { value: Promise<unknown>; holders: number; dispose?: (value: never) => unknown }>();
  const resources: PoServerResources = {
    async acquire(key, create, dispose) {
      const name = String(key);
      const held = values.get(name) ?? { value: Promise.resolve().then(create), holders: 0, dispose };
      held.holders += 1;
      values.set(name, held);
      return (await held.value) as never;
    },
  };
  const release = async (key: string) => {
    const held = values.get(key)!;
    held.holders -= 1;
    if (held.holders === 0) await held.dispose?.((await held.value) as never);
  };
  return { resources, values, release };
}

const apiContext = (extra: Partial<PoApiContext> = {}): PoApiContext =>
  ({ scope: 'host', onNotice: vi.fn(), environment: { PROXY_PASSWORD: 'p' }, ...extra }) as PoApiContext;

describe('createBrowseHost', () => {
  it('runs a tool and keeps no abort listener once the call settles', async () => {
    const { runtime } = fakeRuntime();
    const host = createBrowseHost(runtime);
    const controller = new AbortController();
    const add = vi.spyOn(AbortSignal.prototype, 'addEventListener');
    const remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    try {
      const output = await host.call('po-s1', 'browser_echo', { a: 1 }, controller.signal);
      expect(output).toEqual({ text: '{"a":1}', images: [] });
      const added = add.mock.calls.filter(([type]) => type === 'abort').length;
      const removed = remove.mock.calls.filter(([type]) => type === 'abort').length;
      expect(added).toBeGreaterThan(0);
      expect(removed).toBe(added);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it('runs a tool inside the sensitive-input policy it is given, and outside one otherwise', async () => {
    // Arrange
    const { runtime, fake } = fakeRuntime();
    const seen: (SensitiveInputPolicy | undefined)[] = [];
    Object.assign(fake.tools, {
      browser_policy: tool('browser_policy', async () => {
        seen.push(readSensitiveInputPolicy());
        return { content: [{ type: 'text', text: 'ok' }] };
      }),
    });
    const host = createBrowseHost(runtime);
    const policy = { allowedOrigins: [] } as unknown as SensitiveInputPolicy;

    // Act
    await host.call('po-s1', 'browser_policy', {}, new AbortController().signal, policy);
    await host.call('po-s1', 'browser_policy', {}, new AbortController().signal);

    // Assert
    expect(seen).toEqual([policy, undefined]);
  });
  it('rejects an unknown tool and a call whose run already ended', async () => {
    const host = createBrowseHost(fakeRuntime().runtime);
    await expect(host.call('po-s1', 'browser_missing', {}, new AbortController().signal)).rejects.toThrow(
      'Unknown browser tool "browser_missing".',
    );
    await expect(host.call('po-s1', 'browser_echo', {}, AbortSignal.abort(new Error('Run ended.')))).rejects.toThrow(
      'Run ended.',
    );
  });

  it('aborts calls in flight and refuses new ones once shutdown starts', async () => {
    const host = createBrowseHost(fakeRuntime().runtime, { shutdown: { isAlive: () => false, kill: vi.fn() } });
    const pending = host.call('po-s1', 'browser_hang', {}, new AbortController().signal);
    const stopping = host.shutdown();
    await expect(pending).rejects.toThrow('The browser runtime is shutting down.');
    await expect(host.call('po-s1', 'browser_echo', {}, new AbortController().signal)).rejects.toThrow('shutting down');
    await stopping;
    expect(host.shutdown()).toBe(stopping);
  });

  it('shuts down within the hub budget with a browser that never closes, and SIGKILLs its pid', async () => {
    const { runtime, fake } = fakeRuntime();
    const kill = vi.fn();
    const host = createBrowseHost(runtime, { shutdown: { isAlive: () => true, kill } });
    const started = performance.now();
    await host.shutdown();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(HUB_BUDGET_MS);
    expect(fake.browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    expect(kill).toHaveBeenCalledWith(4242);
    expect(fake.browserProcessRegistry.releaseBrowserProcess).toHaveBeenCalledWith('browser-1', { pid: 4242 });
    expect(fake.dispose).toHaveBeenCalledOnce();
  });

  it('closes only explicitly owned pages, keeps shared browser state, and is idempotent', async () => {
    const { runtime, fake } = fakeRuntime();
    const ownPage = { isClosed: vi.fn(() => false), close: vi.fn(async () => undefined) };
    const foreignPage = { isClosed: vi.fn(() => false), close: vi.fn(async () => undefined) };
    const untaggedPage = { isClosed: vi.fn(() => false), close: vi.fn(async () => undefined) };
    const alreadyClosedPage = { isClosed: vi.fn(() => true), close: vi.fn(async () => undefined) };
    const entries = new Map([
      ['own', { id: 'own', ownerId: 'po-s1', page: ownPage }],
      ['foreign', { id: 'foreign', ownerId: 'po-s2', page: foreignPage }],
      ['untagged', { id: 'untagged', page: untaggedPage }],
      ['closed', { id: 'closed', ownerId: 'po-s1', page: alreadyClosedPage }],
    ]);
    fake.pageRegistry.findByOwner.mockImplementation((owner: string) =>
      [...entries.values()].filter((entry) => entry.ownerId === owner),
    );
    fake.pageRegistry.remove.mockImplementation((id: string) => void entries.delete(id));
    // A hostile registry must not make cleanup trust entries that are not explicitly owned.
    fake.pageRegistry.findByOwner.mockImplementationOnce(() => [...entries.values()]);
    const host = createBrowseHost(runtime);

    await host.closeOwnedPages('s1');
    await host.closeOwnedPages('s1');

    expect(ownPage.close).toHaveBeenCalledOnce();
    expect(alreadyClosedPage.close).not.toHaveBeenCalled();
    expect(fake.pageRegistry.remove).toHaveBeenCalledWith('closed');
    expect(foreignPage.close).not.toHaveBeenCalled();
    expect(untaggedPage.close).not.toHaveBeenCalled();
    expect(fake.browserService.closeBrowser).not.toHaveBeenCalled();
  });

  it('attempts every owned page and surfaces cleanup failures', async () => {
    const { runtime, fake } = fakeRuntime();
    const failure = new Error('page close failed');
    const failedPage = {
      isClosed: vi.fn(() => false),
      close: vi.fn(async () => {
        throw failure;
      }),
    };
    const healthyPage = { isClosed: vi.fn(() => false), close: vi.fn(async () => undefined) };
    fake.pageRegistry.findByOwner.mockReturnValue([
      { id: 'failed', ownerId: 'po-s1', page: failedPage },
      { id: 'healthy', ownerId: 'po-s1', page: healthyPage },
    ]);
    const host = createBrowseHost(runtime);

    await expect(host.closeOwnedPages('s1')).rejects.toThrow('Owned browser page cleanup failed:');
    expect(failedPage.close).toHaveBeenCalledOnce();
    expect(healthyPage.close).toHaveBeenCalledOnce();
  });

  it('closes only its own extension tabs through the browser service', async () => {
    const { runtime, fake } = fakeRuntime();
    const owned = { id: 'owned', ownerId: 'po-s1', mode: 'extension' as const, browserId: 'browser-1' };
    const foreign = { id: 'foreign', ownerId: 'po-s2', mode: 'extension' as const, browserId: 'browser-1' };
    fake.pageRegistry.findByOwner.mockImplementation((owner) =>
      [owned, foreign].filter((entry) => entry.ownerId === owner),
    );

    await createBrowseHost(runtime).closeOwnedPages('s1');

    expect(fake.browserService.closeExtensionPage).toHaveBeenCalledExactlyOnceWith('owned', 5_000);
    expect(fake.browserService.closeBrowser).not.toHaveBeenCalled();
  });

  it('retains an extension entry when the tab close fails and still attempts other pages', async () => {
    const { runtime, fake } = fakeRuntime();
    const healthyPage = { isClosed: () => false, close: vi.fn(async () => undefined) };
    fake.pageRegistry.findByOwner.mockReturnValue([
      { id: 'extension', ownerId: 'po-s1', mode: 'extension', browserId: 'browser-1' },
      { id: 'healthy', ownerId: 'po-s1', page: healthyPage },
    ]);
    fake.browserService.closeExtensionPage.mockRejectedValueOnce(new Error('Tab still open'));

    await expect(createBrowseHost(runtime).closeOwnedPages('s1')).rejects.toThrow('Owned browser page cleanup failed:');

    expect(fake.pageRegistry.remove).not.toHaveBeenCalledWith('extension');
    expect(healthyPage.close).toHaveBeenCalledOnce();
  });

  it('bounds a hung page close without preventing cleanup of the other owned pages', async () => {
    vi.useFakeTimers();
    try {
      const { runtime, fake } = fakeRuntime();
      const healthyPage = { isClosed: () => false, close: vi.fn(async () => undefined) };
      fake.pageRegistry.findByOwner.mockReturnValue([
        { id: 'hung', ownerId: 'po-s1', page: { isClosed: () => false, close: () => new Promise(() => undefined) } },
        { id: 'healthy', ownerId: 'po-s1', page: healthyPage },
      ]);
      const pending = createBrowseHost(runtime).closeOwnedPages('s1');
      const failure = expect(pending).rejects.toThrow(/Owned browser page cleanup failed: .*"hung".*timed out/);
      await Promise.resolve();
      expect(healthyPage.close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5_000);
      await failure;
      expect(fake.pageRegistry.remove).toHaveBeenCalledWith('hung');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a hung page fail every later close', async () => {
    vi.useFakeTimers();
    try {
      const { runtime, fake } = fakeRuntime();
      const hung = {
        id: 'hung',
        ownerId: 'po-s1',
        page: { isClosed: () => false, close: vi.fn(() => new Promise<void>(() => undefined)) },
      };
      const entries = new Map([[hung.id, hung]]);
      fake.pageRegistry.findByOwner.mockImplementation(() => [...entries.values()]);
      fake.pageRegistry.remove.mockImplementation((id: string) => entries.delete(id));
      const host = createBrowseHost(runtime);

      const first = expect(host.closeOwnedPages('s1')).rejects.toThrow('hung');
      await vi.advanceTimersByTimeAsync(5_000);
      await first;

      await expect(host.closeOwnedPages('s1')).resolves.toBeUndefined();
      expect(hung.page.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the context of a hung page only when no other page shares its browser', async () => {
    vi.useFakeTimers();
    try {
      const { runtime, fake } = fakeRuntime();
      const hangingPage = () => ({ isClosed: () => false, close: () => new Promise<void>(() => undefined) });
      const lone = {
        id: 'lone',
        ownerId: 'po-s1',
        browserId: 'b-lone',
        page: hangingPage(),
        context: { close: vi.fn(async () => undefined) },
      };
      const shared = {
        id: 'shared',
        ownerId: 'po-s1',
        browserId: 'b-shared',
        page: hangingPage(),
        context: { close: vi.fn(async () => undefined) },
      };
      const other = { id: 'other', ownerId: 'po-s2', browserId: 'b-shared' };
      fake.pageRegistry.findByOwner.mockReturnValue([lone, shared]);
      fake.pageRegistry.findByBrowser.mockImplementation((id: string) =>
        [lone, shared, other].filter((entry) => entry.browserId === id),
      );

      const pending = expect(createBrowseHost(runtime).closeOwnedPages('s1')).rejects.toThrow('cleanup failed');
      await vi.advanceTimersByTimeAsync(5_000);
      await pending;

      expect(lone.context.close).toHaveBeenCalledOnce();
      expect(shared.context.close).not.toHaveBeenCalled();
      expect(fake.pageRegistry.remove).toHaveBeenCalledWith('lone');
      expect(fake.pageRegistry.remove).toHaveBeenCalledWith('shared');
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes a single fence before registry callbacks can re-enter cleanup', async () => {
    const { runtime, fake } = fakeRuntime();
    const host = createBrowseHost(runtime);
    fake.pageRegistry.findByOwner.mockImplementationOnce(() => {
      expect(host.closeOwnedPages('s1')).toBe(cleanup);
      expect(host.isOwnerClosing?.('po-s1')).toBe(true);
      return [];
    });
    const cleanup = host.closeOwnedPages('s1');
    await cleanup;
    expect(fake.pageRegistry.findByOwner).toHaveBeenCalledOnce();
  });

  it('bounds a profile launch queue, skips cancelled waiters and leaves other profiles responsive', async () => {
    const { runtime, fake } = fakeRuntime();
    let finish!: () => void;
    const started = vi.fn(async (input: Record<string, unknown>) => {
      if (input.profileName === 'blocked')
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return { content: [] };
    });
    fake.tools.browser_launch = tool('browser_launch', started);
    const host = createBrowseHost(runtime);
    const call = (profileName: string, controller = new AbortController()) =>
      host.call('po-s1', 'browser_launch', { profileName }, controller.signal);
    const first = call('blocked');
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    const controllers = Array.from({ length: 63 }, () => new AbortController());
    const waiting = Promise.allSettled(controllers.map((controller) => call('blocked', controller)));
    await expect(call('blocked')).rejects.toThrow('queue is full');
    await call('other');
    expect(started).toHaveBeenCalledTimes(2);
    for (const controller of controllers) controller.abort();
    expect((await waiting).every((result) => result.status === 'rejected')).toBe(true);
    finish();
    await first;
    await host.closeOwnedPages('s1');
    expect(started).toHaveBeenCalledTimes(2);
  });

  it('holds the launch permit until a cancelled late tab is acknowledged, without closing sibling tabs', async () => {
    const { runtime, fake } = fakeRuntime();
    const pages: FakePageEntry[] = [{ id: 'existing', browserId: 'shared', ownerId: 'po-s1', mode: 'extension' }];
    fake.pageRegistry.findByOwner.mockImplementation((owner) => pages.filter((page) => page.ownerId === owner));
    let finish!: () => void;
    let acknowledge!: () => void;
    fake.browserService.closeExtensionPage.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      return undefined;
    });
    const execute = vi
      .fn(async () => ({ content: [] as { type: string; text: string }[] }))
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        pages.push({ id: 'late', browserId: 'shared', ownerId: 'po-s1', mode: 'extension' });
        return { content: [{ type: 'text', text: JSON.stringify({ browserId: 'shared', pageId: 'late' }) }] };
      });
    fake.tools.browser_launch = tool('browser_launch', execute);
    const host = createBrowseHost(runtime);
    const input = { profileName: 'po-shared-search', mode: 'extension', strictChromeForTesting: true };
    const controller = new AbortController();
    const pending = host.call('po-s1', 'browser_launch', input, controller.signal);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
    const next = host.call('po-s2', 'browser_launch', input, new AbortController().signal);
    finish();
    await vi.waitFor(() => expect(fake.browserService.closeExtensionPage).toHaveBeenCalledWith('late', 5000));
    expect(execute).toHaveBeenCalledOnce();
    acknowledge();
    await next;
    expect(execute).toHaveBeenCalledTimes(2);
    expect(fake.browserService.closeExtensionPage).toHaveBeenCalledOnce();
    expect(fake.browserService.closeBrowser).not.toHaveBeenCalled();
  });

  it('bounds late extension cleanup after cancellation without replaying the launch', async () => {
    vi.useFakeTimers();
    try {
      const { runtime, fake } = fakeRuntime();
      const controller = new AbortController();
      const failure = vi.fn();
      const execute = vi
        .fn(async () => ({ content: [] as { type: string; text: string }[] }))
        .mockImplementationOnce(async () => {
          await Promise.resolve();
          controller.abort(new Error('cancelled'));
          fake.pageRegistry.findByOwner.mockReturnValue([
            { ownerId: 'po-a', id: 'late', browserId: 'shared', mode: 'extension' },
          ]);
          return { content: [{ type: 'text', text: JSON.stringify({ browserId: 'shared', pageId: 'late' }) }] };
        });
      fake.tools.browser_launch = tool('browser_launch', execute);
      fake.browserService.closeExtensionPage.mockImplementation(() => new Promise(() => undefined));
      const host = createBrowseHost(runtime, { onCleanupFailure: failure });
      const launch = (signal: AbortSignal) => host.call('po-a', 'browser_launch', { profileName: 'same' }, signal);
      const cancelled = expect(launch(controller.signal)).rejects.toThrow('cancelled');
      await vi.advanceTimersByTimeAsync(0);
      await cancelled;
      const next = launch(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(4999);
      expect(execute).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await next;
      expect(execute).toHaveBeenCalledTimes(2);
      expect(fake.browserService.closeExtensionPage).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes a late stealth process instead of waiting for an extension acknowledgement', async () => {
    const { runtime, fake } = fakeRuntime();
    const controller = new AbortController();
    const target = { browserId: 'stealth', pageId: 'late' };
    fake.tools.browser_launch = tool('browser_launch', async () => {
      controller.abort(new Error('stop'));
      Object.assign(fake.stealthLauncher, { listBrowsers: () => [{ id: target.browserId, pageId: target.pageId }] });
      fake.pageRegistry.findByOwner.mockReturnValue([
        { ownerId: 'po-s1', browserId: target.browserId, id: target.pageId, mode: 'extension' },
      ]);
      return { content: [{ type: 'text', text: JSON.stringify(target) }] };
    });
    const host = createBrowseHost(runtime);
    await expect(host.call('po-s1', 'browser_launch', { mode: 'stealth' }, controller.signal)).rejects.toThrow('stop');
    await vi.waitFor(() => expect(fake.stealthLauncher.close).toHaveBeenCalledWith('stealth'));
    expect(fake.browserService.closeExtensionPage).not.toHaveBeenCalled();
  });

  it('releases a launch that reports a browser after the shutdown snapshot', async () => {
    const { runtime, fake } = fakeRuntime({ closeBrowser: async () => undefined });
    fake.browserService.listBrowsers = () => [];
    let finish!: (value: unknown) => void;
    Object.assign(fake.tools, {
      browser_launch: tool(
        'browser_launch',
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const host = createBrowseHost(runtime);
    const launch = host.call('po-s1', 'browser_launch', {}, new AbortController().signal);
    const rejected = expect(launch).rejects.toThrow('shutting down');
    await host.shutdown();
    await rejected;
    finish({ content: [{ type: 'text', text: JSON.stringify({ browserId: 'browser-1' }) }] });
    await vi.waitFor(() => expect(fake.browserService.closeBrowser).toHaveBeenCalledWith('browser-1'));
  });

  it('shares a mounted Playwright profile and reopens its saved login after final release', async () => {
    const root = await mkdtemp(join(tmpdir(), 'po-host-release-'));
    const runtime = createBrowseRuntime({
      workspaceRoot: root,
      profilesDirectory: join(root, 'profiles'),
      proxyConfigDirectory: join(root, 'proxies'),
      env: { OTEL_SDK_DISABLED: 'true' },
      registryClient: { request: vi.fn().mockResolvedValue({ leaseId: 'fixture', generation: 1 }) },
      settings: () => ({ engine: 'chrome-for-testing', fallback: false }),
    });
    const host = createBrowseHost(runtime);
    const closed = vi.spyOn(runtime.browserService, 'closeBrowser');
    const signal = new AbortController().signal;
    const launch = async (owner: string) => {
      const result = await host.call(
        owner,
        'browser_launch',
        { profileName: 'fixture', mode: 'playwright', headless: true },
        signal,
      );
      return JSON.parse(result.text) as { browserId: string; pageId: string };
    };
    try {
      await expect(
        host.call(
          'po-a',
          'browser_launch',
          { profileName: 'fixture', mode: 'playwright', headless: true, url: 'http://127.0.0.1:1/' },
          signal,
        ),
      ).rejects.toThrow();
      expect(runtime.browserService.listBrowsers()).toHaveLength(0);
      expect(runtime.pageRegistry.list()).toHaveLength(0);
      closed.mockClear();
      const [a, b] = await Promise.all([launch('po-a'), launch('po-b')]);
      expect(a.browserId).toBe(b.browserId);
      const first = runtime.browserService.getBrowser(a.browserId)!;
      expect(runtime.browserService.listBrowsers()).toHaveLength(1);
      await first.context!.addCookies([{ name: 'session', value: 'fixture', url: 'https://example.test/' }]);
      await host.call('po-a', 'browser_close_page', { pageId: a.pageId }, signal);
      expect(closed).not.toHaveBeenCalled();
      expect(
        await host.runPage('po-b', b.pageId, () => runtime.pageRegistry.get(b.pageId)!.page!.evaluate(() => 42)),
      ).toBe(42);
      await host.call('po-b', 'browser_close', { browserId: b.browserId }, signal);
      const repeated = await host.call('po-b', 'browser_close', { browserId: b.browserId }, signal);
      expect(JSON.parse(repeated.text)).toMatchObject({ pagesRemoved: 0 });
      await host.closeOwnedPages('b');
      expect(closed).toHaveBeenCalledOnce();
      expect(runtime.browserService.listBrowsers()).toHaveLength(0);
      expect(runtime.pageRegistry.list()).toHaveLength(0);
      const fresh = await launch('po-a');
      const replacement = runtime.browserService.getBrowser(fresh.browserId)!;
      expect(replacement).not.toBe(first);
      expect(await replacement.context!.cookies()).toContainEqual(
        expect.objectContaining({ name: 'session', value: 'fixture' }),
      );
      expect(await runtime.idleCleanup.releaseIdle?.(fresh.browserId)).toBe(true);
      expect(closed).toHaveBeenCalledTimes(2);
    } finally {
      await host.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('reconciles the last owned tab, drains the driver and releases exactly once while mounted', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const tabs = new Map<string, FakePageEntry>();
    fake.pageRegistry.get.mockImplementation((id) => tabs.get(id));
    fake.pageRegistry.findByOwner.mockImplementation((owner) => [...tabs.values()].filter((t) => t.ownerId === owner));
    fake.pageRegistry.findByBrowser.mockImplementation(() => [...tabs.values()]);
    const remove = (id: string) => {
      const entry = tabs.get(id)!;
      tabs.delete(id);
      runtime.pageRegistry.onRemoved?.(entry as Parameters<NonNullable<typeof runtime.pageRegistry.onRemoved>>[0]);
    };
    fake.pageRegistry.remove.mockImplementation(remove);
    Object.assign(fake.tools, {
      browser_close: tool('browser_close', async () => {
        throw new Error('must not close directly');
      }),
      browser_close_page: tool('browser_close_page', async (input) => {
        remove(String(input.pageId));
        return { content: [{ type: 'text', text: '{}' }] };
      }),
      browser_launch: tool('browser_launch', async (input) => {
        const id = String(input.tab);
        tabs.set(id, {
          id,
          browserId: browser.id,
          ownerId: String(input.owner),
          page: { isClosed: () => false, close: async () => undefined },
        });
        return { content: [{ type: 'text', text: JSON.stringify({ browserId: browser.id, pageId: id }) }] };
      }),
    });
    const host = createBrowseHost(runtime);
    const signal = new AbortController().signal;
    const launch = (owner: string, tab: string) =>
      host.call(owner, 'browser_launch', { profileName: 'work', owner, tab }, signal);
    const noticeA = vi.fn();
    const noticeB = vi.fn();
    const stop = host.observeCleanup!('po-a', noticeA);
    host.observeCleanup!('po-b', noticeB);
    await Promise.all([launch('po-a', 'a1'), launch('po-a', 'a2'), launch('po-b', 'b')]);
    const first = host.pinPage('po-a', 'a1');
    const second = host.pinPage('po-a', 'a1');
    first();
    first();
    await runtime.idleCleanup.releaseIdle!(browser.id, 'a1');
    expect(tabs.has('a1')).toBe(true);
    second();
    await launch('po-a', 'old');
    await runtime.idleCleanup.releaseIdle!(browser.id, 'old');
    expect(tabs.has('old')).toBe(false);
    expect(noticeA).toHaveBeenCalledWith(
      expect.stringContaining('tab old in ' + browser.id + ' closed after inactivity'),
    );
    expect(noticeB).not.toHaveBeenCalled();
    await host.call('po-a', 'browser_close_page', { pageId: 'a1' }, signal);
    expect(tabs.has('a2')).toBe(true);
    await host.call('po-a', 'browser_close', { browserId: browser.id }, signal);
    expect([...tabs.keys()]).toEqual(['b']);
    expect(fake.browserService.releaseBrowser).not.toHaveBeenCalled();
    expect(host.runPage('po-b', 'b', () => 42)).toBe(42);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const driver = host.runPage('po-b', 'b', () => gate);
    expect(noticeA).toHaveBeenCalledOnce();
    stop();
    remove('b');
    expect(noticeB).toHaveBeenCalledWith(expect.stringContaining('No tabs remain'));
    expect(noticeB).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(fake.browserService.releaseBrowser).not.toHaveBeenCalled();
    resume();
    await driver;
    await vi.waitFor(() => expect(fake.browserService.releaseBrowser).toHaveBeenCalledOnce());
    await host.closeOwnedPages('b');
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledOnce();
    await launch('po-b', 'fresh');
    await host.call('po-b', 'browser_close_page', { pageId: 'fresh' }, signal);
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledTimes(2);
    expect(host.closing.aborted).toBe(false);
  });

  it('waits for a compatible pending launch before final release, while independent profiles proceed', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    const signal = new AbortController().signal;
    const input = { profileName: 'work', browserId: browser.id };
    await host.call('po-a', 'browser_launch', input, signal);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    fake.tools.browser_launch = tool('browser_launch', async (target) => {
      if (target.profileName === 'work') await gate;
      return { content: [{ type: 'text', text: JSON.stringify(target) }] };
    });
    const next = host.call('po-b', 'browser_launch', input, signal);
    const release = host.closeOwnedPages('a');
    await host.call('po-b', 'browser_launch', { profileName: 'other' }, signal);
    expect(fake.browserService.releaseBrowser).not.toHaveBeenCalled();
    resume();
    await Promise.all([release, next]);
    expect(fake.browserService.releaseBrowser).not.toHaveBeenCalled();
    await host.closeOwnedPages('b');
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledOnce();
  });

  it('retries a failed extension acknowledgement before releasing the backing', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const tabs: FakePageEntry[] = [{ id: 'tab', ownerId: 'po-a', mode: 'extension', browserId: browser.id }];
    fake.pageRegistry.findByBrowser.mockImplementation(() => tabs);
    fake.pageRegistry.findByOwner.mockImplementation(() => tabs);
    fake.browserService.closeExtensionPage
      .mockRejectedValueOnce(new Error('No acknowledgement'))
      .mockImplementationOnce(async () => {
        tabs.pop();
        return undefined;
      });
    const host = createBrowseHost(runtime);
    await host.call('po-a', 'browser_launch', { browserId: browser.id }, new AbortController().signal);
    await expect(host.closeOwnedPages('a', true)).rejects.toThrow('No acknowledgement');
    expect(fake.browserService.releaseBrowser).not.toHaveBeenCalled();
    expect(host.isOwnerClosing?.('po-a')).toBe(true);
    await host.closeOwnedPages('a');
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledOnce();
    expect(host.isOwnerClosing?.('po-a')).toBe(false);
  });

  it('keeps a failed retirement fenced until an explicit retry succeeds', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    const signal = new AbortController().signal;
    await host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, signal);
    fake.browserService.releaseBrowser.mockRejectedValueOnce(new Error('failed'));
    await expect(host.closeOwnedPages('s1', true)).rejects.toThrow('Session browser cleanup failed');
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledOnce();
    await expect(host.call('po-s1', 'browser_echo', {}, signal)).rejects.toThrow('closing');
    await host.closeOwnedPages('s1');
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledTimes(2);
    expect(host.isOwnerClosing?.('po-s1')).toBe(false);
  });

  it('recovers on launch after failed retirement and remount without bypassing cleanup', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    const launch = () => host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, new AbortController().signal);
    await launch();
    fake.browserService.releaseBrowser.mockRejectedValue(new Error('offline'));
    await expect(host.closeOwnedPages('s1', true)).rejects.toThrow('cleanup failed');
    await expect(host.recoverRetirement!('s1')).rejects.toThrow('cleanup failed');
    await expect(launch()).rejects.toThrow('cleanup failed');
    expect(host.isOwnerClosing?.('po-s1')).toBe(true);
    fake.browserService.releaseBrowser.mockResolvedValue(true);
    await launch();
    expect(host.isOwnerClosing?.('po-s1')).toBe(false);
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledTimes(4);
  });

  it('coalesces remount retries and never retires a healthy replacement', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    const launch = () => host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, new AbortController().signal);
    await launch();
    fake.browserService.releaseBrowser.mockRejectedValueOnce(new Error('transient failure'));
    const cleanup = host.closeOwnedPages('s1', true);
    const mounts = Array.from({ length: 100 }, () => host.recoverRetirement!('s1'));
    await expect(cleanup).rejects.toThrow('Session browser cleanup failed');
    await Promise.all(mounts);
    expect(host.isOwnerClosing?.('po-s1')).toBe(false);
    await launch();
    await host.recoverRetirement!('s1');
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledTimes(2);
  });

  it('drains a launch before releasing its profile attachment', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    const launch = host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, new AbortController().signal);
    const cleanup = host.closeOwnedPages('s1', true);
    expect(host.closeOwnedPages('s1')).toBe(cleanup);
    expect(host.isOwnerClosing?.('po-s1')).toBe(true);
    await Promise.all([launch, cleanup]);
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledOnce();
  });

  it('keeps a profile browser while a session that launched into it stays, tabs or not', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    const signal = new AbortController().signal;
    await host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, signal);
    await host.call('po-s2', 'browser_launch', { browserId: 'browser-1' }, signal);

    await host.closeOwnedPages('s1');
    expect(fake.browserService.releaseBrowser).not.toHaveBeenCalled();

    // A tab nobody owns is left in it: the last session to go still closes the browser.
    fake.pageRegistry.findByBrowser.mockReturnValue([{ id: 'untagged' }]);
    await host.closeOwnedPages('s2');
    expect(fake.browserService.releaseBrowser).toHaveBeenCalledExactlyOnceWith(browser, expect.any(Function));
    await expect(fake.browserService.releaseBrowser.mock.results[0]?.value).resolves.toBe(true);
    expect(fake.browserService.closeBrowser).not.toHaveBeenCalled();
  });

  it('leaves a profile browser to a session whose launch landed a tab but has yet to report', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    await host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, new AbortController().signal);
    fake.pageRegistry.findByBrowser.mockReturnValue([{ id: 'racing', ownerId: 'po-s2' }]);

    await host.closeOwnedPages('s1');

    await expect(fake.browserService.releaseBrowser.mock.results[0]?.value).resolves.toBe(false);
  });

  it('still closes the last profile browser when one departing tab fails to close', async () => {
    const { runtime, fake, browser } = fakeRuntime();
    browser.profileName = 'work';
    const host = createBrowseHost(runtime);
    await host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, new AbortController().signal);
    const entry = {
      id: 'stuck',
      ownerId: 'po-s1',
      page: {
        isClosed: () => false,
        close: async () => {
          throw new Error('tab stuck');
        },
      },
    };
    fake.pageRegistry.findByOwner.mockReturnValue([entry]);
    fake.pageRegistry.findByBrowser.mockReturnValue([entry]);
    await expect(host.closeOwnedPages('s1')).rejects.toThrow('Owned browser page cleanup failed');
    await expect(fake.browserService.releaseBrowser.mock.results[0]?.value).resolves.toBe(true);
  });

  it('delegates anonymous release without directly terminating the browser', async () => {
    const { runtime, fake } = fakeRuntime();
    const host = createBrowseHost(runtime);
    await host.call('po-s1', 'browser_launch', { browserId: 'browser-1' }, new AbortController().signal);

    await host.closeOwnedPages('s1');

    expect(fake.browserService.releaseBrowser).toHaveBeenCalledOnce();
    expect(fake.browserService.closeBrowser).not.toHaveBeenCalled();
  });

  it('leaves process listeners as it found them', async () => {
    const before = listenerCounts();
    const { runtime } = fakeRuntime({ closeBrowser: async () => undefined });
    const host = createBrowseHost(runtime, { shutdown: { isAlive: () => false, kill: vi.fn() } });
    await host.call('po-s1', 'browser_echo', {}, new AbortController().signal);
    await host.shutdown();
    expect(listenerCounts()).toEqual(before);
  });
});

const noConfig = { resolve: () => undefined };

describe('browseRuntimeOptions', () => {
  it.each([true, false])('rejects launch without hub capacity (contained: %s)', async (contained) => {
    const capacity = browseRuntimeOptions(noConfig, apiContext(), contained).browserCapacity;
    if (!capacity || !('acquire' in capacity)) throw new Error('Expected a borrowed capacity service');
    await expect(capacity.acquire(new AbortController().signal)).rejects.toThrow(
      'Host browser capacity is unavailable',
    );
  });
  it('reads live host settings on launch and rejects withdrawal without a disk fallback', async () => {
    const scope = await PoServerScope.open('host');
    try {
      const settings = browseRuntimeOptions(scope, apiContext()).settings!;
      let fallback = false;
      const bind = () =>
        scope.bind(PO_HOST_CONFIG_CONTRACT, {
          path: 'host',
          global: async () => '',
          read: async (options) => {
            expect(options).toEqual({ lenient: true });
            return {
              path: 'host',
              text: undefined,
              settings: {
                projectTrust: 'ask',
                browse: { engine: 'cloak', fallback: fallback ? 'chrome-for-testing' : 'none' },
              },
            };
          },
        });
      const withdraw = await bind();
      expect(await settings()).toEqual({ engine: 'cloak', fallback: false });
      fallback = true;
      expect(await settings()).toEqual({ engine: 'cloak', fallback: true });
      await withdraw();
      await expect(settings()).rejects.toThrow('unavailable');
      await bind();
      expect(await settings()).toEqual({ engine: 'cloak', fallback: true });
    } finally {
      await scope.dispose();
    }
  });

  it.each([false, true])('pins execution independently of frame push (contained: %s)', (contained) => {
    const environment = { PO_BROWSE_FRAME_PUSH: '1', PO_BROWSE_EFFECT_EXECUTION: '0' };
    const acquire = () => browseRuntimeOptions(noConfig, apiContext({ environment }), contained);
    expect(browseRuntimeOptions(noConfig, apiContext(), contained).effectExecution).toBe(false);
    expect(acquire().effectExecution).toBe(false);
    environment.PO_BROWSE_FRAME_PUSH = '0';
    environment.PO_BROWSE_EFFECT_EXECUTION = '1';
    const active = acquire();
    environment.PO_BROWSE_EFFECT_EXECUTION = '0';
    expect(active.effectExecution).toBe(true);
    expect(acquire().effectExecution).toBe(false);
  });
  it('turns telemetry off, keeps the admitted environment, and reads the origin lazily', () => {
    const serverOrigin = vi.fn(() => 'http://127.0.0.1:4242');
    const options = browseRuntimeOptions(noConfig, apiContext({ serverOrigin, workspaceRoot: '/repo' }));
    expect(options.env).toEqual({ PROXY_PASSWORD: 'p', OTEL_SDK_DISABLED: 'true' });
    expect(options.workspaceRoot).toBe('/repo');
    expect(serverOrigin).not.toHaveBeenCalled();
    expect(typeof options.serverOrigin === 'function' && options.serverOrigin()).toBe('http://127.0.0.1:4242');
    expect(typeof options.settings).toBe('function');
    expect(browseRuntimeOptions(noConfig, apiContext()).serverOrigin).toBeUndefined();
    expect(options.env).not.toHaveProperty('CLOAKBROWSER_BINARY_PATH');
  });

  it('pins a contained runtime to cloak with no fallback, ignoring the mounted config', () => {
    const options = browseRuntimeOptions(noConfig, apiContext({ workspaceRoot: '/repo' }), true);
    expect(options.settings?.()).toEqual({ engine: 'cloak', fallback: false });
    // cloakbrowser reads the binary path from process.env only; the image ENV sets it, so the runtime env does not.
    expect(options.env).toEqual({ PROXY_PASSWORD: 'p', OTEL_SDK_DISABLED: 'true' });
    expect(options.workspaceRoot).toBe('/repo');
  });
});

describe('contained launch gate', () => {
  const launch = (host: ReturnType<typeof createBrowseHost>, input: Record<string, unknown>) =>
    host.call('po-s1', 'browser_launch', input, new AbortController().signal);

  it('refuses extension, vm, stealth, any vm option, and firefox or webkit', () => {
    for (const input of [
      { mode: 'extension' },
      { mode: 'vm' },
      { mode: 'stealth' },
      { vmCommand: 'rm' },
      { vmDockerBrowser: 'cloakbrowser' },
      { vmEnableVnc: false },
      { browserType: 'firefox' },
      { browserType: 'webkit' },
    ])
      expect(() => containedLaunchInput(input)).toThrow(CONTAINED_REFUSAL);
  });

  it('forces headless playwright and keeps the other options', () => {
    expect(containedLaunchInput({ url: 'https://a.test', headless: false })).toEqual({
      url: 'https://a.test',
      mode: 'playwright',
      headless: true,
    });
    expect(containedLaunchInput({ mode: 'playwright' })).toEqual({ mode: 'playwright', headless: true });
    expect(containedLaunchInput({ browserType: 'chromium' })).toEqual({
      browserType: 'chromium',
      mode: 'playwright',
      headless: true,
    });
  });

  it('launches headless playwright once the baked binary is present', async () => {
    const binaryExists = vi.fn(async (_path: string) => true);
    const host = createBrowseHost(fakeRuntime().runtime, { contained: { binaryExists } });
    expect(host.contained).toBe(true);
    const output = await launch(host, { url: 'https://a.test' });
    expect(JSON.parse(output.text)).toEqual({ url: 'https://a.test', mode: 'playwright', headless: true });
    expect(binaryExists).toHaveBeenCalledExactlyOnceWith(CONTAINED_CLOAK_BINARY);
  });

  it('fails a launch with a clear error, and reaches no tool, when the baked binary is missing', async () => {
    const { runtime } = fakeRuntime();
    const execute = vi.spyOn(runtime.tools.browser_launch!, 'execute');
    const host = createBrowseHost(runtime, { contained: { binaryExists: async () => false } });
    await expect(launch(host, {})).rejects.toThrow(CONTAINED_MISSING_BINARY);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a mode before checking the binary or reaching the tool', async () => {
    const { runtime } = fakeRuntime();
    const execute = vi.spyOn(runtime.tools.browser_launch!, 'execute');
    const binaryExists = vi.fn(async () => true);
    const host = createBrowseHost(runtime, { contained: { binaryExists } });
    await expect(launch(host, { mode: 'extension' })).rejects.toThrow(CONTAINED_REFUSAL);
    expect(binaryExists).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('leaves an uncontained launch untouched', async () => {
    const host = createBrowseHost(fakeRuntime().runtime);
    expect(host.contained).toBe(false);
    const input = { mode: 'extension', vmEnableVnc: true };
    expect(JSON.parse((await launch(host, input)).text)).toEqual(input);
  });

  it('leaves other tools untouched when contained', async () => {
    const binaryExists = vi.fn(async () => true);
    const host = createBrowseHost(fakeRuntime().runtime, { contained: { binaryExists } });
    const output = await host.call('po-s1', 'browser_echo', { mode: 'vm' }, new AbortController().signal);
    expect(output.text).toBe('{"mode":"vm"}');
    expect(binaryExists).not.toHaveBeenCalled();
  });
});

describe('readContainedBrowse', () => {
  const noFs = () => {
    throw new Error('po/fs read before a launch');
  };

  it('is unset without a sandbox identity or when the identity is not contained', () => {
    expect(readContainedBrowse(undefined, noFs)).toBeUndefined();
    expect(readContainedBrowse({ contained: false }, noFs)).toBeUndefined();
  });

  it('checks the binary through the injected po/fs, read only at launch', async () => {
    const exists = vi.fn(async (_path: string) => ({ ok: true, value: true }));
    const fs = vi.fn(() => ({ exists }) as unknown as FileSystem);
    const contained = readContainedBrowse({ contained: true, workspaceId: 'w1' }, fs);
    expect(fs).not.toHaveBeenCalled();
    expect(await contained?.binaryExists(CONTAINED_CLOAK_BINARY)).toBe(true);
    expect(exists).toHaveBeenCalledWith(CONTAINED_CLOAK_BINARY, expect.anything());
  });
});

describe('acquireBrowseHost', () => {
  it('creates one runtime per hub, launches nothing, and shuts down on last release', async () => {
    const { runtime, fake, launch } = fakeRuntime({ closeBrowser: async () => undefined });
    const create = vi.fn((_options: BrowseOptions) => runtime);
    const { resources, release } = fakeResources();
    const context = apiContext();
    const first = await acquireBrowseHost(noConfig, resources, context, undefined, create);
    const second = await acquireBrowseHost(noConfig, resources, apiContext({ scope: 'session' }), undefined, create);
    expect(second).toBe(first);
    expect(create).toHaveBeenCalledOnce();
    expect(fake.idleCleanup.start).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(Function));
    expect(context.onNotice).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(fake.browserService.closeBrowser).not.toHaveBeenCalled();
    await release(BROWSE_RUNTIME_RESOURCE);
    expect(fake.dispose).not.toHaveBeenCalled();
    await release(BROWSE_RUNTIME_RESOURCE);
    expect(fake.dispose).toHaveBeenCalledOnce();
  });

  it('creates a contained runtime pinned to cloak and gates its launches', async () => {
    const { runtime } = fakeRuntime();
    const create = vi.fn((_options: BrowseOptions) => runtime);
    const contained = { binaryExists: async () => true };
    const host = await acquireBrowseHost(noConfig, fakeResources().resources, apiContext(), contained, create);
    expect(create.mock.calls[0]![0].settings?.()).toEqual({ engine: 'cloak', fallback: false });
    expect(host.contained).toBe(true);
    await expect(host.call('po-s1', 'browser_launch', { mode: 'vm' }, new AbortController().signal)).rejects.toThrow(
      CONTAINED_REFUSAL,
    );
  });
});

describe('idle protection', () => {
  function pageFixture() {
    const { runtime, fake } = fakeRuntime({ closeBrowser: async () => undefined });
    const entry = {
      id: 'page-1',
      ownerId: 'po-s1',
      browserId: 'browser-1',
      page: {
        isClosed: () => false,
        close: vi.fn(async () => undefined),
      },
    };
    fake.pageRegistry.get.mockReturnValue(entry);
    fake.pageRegistry.findByOwner.mockReturnValue([entry]);
    fake.pageRegistry.findByBrowser.mockReturnValue([entry]);
    const host = createBrowseHost(runtime);
    const isPinned = fake.idleCleanup.start.mock.calls[0]![1] as unknown as (id: string) => boolean;
    return { host, fake, entry, isPinned };
  }

  it('limits interactive drivers, cancels queued calls and keeps dispatched work charged', async () => {
    const { host, fake } = pageFixture();
    let finish!: () => void;
    const block = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let starts = 0;
    Object.assign(fake.tools, {
      browser_work: tool('browser_work', async () => {
        starts++;
        await block;
        return { content: [] };
      }),
    });
    const start = (owner: string, c = new AbortController()) => host.call(owner, 'browser_work', {}, c.signal);
    const first = new AbortController();
    const running = start('first', first);
    const others = Array.from({ length: 7 }, () => start('other'));
    const waiting = new AbortController();
    const queued = start('waiting', waiting);
    first.abort(new Error('leave'));
    waiting.abort(new Error('cancel'));
    await Promise.all([expect(running).rejects.toThrow('leave'), expect(queued).rejects.toThrow('cancel')]);
    expect(starts).toBe(8);
    finish();
    await Promise.all(others);
    await start('next');
    expect(starts).toBe(9);
  });

  it('keeps a canceled tool pinned until its underlying work settles, and then closes owned pages', async () => {
    const { host, fake, entry, isPinned } = pageFixture();
    let finish!: (value: unknown) => void;
    Object.assign(fake.tools, {
      browser_work: tool(
        'browser_work',
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const controller = new AbortController();
    const work = host.call('po-s1', 'browser_work', { pageId: entry.id }, controller.signal);
    expect(isPinned('browser-1')).toBe(true);
    controller.abort(new Error('stop caller'));
    await expect(work).rejects.toThrow('stop caller');
    expect(isPinned('browser-1')).toBe(true);
    const cleanup = host.closeOwnedPages('s1');
    expect(entry.page.close).not.toHaveBeenCalled();
    await expect(host.call('po-s1', 'browser_echo', {}, new AbortController().signal)).rejects.toThrow('closing');
    finish({ content: [{ type: 'text', text: 'done' }] });
    await cleanup;
    expect(entry.page.close).toHaveBeenCalledOnce();
    expect(isPinned('browser-1')).toBe(false);
    expect(fake.pageRegistry.touchPage).toHaveBeenCalledTimes(2);
  });

  it('holds overlapping live leases independently and retains pending operations after handle disposal', async () => {
    const { host, entry, isPinned } = pageFixture();
    const releaseA = host.pinPage('po-s1', entry.id);
    const releaseB = host.pinPage('po-s1', entry.id);
    let finish!: () => void;
    const operation = host.runPage(
      'po-s1',
      entry.id,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    releaseA();
    releaseA();
    releaseB();
    expect(isPinned('browser-1')).toBe(true);
    finish();
    await operation;
    await Promise.resolve();
    await Promise.resolve();
    expect(isPinned('browser-1')).toBe(false);
  });

  it('refuses foreign page and browser IDs before activity or pinning', async () => {
    const { host, fake, entry, isPinned } = pageFixture();
    entry.ownerId = 'po-foreign';
    for (const input of [{ pageId: entry.id }, { browserId: entry.browserId }]) {
      await expect(host.call('po-s1', 'browser_echo', input, new AbortController().signal)).rejects.toThrow(
        'not available',
      );
    }
    expect(() => host.pinPage('po-s1', entry.id)).toThrow('not available');
    expect(isPinned('browser-1')).toBe(false);
    expect(fake.pageRegistry.touchPage).not.toHaveBeenCalled();
    expect(fake.browserService.recordBrowserActivity).not.toHaveBeenCalled();
    expect(fake.stealthLauncher.touch).not.toHaveBeenCalled();
  });

  it('protects launches with no known target, including stealth, until completion', async () => {
    const { host, fake, isPinned } = pageFixture();
    let finish!: (value: unknown) => void;
    Object.assign(fake.tools, {
      browser_launch: tool(
        'browser_launch',
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const work = host.call('po-s1', 'browser_launch', {}, new AbortController().signal);
    expect(isPinned('stealth-1')).toBe(true);
    expect(isPinned('browser-1')).toBe(true);
    finish({ content: [] });
    await work;
    expect(isPinned('stealth-1')).toBe(false);
  });
});
