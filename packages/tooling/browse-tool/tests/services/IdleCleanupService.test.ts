/**
 * IdleCleanupService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserInstance, IBrowserService } from '../../src/services/BrowserService';
import {
  IdleCleanupService,
  resolveBrowserIdleTimeoutMs,
  resolveServerIdleTimeoutMs,
} from '../../src/services/IdleCleanupService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';

function createMockBrowserService(): IBrowserService {
  return {
    handleLastPageClosed: vi.fn(),
    openExtensionPage: vi.fn(),
    closeExtensionPage: vi.fn(),
    registerExternalBrowser: vi.fn(),
    ensureExtensionRecordingActive: vi.fn(),
    startPageRecording: vi.fn(),
    finalizeExtensionRecording: vi.fn(),
    stopPageRecording: vi.fn(),
    persistExtensionRecordingArtifact: vi.fn(),
    persistExtensionRecordingChunk: vi.fn(),

    launch: vi.fn(),
    launchWithExtension: vi.fn(),
    newPage: vi.fn(),
    getBrowser: vi.fn(),
    getBrowserByProfile: vi.fn(),
    getDefaultBrowser: vi.fn(),
    getOrCreateDefaultBrowser: vi.fn(),
    setCurrentPage: vi.fn(),
    closeBrowser: vi.fn(),
    closeAll: vi.fn(),
    listBrowsers: vi.fn().mockReturnValue([]),
    listRecentCrashes: vi.fn().mockReturnValue([]),
    touchBrowser: vi.fn(),
    recordBrowserActivity: vi.fn(),
    registerExtensionBrowser: vi.fn(),
    registerExtensionBrowserWithId: vi.fn(),
  };
}

function createMockPageRegistry(): IPageRegistry {
  return {
    register: vi.fn(),
    registerExtensionPage: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(),
    list: vi.fn().mockReturnValue([]),
    findByOwner: vi.fn().mockReturnValue([]),
    findByBrowser: vi.fn(),
    findByProfile: vi.fn(),
    updateMetadata: vi.fn(),
    touchPage: vi.fn(),
    clear: vi.fn(),
  };
}

function createBrowserInstance(overrides: Partial<BrowserInstance> = {}): BrowserInstance {
  const now = new Date();
  return {
    id: 'browser-1',
    mode: 'playwright',
    pageIds: new Set(),
    currentPageId: null,
    createdAt: now,
    lastAccessedAt: now,
    ...overrides,
  };
}

type CleanupPage = Pick<NonNullable<PageEntry['page']>, 'close'>;
function createPageEntry(overrides: Omit<Partial<PageEntry>, 'page'> & { page?: CleanupPage } = {}): PageEntry {
  const now = new Date();
  return {
    id: 'page-1',
    mode: 'playwright',
    browserId: 'browser-1',
    url: 'https://example.com',
    title: 'Example',
    createdAt: now,
    lastAccessedAt: now,
    ...overrides,
    // Only close is used by idle cleanup. Keep the registry's full page type at this boundary.
    page: overrides.page as PageEntry['page'],
  };
}

describe('IdleCleanupService', () => {
  let service: IdleCleanupService;
  let browserService: IBrowserService;
  let pageRegistry: IPageRegistry;

  beforeEach(() => {
    vi.useFakeTimers();
    browserService = createMockBrowserService();
    pageRegistry = createMockPageRegistry();
    service = new IdleCleanupService(browserService, pageRegistry);
  });

  afterEach(() => {
    service.stop();
    vi.useRealTimers();
  });

  describe('start', () => {
    it('should start the cleanup interval', () => {
      service.start();

      // Verify interval is running by advancing time and checking calls
      vi.advanceTimersByTime(60_000);
      expect(pageRegistry.list).toHaveBeenCalled();
    });

    it('should not start multiple intervals', () => {
      service.start();
      service.start();

      vi.advanceTimersByTime(60_000);
      // list should only be called once per interval tick, not twice
      expect(pageRegistry.list).toHaveBeenCalledTimes(1);
    });
  });

  describe('stop', () => {
    it('should stop the cleanup interval', () => {
      service.start();
      service.stop();

      vi.advanceTimersByTime(60_000);
      expect(pageRegistry.list).not.toHaveBeenCalled();
    });

    it('should be safe to call stop without start', () => {
      expect(() => service.stop()).not.toThrow();
    });
  });

  describe('cleanup - idle pages', () => {
    it('should close pages idle longer than 15 minutes', async () => {
      const fifteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const mockPage = { close: vi.fn().mockResolvedValue(undefined) };
      const pageEntry = createPageEntry({
        lastAccessedAt: fifteenMinutesAgo,
        page: mockPage,
      });

      vi.mocked(pageRegistry.list).mockReturnValue([pageEntry]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockPage.close).toHaveBeenCalled();
    });

    it('should not close pages idle less than 15 minutes', async () => {
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
      const mockPage = { close: vi.fn() };
      const pageEntry = createPageEntry({
        lastAccessedAt: fiveMinutesAgo,
        page: mockPage,
      });

      vi.mocked(pageRegistry.list).mockReturnValue([pageEntry]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockPage.close).not.toHaveBeenCalled();
    });

    it('should retain extension tab handles until acknowledged browser cleanup', async () => {
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const browserInstance = createBrowserInstance({
        pageIds: new Set(['page-1']),
        currentPageId: 'page-1',
        lastAccessedAt: sixteenMinutesAgo,
      });
      const pageEntry = createPageEntry({
        mode: 'extension',
        page: undefined,
        lastAccessedAt: sixteenMinutesAgo,
      });

      vi.mocked(pageRegistry.list).mockReturnValue([pageEntry]);
      vi.mocked(browserService.getBrowser).mockReturnValue(browserInstance);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(pageRegistry.remove).not.toHaveBeenCalled();
      expect(browserInstance.pageIds.has('page-1')).toBe(true);
    });

    it('should retain idle extension tab handles even while the extension stays connected', async () => {
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const browserInstance = createBrowserInstance({
        mode: 'extension',
        pageIds: new Set(['page-1']),
        currentPageId: 'page-1',
        lastAccessedAt: sixteenMinutesAgo,
      });
      const pageEntry = createPageEntry({
        mode: 'extension',
        page: undefined,
        lastAccessedAt: sixteenMinutesAgo,
      });

      vi.mocked(pageRegistry.list).mockReturnValue([pageEntry]);
      vi.mocked(browserService.getBrowser).mockReturnValue(browserInstance);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(pageRegistry.remove).not.toHaveBeenCalled();
      expect(browserInstance.pageIds.has('page-1')).toBe(true);
    });

    it('should keep extension pages whose browser is still active (e.g. recording chunks)', async () => {
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      // Recording chunks call recordBrowserActivity(browserId) with no pageId,
      // so the browser is fresh while the page timestamp goes stale.
      const browserInstance = createBrowserInstance({
        mode: 'extension',
        pageIds: new Set(['page-1']),
        currentPageId: 'page-1',
        lastAccessedAt: new Date(),
      });
      const pageEntry = createPageEntry({
        mode: 'extension',
        page: undefined,
        lastAccessedAt: sixteenMinutesAgo,
      });

      vi.mocked(pageRegistry.list).mockReturnValue([pageEntry]);
      vi.mocked(browserService.getBrowser).mockReturnValue(browserInstance);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(pageRegistry.remove).not.toHaveBeenCalled();
      expect(browserInstance.pageIds.has('page-1')).toBe(true);
    });

    it('should handle page close errors gracefully', async () => {
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const mockPage = { close: vi.fn().mockRejectedValue(new Error('close failed')) };
      const pageEntry = createPageEntry({
        lastAccessedAt: sixteenMinutesAgo,
        page: mockPage,
      });

      vi.mocked(pageRegistry.list).mockReturnValue([pageEntry]);

      service.start();
      // Should not throw
      await vi.advanceTimersByTimeAsync(60_000);
    });
  });

  describe('cleanup - idle browsers', () => {
    it('should close browsers idle longer than 30 minutes', async () => {
      const thirtyOneMinutesAgo = new Date(Date.now() - 31 * 60 * 1000);
      const browser = createBrowserInstance({
        lastAccessedAt: thirtyOneMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    });

    it('should not close browsers idle less than 30 minutes', async () => {
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
      const browser = createBrowserInstance({
        lastAccessedAt: tenMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).not.toHaveBeenCalled();
    });

    it('should close idle extension browsers even while the extension stays connected', async () => {
      // The extension WebSocket pings every 30s and reconnects forever, so a live
      // connection is a transport keepalive, not agent activity.
      const thirtyOneMinutesAgo = new Date(Date.now() - 31 * 60 * 1000);
      const browser = createBrowserInstance({
        mode: 'extension',
        pageIds: new Set(['page-1']),
        lastAccessedAt: thirtyOneMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    });

    it('should close idle vm browsers', async () => {
      const thirtyOneMinutesAgo = new Date(Date.now() - 31 * 60 * 1000);
      const browser = createBrowserInstance({
        mode: 'vm',
        pageIds: new Set(['page-1']),
        lastAccessedAt: thirtyOneMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    });

    it('should close a zero-page browser on the shorter page timeout', async () => {
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const browser = createBrowserInstance({
        pageIds: new Set(),
        lastAccessedAt: sixteenMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    });

    it('should not close a browser that still has pages before the browser timeout', async () => {
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const browser = createBrowserInstance({
        pageIds: new Set(['page-1']),
        lastAccessedAt: sixteenMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).not.toHaveBeenCalled();
    });

    it('should honor the browser idle timeout override for non-spec browsers', async () => {
      service = new IdleCleanupService(browserService, pageRegistry, undefined, {
        browserIdleMs: resolveBrowserIdleTimeoutMs('5'),
      });
      const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000);
      const browser = createBrowserInstance({
        lastAccessedAt: sixMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    });

    it('should keep the shorter spec-origin timeout even when browser override is set', async () => {
      service = new IdleCleanupService(browserService, pageRegistry, undefined, {
        browserIdleMs: resolveBrowserIdleTimeoutMs('45'),
      });
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const browser = createBrowserInstance({
        lastAccessedAt: sixteenMinutesAgo,
        specOrigin: true,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    });

    it('should close spec-origin browsers idle longer than 15 minutes', async () => {
      const sixteenMinutesAgo = new Date(Date.now() - 16 * 60 * 1000);
      const browser = createBrowserInstance({
        lastAccessedAt: sixteenMinutesAgo,
        specOrigin: true,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    });

    it('should not close spec-origin browsers idle less than 15 minutes', async () => {
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
      const browser = createBrowserInstance({
        lastAccessedAt: tenMinutesAgo,
        specOrigin: true,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(browserService.closeBrowser).not.toHaveBeenCalled();
    });

    it('should handle browser close errors gracefully', async () => {
      const thirtyOneMinutesAgo = new Date(Date.now() - 31 * 60 * 1000);
      const browser = createBrowserInstance({
        lastAccessedAt: thirtyOneMinutesAgo,
      });

      vi.mocked(browserService.listBrowsers).mockReturnValue([browser]);
      vi.mocked(browserService.closeBrowser).mockRejectedValue(new Error('close failed'));

      service.start();
      // Should not throw
      await vi.advanceTimersByTimeAsync(60_000);
    });
  });

  describe('cleanup - idle stealth browsers', () => {
    function createStealthLauncher(instances: Array<{ id: string; lastAccessedAt: Date }>) {
      return {
        launch: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        closeAll: vi.fn(),
        getBrowser: vi.fn(),
        listBrowsers: vi.fn().mockReturnValue(instances),
        touch: vi.fn(),
        findChromePath: vi.fn(),
      };
    }

    it('should close stealth browsers idle longer than the browser timeout', async () => {
      const stealthLauncher = createStealthLauncher([
        { id: 'stealth-1', lastAccessedAt: new Date(Date.now() - 31 * 60 * 1000) },
      ]);
      service = new IdleCleanupService(browserService, pageRegistry, stealthLauncher as never);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(stealthLauncher.close).toHaveBeenCalledWith('stealth-1');
    });

    it('should not close stealth browsers that are still active', async () => {
      const stealthLauncher = createStealthLauncher([
        { id: 'stealth-1', lastAccessedAt: new Date(Date.now() - 5 * 60 * 1000) },
      ]);
      service = new IdleCleanupService(browserService, pageRegistry, stealthLauncher as never);

      service.start();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(stealthLauncher.close).not.toHaveBeenCalled();
    });

    it('should handle stealth close errors gracefully', async () => {
      const stealthLauncher = createStealthLauncher([
        { id: 'stealth-1', lastAccessedAt: new Date(Date.now() - 31 * 60 * 1000) },
      ]);
      stealthLauncher.close.mockRejectedValue(new Error('kill failed'));
      service = new IdleCleanupService(browserService, pageRegistry, stealthLauncher as never);

      service.start();
      // Should not throw
      await vi.advanceTimersByTimeAsync(60_000);
    });

    it('should work when no stealth launcher is bound', async () => {
      service = new IdleCleanupService(browserService, pageRegistry);

      service.start();
      // Should not throw
      await vi.advanceTimersByTimeAsync(60_000);
    });
  });

  describe('server idle shutdown', () => {
    const FIVE_MINUTES_MS = 5 * 60 * 1000;

    function startWithServerTimeout(minutes: string, stealthLauncher?: { listBrowsers: () => unknown[] }) {
      service = new IdleCleanupService(browserService, pageRegistry, stealthLauncher as never, {
        serverIdleMs: resolveServerIdleTimeoutMs(minutes),
      });
      const onServerIdle = vi.fn();
      service.start(onServerIdle);
      return onServerIdle;
    }

    it('should shut the server down after the idle timeout with no requests and no browsers', async () => {
      const onServerIdle = startWithServerTimeout('5');

      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 60_000);

      expect(onServerIdle).toHaveBeenCalledTimes(1);
    });

    it('should not shut the server down while a browser is open', async () => {
      vi.mocked(browserService.listBrowsers).mockReturnValue([createBrowserInstance()]);
      const onServerIdle = startWithServerTimeout('5');

      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 60_000);

      expect(onServerIdle).not.toHaveBeenCalled();
    });

    it('should not shut the server down while a stealth browser is open', async () => {
      const stealthLauncher = {
        listBrowsers: vi.fn().mockReturnValue([{ id: 'stealth-1', lastAccessedAt: new Date() }]),
        close: vi.fn(),
      };
      const onServerIdle = startWithServerTimeout('5', stealthLauncher as never);

      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 60_000);

      expect(onServerIdle).not.toHaveBeenCalled();
    });

    it('should restart the countdown when a request is served', async () => {
      const onServerIdle = startWithServerTimeout('5');

      await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
      service.recordServerActivity();
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000);

      expect(onServerIdle).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

      expect(onServerIdle).toHaveBeenCalledTimes(1);
    });

    it('should signal shutdown only once', async () => {
      const onServerIdle = startWithServerTimeout('5');

      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);

      expect(onServerIdle).toHaveBeenCalledTimes(1);
    });

    it('should never shut the server down when the timeout is disabled', async () => {
      const onServerIdle = startWithServerTimeout('0');

      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

      expect(onServerIdle).not.toHaveBeenCalled();
    });

    it('should keep running when no idle callback is supplied', async () => {
      service = new IdleCleanupService(browserService, pageRegistry, undefined, {
        serverIdleMs: resolveServerIdleTimeoutMs('5'),
      });

      service.start();
      // Should not throw with nothing to notify
      await vi.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 60_000);
    });
  });
});

describe('idle sweep protection and serialization', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('skips pinned pages and their containing browser, including stealth', async () => {
    const stale = new Date(Date.now() - 40 * 60_000);
    const browserService = createMockBrowserService();
    const registry = createMockPageRegistry();
    const page = { close: vi.fn(async () => undefined) };
    vi.mocked(registry.list).mockReturnValue([createPageEntry({ lastAccessedAt: stale, page })]);
    vi.mocked(browserService.listBrowsers).mockReturnValue([createBrowserInstance({ lastAccessedAt: stale })]);
    const stealth = { listBrowsers: () => [{ id: 'stealth-1', lastAccessedAt: stale }], close: vi.fn() };
    const service = new IdleCleanupService(browserService, registry, stealth as never);
    let pinned = true;
    service.start(undefined, (id, pageId) => pinned && (pageId === 'page-1' || id === 'stealth-1'));
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(page.close).not.toHaveBeenCalled();
      expect(browserService.closeBrowser).not.toHaveBeenCalled();
      expect(stealth.close).not.toHaveBeenCalled();
      pinned = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(page.close).toHaveBeenCalledOnce();
      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
      expect(stealth.close).toHaveBeenCalledWith('stealth-1');
    } finally {
      service.stop();
    }
  });

  it('does not overlap a blocked sweep and rechecks pins and activity after its await', async () => {
    const stale = new Date(Date.now() - 40 * 60_000);
    const browserService = createMockBrowserService();
    const registry = createMockPageRegistry();
    let finish!: () => void;
    const first = {
      close: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    const second = { close: vi.fn(async () => undefined) };
    const fresh = { close: vi.fn(async () => undefined) };
    const activeEntry = createPageEntry({ id: 'fresh', lastAccessedAt: stale, page: fresh });
    vi.mocked(registry.list).mockReturnValue([
      createPageEntry({ page: first, lastAccessedAt: stale }),
      createPageEntry({ id: 'second', page: second, lastAccessedAt: stale }),
      activeEntry,
    ]);
    const service = new IdleCleanupService(browserService, registry);
    let pinned = false;
    service.start(undefined, (_id, pageId) => pinned && pageId === 'second');
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(first.close).toHaveBeenCalledOnce();
      pinned = true;
      activeEntry.lastAccessedAt = new Date();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(second.close).not.toHaveBeenCalled();
      expect(fresh.close).not.toHaveBeenCalled();
    } finally {
      service.stop();
    }
  });

  it('stops a suspended sweep before it can close another page or browser', async () => {
    const stale = new Date(Date.now() - 40 * 60_000);
    const browserService = createMockBrowserService();
    const registry = createMockPageRegistry();
    let finish!: () => void;
    const first = {
      close: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    };
    const second = { close: vi.fn() };
    vi.mocked(registry.list).mockReturnValue([
      createPageEntry({ page: first, lastAccessedAt: stale }),
      createPageEntry({ id: 'second', page: second, lastAccessedAt: stale }),
    ]);
    vi.mocked(browserService.listBrowsers).mockReturnValue([createBrowserInstance({ lastAccessedAt: stale })]);
    const service = new IdleCleanupService(browserService, registry);
    service.start();
    await vi.advanceTimersByTimeAsync(60_000);
    service.stop();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.close).not.toHaveBeenCalled();
    expect(browserService.closeBrowser).not.toHaveBeenCalled();
  });

  it('waits a full spaced interval after a slow sweep settles before starting the next', async () => {
    const stale = new Date(Date.now() - 40 * 60_000);
    const browserService = createMockBrowserService();
    const registry = createMockPageRegistry();
    let finish!: () => void;
    const blockingPage = {
      close: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    vi.mocked(registry.list).mockReturnValue([createPageEntry({ page: blockingPage, lastAccessedAt: stale })]);
    const service = new IdleCleanupService(browserService, registry);
    service.start();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(registry.list).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(registry.list).toHaveBeenCalledTimes(1);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(registry.list).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(registry.list).toHaveBeenCalledTimes(2);
    } finally {
      service.stop();
    }
  });

  it('fences a late suspended sweep from a restarted generation', async () => {
    const stale = new Date(Date.now() - 40 * 60_000);
    const browserService = createMockBrowserService();
    const registry = createMockPageRegistry();
    let finishFirst!: () => void;
    const first = {
      close: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve;
          }),
      ),
    };
    const second = { close: vi.fn(async () => undefined) };
    const firstEntry = createPageEntry({ id: 'page-1', page: first, lastAccessedAt: stale });
    const secondEntry = createPageEntry({ id: 'page-2', page: second, lastAccessedAt: stale });
    vi.mocked(registry.list).mockReturnValue([firstEntry, secondEntry]);
    vi.mocked(browserService.listBrowsers).mockReturnValue([createBrowserInstance({ lastAccessedAt: stale })]);
    const onServerIdle1 = vi.fn();
    const onServerIdle2 = vi.fn();
    const service = new IdleCleanupService(browserService, registry, undefined, { serverIdleMs: 60_000 });
    let pinned = true;
    service.start(onServerIdle1);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.close).toHaveBeenCalledOnce();

      service.stop();
      vi.mocked(registry.list).mockReturnValue([secondEntry]);
      service.start(onServerIdle2, (id, pageId) => pinned && (pageId === 'page-2' || id === 'browser-1'));

      // Late completion from generation 1 must not close resources or signal either generation.
      finishFirst();
      await vi.advanceTimersByTimeAsync(0);
      expect(second.close).not.toHaveBeenCalled();
      expect(browserService.closeBrowser).not.toHaveBeenCalled();
      expect(onServerIdle1).not.toHaveBeenCalled();
      expect(onServerIdle2).not.toHaveBeenCalled();

      // Generation 2 runs on its own schedule and honors its own pin predicate.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(second.close).not.toHaveBeenCalled();
      expect(browserService.closeBrowser).not.toHaveBeenCalled();

      pinned = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(second.close).toHaveBeenCalledOnce();
      expect(browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    } finally {
      service.stop();
    }
  });

  it('fences a late suspended sweep from invoking onServerIdle after restart', async () => {
    const stale = new Date(Date.now() - 40 * 60_000);
    const browserService = createMockBrowserService();
    const registry = createMockPageRegistry();
    let finishFirst!: () => void;
    const blockingPage = {
      close: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve;
          }),
      ),
    };
    vi.mocked(registry.list).mockReturnValue([createPageEntry({ page: blockingPage, lastAccessedAt: stale })]);
    const onServerIdle1 = vi.fn();
    const onServerIdle2 = vi.fn();
    const service = new IdleCleanupService(browserService, registry, undefined, { serverIdleMs: 60_000 });
    service.start(onServerIdle1);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      service.stop();
      vi.mocked(registry.list).mockReturnValue([]);
      service.start(onServerIdle2);

      finishFirst();
      await vi.advanceTimersByTimeAsync(0);
      expect(onServerIdle1).not.toHaveBeenCalled();
      expect(onServerIdle2).not.toHaveBeenCalled();
    } finally {
      service.stop();
    }
  });

  it('keeps scheduling subsequent sweeps after an unexpected sweep error', async () => {
    const browserService = createMockBrowserService();
    const registry = createMockPageRegistry();
    vi.mocked(registry.list)
      .mockImplementationOnce(() => {
        throw new Error('transient list failure');
      })
      .mockReturnValue([]);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = new IdleCleanupService(browserService, registry);
    service.start();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(registry.list).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('[IdleCleanup] Error during cleanup:', expect.any(Error));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(registry.list).toHaveBeenCalledTimes(2);
    } finally {
      service.stop();
      warnSpy.mockRestore();
    }
  });
});
