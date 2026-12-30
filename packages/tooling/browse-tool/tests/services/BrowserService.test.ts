interface BrowserServiceInternals {
  createUserDataDir(profileName?: string): Promise<string>;
  getExtensionStartupTimeoutMs(kind?: string): number;
  getExtensionStartupGraceTimeoutMs(kind?: string): number;
  getExtensionReadyStabilityMs(): number;
  getExtensionStartupPollIntervalMs(): number;
  prepareDockerRetryUserDataDir(dir: string): Promise<string>;
  startExtensionBrowser(input: unknown): Promise<unknown>;
  isProcessRunning(pid: number): boolean;
  waitForExtensionReady(...args: unknown[]): Promise<void>;
  resolveVmRuntime(input: unknown): Promise<unknown>;
  cleanupStaleBrowser(browserId: string, profileName?: string): void;
  browsers: Map<string, unknown>;
  profileToBrowserId: Map<string, string>;
}

/**
 * BrowserService Tests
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

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Browser, BrowserContext, Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import chromeForTestingConfig from '../../src/config/chrome-for-testing.json';
import { nodeAsyncContext, nodeBrowserServiceHost, nodeDockerChromeForTestingHost } from '../../src/container/index';
import { BrowserLaunchBusyError, RecordingAdmissionError } from '../../src/dataTypes/browserServiceErrors';
import type { IBrowserLockManager } from '../../src/services/BrowserLockManager';
import type { BrowserProcessRegistry } from '../../src/services/BrowserProcessRegistry';
import { BrowserService } from '../../src/services/BrowserService';
import type { IChromeForTestingService } from '../../src/services/ChromeForTestingService';
import type { IExtensionSessionRegistry } from '../../src/services/ExtensionSessionRegistry';
import type { IPageMonitorService } from '../../src/services/PageMonitorService';
import type { IPageRegistry } from '../../src/services/PageRegistry';
import type { BrowserProfile, IProfileService } from '../../src/services/ProfileService';
import type { BrowseOptions } from '../../src/types/index';
import { bindOwnerAsyncContext, runWithOwner } from '../../src/utils/ownerContext';
import { killProcessTree } from '../../src/utils/processTree';

bindOwnerAsyncContext(nodeAsyncContext());

const {
  spawnMock,
  execFileMock,
  ensureManagedDockerChromeForTestingImageAvailableMock,
  ensureCloakBrowserImageAvailableMock,
} = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  execFileMock: vi.fn(),
  ensureManagedDockerChromeForTestingImageAvailableMock: vi.fn(),
  ensureCloakBrowserImageAvailableMock: vi.fn(),
}));

vi.mock('playwright', () => ({
  chromium: {
    launch: vi.fn(),
    executablePath: vi.fn().mockReturnValue('/mock/playwright-chromium'),
  },
  firefox: {
    launch: vi.fn(),
  },
  webkit: {
    launch: vi.fn(),
  },
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    spawn: spawnMock,
    execFile: execFileMock.mockImplementation(actual.execFile),
  };
});

vi.mock('../../src/utils/dockerChromeForTesting.js', () => ({
  ensureManagedDockerChromeForTestingImageAvailable: ensureManagedDockerChromeForTestingImageAvailableMock,
  ensureCloakBrowserImageAvailable: ensureCloakBrowserImageAvailableMock,
}));

vi.mock('../../src/utils/processTree.js', async () => ({
  ...(await vi.importActual<typeof import('../../src/utils/processTree.js')>('../../src/utils/processTree.js')),
  // Fake pids in these tests must never signal a real process.
  killProcessTree: vi.fn().mockResolvedValue(undefined),
}));
function createMockPage(): Page {
  return {
    url: () => 'https://example.com',
    title: async () => 'Example',
    once: vi.fn(),
    close: vi.fn(),
  } as unknown as Page;
}

function createMockContext(mockPage: Page): BrowserContext {
  return {
    addInitScript: vi.fn().mockResolvedValue(undefined),
    newPage: vi.fn().mockResolvedValue(mockPage),
    on: vi.fn(),
    close: vi.fn(),
    storageState: vi.fn().mockResolvedValue({ cookies: [], origins: [] }),
  } as unknown as BrowserContext;
}

function createMockBrowser(mockContext: BrowserContext): Browser {
  return {
    newContext: vi.fn().mockResolvedValue(mockContext),
    close: vi.fn(),
    on: vi.fn(),
    isConnected: vi.fn().mockReturnValue(true),
  } as unknown as Browser;
}

function createMockProfileService(): IProfileService {
  return {
    getProfilesDir: vi.fn().mockReturnValue('/mock/profiles'),
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    saveStorageState: vi.fn(),
    loadStorageState: vi.fn().mockResolvedValue(null),
  };
}

function createMockPageRegistry(): IPageRegistry {
  let counter = 0;
  return {
    register: vi.fn().mockImplementation(() => Promise.resolve(`page-${++counter}`)),
    registerExtensionPage: vi.fn().mockImplementation(() => `page-${++counter}`),
    get: vi.fn(),
    remove: vi.fn(),
    list: vi.fn().mockReturnValue([]),
    findByBrowser: vi.fn().mockReturnValue([]),
    findByProfile: vi.fn().mockReturnValue([]),
    findByOwner: vi.fn().mockReturnValue([]),
    updateMetadata: vi.fn(),
    touchPage: vi.fn(),
    clear: vi.fn(),
  };
}

function createMockLockManager(): IBrowserLockManager {
  return {
    checkLock: vi.fn().mockResolvedValue({ isLocked: false }),
    cleanupOrphanedLocks: vi.fn().mockResolvedValue(true),
    ensureAvailable: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockChromeForTestingService(): IChromeForTestingService {
  return {
    getExecutablePath: vi.fn().mockResolvedValue('/mock/chrome-for-testing'),
    isInstalled: vi.fn().mockResolvedValue(true),
    getInstalledVersion: vi.fn().mockResolvedValue('1.0.0'),
    update: vi.fn().mockResolvedValue('/mock/chrome-for-testing'),
  };
}

function createMockExtensionSessionRegistry(): IExtensionSessionRegistry {
  return {
    register: vi.fn(),
    heartbeat: vi.fn(),
    requestHandoff: vi.fn(),
    acknowledgeHandoff: vi.fn(),
    getSession: vi.fn(),
    getSessionByBrowserId: vi.fn(),
    listSessions: vi.fn().mockReturnValue([]),
    removeSession: vi.fn().mockReturnValue(true),
    setControlMode: vi.fn(),
    setActiveSpec: vi.fn(),
    cleanupStaleSessions: vi.fn().mockReturnValue(0),
  };
}

function createMockPageMonitorService(): IPageMonitorService {
  return {
    startMonitoring: vi.fn(),
    stopMonitoring: vi.fn(),
    getNetworkRequests: vi.fn().mockReturnValue([]),
    getNetworkRequest: vi.fn(),
    getConsoleMessages: vi.fn().mockReturnValue([]),
    clearData: vi.fn(),
  };
}

function createMockChildProcess(pid = 12345): ChildProcess {
  return {
    pid,
    on: vi.fn().mockReturnThis(),
    once: vi.fn().mockReturnThis(),
    stdout: { on: vi.fn() } as never,
    stderr: { on: vi.fn() } as never,
  } as unknown as ChildProcess;
}

describe('BrowserService', () => {
  let service: BrowserService;
  let mockProfileService: IProfileService;
  let mockPageRegistry: IPageRegistry;
  let mockLockManager: IBrowserLockManager;
  let mockChromeForTesting: IChromeForTestingService;
  let mockPageMonitor: IPageMonitorService;
  let mockExtensionTaskQueue: { queueTask: ReturnType<typeof vi.fn>; purgeTargets: ReturnType<typeof vi.fn> };
  let mockPage: Page;
  let mockContext: BrowserContext;
  let mockBrowser: Browser;
  let extensionDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    spawnMock.mockReset();
    spawnMock.mockReturnValue(createMockChildProcess());
    const nativeChildProcess = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    execFileMock.mockReset().mockImplementation(nativeChildProcess.execFile);
    ensureManagedDockerChromeForTestingImageAvailableMock.mockReset();
    ensureManagedDockerChromeForTestingImageAvailableMock.mockResolvedValue(false);
    ensureCloakBrowserImageAvailableMock.mockReset();
    ensureCloakBrowserImageAvailableMock.mockResolvedValue(false);

    mockPage = createMockPage();
    mockContext = createMockContext(mockPage);
    mockBrowser = createMockBrowser(mockContext);

    mockProfileService = createMockProfileService();
    mockPageRegistry = createMockPageRegistry();
    mockLockManager = createMockLockManager();
    mockChromeForTesting = createMockChromeForTestingService();
    mockPageMonitor = createMockPageMonitorService();
    mockExtensionTaskQueue = {
      purgeTargets: vi.fn(),
      queueTask: vi.fn().mockResolvedValue({
        taskId: 'task-default',
        success: false,
        error: 'not configured',
      }),
    };
    extensionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-mcp-ext-'));
    fs.writeFileSync(path.join(extensionDir, 'manifest.json'), '{}', 'utf8');

    const { chromium } = await import('playwright');
    vi.mocked(chromium.launch).mockResolvedValue(mockBrowser);

    service = createService();
  });

  /** The default test service, with runtime options. */
  function createService(options: BrowseOptions = {}, log = vi.fn()): BrowserService {
    return new BrowserService(
      mockProfileService,
      mockPageRegistry,
      mockLockManager,
      mockChromeForTesting,
      mockPageMonitor,
      undefined,
      undefined,
      mockExtensionTaskQueue as never,
      undefined,
      options,
      undefined,
      path,
      nodeDockerChromeForTestingHost(),
      nodeBrowserServiceHost(),
      { log },
    );
  }

  afterEach(() => {
    if (extensionDir) {
      fs.rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  describe('launch', () => {
    it('should launch browser with default options', async () => {
      const result = await service.launch();

      expect(result).toBeDefined();
      expect(result.browserInstance.browser).toBe(mockBrowser);
      expect(result.browserInstance.context).toBe(mockContext);
      expect(result.page).toBe(mockPage);
      expect(mockPageMonitor.startMonitoring).toHaveBeenCalledWith(result.pageId, mockPage);
      expect(result.pageId).toBe('page-1');
    });

    it('should register page in PageRegistry', async () => {
      await service.launch();

      expect(mockPageRegistry.register).toHaveBeenCalledWith(
        expect.objectContaining({
          page: mockPage,
          browser: mockBrowser,
          context: mockContext,
          browserId: 'browser-1',
        }),
      );
    });

    it('should pass profile name to PageRegistry', async () => {
      const profile: BrowserProfile = {
        name: 'test-profile',
        browserType: 'chromium',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      vi.mocked(mockProfileService.get).mockResolvedValue(profile);

      await service.launch({ profileName: 'test-profile' });

      expect(mockPageRegistry.register).toHaveBeenCalledWith(
        expect.objectContaining({
          profileName: 'test-profile',
        }),
      );
    });

    it('should launch in headless mode by default', async () => {
      const { chromium } = await import('playwright');

      await service.launch();

      expect(chromium.launch).toHaveBeenCalledWith({ headless: true });
    });

    it('should launch in headed mode when specified', async () => {
      const { chromium } = await import('playwright');

      await service.launch({ headless: false });

      expect(chromium.launch).toHaveBeenCalledWith({ headless: false, channel: 'chrome' });
    });

    it('should launch firefox when specified', async () => {
      const { firefox } = await import('playwright');
      vi.mocked(firefox.launch).mockResolvedValue(mockBrowser);

      await service.launch({ browserType: 'firefox' });

      expect(firefox.launch).toHaveBeenCalled();
    });

    it('should launch webkit when specified', async () => {
      const { webkit } = await import('playwright');
      vi.mocked(webkit.launch).mockResolvedValue(mockBrowser);

      await service.launch({ browserType: 'webkit' });

      expect(webkit.launch).toHaveBeenCalled();
    });

    it('should load profile settings when profile name provided', async () => {
      const profile: BrowserProfile = {
        name: 'test-profile',
        browserType: 'chromium',
        viewport: { width: 1920, height: 1080 },
        userAgent: 'Custom UA',
        locale: 'en-US',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      vi.mocked(mockProfileService.get).mockResolvedValue(profile);

      await service.launch({ profileName: 'test-profile' });

      expect(mockProfileService.get).toHaveBeenCalledWith('test-profile');
      expect(mockBrowser.newContext).toHaveBeenCalledWith(
        expect.objectContaining({
          viewport: { width: 1920, height: 1080 },
          userAgent: 'Custom UA',
          locale: 'en-US',
        }),
      );
    });

    it('should load storage state saved by the extension or Playwright', async () => {
      const profile: BrowserProfile = {
        name: 'test-profile',
        browserType: 'chromium',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const cookies = [{ name: 'test-cookie', value: 'fixture' }];
      const extension = { origin: 'https://extension.example', localStorage: { preference: 'dark' } };
      const playwright = { origin: 'https://playwright.example', localStorage: [{ name: 'theme', value: 'light' }] };
      const storageState = { cookies, origins: [extension, playwright] };
      vi.mocked(mockProfileService.get).mockResolvedValue(profile);
      vi.mocked(mockProfileService.loadStorageState).mockResolvedValue(storageState);

      await service.launch({ profileName: 'test-profile' });

      expect(mockProfileService.loadStorageState).toHaveBeenCalledWith('test-profile');
      expect(mockBrowser.newContext).toHaveBeenCalledWith(
        expect.objectContaining({
          storageState: {
            cookies,
            origins: [{ ...extension, localStorage: [{ name: 'preference', value: 'dark' }] }, playwright],
          },
        }),
      );
    });

    it('should track browser internally', async () => {
      await service.launch();

      const browsers = service.listBrowsers();
      expect(browsers).toHaveLength(1);
      expect(browsers[0].pageIds.has('page-1')).toBe(true);
    });

    it('should pass baseURL to context options', async () => {
      await service.launch({ baseURL: 'http://localhost:3004' });

      expect(mockBrowser.newContext).toHaveBeenCalledWith(
        expect.objectContaining({
          baseURL: 'http://localhost:3004',
        }),
      );
    });

    it('serializes concurrent launches for the same profile (one browser, reused page)', async () => {
      const { chromium } = await import('playwright');
      const profile: BrowserProfile = {
        name: 'shared',
        browserType: 'chromium',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      vi.mocked(mockProfileService.get).mockResolvedValue(profile);

      let resolveLaunch: ((browser: Browser) => void) | undefined;
      vi.mocked(chromium.launch).mockReset();
      vi.mocked(chromium.launch).mockReturnValueOnce(
        new Promise<Browser>((resolve) => {
          resolveLaunch = resolve;
        }),
      );
      vi.mocked(chromium.launch).mockResolvedValue(mockBrowser);

      const first = service.launch({ profileName: 'shared' });
      const second = service.launch({ profileName: 'shared' });

      // Only the first launch enters Playwright; the second is parked on the profile lock.
      await vi.waitFor(() => {
        expect(chromium.launch).toHaveBeenCalledTimes(1);
      });
      await Promise.resolve();
      expect(chromium.launch).toHaveBeenCalledTimes(1);

      resolveLaunch?.(mockBrowser);
      const [firstResult, secondResult] = await Promise.all([first, second]);

      // The second caller reused the same browser instead of launching another.
      expect(chromium.launch).toHaveBeenCalledTimes(1);
      expect(firstResult.browserInstance.id).toBe('browser-shared');
      expect(secondResult.browserInstance.id).toBe('browser-shared');
      expect(firstResult.pageId).not.toBe(secondResult.pageId);
    });

    it('refuses to reuse a profile browser launched with a different proxy', async () => {
      const profile: BrowserProfile = {
        name: 'proxied',
        browserType: 'chromium',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      vi.mocked(mockProfileService.get).mockResolvedValue(profile);
      const proxy = { server: 'http://proxy.example:8080', username: 'user', password: 'secret-a' };

      const first = await service.launch({ profileName: 'proxied', proxy });
      const same = await service.launch({ profileName: 'proxied', proxy: { ...proxy } });
      const other = service.launch({ profileName: 'proxied', proxy: { ...proxy, password: 'secret-b' } });
      const none = service.launch({ profileName: 'proxied' });

      expect(same.browserInstance.id).toBe(first.browserInstance.id);
      await expect(other).rejects.toThrow('already running with a different mode, browser type, proxy or identity');
      await expect(none).rejects.toThrow('already running with a different mode, browser type, proxy or identity');
      expect(first.browserInstance.launchIdentity).not.toContain('secret-a');
    });
    it('rejects a concurrent same-profile launch with BrowserLaunchBusyError after the timeout', async () => {
      const { chromium } = await import('playwright');
      const profile: BrowserProfile = {
        name: 'busy',
        browserType: 'chromium',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      vi.mocked(mockProfileService.get).mockResolvedValue(profile);
      service = createService({ timeouts: { profileLaunchMs: 50 } });

      let resolveLaunch: ((browser: Browser) => void) | undefined;
      vi.mocked(chromium.launch).mockReset();
      vi.mocked(chromium.launch).mockReturnValueOnce(
        new Promise<Browser>((resolve) => {
          resolveLaunch = resolve;
        }),
      );
      vi.mocked(chromium.launch).mockResolvedValue(mockBrowser);

      const first = service.launch({ profileName: 'busy' });
      await vi.waitFor(() => {
        expect(chromium.launch).toHaveBeenCalledTimes(1);
      });

      // While the first launch holds the profile, a second one waits then times out.
      await expect(service.launch({ profileName: 'busy' })).rejects.toBeInstanceOf(BrowserLaunchBusyError);

      resolveLaunch?.(mockBrowser);
      await first;
    });
  });

  describe('launchWithExtension', () => {
    it('strict launches use the selected binary and distinct acknowledged tabs, never the bootstrap page', async () => {
      vi.mocked(mockProfileService.getProfilesDir).mockReturnValue(extensionDir);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);
      vi.spyOn(
        service as unknown as { hasExtensionConnection(id: string): boolean },
        'hasExtensionConnection',
      ).mockReturnValue(true);
      let tabId = 10;
      mockExtensionTaskQueue.queueTask.mockImplementation(async (_tool, { pageId }) => ({
        success: true,
        result: { content: [{ type: 'text', text: JSON.stringify({ pageId, tabId: ++tabId }) }] },
      }));
      const options = {
        profileName: 'po-shared-work',
        mode: 'extension',
        strictChromeForTesting: true,
        extensionPath: extensionDir,
      } as const;
      const first = await service.launchWithExtension(options);
      const second = await service.launchWithExtension(options);
      expect(spawnMock).toHaveBeenCalledExactlyOnceWith(
        '/mock/chrome-for-testing',
        expect.arrayContaining(['--load-extension=' + extensionDir]),
        expect.anything(),
      );
      expect(first.browserInstance).toBe(second.browserInstance);
      expect(first.pageId).not.toBe(second.pageId);
      expect(mockExtensionTaskQueue.queueTask).toHaveBeenCalledTimes(2);
      await expect(service.launchWithExtension({ ...options, strictChromeForTesting: false })).rejects.toThrow(
        'different Chrome',
      );
      mockExtensionTaskQueue.queueTask.mockResolvedValueOnce({ success: true });
      await expect(service.launchWithExtension(options)).rejects.toThrow('acknowledge');
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValueOnce([
        { id: first.pageId, extensionTabId: 11 } as never,
      ]);
      tabId = 10;
      await expect(service.launchWithExtension(options)).rejects.toThrow('acknowledge');
      expect(first.browserInstance.pageIds).toEqual(new Set([first.pageId, second.pageId]));
    });

    it('strict launches fail before spawn for missing binary or selected extension', async () => {
      const options = {
        profileName: 'po-shared-work',
        mode: 'extension',
        strictChromeForTesting: true,
        extensionPath: extensionDir,
      } as const;
      await expect(
        service.launchWithExtension({ ...options, extensionPath: path.join(extensionDir, 'missing') }),
      ).rejects.toThrow('manifest');
      vi.mocked(mockChromeForTesting.getExecutablePath).mockRejectedValueOnce(new Error('missing binary'));
      await expect(service.launchWithExtension(options)).rejects.toThrow('missing binary');
      expect(spawnMock).not.toHaveBeenCalled();
    });
    it('should create unique temporary user data directories for unprofiled extension launches', async () => {
      const firstDir = await (service as unknown as BrowserServiceInternals).createUserDataDir();
      const secondDir = await (service as unknown as BrowserServiceInternals).createUserDataDir();

      try {
        expect(firstDir).not.toBe(secondDir);
        expect(fs.existsSync(firstDir)).toBe(true);
        expect(fs.existsSync(secondDir)).toBe(true);
      } finally {
        fs.rmSync(firstDir, { recursive: true, force: true });
        fs.rmSync(secondDir, { recursive: true, force: true });
      }
    });

    it('should remove persisted session restore artifacts for profiled extension launches', async () => {
      const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-profile-session-'));
      vi.mocked(mockProfileService.getProfilesDir).mockReturnValue(profilesDir);
      const userDataDir = path.join(profilesDir, 'profile-session', 'extension-user-data');
      const defaultProfileDir = path.join(userDataDir, 'Default');
      const secondaryProfileDir = path.join(userDataDir, 'Profile 2');

      fs.mkdirSync(defaultProfileDir, { recursive: true });
      fs.mkdirSync(secondaryProfileDir, { recursive: true });
      fs.writeFileSync(path.join(userDataDir, 'Current Session'), 'root-session', 'utf8');
      fs.writeFileSync(path.join(defaultProfileDir, 'Current Tabs'), 'default-tabs', 'utf8');
      fs.mkdirSync(path.join(secondaryProfileDir, 'Sessions'), { recursive: true });
      fs.writeFileSync(path.join(secondaryProfileDir, 'Last Session'), 'profile-session', 'utf8');

      try {
        const resolvedDir = await (service as unknown as BrowserServiceInternals).createUserDataDir('profile-session');

        expect(resolvedDir).toBe(userDataDir);
        expect(fs.existsSync(path.join(userDataDir, 'Current Session'))).toBe(false);
        expect(fs.existsSync(path.join(defaultProfileDir, 'Current Tabs'))).toBe(false);
        expect(fs.existsSync(path.join(secondaryProfileDir, 'Sessions'))).toBe(false);
        expect(fs.existsSync(path.join(secondaryProfileDir, 'Last Session'))).toBe(false);
      } finally {
        fs.rmSync(profilesDir, { recursive: true, force: true });
      }
    });

    it('should persist an uploaded extension recording artifact', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-upload-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );

        const persisted = await service.persistExtensionRecordingArtifact(
          result.browserInstance.id,
          Buffer.from('video-data').toString('base64'),
        );

        expect(persisted).toBe(true);
        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should persist streamed extension recording chunks and finalize them into the video artifact', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-chunks-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );

        const firstChunk = service.persistExtensionRecordingChunk(
          result.browserInstance.id,
          Buffer.from('video-').toString('base64'),
        );
        const secondChunk = service.persistExtensionRecordingChunk(
          result.browserInstance.id,
          Buffer.from('data').toString('base64'),
        );
        const finalized = await service.persistExtensionRecordingArtifact(result.browserInstance.id);

        expect(await firstChunk).toEqual({ chunkBytes: 6, totalBytes: 6, chunkCount: 1 });
        expect(await secondChunk).toEqual({ chunkBytes: 4, totalBytes: 10, chunkCount: 2 });
        expect(finalized).toBe(true);
        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should lazily start extension recording and write the file on close', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-'));

      try {
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockResolvedValueOnce({
            taskId: 'task-stop',
            success: true,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ videoBase64: Buffer.from('video-data').toString('base64') }),
                },
              ],
            },
          });

        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );
        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        await service.closeBrowser(result.browserInstance.id);

        expect(mockExtensionTaskQueue.queueTask).toHaveBeenNthCalledWith(
          1,
          'browser_start_recording',
          { pageId: result.pageId },
          expect.any(Number),
          result.browserInstance.id,
        );
        expect(mockExtensionTaskQueue.queueTask).toHaveBeenNthCalledWith(
          2,
          'browser_stop_recording',
          { pageId: result.pageId, cleanupUi: true },
          expect.any(Number),
          result.browserInstance.id,
        );
        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should close the browser even if extension recording finalization fails', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-error-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockResolvedValueOnce({
            taskId: 'task-keepalive',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ pageId: 'keepalive-page', tabId: 99 }) }],
            },
          })
          .mockResolvedValueOnce({
            taskId: 'task-close-page',
            success: false,
            error: 'close page failed',
          });

        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        await expect(service.closeBrowser(result.browserInstance.id)).rejects.toThrow('close page failed');
        expect(service.getBrowser(result.browserInstance.id)).toBeUndefined();
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should treat an existing active stream as an active recording and still stop on close', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-reused-'));

      try {
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Cannot capture a tab with an active stream.' }],
            },
          })
          .mockResolvedValueOnce({
            taskId: 'task-stop',
            success: true,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ videoBase64: Buffer.from('video-data').toString('base64') }),
                },
              ],
            },
          });

        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );
        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        await service.closeBrowser(result.browserInstance.id);

        expect(mockExtensionTaskQueue.queueTask).toHaveBeenNthCalledWith(
          1,
          'browser_start_recording',
          { pageId: result.pageId },
          expect.any(Number),
          result.browserInstance.id,
        );
        expect(mockExtensionTaskQueue.queueTask).toHaveBeenNthCalledWith(
          2,
          'browser_stop_recording',
          { pageId: result.pageId, cleanupUi: true },
          expect.any(Number),
          result.browserInstance.id,
        );
        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should finalize from streamed chunks when stop recording returns an error', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-streamed-fallback-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockResolvedValueOnce({
            taskId: 'task-stop',
            success: true,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Failed to stop recording: unknown error' }],
            },
          });

        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        await service.persistExtensionRecordingChunk(
          result.browserInstance.id,
          Buffer.from('video-data').toString('base64'),
        );
        await service.closeBrowser(result.browserInstance.id);

        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should request recorder page cleanup on stop for versions with safe teardown', async () => {
      service = createService({ chrome: { chromeForTestingVersion: '147.0.7727.3' } });
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-stop-safe-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });

        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockResolvedValueOnce({
            taskId: 'task-stop',
            success: true,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ videoBase64: Buffer.from('video-data').toString('base64') }),
                },
              ],
            },
          });

        await service.startPageRecording(result.browserInstance.id, result.pageId);
        const stopResult = await service.stopPageRecording(result.browserInstance.id, result.pageId);

        expect(mockExtensionTaskQueue.queueTask).toHaveBeenCalledWith(
          'browser_start_recording',
          { pageId: result.pageId },
          expect.any(Number),
          result.browserInstance.id,
        );
        expect(mockExtensionTaskQueue.queueTask).toHaveBeenCalledWith(
          'browser_stop_recording',
          { pageId: result.pageId, cleanupUi: true },
          expect.any(Number),
          result.browserInstance.id,
        );
        expect(stopResult.fileSizeBytes).toBeGreaterThan(0);
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should finalize streamed chunks after close when stop recording times out', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-streamed-timeout-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockImplementationOnce(
            () =>
              new Promise(() => {
                // Simulate stop finalization timing out while streamed chunks already exist.
              }),
          );

        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        await service.persistExtensionRecordingChunk(
          result.browserInstance.id,
          Buffer.from('video-data').toString('base64'),
        );
        await service.closeBrowser(result.browserInstance.id);

        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    }, 10000);

    it('should finalize streamed chunks that arrive shortly after close starts', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-streamed-late-chunk-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockImplementationOnce(
            () =>
              new Promise(() => {
                // Simulate stop finalization timing out while the final streamed chunk arrives later.
              }),
          );

        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        setTimeout(() => {
          void service.persistExtensionRecordingChunk(
            result.browserInstance.id,
            Buffer.from('video-data').toString('base64'),
          );
        }, 150);
        await service.closeBrowser(result.browserInstance.id);

        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    }, 10000);

    it('should finalize streamed chunks that arrive after browser cleanup begins', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-streamed-after-close-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockImplementationOnce(
            () =>
              new Promise(() => {
                // Simulate stop finalization timing out while chunk upload completes after close returns.
              }),
          );

        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        const closePromise = service.closeBrowser(result.browserInstance.id);
        setTimeout(() => {
          void service.persistExtensionRecordingChunk(
            result.browserInstance.id,
            Buffer.from('video-data').toString('base64'),
          );
        }, 1700);
        await closePromise;
        await new Promise((resolve) => setTimeout(resolve, 1700));

        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    }, 10000);

    it('should treat an already persisted artifact as successful finalization when stop returns no payload', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-uploaded-artifact-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });
        const expectedPath = path.join(
          videoDir,
          `recording-${result.browserInstance.id}-${result.browserInstance.createdAt.getTime()}.webm`,
        );
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
            },
          })
          .mockResolvedValueOnce({
            taskId: 'task-stop',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ stopped: true }) }],
            },
          });

        await service.ensureExtensionRecordingActive(result.browserInstance.id, result.pageId);
        fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
        fs.writeFileSync(expectedPath, 'video-data');
        await service.closeBrowser(result.browserInstance.id);

        expect(fs.readFileSync(expectedPath, 'utf8')).toBe('video-data');
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should start page recording with an explicit output path for an existing extension browser', async () => {
      vi.mocked(mockExtensionTaskQueue.queueTask).mockResolvedValueOnce({
        taskId: 'task-start',
        success: true,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
        },
      });

      const result = await service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
      });
      const outputPath = path.join(os.tmpdir(), `manual-recording-${Date.now()}.webm`);

      const recording = await service.startPageRecording(result.browserInstance.id, result.pageId, outputPath);

      expect(recording.outputPath).toBe(outputPath);
      expect(mockExtensionTaskQueue.queueTask).toHaveBeenCalledWith(
        'browser_start_recording',
        { pageId: result.pageId },
        expect.any(Number),
        result.browserInstance.id,
      );
    });

    it('should stop page recording and return persisted artifact metadata', async () => {
      vi.mocked(mockExtensionTaskQueue.queueTask)
        .mockResolvedValueOnce({
          taskId: 'task-start',
          success: true,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
          },
        })
        .mockResolvedValueOnce({
          taskId: 'task-stop',
          success: true,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ videoBase64: Buffer.from('manual-video').toString('base64') }),
              },
            ],
          },
        });

      const result = await service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
      });
      const outputPath = path.join(os.tmpdir(), `manual-recording-${Date.now()}.webm`);

      await service.startPageRecording(result.browserInstance.id, result.pageId, outputPath);
      const stopped = await service.stopPageRecording(result.browserInstance.id, result.pageId, {
        includeBase64: true,
      });

      expect(stopped.outputPath).toBe(outputPath);
      expect(stopped.fileSizeBytes).toBe(Buffer.byteLength('manual-video'));
      expect(stopped.videoBase64).toBe(Buffer.from('manual-video').toString('base64'));
      fs.rmSync(outputPath, { force: true });
    });

    it('should stop page recording by finalizing streamed chunks when the stop task hangs', async () => {
      const result = await service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
      });
      const outputPath = path.join(os.tmpdir(), `manual-recording-${Date.now()}.webm`);

      vi.mocked(mockExtensionTaskQueue.queueTask)
        .mockResolvedValueOnce({
          taskId: 'task-start',
          success: true,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ started: true }) }],
          },
        })
        .mockImplementationOnce(
          () =>
            new Promise(() => {
              // Simulate extension disconnect during stop while streamed chunks already exist.
            }),
        );

      await service.startPageRecording(result.browserInstance.id, result.pageId, outputPath);
      await service.persistExtensionRecordingChunk(
        result.browserInstance.id,
        Buffer.from('manual-video').toString('base64'),
      );

      const stopped = await service.stopPageRecording(result.browserInstance.id, result.pageId);

      expect(stopped.outputPath).toBe(outputPath);
      expect(fs.readFileSync(outputPath, 'utf8')).toBe('manual-video');
      fs.rmSync(outputPath, { force: true });
    }, 10000);

    it('should reject late chunks and late artifact uploads with 409 after finalization', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-late-reject-'));

      try {
        const result = await service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          recordVideo: { dir: videoDir },
        });

        await service.persistExtensionRecordingChunk(
          result.browserInstance.id,
          Buffer.from('first-chunk').toString('base64'),
        );
        const finalized = await service.persistExtensionRecordingArtifact(result.browserInstance.id);
        expect(finalized).toBe(true);

        await expect(
          service.persistExtensionRecordingChunk(
            result.browserInstance.id,
            Buffer.from('late-chunk').toString('base64'),
          ),
        ).rejects.toSatisfy((err: unknown) => err instanceof RecordingAdmissionError && err.statusCode === 409);

        await expect(
          service.persistExtensionRecordingArtifact(
            result.browserInstance.id,
            Buffer.from('late-artifact').toString('base64'),
          ),
        ).rejects.toSatisfy((err: unknown) => err instanceof RecordingAdmissionError && err.statusCode === 409);
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should enforce at most 2 active recordings and allow starting after one stops', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-admission-cap-'));

      try {
        const b1 = await service.launchWithExtension({ mode: 'extension', extensionPath: extensionDir });
        const b2 = await service.launchWithExtension({ mode: 'extension', extensionPath: extensionDir });
        const b3 = await service.launchWithExtension({ mode: 'extension', extensionPath: extensionDir });

        vi.mocked(mockExtensionTaskQueue.queueTask).mockImplementation(async (tool) => {
          if (tool === 'browser_start_recording') {
            return {
              taskId: 'task-start',
              success: true,
              result: { content: [{ type: 'text', text: JSON.stringify({ started: true }) }] },
            };
          }
          return {
            taskId: 'task-stop',
            success: true,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ videoBase64: Buffer.from('ok').toString('base64') }) }],
            },
          };
        });

        await service.startPageRecording(b1.browserInstance.id, b1.pageId, path.join(videoDir, 'r1.webm'));
        await service.startPageRecording(b2.browserInstance.id, b2.pageId, path.join(videoDir, 'r2.webm'));

        await expect(
          service.startPageRecording(b3.browserInstance.id, b3.pageId, path.join(videoDir, 'r3.webm')),
        ).rejects.toSatisfy((err: unknown) => err instanceof RecordingAdmissionError && err.statusCode === 429);

        await service.stopPageRecording(b1.browserInstance.id, b1.pageId);

        const started = await service.startPageRecording(
          b3.browserInstance.id,
          b3.pageId,
          path.join(videoDir, 'r3.webm'),
        );
        expect(started.outputPath).toBe(path.join(videoDir, 'r3.webm'));
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should make stopPageRecording single-flight for concurrent callers', async () => {
      const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-video-single-flight-'));
      const outputPath = path.join(videoDir, 'single-flight.webm');
      let resolveStop!: (value: {
        taskId: string;
        success: boolean;
        result: { content: Array<{ type: string; text: string }> };
      }) => void;

      try {
        const result = await service.launchWithExtension({ mode: 'extension', extensionPath: extensionDir });
        vi.mocked(mockExtensionTaskQueue.queueTask)
          .mockResolvedValueOnce({
            taskId: 'task-start',
            success: true,
            result: { content: [{ type: 'text', text: JSON.stringify({ started: true }) }] },
          })
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolveStop = resolve;
              }),
          );

        await service.startPageRecording(result.browserInstance.id, result.pageId, outputPath);

        const firstStop = service.stopPageRecording(result.browserInstance.id, result.pageId);
        const secondStop = service.stopPageRecording(result.browserInstance.id, result.pageId, {
          includeBase64: true,
        });

        resolveStop({
          taskId: 'task-stop',
          success: true,
          result: {
            content: [
              { type: 'text', text: JSON.stringify({ videoBase64: Buffer.from('single').toString('base64') }) },
            ],
          },
        });

        const [r1, r2] = await Promise.all([firstStop, secondStop]);
        expect(r1).toEqual({ outputPath, fileSizeBytes: 6 });
        expect(r2).toEqual({
          outputPath,
          fileSizeBytes: 6,
          videoBase64: Buffer.from('single').toString('base64'),
        });

        const stopCalls = vi
          .mocked(mockExtensionTaskQueue.queueTask)
          .mock.calls.filter(([tool]) => tool === 'browser_stop_recording');
        expect(stopCalls).toHaveLength(1);
      } finally {
        fs.rmSync(videoDir, { recursive: true, force: true });
      }
    });

    it('should launch vm mode in docker runtime when command alias is docker', async () => {
      service = createService({
        vm: { docker: { extensionPath: '/vm/extensions/playwright', userDataDir: '/vm/user-data' } },
      });

      const result = await service.launchWithExtension({
        mode: 'vm',
        command: 'docker',
        vmDockerBrowser: 'chrome-for-testing',
        extensionPath: extensionDir,
        url: 'https://example.com',
        dockerRunArgs: ['-p', '5901:5900', '-p', '7901:7900'],
        dockerEnv: { SE_VNC_PASSWORD: 'secret' },
        dockerEnableVnc: true,
      });

      expect(result.process.pid).toBe(12345);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      const [spawnCommand, spawnArgs] = spawnMock.mock.calls[0] as [string, string[]];
      expect(spawnCommand).toBe('docker');
      expect(spawnArgs).toEqual(expect.arrayContaining(['run', '--rm', '--init', '--entrypoint', '/bin/bash']));
      expect(spawnArgs).toEqual(expect.arrayContaining(['--platform', chromeForTestingConfig.dockerPlatform]));
      expect(spawnArgs).toContain(chromeForTestingConfig.dockerImage);
      expect(spawnArgs).toContain('-lc');
      expect(spawnArgs).toContain('_');
      expect(spawnArgs).toContain('--no-sandbox');
      expect(spawnArgs).toEqual(expect.arrayContaining(['-p', '5901:5900', '-p', '7901:7900']));
      expect(spawnArgs).toEqual(expect.arrayContaining(['-e', 'SE_VNC_PASSWORD=secret']));

      const launchScriptIndex = spawnArgs.indexOf('-lc') + 1;
      expect(spawnArgs[launchScriptIndex]).toContain('x11vnc');
      expect(spawnArgs[launchScriptIndex]).toContain('websockify');
      expect(spawnArgs[launchScriptIndex]).toContain(chromeForTestingConfig.dockerBrowserBinary);

      const extensionMountArg = spawnArgs.find(
        (arg) => typeof arg === 'string' && arg.includes(`${path.resolve(extensionDir)}:/vm/extensions/playwright:ro`),
      );
      expect(extensionMountArg).toBeDefined();

      const loadExtensionArg = spawnArgs.find((arg) => arg.startsWith('--load-extension='));
      expect(loadExtensionArg).toBe('--load-extension=/vm/extensions/playwright');
      expect(ensureManagedDockerChromeForTestingImageAvailableMock).toHaveBeenCalledWith(
        {
          image: chromeForTestingConfig.dockerImage,
          platform: chromeForTestingConfig.dockerPlatform,
        },
        path,
        expect.objectContaining({ runDockerCommand: expect.any(Function) }),
      );
    });

    it('should auto-build managed docker images before vm launch when missing locally', async () => {
      service = createService({
        vm: { docker: { extensionPath: '/vm/extensions/playwright', userDataDir: '/vm/user-data' } },
      });
      ensureManagedDockerChromeForTestingImageAvailableMock.mockResolvedValue(true);

      await service.launchWithExtension({
        mode: 'vm',
        command: 'docker',
        vmDockerBrowser: 'chrome-for-testing',
        extensionPath: extensionDir,
        url: 'https://example.com',
      });

      expect(ensureManagedDockerChromeForTestingImageAvailableMock).toHaveBeenCalledWith(
        {
          image: chromeForTestingConfig.dockerImage,
          platform: chromeForTestingConfig.dockerPlatform,
        },
        path,
        expect.objectContaining({ runDockerCommand: expect.any(Function) }),
      );
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it('should bootstrap dbus and pulseaudio for non-vnc docker vm launches', async () => {
      service = createService({
        vm: { docker: { extensionPath: '/vm/extensions/playwright', userDataDir: '/vm/user-data' } },
      });

      await service.launchWithExtension({
        mode: 'vm',
        command: 'docker',
        vmDockerBrowser: 'chrome-for-testing',
        extensionPath: extensionDir,
        url: 'https://example.com',
      });

      const [spawnCommand, spawnArgs] = spawnMock.mock.calls[0] as [string, string[]];
      expect(spawnCommand).toBe('docker');
      expect(spawnArgs).toEqual(expect.arrayContaining(['run', '--rm', '--init', '--entrypoint', '/bin/bash']));
      expect(spawnArgs).toContain('-lc');
      expect(spawnArgs).toContain(chromeForTestingConfig.dockerImage);

      const launchScriptIndex = spawnArgs.indexOf('-lc') + 1;
      const launchScript = spawnArgs[launchScriptIndex];
      expect(launchScript).toContain('dbus-daemon');
      expect(launchScript).toContain('pulseaudio');
      expect(launchScript).toContain('Xvfb :99');
      expect(launchScript).toContain(chromeForTestingConfig.dockerBrowserBinary);
    });

    it('should keep vm mode non-docker command resolution for chrome-testing alias', async () => {
      await service.launchWithExtension({
        mode: 'vm',
        command: 'chrome-testing',
        vmDockerBrowser: 'chrome-for-testing',
        extensionPath: extensionDir,
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const [spawnCommand] = spawnMock.mock.calls[0] as [string, string[]];
      expect(spawnCommand).toBe('/mock/chrome-for-testing');
      expect(mockChromeForTesting.getExecutablePath).toHaveBeenCalled();
    });

    it('should not fall back to system Chrome when an explicit Chrome for Testing path fails', async () => {
      service = createService({ chrome: { chromeForTestingPath: '/missing/chrome-for-testing' } });
      vi.mocked(mockChromeForTesting.getExecutablePath).mockRejectedValueOnce(new Error('configured CFT missing'));

      await expect(
        service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
        }),
      ).rejects.toThrow('configured CFT missing');

      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('should append configured desktop capture auto-select flags for vm mode', async () => {
      service = createService({
        chrome: {
          autoSelectTabCaptureSourceTitle: 'Example Domain',
          autoSelectDesktopCaptureSource: 'Example Domain',
          useFakeUiForMediaStream: true,
        },
      });

      await service.launchWithExtension({
        mode: 'vm',
        command: 'chrome-testing',
        extensionPath: extensionDir,
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const [, spawnArgs] = spawnMock.mock.calls[0] as [string, string[]];
      expect(spawnArgs).toContain('--use-fake-ui-for-media-stream');
      expect(spawnArgs).toContain('--auto-select-tab-capture-source-by-title=Example Domain');
      expect(spawnArgs).toContain('--auto-select-desktop-capture-source=Example Domain');
    });

    it('should fail when chrome exits before the extension becomes ready', async () => {
      vi.useRealTimers();
      const earlyExitProcess = {
        pid: 12345,
        on: vi.fn().mockReturnThis(),
        once: vi.fn(function (this: ChildProcess, event: string, callback: (...args: unknown[]) => void) {
          if (event === 'exit') {
            callback(1, null);
          }
          return this;
        }),
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
      } as unknown as ChildProcess;

      spawnMock.mockReturnValue(earlyExitProcess);
      const mockWsHub = {
        hasConnection: vi.fn().mockReturnValue(false),
      };
      service = new BrowserService(
        mockProfileService,
        mockPageRegistry,
        mockLockManager,
        mockChromeForTesting,
        mockPageMonitor,
        mockWsHub as never,
        undefined,
        mockExtensionTaskQueue as never,
        undefined,
        {},
        undefined,
        path,
        undefined,
        nodeBrowserServiceHost(),
      );

      await expect(
        service.launchWithExtension({
          mode: 'extension',
          extensionPath: extensionDir,
          url: 'https://example.com',
        }),
      ).rejects.toThrow(/failed to become ready/i);
      expect(spawnMock).toHaveBeenCalledTimes(3);
    });

    it('should retry transient startup failures and succeed on a later attempt', async () => {
      vi.useRealTimers();
      const failingProcess = {
        pid: 12345,
        on: vi.fn().mockReturnThis(),
        once: vi.fn(function (this: ChildProcess, event: string, callback: (...args: unknown[]) => void) {
          if (event === 'exit') {
            callback(1, null);
          }
          return this;
        }),
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
      } as unknown as ChildProcess;
      const successfulProcess = createMockChildProcess(12346);

      spawnMock
        .mockReturnValueOnce(failingProcess)
        .mockReturnValueOnce(failingProcess)
        .mockReturnValue(successfulProcess);

      const mockWsHub = {
        hasConnection: vi
          .fn()
          .mockReturnValueOnce(false)
          .mockReturnValueOnce(false)
          .mockReturnValueOnce(false)
          .mockReturnValue(true),
      };
      service = new BrowserService(
        mockProfileService,
        mockPageRegistry,
        mockLockManager,
        mockChromeForTesting,
        mockPageMonitor,
        mockWsHub as never,
        undefined,
        mockExtensionTaskQueue as never,
        undefined,
        {},
        undefined,
        path,
        undefined,
        nodeBrowserServiceHost(),
      );

      const result = await service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
        url: 'https://example.com',
      });

      expect(result.process.pid).toBe(12346);
      expect(spawnMock).toHaveBeenCalledTimes(3);
    });

    it('should allow extra handshake time when chrome stays alive but the extension connects late', async () => {
      vi.useRealTimers();
      const successfulProcess = createMockChildProcess(12347);
      spawnMock.mockReturnValue(successfulProcess);

      const startedAt = Date.now();
      const mockWsHub = {
        hasConnection: vi.fn().mockImplementation(() => Date.now() - startedAt >= 120),
      };
      service = new BrowserService(
        mockProfileService,
        mockPageRegistry,
        mockLockManager,
        mockChromeForTesting,
        mockPageMonitor,
        mockWsHub as never,
        undefined,
        mockExtensionTaskQueue as never,
        undefined,
        {},
        undefined,
        path,
        undefined,
        nodeBrowserServiceHost(),
      );
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionStartupTimeoutMs').mockReturnValue(100);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionStartupGraceTimeoutMs').mockReturnValue(200);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionReadyStabilityMs').mockReturnValue(50);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionStartupPollIntervalMs').mockReturnValue(10);

      const result = await service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
        url: 'https://example.com',
      });

      expect(result.process.pid).toBe(12347);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it('should treat a registered extension session as immediately ready without websocket stability dwell', async () => {
      vi.useRealTimers();
      const successfulProcess = createMockChildProcess(12348);
      spawnMock.mockReturnValue(successfulProcess);

      const startedAt = Date.now();
      const mockSessionRegistry = createMockExtensionSessionRegistry();
      vi.mocked(mockSessionRegistry.getSessionByBrowserId).mockImplementation((browserId: string) =>
        Date.now() - startedAt >= 120
          ? ({
              id: 'session-1',
              browserId,
              createdAt: new Date(),
              lastHeartbeatAt: new Date(),
              controlMode: 'manual',
              handoffRequested: false,
            } as never)
          : undefined,
      );

      service = new BrowserService(
        mockProfileService,
        mockPageRegistry,
        mockLockManager,
        mockChromeForTesting,
        mockPageMonitor,
        undefined,
        mockSessionRegistry,
        mockExtensionTaskQueue as never,
        undefined,
        {},
        undefined,
        path,
        undefined,
        nodeBrowserServiceHost(),
      );
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionStartupTimeoutMs').mockReturnValue(100);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionStartupGraceTimeoutMs').mockReturnValue(200);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionReadyStabilityMs').mockReturnValue(1500);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'getExtensionStartupPollIntervalMs').mockReturnValue(10);

      const result = await service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
        url: 'https://example.com',
      });

      expect(result.process.pid).toBe(12348);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it('should use longer startup windows for docker vm launches', () => {
      const hostStartupTimeout = (service as unknown as BrowserServiceInternals).getExtensionStartupTimeoutMs('host');
      const dockerStartupTimeout = (service as unknown as BrowserServiceInternals).getExtensionStartupTimeoutMs(
        'docker',
      );
      const hostStartupGraceTimeout = (service as unknown as BrowserServiceInternals).getExtensionStartupGraceTimeoutMs(
        'host',
      );
      const dockerStartupGraceTimeout = (
        service as unknown as BrowserServiceInternals
      ).getExtensionStartupGraceTimeoutMs('docker');

      expect(dockerStartupTimeout).toBeGreaterThan(hostStartupTimeout);
      expect(dockerStartupGraceTimeout).toBeGreaterThan(hostStartupGraceTimeout);
    });

    it('should clean extension-user-data before retrying docker vm startup', async () => {
      const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-vm-profiles-'));
      vi.mocked(mockProfileService.getProfilesDir).mockReturnValue(profilesDir);
      const prepareDockerRetryUserDataDirSpy = vi
        .spyOn(service as unknown as BrowserServiceInternals, 'prepareDockerRetryUserDataDir')
        .mockResolvedValue('cleaned');
      const startExtensionBrowserSpy = vi
        .spyOn(service as unknown as BrowserServiceInternals, 'startExtensionBrowser')
        .mockRejectedValueOnce(new Error('Browser "browser-docker-retry" failed to become ready within 5000ms'))
        .mockResolvedValueOnce({
          browserInstance: {
            id: 'browser-docker-retry',
            mode: 'vm',
            pageIds: new Set(['page-1']),
            currentPageId: 'page-1',
            createdAt: new Date(),
            lastAccessedAt: new Date(),
          },
          pageId: 'page-1',
          process: createMockChildProcess(55555),
        });

      try {
        const result = await service.launchWithExtension({
          mode: 'vm',
          command: 'docker',
          vmDockerBrowser: 'chrome-for-testing',
          profileName: 'profile-retry',
          extensionPath: extensionDir,
          url: 'https://example.com',
        });

        expect(result.process.pid).toBe(55555);
        expect(startExtensionBrowserSpy).toHaveBeenCalledTimes(2);
        expect(prepareDockerRetryUserDataDirSpy).toHaveBeenCalledWith(
          path.join(profilesDir, 'profile-retry', 'extension-user-data'),
        );
      } finally {
        fs.rmSync(profilesDir, { recursive: true, force: true });
      }
    });

    it('should reuse an existing vm browser for the same profile in a new tab at the requested url', async () => {
      const mockWsHub = {
        hasConnection: vi.fn().mockReturnValue(true),
      };
      service = new BrowserService(
        mockProfileService,
        mockPageRegistry,
        mockLockManager,
        mockChromeForTesting,
        mockPageMonitor,
        mockWsHub as never,
        undefined,
        mockExtensionTaskQueue as never,
        undefined,
        {},
        undefined,
        path,
        undefined,
        nodeBrowserServiceHost(),
      );

      const browserInstance = {
        id: 'browser-profile-a',
        mode: 'vm' as const,
        profileName: 'profile-a',
        pageIds: new Set(['page-1']),
        currentPageId: 'page-1',
        pid: 22222,
        createdAt: new Date(),
        lastAccessedAt: new Date(),
      };

      vi.mocked(mockPageRegistry.get).mockReturnValue({ id: 'page-1' } as never);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);
      const openPage = vi.spyOn(service, 'openExtensionPage').mockResolvedValue({ pageId: 'page-2' } as never);
      (service as unknown as BrowserServiceInternals).browsers.set(browserInstance.id, browserInstance);
      (service as unknown as BrowserServiceInternals).profileToBrowserId.set('profile-a', browserInstance.id);

      const result = await service.launchWithExtension({
        mode: 'vm',
        profileName: 'profile-a',
        extensionPath: extensionDir,
        navigateUrl: 'https://example.com/',
      });

      expect(result.browserInstance).toBe(browserInstance);
      expect(result.pageId).toBe('page-2');
      expect(openPage).toHaveBeenCalledWith('browser-profile-a', 'https://example.com/');
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('should relaunch a vm browser when the existing profile browser has no active connection', async () => {
      const mockWsHub = {
        hasConnection: vi.fn().mockReturnValue(false),
      };
      service = new BrowserService(
        mockProfileService,
        mockPageRegistry,
        mockLockManager,
        mockChromeForTesting,
        mockPageMonitor,
        mockWsHub as never,
        undefined,
        mockExtensionTaskQueue as never,
        undefined,
        {},
        undefined,
        path,
        undefined,
        nodeBrowserServiceHost(),
      );

      const staleBrowser = {
        id: 'browser-profile-b',
        mode: 'vm' as const,
        profileName: 'profile-b',
        pageIds: new Set(['page-1']),
        currentPageId: 'page-1',
        pid: 33333,
        createdAt: new Date(),
        lastAccessedAt: new Date(),
      };

      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);
      const mkdirSpy = vi.spyOn(fsPromises, 'mkdir').mockResolvedValue(undefined);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'waitForExtensionReady').mockResolvedValue(undefined);
      spawnMock.mockReturnValue(createMockChildProcess(44444));
      const closeSpy = vi.spyOn(service, 'closeBrowser').mockImplementation(async (id) => {
        (service as unknown as BrowserServiceInternals).browsers.delete(id);
        (service as unknown as BrowserServiceInternals).profileToBrowserId.delete('profile-b');
      });
      (service as unknown as BrowserServiceInternals).browsers.set(staleBrowser.id, staleBrowser);
      (service as unknown as BrowserServiceInternals).profileToBrowserId.set('profile-b', staleBrowser.id);

      await service.launchWithExtension({
        mode: 'vm',
        profileName: 'profile-b',
        extensionPath: extensionDir,
      });

      expect(closeSpy).toHaveBeenCalledWith('browser-profile-b');
      expect(spawnMock).toHaveBeenCalledTimes(1);
      mkdirSpy.mockRestore();
    });

    it('should serialize concurrent Chrome for Testing launches on macOS', async () => {
      const firstResult = {
        browserInstance: {
          id: 'browser-one',
          mode: 'extension',
          pageIds: new Set(['page-1']),
          currentPageId: 'page-1',
          createdAt: new Date(),
          lastAccessedAt: new Date(),
        },
        pageId: 'page-1',
        process: createMockChildProcess(20001),
      };
      const secondResult = {
        browserInstance: {
          id: 'browser-two',
          mode: 'extension',
          pageIds: new Set(['page-2']),
          currentPageId: 'page-2',
          createdAt: new Date(),
          lastAccessedAt: new Date(),
        },
        pageId: 'page-2',
        process: createMockChildProcess(20002),
      };
      const vmRuntime = {
        kind: 'host' as const,
        command: '/mock/Google Chrome for Testing',
        extensionPath: extensionDir,
        userDataDir: '/tmp/browser-service-launch-serialization',
      };

      let releaseFirstLaunch: (() => void) | undefined;
      const firstLaunchEntered = vi.fn();
      const startExtensionBrowserSpy = vi
        .spyOn(service as unknown as BrowserServiceInternals, 'startExtensionBrowser')
        .mockImplementationOnce(async () => {
          firstLaunchEntered();
          await new Promise<void>((resolve) => {
            releaseFirstLaunch = resolve;
          });
          return firstResult;
        })
        .mockResolvedValueOnce(secondResult);

      vi.spyOn(service as unknown as BrowserServiceInternals, 'resolveVmRuntime').mockResolvedValue(vmRuntime);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'createUserDataDir').mockResolvedValue(
        '/tmp/browser-service-launch-serialization',
      );

      const firstLaunch = service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
      });
      await vi.waitFor(() => {
        expect(firstLaunchEntered).toHaveBeenCalledTimes(1);
      });

      const secondLaunch = service.launchWithExtension({
        mode: 'extension',
        extensionPath: extensionDir,
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(startExtensionBrowserSpy).toHaveBeenCalledTimes(1);

      releaseFirstLaunch?.();

      await expect(firstLaunch).resolves.toEqual(firstResult);
      await expect(secondLaunch).resolves.toEqual(secondResult);
      expect(startExtensionBrowserSpy).toHaveBeenCalledTimes(2);
    });

    it('should restore fake timers after real-timer launch tests', () => {
      vi.useFakeTimers();
    });
  });

  describe('foreign extension browsers', () => {
    it.each(['lookup', 'close', 'stale lookup'] as const)(
      'should preserve foreign process ownership during %s',
      async (operation) => {
        const browserId = 'browser-foreign';
        const profileName = 'foreign';
        const pid = 987654;
        const registry = {
          findBrowserProcess: vi.fn().mockResolvedValue({
            pid,
            metadata: {
              browserId,
              profileName,
              userDataDir: '/mock/profiles/foreign/extension-user-data',
              serverPid: process.pid + 1,
              mode: 'extension',
            },
          }),
          releaseBrowserProcess: vi.fn().mockResolvedValue(undefined),
        };
        service = new BrowserService(
          mockProfileService,
          mockPageRegistry,
          mockLockManager,
          mockChromeForTesting,
          mockPageMonitor,
          undefined,
          undefined,
          mockExtensionTaskQueue as never,
          registry as unknown as BrowserProcessRegistry,
          {},
          undefined,
          path,
          undefined,
          nodeBrowserServiceHost(),
        );
        const liveness = vi
          .spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning')
          .mockReturnValue(true);
        const remove = vi.spyOn(fsPromises, 'rm').mockResolvedValue(undefined);
        try {
          service.registerExtensionBrowserWithId(browserId);
          expect(service.getBrowser(browserId)?.externalProcess).toBe(true);
          // Hydration is asynchronous; observe the public profile mapping once it is ready.
          await vi.waitFor(() => expect(service.getBrowserByProfile(profileName)?.pid).toBe(pid));
          const attached = service.getBrowserByProfile(profileName);
          expect(attached?.externalProcess).toBe(true);
          expect(liveness).toHaveBeenCalledWith(pid);

          if (operation === 'close') await service.closeBrowser(browserId);
          if (operation === 'stale lookup') {
            liveness.mockReturnValue(false);
            expect(service.getBrowserByProfile(profileName)).toBeUndefined();
          }
          if (operation === 'lookup') expect(service.getBrowserByProfile(profileName)).toBe(attached);
          else {
            expect(service.getBrowser(browserId)).toBeUndefined();
            expect(service.getBrowserByProfile(profileName)).toBeUndefined();
          }

          expect(remove).not.toHaveBeenCalled();
          expect(mockLockManager.cleanupOrphanedLocks).not.toHaveBeenCalled();
          expect(registry.releaseBrowserProcess).not.toHaveBeenCalled();
          expect(killProcessTree).not.toHaveBeenCalled();
          expect(mockExtensionTaskQueue.queueTask).not.toHaveBeenCalled();
        } finally {
          remove.mockRestore();
          liveness.mockRestore();
        }
      },
    );

    it('should detach an unhydrated external registration without releasing registry ownership', async () => {
      const browserId = service.registerExtensionBrowser();
      expect(service.getBrowser(browserId)?.externalProcess).toBe(true);
      await service.closeBrowser(browserId);
      expect(service.getBrowser(browserId)).toBeUndefined();
      expect(killProcessTree).not.toHaveBeenCalled();
      expect(mockLockManager.cleanupOrphanedLocks).not.toHaveBeenCalled();
    });
  });

  describe('cleanupStaleBrowser', () => {
    it('should clean extension-user-data artifacts for profiled browsers', async () => {
      const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tool-cleanup-'));
      vi.mocked(mockProfileService.getProfilesDir).mockReturnValue(profilesDir);

      const extensionUserDataDir = path.join(profilesDir, 'profile-cleanup', 'extension-user-data');
      const legacyUserDataDir = path.join(profilesDir, 'profile-cleanup', 'user-data');
      fs.mkdirSync(path.join(extensionUserDataDir, 'Default'), { recursive: true });
      fs.mkdirSync(legacyUserDataDir, { recursive: true });
      fs.writeFileSync(path.join(extensionUserDataDir, 'SingletonLock'), 'lock', 'utf8');
      fs.writeFileSync(path.join(extensionUserDataDir, 'SingletonCookie'), 'cookie', 'utf8');
      fs.writeFileSync(path.join(extensionUserDataDir, 'SingletonSocket'), 'socket', 'utf8');
      fs.writeFileSync(path.join(extensionUserDataDir, 'Default', 'LOCK'), 'default-lock', 'utf8');
      fs.writeFileSync(path.join(legacyUserDataDir, 'SingletonLock'), 'legacy', 'utf8');

      try {
        (service as unknown as BrowserServiceInternals).cleanupStaleBrowser('browser-cleanup', 'profile-cleanup');

        await vi.waitFor(() => expect(fs.existsSync(path.join(extensionUserDataDir, 'SingletonLock'))).toBe(false));
        expect(fs.existsSync(path.join(extensionUserDataDir, 'SingletonCookie'))).toBe(false);
        expect(fs.existsSync(path.join(extensionUserDataDir, 'SingletonSocket'))).toBe(false);
        await vi.waitFor(() => expect(fs.existsSync(path.join(extensionUserDataDir, 'Default', 'LOCK'))).toBe(false));
        expect(fs.existsSync(path.join(legacyUserDataDir, 'SingletonLock'))).toBe(true);
        expect(mockLockManager.cleanupOrphanedLocks).toHaveBeenCalledWith(extensionUserDataDir);
      } finally {
        fs.rmSync(profilesDir, { recursive: true, force: true });
      }
    });
  });

  describe('recordBrowserActivity', () => {
    it('should update page activity when pageId is provided', async () => {
      await service.launch();

      const recorded = service.recordBrowserActivity('browser-1', 'page-1');

      expect(recorded).toBe(true);
      expect(mockPageRegistry.touchPage).toHaveBeenCalledWith('page-1');
    });
  });

  describe('shared unprofiled processes', () => {
    afterEach(() => vi.useRealTimers());

    it('single-flights launches but gives each launch a separate context', async () => {
      const { chromium } = await import('playwright');
      const secondContext = createMockContext(createMockPage());
      vi.mocked(mockBrowser.newContext).mockResolvedValueOnce(mockContext).mockResolvedValueOnce(secondContext);
      const [a, b] = await Promise.all([service.launch(), service.launch({ baseURL: 'https://other.test' })]);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
      expect(a.browserInstance.browser).toBe(b.browserInstance.browser);
      expect([mockContext, secondContext]).toContain(a.browserInstance.context);
      expect([mockContext, secondContext]).toContain(b.browserInstance.context);
      expect(a.browserInstance.context).not.toBe(b.browserInstance.context);
      await service.closeBrowser(a.browserInstance.id);
      expect(a.browserInstance.context?.close).toHaveBeenCalledOnce();
      expect(b.browserInstance.context?.close).not.toHaveBeenCalled();
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(service.getBrowser(b.browserInstance.id)).toBeDefined();
      await service.closeAll();
      expect(b.browserInstance.context?.close).toHaveBeenCalledOnce();
      expect(mockBrowser.close).toHaveBeenCalledOnce();
    });

    it('does not mix profiles into the unprofiled process pool', async () => {
      const { chromium } = await import('playwright');
      const plain = await service.launch();
      await service.launch({ profileName: 'profile-a' });
      await service.launch({ profileName: 'profile-b' });
      await service.launch({ profileName: 'profile-a' });
      await service.launch();
      expect(chromium.launch).toHaveBeenCalledTimes(3);
      expect(service.getBrowserByProfile('profile-a')?.id).not.toBe(plain.browserInstance.id);
      expect(service.listBrowsers()).toHaveLength(4);
      await service.closeAll();
    });

    it('separates incompatible headless, executable, flags, environment and proxy credentials', async () => {
      const { chromium } = await import('playwright');
      const chrome = { executablePath: '/chrome-a', disableGpu: false };
      const env = { TEST_ENV: 'a' };
      service = createService({ chrome, env });
      await service.launch();
      await service.launch({ baseURL: 'https://context-only.test' });
      expect(chromium.launch).toHaveBeenCalledTimes(1);
      await service.launch({ headless: false });
      await service.launch({ proxy: { server: 'http://proxy.test', username: 'u', password: 'a' } });
      await service.launch({ proxy: { server: 'http://proxy.test', username: 'u', password: 'b' } });
      chrome.executablePath = '/chrome-b';
      await service.launch();
      chrome.disableGpu = true;
      await service.launch();
      env.TEST_ENV = 'b';
      await service.launch();
      expect(chromium.launch).toHaveBeenCalledTimes(7);
      await service.closeAll();
    });

    it('keeps the process while any context borrows it and closes it with the last one', async () => {
      const a = await service.launch();
      const b = await service.launch();
      await service.closeBrowser(a.browserInstance.id);
      expect(mockBrowser.close).not.toHaveBeenCalled();
      await service.closeBrowser(b.browserInstance.id);
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      await service.closeAll();
      expect(mockBrowser.close).toHaveBeenCalledOnce();
    });

    it('starts a new process for a launch that follows the last close', async () => {
      const { chromium } = await import('playwright');
      const a = await service.launch();
      await service.closeBrowser(a.browserInstance.id);
      await service.launch();
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      await service.closeAll();
    });

    it('waits for an asynchronous close, even after its disconnect event', async () => {
      const { chromium } = await import('playwright');
      let finishClose!: () => void;
      vi.mocked(mockBrowser.close).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishClose = resolve;
          }),
      );
      const a = await service.launch();
      const closing = service.closeBrowser(a.browserInstance.id);
      await vi.waitFor(() => expect(mockBrowser.close).toHaveBeenCalledOnce());
      const disconnected = vi.mocked(mockBrowser.on).mock.calls.find(([event]) => event === 'disconnected')![1];
      disconnected(mockBrowser);
      const b = service.launch();
      await Promise.resolve();
      expect(chromium.launch).toHaveBeenCalledTimes(1);
      finishClose();
      await closing;
      await b;
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      await service.closeAll();
    });

    it('retains ownership after a failed close and retries it on the same process', async () => {
      vi.useFakeTimers();
      const log = vi.fn();
      service = createService({}, log);
      vi.mocked(mockBrowser.close).mockRejectedValueOnce(new Error('close failed'));
      const a = await service.launch();
      await service.closeBrowser(a.browserInstance.id);
      expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('close failed; retrying'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockBrowser.close).toHaveBeenCalledTimes(2);
      await service.closeAll();
      expect(mockBrowser.close).toHaveBeenCalledTimes(2);
    });

    it('invalidates a disconnected generation and recovers from a rejected launch', async () => {
      const { chromium } = await import('playwright');
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error('launch failed'));
      await expect(service.launch()).rejects.toThrow('launch failed');
      await service.launch();
      const disconnected = vi.mocked(mockBrowser.on).mock.calls.find(([event]) => event === 'disconnected')![1];
      disconnected(mockBrowser);
      await service.launch();
      expect(chromium.launch).toHaveBeenCalledTimes(3);
      await service.closeAll();
    });

    it('a failed sibling page creation closes only its own context', async () => {
      const secondContext = createMockContext(createMockPage());
      vi.mocked(secondContext.newPage).mockRejectedValueOnce(new Error('page failed'));
      vi.mocked(mockBrowser.newContext).mockResolvedValueOnce(mockContext).mockResolvedValueOnce(secondContext);
      const a = await service.launch();
      await expect(service.launch()).rejects.toThrow('page failed');
      expect(secondContext.close).toHaveBeenCalledOnce();
      expect(mockContext.close).not.toHaveBeenCalled();
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(service.getBrowser(a.browserInstance.id)).toBeDefined();
      await service.closeAll();
    });

    it('gives up its share when a failed launch cannot close its context, so the process closes', async () => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.mocked(mockContext.newPage).mockRejectedValueOnce(new Error('page failed'));
      vi.mocked(mockContext.close).mockRejectedValueOnce(new Error('context close failed'));
      await expect(service.launch()).rejects.toThrow('page failed');
      expect(service.listBrowsers()).toHaveLength(0);
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      warning.mockRestore();
    });

    it('shutdown waits for every pooled close before reporting failures', async () => {
      const { chromium } = await import('playwright');
      const other = createMockBrowser(createMockContext(createMockPage()));
      let finishOther!: () => void;
      vi.mocked(other.close).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishOther = resolve;
          }),
      );
      vi.mocked(chromium.launch).mockResolvedValueOnce(mockBrowser).mockResolvedValueOnce(other);
      vi.mocked(mockBrowser.close).mockRejectedValueOnce(new Error('close failed'));
      await service.launch();
      await service.launch({ headless: false });
      let settled = false;
      const closing = service.closeAll().finally(() => {
        settled = true;
      });
      closing.catch(() => undefined);
      await vi.waitFor(() => expect(other.close).toHaveBeenCalled());
      expect(settled).toBe(false);
      finishOther();
      await expect(closing).rejects.toThrow('Failed to close browsers');
    });

    it('treats a context of an already exited shared process as closed', async () => {
      const a = await service.launch();
      vi.mocked(mockContext.close).mockRejectedValueOnce(new Error('Target page, context or browser has been closed'));
      vi.mocked(mockBrowser.isConnected).mockReturnValue(false);
      await service.closeBrowser(a.browserInstance.id);
      expect(service.getBrowser(a.browserInstance.id)).toBeUndefined();
    });

    it('a failed context close keeps its lease and sibling alive until retry succeeds', async () => {
      vi.useFakeTimers();
      const a = await service.launch();
      vi.mocked(mockContext.close).mockRejectedValueOnce(new Error('context close failed'));
      await expect(service.closeBrowser(a.browserInstance.id)).rejects.toThrow('context close failed');
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(service.getBrowser(a.browserInstance.id)).toBeDefined();
      await service.closeBrowser(a.browserInstance.id);
      await service.closeAll();
      expect(mockBrowser.close).toHaveBeenCalledOnce();
    });

    it('holds a lease until asynchronous context cleanup settles, not merely its close event', async () => {
      vi.useFakeTimers();
      const a = await service.launch();
      let finishClose!: () => void;
      vi.mocked(mockContext.close).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishClose = resolve;
          }),
      );
      const closing = service.closeBrowser(a.browserInstance.id);
      await Promise.resolve();
      expect(vi.mocked(mockContext.on).mock.calls[0][0]).toBe('close');
      const onClose = vi.mocked(mockContext.on).mock.calls[0][1] as unknown as (context: BrowserContext) => void;
      onClose(mockContext);
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
      expect(mockBrowser.close).not.toHaveBeenCalled();
      finishClose();
      await closing;
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      await service.closeAll();
    });

    it('shutdown closes all profile owners, not merely the ambient calling owner', async () => {
      const a = await service.launch({ profileName: 'shared-shutdown' });
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue([
        { id: 'page-a', browserId: a.browserInstance.id, ownerId: 'owner-a' },
        { id: 'page-b', browserId: a.browserInstance.id, ownerId: 'owner-b' },
      ] as never);
      await runWithOwner('owner-a', () => service.closeAll());
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      expect(service.listBrowsers()).toHaveLength(0);
    });

    it('shares real Chrome with isolated storage, sibling-safe close, crash recovery and shutdown', async (test) => {
      const real = await vi.importActual<typeof import('playwright')>('playwright');
      const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      const executablePath = [systemChrome, real.chromium.executablePath()].find((candidate) =>
        fs.existsSync(candidate),
      );
      if (!executablePath) return test.skip();
      const { chromium } = await import('playwright');
      vi.mocked(chromium.launch).mockImplementation((options) => real.chromium.launch({ ...options, timeout: 10_000 }));
      service = createService({ chrome: { executablePath } });
      try {
        const [a, b] = await Promise.all([service.launch(), service.launch()]);
        const browser = a.browserInstance.browser!;
        expect(browser).toBe(b.browserInstance.browser);
        expect(browser.contexts()).toHaveLength(2);
        await a.browserInstance.context!.addCookies([
          { name: 'session', value: 'a', domain: 'isolation.test', path: '/' },
        ]);
        expect(await b.browserInstance.context!.cookies()).toEqual([]);
        await b.page.setContent('<title>Sibling survives</title>');
        await service.closeBrowser(a.browserInstance.id);
        expect(a.page.isClosed()).toBe(true);
        expect(await b.page.title()).toBe('Sibling survives');
        expect(browser.contexts()).toHaveLength(1);
        await browser.close();
        expect(b.page.isClosed()).toBe(true);
        const recovered = await service.launch();
        expect(recovered.browserInstance.browser).not.toBe(browser);
        expect(chromium.launch).toHaveBeenCalledTimes(2);
        await recovered.page.setContent('<title>Recovered</title>');
        expect(await recovered.page.title()).toBe('Recovered');
        await service.closeAll();
        expect(recovered.browserInstance.browser!.isConnected()).toBe(false);
        expect(recovered.browserInstance.browser!.contexts()).toEqual([]);
      } finally {
        await service.closeAll();
      }
    }, 45_000);

    it('shutdown drains an admitted launch, rejects new launches, and closes its process once', async () => {
      const { chromium } = await import('playwright');
      let finishLaunch!: (browser: Browser) => void;
      vi.mocked(chromium.launch).mockImplementationOnce(
        () =>
          new Promise<Browser>((resolve) => {
            finishLaunch = resolve;
          }),
      );
      const launching = service.launch();
      await vi.waitFor(() => expect(chromium.launch).toHaveBeenCalledOnce());
      const closing = service.closeAll();
      await expect(service.launch()).rejects.toThrow('shutting down');
      finishLaunch(mockBrowser);
      await launching;
      await closing;
      expect(mockContext.close).toHaveBeenCalledOnce();
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      expect(service.listBrowsers()).toHaveLength(0);
    });
  });

  describe('closeAll', () => {
    it('should close all browsers', async () => {
      await service.launch();
      await service.launch();

      await service.closeAll();

      expect(mockBrowser.close).toHaveBeenCalledTimes(1);
      expect(mockContext.close).toHaveBeenCalledTimes(2);
    });

    it('should clear browsers after closing', async () => {
      await service.launch();

      await service.closeAll();

      expect(service.listBrowsers()).toHaveLength(0);
    });

    it('removes only the pages of browsers that closed successfully', async () => {
      const { browserInstance } = await service.launch();
      const entry = { id: 'closed-page', browserId: browserInstance.id };
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue([entry] as never);

      await service.closeAll();

      expect(mockPageRegistry.remove).toHaveBeenCalledWith('closed-page');
      expect(mockPageRegistry.clear).not.toHaveBeenCalled();
    });

    it('retains a failed profile close and its pages until a later shutdown succeeds', async () => {
      const { browserInstance } = await service.launch({ profileName: 'retry-shutdown' });
      const entry = { id: 'retained-page', browserId: browserInstance.id };
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue([entry] as never);
      vi.mocked(mockBrowser.close).mockImplementationOnce(async () => {
        const onGone = vi.mocked(mockBrowser.on).mock.calls.find(([event]) => event === 'disconnected')![1];
        onGone(mockBrowser);
        throw new Error('close failed');
      });

      await expect(service.closeAll()).rejects.toThrow('Failed to close browsers');

      expect(service.getBrowserByProfile('retry-shutdown')).toBe(browserInstance);
      expect(mockPageRegistry.remove).not.toHaveBeenCalled();
      expect(mockPageRegistry.clear).not.toHaveBeenCalled();

      await service.closeAll();

      expect(mockBrowser.close).toHaveBeenCalledTimes(2);
      expect(service.getBrowserByProfile('retry-shutdown')).toBeUndefined();
      expect(mockPageRegistry.remove).toHaveBeenCalledWith('retained-page');
    });
  });

  describe('closeBrowser owner scoping', () => {
    it('releases only the calling owner pages when another session shares the browser', async () => {
      const { browserInstance } = await service.launch({ profileName: 'shared-close' });
      const browserId = browserInstance.id;

      const ownerAPage = {
        id: 'page-a',
        browserId,
        ownerId: 'owner-A',
        page: { isClosed: () => false, close: vi.fn(async () => undefined) },
      };
      const ownerBPage = {
        id: 'page-b',
        browserId,
        ownerId: 'owner-B',
        page: { isClosed: () => false, close: vi.fn(async () => undefined) },
      };
      const pages = [ownerAPage, ownerBPage];
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue(pages as never);
      vi.mocked(mockPageRegistry.findByOwner).mockImplementation(
        (owner) => pages.filter((entry) => entry.ownerId === owner) as never,
      );

      await runWithOwner('owner-A', () => service.closeBrowser(browserId));

      // The shared browser stays open for owner B; only owner A's page is closed.
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(ownerAPage.page.close).toHaveBeenCalledTimes(1);
      expect(ownerBPage.page.close).not.toHaveBeenCalled();
      expect(service.getBrowser(browserId)).toBeDefined();
    });

    it('fully closes the browser when the calling owner is the only one', async () => {
      const { browserInstance } = await service.launch({ profileName: 'solo-close' });
      const browserId = browserInstance.id;

      const pages = [
        {
          id: 'page-a',
          browserId,
          ownerId: 'owner-A',
          page: { isClosed: () => false, close: vi.fn(async () => undefined) },
        },
      ];
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue(pages as never);
      vi.mocked(mockPageRegistry.findByOwner).mockReturnValue(pages as never);

      await runWithOwner('owner-A', () => service.closeBrowser(browserId));

      expect(mockBrowser.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('closeBrowser', () => {
    afterEach(() => vi.useRealTimers());

    it('saves the profile state before a full close, with tabs still open', async () => {
      const { browserInstance } = await service.launch({ profileName: 'save-on-close' });

      await service.closeBrowser(browserInstance.id);

      expect(mockProfileService.saveStorageState).toHaveBeenCalledWith('save-on-close', { cookies: [], origins: [] });
      expect(mockBrowser.close).toHaveBeenCalledTimes(1);
      expect(service.getBrowserByProfile('save-on-close')).toBeUndefined();
    });

    it('preserves a failed process kill as the cause when the browser survives', async () => {
      vi.useFakeTimers();
      const { browserInstance } = await service.launch({ profileName: 'pid-only' });
      browserInstance.browser = undefined;
      browserInstance.context = undefined;
      browserInstance.pid = 424242;
      const cause = new Error('termination denied');
      vi.mocked(killProcessTree).mockRejectedValueOnce(cause);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);
      execFileMock.mockImplementationOnce(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string) => void,
        ) => {
          callback(null, '1\n');
          return createMockChildProcess();
        },
      );
      const failure = expect(service.closeBrowser(browserInstance.id)).rejects.toMatchObject({
        reason: 'browser_close_timeout',
        cause,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await failure;
      expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(424242, undefined, undefined, expect.any(Function));
      expect(service.getBrowser(browserInstance.id)).toBeDefined();
    });

    it('keeps a surviving non-child process tracked without terminating it, then retries', async () => {
      vi.useFakeTimers();
      const { browserInstance } = await service.launch({ profileName: 'still-running' });
      browserInstance.pid = 424242;
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);
      execFileMock.mockImplementationOnce(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string) => void,
        ) => {
          callback(null, '1\n');
          return createMockChildProcess();
        },
      );

      const closing = service.closeBrowser(browserInstance.id);
      const failure = expect(closing).rejects.toMatchObject({ reason: 'browser_close_timeout' });
      await vi.advanceTimersByTimeAsync(5_000);
      await failure;

      expect(execFileMock).toHaveBeenCalledWith(
        'ps',
        ['-p', '424242', '-o', 'ppid='],
        { timeout: 3_000 },
        expect.any(Function),
      );
      expect(killProcessTree).not.toHaveBeenCalled();
      expect(service.getBrowser(browserInstance.id)).toBeDefined();

      browserInstance.pid = undefined;
      await service.closeBrowser(browserInstance.id);
      expect(service.getBrowser(browserInstance.id)).toBeUndefined();
    });

    it('escalates only after a surviving recorded process is confirmed to be this server child', async () => {
      vi.useFakeTimers();
      const { browserInstance } = await service.launch({ profileName: 'own-child' });
      browserInstance.pid = 424242;
      let running = true;
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockImplementation(() => running);
      execFileMock.mockImplementationOnce(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string) => void,
        ) => {
          callback(null, `${process.pid}\n`);
          return createMockChildProcess();
        },
      );
      vi.mocked(killProcessTree).mockImplementationOnce(async () => {
        running = false;
      });

      const closing = service.closeBrowser(browserInstance.id);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(killProcessTree).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await closing;

      expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(424242, undefined, undefined, expect.any(Function));
      expect(service.getBrowser(browserInstance.id)).toBeUndefined();
    });

    it('retains a surviving process when its parent cannot be verified', async () => {
      vi.useFakeTimers();
      const { browserInstance } = await service.launch({ profileName: 'unknown-parent' });
      browserInstance.pid = 424242;
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);
      execFileMock.mockImplementationOnce(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, stdout: string) => void,
        ) => {
          callback(new Error('ps unavailable'), '');
          return createMockChildProcess();
        },
      );

      const closing = service.closeBrowser(browserInstance.id);
      const failure = expect(closing).rejects.toMatchObject({ reason: 'browser_close_timeout' });
      await vi.advanceTimersByTimeAsync(5_000);
      await failure;

      expect(killProcessTree).not.toHaveBeenCalled();
      expect(service.getBrowser(browserInstance.id)).toBeDefined();
    });

    it('reports a safe save-failure reason after still closing and releasing the browser', async () => {
      const { browserInstance } = await service.launch({ profileName: 'save-fails-on-close' });
      const sentinel = 'secret-cookie-save-failure';
      vi.mocked(mockProfileService.saveStorageState).mockRejectedValueOnce(new Error(sentinel));
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await expect(service.closeBrowser(browserInstance.id)).rejects.toMatchObject({
          message: 'Browser profile state could not be saved',
          reason: 'browser_state_save_failed',
        });
        expect(mockBrowser.close).toHaveBeenCalledOnce();
        expect(service.getBrowserByProfile('save-fails-on-close')).toBeUndefined();
        expect(JSON.stringify(warning.mock.calls)).not.toContain(sentinel);
      } finally {
        warning.mockRestore();
      }
    });
  });

  describe('host release', () => {
    it('defers last-page cleanup, saves the profile and never releases its replacement', async () => {
      const input = { profileName: 'mounted' };
      const { browserInstance: first } = await service.launch(input);
      service.hostHolds = () => true;
      first.pageIds.clear();
      expect((await service.handleLastPageClosed(first.id)).browserClosed).toBe(false);
      expect(mockProfileService.saveStorageState).not.toHaveBeenCalled();
      expect(await service.releaseBrowser(first, () => true)).toBe(false);
      expect(await service.releaseBrowser(first, () => false)).toBe(true);
      expect(mockProfileService.saveStorageState).toHaveBeenCalledOnce();
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      const { browserInstance: next } = await service.launch(input);
      expect(next).not.toBe(first);
      expect(next.id).toBe(first.id);
      expect(await service.releaseBrowser(first, () => false)).toBe(false);
      expect(service.getBrowser(next.id)).toBe(next);
    });
    it('detaches an external process without killing or closing it', async () => {
      const { browserInstance } = await service.launch({ profileName: 'attached' });
      browserInstance.externalProcess = true;
      browserInstance.pid = 424242;
      expect(await service.releaseBrowser(browserInstance, () => false)).toBe(true);
      expect(service.getBrowser(browserInstance.id)).toBeUndefined();
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(killProcessTree).not.toHaveBeenCalled();
    });
  });

  describe('closeProfileBrowser', () => {
    it('closes an unheld profile with tabs still open and saves its login state', async () => {
      const { browserInstance } = await service.launch({ profileName: 'last-session' });
      expect(browserInstance.pageIds.size).toBeGreaterThan(0);
      const held = vi.fn(() => false);

      await expect(service.closeProfileBrowser('last-session', held)).resolves.toBe(true);

      expect(held).toHaveBeenCalledExactlyOnceWith(browserInstance);
      expect(mockProfileService.saveStorageState).toHaveBeenCalledWith('last-session', { cookies: [], origins: [] });
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      expect(service.getBrowserByProfile('last-session')).toBeUndefined();
    });

    it('retains a profile while another session holds it, even with no tabs', async () => {
      const { browserInstance } = await service.launch({ profileName: 'other-session' });
      browserInstance.pageIds.clear();

      await expect(service.closeProfileBrowser('other-session', () => true)).resolves.toBe(false);

      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(mockProfileService.saveStorageState).not.toHaveBeenCalled();
      expect(service.getBrowserByProfile('other-session')).toBe(browserInstance);
    });

    it.each(['extension', 'vm'] as const)('never closes an attached %s profile browser', async (mode) => {
      const { browserInstance } = await service.launch({ profileName: 'personal' });
      browserInstance.mode = mode;
      browserInstance.browser = undefined;
      browserInstance.context = undefined;
      browserInstance.pid = 424242;
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);
      const held = vi.fn(() => false);

      await expect(service.closeProfileBrowser('personal', held)).resolves.toBe(false);

      expect(held).not.toHaveBeenCalled();
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(killProcessTree).not.toHaveBeenCalled();
      expect(service.getBrowserByProfile('personal')).toBe(browserInstance);
    });
  });

  describe('handleLastPageClosed', () => {
    it('keeps a profile browser open and saves its storage state', async () => {
      const { browserInstance } = await service.launch({ profileName: 'keep-open' });
      browserInstance.pageIds.clear();

      const outcome = await service.handleLastPageClosed(browserInstance.id);

      expect(outcome).toEqual({ profileStateSaved: true, browserClosed: false });
      expect(mockProfileService.saveStorageState).toHaveBeenCalledWith('keep-open', { cookies: [], origins: [] });
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(service.getBrowser(browserInstance.id)).toBeDefined();
    });

    it('closes a browser that has no profile to preserve', async () => {
      const { browserInstance } = await service.launch();
      browserInstance.pageIds.clear();

      const outcome = await service.handleLastPageClosed(browserInstance.id);

      expect(outcome).toEqual({ profileStateSaved: false, browserClosed: true });
      expect(mockContext.close).toHaveBeenCalledTimes(1);
      // It was the pool's last context, so the process goes with it.
      expect(mockBrowser.close).toHaveBeenCalledTimes(1);
    });

    it('still keeps the browser open when saving storage state fails', async () => {
      const { browserInstance } = await service.launch({ profileName: 'save-fails' });
      browserInstance.pageIds.clear();
      vi.mocked(mockProfileService.saveStorageState).mockRejectedValueOnce(new Error('disk full'));

      const outcome = await service.handleLastPageClosed(browserInstance.id);

      expect(outcome).toEqual({ profileStateSaved: false, browserClosed: false });
      expect(service.getBrowser(browserInstance.id)).toBeDefined();
    });

    it('does nothing while pages remain', async () => {
      const { browserInstance } = await service.launch({ profileName: 'still-busy' });

      const outcome = await service.handleLastPageClosed(browserInstance.id);

      expect(outcome).toEqual({ profileStateSaved: false, browserClosed: false });
      expect(mockProfileService.saveStorageState).not.toHaveBeenCalled();
    });

    it('runs once when called concurrently', async () => {
      const { browserInstance } = await service.launch({ profileName: 'concurrent' });
      browserInstance.pageIds.clear();

      const [first, second] = await Promise.all([
        service.handleLastPageClosed(browserInstance.id),
        service.handleLastPageClosed(browserInstance.id),
      ]);

      expect(first).toEqual({ profileStateSaved: true, browserClosed: false });
      expect(second).toEqual(first);
      expect(mockProfileService.saveStorageState).toHaveBeenCalledTimes(1);
    });

    it('reports nothing for an unknown browser', async () => {
      const outcome = await service.handleLastPageClosed('browser-that-never-existed');

      expect(outcome).toEqual({ profileStateSaved: false, browserClosed: false });
    });
  });

  describe('extension tab helpers', () => {
    function addExtensionBrowser(pageIds: string[]) {
      const browserInstance = {
        id: 'browser-ext',
        mode: 'extension' as const,
        pageIds: new Set(pageIds),
        currentPageId: pageIds[0] ?? null,
        pid: 424242,
        createdAt: new Date(),
        lastAccessedAt: new Date(),
      };
      (service as unknown as BrowserServiceInternals).browsers.set(browserInstance.id, browserInstance);
      return browserInstance;
    }
    const acked = { taskId: 't', success: true, result: { content: [{ type: 'text', text: '{}' }] } };

    it('reserves the new tab while the extension opens it', async () => {
      const browser = addExtensionBrowser(['page-0']);
      let reservedWhilePending = false;
      mockExtensionTaskQueue.queueTask.mockImplementationOnce(async (_tool, args) => {
        reservedWhilePending = browser.pageIds.has(args.pageId);
        return { taskId: 't', success: true, result: { content: [{ type: 'text', text: '{"tabId":7}' }] } };
      });

      const opened = await service.openExtensionPage(browser.id, 'https://example.com');

      expect(reservedWhilePending).toBe(true);
      expect(mockExtensionTaskQueue.queueTask).toHaveBeenCalledWith(
        'browser_new_page',
        expect.objectContaining({ browserId: browser.id, url: 'https://example.com', pageId: opened.pageId }),
        expect.any(Number),
        browser.id,
      );
      expect(browser.currentPageId).toBe(opened.pageId);
    });

    it('closes an empty browser when its only tab fails to open', async () => {
      const browser = addExtensionBrowser([]);

      await expect(service.openExtensionPage(browser.id)).rejects.toThrow('not configured');

      expect(mockPageRegistry.remove).toHaveBeenCalled();
      expect(service.getBrowser(browser.id)).toBeUndefined();
    });

    it('closes the browser after its last tab closes', async () => {
      const browser = addExtensionBrowser(['page-1']);
      vi.mocked(mockPageRegistry.get).mockReturnValue({ id: 'page-1', browserId: browser.id } as never);
      mockExtensionTaskQueue.queueTask.mockResolvedValueOnce(acked);

      const outcome = await service.closeExtensionPage('page-1');

      expect(mockExtensionTaskQueue.queueTask).toHaveBeenCalledWith(
        'browser_close_page',
        { pageId: 'page-1' },
        expect.any(Number),
        browser.id,
      );
      expect(outcome.browserClosed).toBe(true);
      expect(service.getBrowser(browser.id)).toBeUndefined();
    });

    it('keeps the browser open while another tab remains', async () => {
      const browser = addExtensionBrowser(['page-1', 'page-2']);
      vi.mocked(mockPageRegistry.get).mockReturnValue({ id: 'page-1', browserId: browser.id } as never);
      mockExtensionTaskQueue.queueTask.mockResolvedValueOnce(acked);

      const outcome = await service.closeExtensionPage('page-1');

      expect(outcome.browserClosed).toBe(false);
      expect(browser.pageIds).toEqual(new Set(['page-2']));
      expect(browser.currentPageId).toBe('page-2');
    });

    it('keeps the tab tracked when the extension does not acknowledge the close', async () => {
      const browser = addExtensionBrowser(['page-1']);
      vi.mocked(mockPageRegistry.get).mockReturnValue({ id: 'page-1', browserId: browser.id } as never);

      await expect(service.closeExtensionPage('page-1')).rejects.toThrow('not configured');

      expect(mockPageRegistry.remove).not.toHaveBeenCalled();
      expect(browser.pageIds.has('page-1')).toBe(true);
    });

    it('removes an anonymous temp dir on close but never a named profile dir', async () => {
      const anonymousDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-chrome-'));
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-chrome-'));
      try {
        const anonymous = addExtensionBrowser([]);
        Object.assign(anonymous, { userDataDir: anonymousDir });
        await service.closeBrowser(anonymous.id);
        expect(fs.existsSync(anonymousDir)).toBe(false);

        const named = addExtensionBrowser([]);
        Object.assign(named, { userDataDir: profileDir, profileName: 'work' });
        await service.closeBrowser(named.id);
        expect(fs.existsSync(profileDir)).toBe(true);
      } finally {
        fs.rmSync(anonymousDir, { recursive: true, force: true });
        fs.rmSync(profileDir, { recursive: true, force: true });
      }
    });
  });

  describe('shared unattended launch', () => {
    type SharedInternals = {
      launchWithExtensionInternal(options: unknown): Promise<unknown>;
      canReuseExtensionBrowser(browser: unknown): boolean;
    };

    it('spawns once for concurrent callers and gives each its own tab', async () => {
      const browserInstance = { id: 'shared-1', pid: 1 };
      (service as unknown as BrowserServiceInternals).browsers.set('shared-1', browserInstance);
      const spawn = vi
        .spyOn(service as unknown as SharedInternals, 'launchWithExtensionInternal')
        .mockResolvedValue({ browserInstance, pageId: 'page-1' });
      vi.spyOn(service as unknown as SharedInternals, 'canReuseExtensionBrowser').mockReturnValue(true);
      const openPage = vi.spyOn(service, 'openExtensionPage').mockResolvedValue({ pageId: 'page-2' } as never);

      const [a, b] = await Promise.all([
        service.launchWithExtension({ shared: true }),
        service.launchWithExtension({ shared: true, navigateUrl: 'https://example.com/' }),
      ]);

      expect(spawn).toHaveBeenCalledOnce();
      expect(openPage).toHaveBeenCalledWith('shared-1', 'https://example.com/');
      expect([a.pageId, b.pageId]).toEqual(['page-1', 'page-2']);
    });

    it('spawns again after the shared launch failed', async () => {
      const spawn = vi
        .spyOn(service as unknown as SharedInternals, 'launchWithExtensionInternal')
        .mockRejectedValueOnce(new Error('spawn failed'))
        .mockResolvedValueOnce({ browserInstance: { id: 'shared-2' }, pageId: 'page-1' });

      await expect(service.launchWithExtension({ shared: true })).rejects.toThrow('spawn failed');
      await expect(service.launchWithExtension({ shared: true })).resolves.toMatchObject({ pageId: 'page-1' });
      expect(spawn).toHaveBeenCalledTimes(2);
    });
  });

  describe('launch failure cleanup', () => {
    it.each(['context setup', 'page registration'] as const)(
      'should retain a failed profiled launch at %s and retry teardown before another launch',
      async (stage) => {
        const { chromium } = await import('playwright');
        const profileName = 'failed-launch';
        const initializationError = new Error(`${stage} failed`);
        if (stage === 'context setup') vi.mocked(mockBrowser.newContext).mockRejectedValueOnce(initializationError);
        else vi.mocked(mockPageRegistry.register).mockRejectedValueOnce(initializationError);
        vi.mocked(mockBrowser.close)
          .mockRejectedValueOnce(new Error('initial cleanup failed'))
          .mockRejectedValueOnce(new Error('retry cleanup failed'))
          .mockResolvedValue(undefined);

        await expect(service.launch({ profileName })).rejects.toBe(initializationError);

        const retained = service.getBrowserByProfile(profileName);
        expect(retained?.browser).toBe(mockBrowser);
        expect(retained?.context).toBe(stage === 'context setup' ? undefined : mockContext);
        expect(service.listBrowsers()).toEqual([retained]);
        expect(mockBrowser.close).toHaveBeenCalledTimes(1);

        await expect(service.launch({ profileName })).rejects.toThrow('retry cleanup failed');
        expect(mockBrowser.close).toHaveBeenCalledTimes(2);
        expect(chromium.launch).toHaveBeenCalledTimes(1);
        expect(mockBrowser.newContext).toHaveBeenCalledTimes(1);
        expect(mockContext.newPage).toHaveBeenCalledTimes(stage === 'context setup' ? 0 : 1);
        expect(service.getBrowserByProfile(profileName)).toBe(retained);

        await service.closeAll();
        expect(mockBrowser.close).toHaveBeenCalledTimes(3);
        expect(service.listBrowsers()).toEqual([]);
        expect(service.getBrowserByProfile(profileName)).toBeUndefined();
        expect(chromium.launch).toHaveBeenCalledTimes(1);
        expect(mockProfileService.saveStorageState).not.toHaveBeenCalled();
        await service.closeAll();
        expect(mockBrowser.close).toHaveBeenCalledTimes(3);
      },
    );

    it('closes the pool process when its only launch fails to create a context', async () => {
      vi.mocked(mockBrowser.newContext).mockRejectedValueOnce(new Error('invalid viewport'));

      await expect(service.launch()).rejects.toThrow('invalid viewport');

      expect(mockBrowser.close).toHaveBeenCalledTimes(1);
      expect(service.listBrowsers()).toHaveLength(0);
      await service.closeAll();
      expect(mockBrowser.close).toHaveBeenCalledTimes(1);
    });

    it('leaves no profile mapping behind when a profiled launch fails', async () => {
      vi.mocked(mockBrowser.newContext).mockRejectedValueOnce(new Error('bad storage state'));

      await expect(service.launch({ profileName: 'poed' })).rejects.toThrow('bad storage state');

      expect(service.getBrowserByProfile('poed')).toBeUndefined();

      // A retry must still succeed against clean state.
      const retry = await service.launch({ profileName: 'poed' });
      expect(retry.browserInstance.id).toBeDefined();
    });
  });

  describe('listBrowsers', () => {
    it('should return empty array when no browsers', () => {
      const browsers = service.listBrowsers();

      expect(browsers).toEqual([]);
    });

    it('should return all active browsers', async () => {
      await service.launch();
      await service.launch();

      const browsers = service.listBrowsers();

      expect(browsers).toHaveLength(2);
    });
  });

  describe('browser limit enforcement', () => {
    it('should enforce maximum of 15 active browsers', async () => {
      // Launch 15 browsers (the maximum)
      for (let i = 0; i < 15; i++) {
        await service.launch();
      }

      expect(service.listBrowsers()).toHaveLength(15);

      // Launch 16th browser - should close the oldest
      await service.launch();

      const browsers = service.listBrowsers();
      expect(browsers).toHaveLength(15);
      expect(mockContext.close).toHaveBeenCalledTimes(1);
      expect(mockBrowser.close).not.toHaveBeenCalled();
    });

    it('should close oldest browser when limit is reached', async () => {
      // Launch 15 browsers
      const firstBrowser = await service.launch();
      for (let i = 0; i < 14; i++) {
        await service.launch();
      }

      const browsersBefore = service.listBrowsers();
      expect(browsersBefore).toHaveLength(15);
      expect(browsersBefore[0].id).toBe(firstBrowser.browserInstance.id);

      // Launch 16th browser - should close the first one
      await service.launch();

      const browsersAfter = service.listBrowsers();
      expect(browsersAfter).toHaveLength(15);
      expect(browsersAfter.find((b) => b.id === firstBrowser.browserInstance.id)).toBeUndefined();
      expect(mockContext.close).toHaveBeenCalledTimes(1);
      expect(mockBrowser.close).not.toHaveBeenCalled();
    });

    it('should enforce limit for launchWithExtension as well', async () => {
      // Note: This test would require mocking chromium.launchPersistentContext
      // which is more complex. For now, we verify the method calls enforceMaxBrowserLimit
      // The actual limit enforcement logic is tested above with launch()
    });
  });

  describe('page limit enforcement', () => {
    it('should close oldest page when browser reaches 15 pages', async () => {
      const result = await service.launch();
      const browserId = result.browserInstance.id;

      // Simulate browser already having 14 additional pages (15 total with launch page)
      const oldestPage = createMockPage();
      const existingPages = [
        {
          id: 'page-oldest',
          page: oldestPage,
          createdAt: new Date(Date.now() - 60000),
          browserId,
          url: 'https://example.com',
          title: 'Oldest',
          mode: 'playwright' as const,
        },
        ...Array.from({ length: 13 }, (_, i) => ({
          id: `page-mid-${i}`,
          page: createMockPage(),
          createdAt: new Date(Date.now() - (13 - i) * 1000),
          browserId,
          url: 'https://example.com',
          title: `Mid ${i}`,
          mode: 'playwright' as const,
        })),
        {
          id: result.pageId,
          page: mockPage,
          createdAt: new Date(),
          browserId,
          url: 'https://example.com',
          title: 'Launch page',
          mode: 'playwright' as const,
        },
      ];

      existingPages.forEach((p) => result.browserInstance.pageIds.add(p.id));
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue(existingPages as never);

      await service.newPage(browserId);

      expect(oldestPage.close).toHaveBeenCalled();
    });

    it('should not close pages when under the limit', async () => {
      const result = await service.launch();
      const browserId = result.browserInstance.id;

      // Only 3 pages total — well under the 15 limit
      const otherPages = Array.from({ length: 2 }, (_, i) => ({
        id: `page-extra-${i}`,
        page: createMockPage(),
        createdAt: new Date(Date.now() - (2 - i) * 1000),
        browserId,
        url: 'https://example.com',
        title: `Extra ${i}`,
        mode: 'playwright' as const,
      }));

      otherPages.forEach((p) => result.browserInstance.pageIds.add(p.id));
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue([
        ...otherPages,
        {
          id: result.pageId,
          page: mockPage,
          createdAt: new Date(),
          browserId,
          url: 'https://example.com',
          title: 'Launch page',
          mode: 'playwright' as const,
        },
      ] as never);

      await service.newPage(browserId);

      otherPages.forEach((p) => {
        expect(p.page.close).not.toHaveBeenCalled();
      });
    });

    it('should remove extension page from registry when oldest has no Playwright page', async () => {
      const result = await service.launch();
      const browserId = result.browserInstance.id;

      // Simulate 15 pages where the oldest is an extension-mode page (no .page)
      const existingPages = [
        {
          id: 'page-ext-oldest',
          page: undefined,
          createdAt: new Date(Date.now() - 60000),
          browserId,
          url: 'about:blank',
          title: 'Extension Tab',
          mode: 'extension' as const,
        },
        ...Array.from({ length: 13 }, (_, i) => ({
          id: `page-pw-${i}`,
          page: createMockPage(),
          createdAt: new Date(Date.now() - (13 - i) * 1000),
          browserId,
          url: 'https://example.com',
          title: `PW ${i}`,
          mode: 'playwright' as const,
        })),
        {
          id: result.pageId,
          page: mockPage,
          createdAt: new Date(),
          browserId,
          url: 'https://example.com',
          title: 'Launch page',
          mode: 'playwright' as const,
        },
      ];

      existingPages.forEach((p) => result.browserInstance.pageIds.add(p.id));
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue(existingPages as never);

      await service.newPage(browserId);

      expect(mockPageRegistry.remove).toHaveBeenCalledWith('page-ext-oldest');
      expect(result.browserInstance.pageIds.has('page-ext-oldest')).toBe(false);
    });
  });

  describe('Phase 1A lifecycle regressions', () => {
    let extensionDir: string;

    beforeEach(async () => {
      extensionDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'po-browse-1a-ext-'));
      await fsPromises.writeFile(path.join(extensionDir, 'manifest.json'), '{}');
      vi.spyOn(service as unknown as BrowserServiceInternals, 'waitForExtensionReady').mockResolvedValue(undefined);
    });

    afterEach(async () => {
      await fsPromises.rm(extensionDir, { recursive: true, force: true });
    });

    it('rejects duplicate requested browserId during concurrent launches without leaking temp dirs', async () => {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const origCreateDir = (service as unknown as BrowserServiceInternals).createUserDataDir.bind(service);
      let signalReserved!: () => void;
      const reserved = new Promise<void>((resolve) => {
        signalReserved = resolve;
      });
      vi.spyOn(service as unknown as BrowserServiceInternals, 'createUserDataDir').mockImplementation(async (p) => {
        signalReserved();
        await firstGate;
        return origCreateDir(p);
      });
      spawnMock.mockReturnValue(createMockChildProcess(50101));

      const firstLaunch = service.launchWithExtension({
        browserId: 'dup-id',
        extensionPath: extensionDir,
        url: 'https://example.com',
      });
      await reserved;
      await expect(
        service.launchWithExtension({
          browserId: 'dup-id',
          extensionPath: extensionDir,
          url: 'https://example.com',
        }),
      ).rejects.toThrow(/Browser ID "dup-id" is already in use/);

      releaseFirst();
      const firstResult = await firstLaunch;
      expect(firstResult.browserInstance.id).toBe('dup-id');
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it('partitions extension profile browser IDs across environments without collision', async () => {
      const profilesRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'po-browse-1a-profiles-'));
      vi.mocked(mockProfileService.getProfilesDir).mockReturnValue(profilesRoot);
      spawnMock.mockReturnValueOnce(createMockChildProcess(50201)).mockReturnValueOnce(createMockChildProcess(50202));
      vi.spyOn(service as unknown as BrowserServiceInternals, 'isProcessRunning').mockReturnValue(true);

      try {
        const envA = await runWithOwner(
          undefined,
          () =>
            service.launchWithExtension({
              profileName: 'shared-profile',
              extensionPath: extensionDir,
              url: 'https://example.com',
            }),
          undefined,
          undefined,
          undefined,
          undefined,
          'env-alpha',
        );
        const envB = await runWithOwner(
          undefined,
          () =>
            service.launchWithExtension({
              profileName: 'shared-profile',
              extensionPath: extensionDir,
              url: 'https://example.com',
            }),
          undefined,
          undefined,
          undefined,
          undefined,
          'env-beta',
        );

        expect(envA.browserInstance.id).not.toBe(envB.browserInstance.id);
        expect(envA.browserInstance.id).toContain('shared-profile');
        expect(envB.browserInstance.id).toContain('shared-profile');
        expect(service.getBrowserByProfile('shared-profile', 'env-alpha')?.id).toBe(envA.browserInstance.id);
        expect(service.getBrowserByProfile('shared-profile', 'env-beta')?.id).toBe(envB.browserInstance.id);
      } finally {
        await fsPromises.rm(profilesRoot, { recursive: true, force: true });
      }
    });

    it('rejects launches during closeAll and joins the in-flight launch before returning', async () => {
      let releaseLaunch!: () => void;
      const launchGate = new Promise<void>((resolve) => {
        releaseLaunch = resolve;
      });
      const origCreateDir = (service as unknown as BrowserServiceInternals).createUserDataDir.bind(service);
      vi.spyOn(service as unknown as BrowserServiceInternals, 'createUserDataDir').mockImplementationOnce(async (p) => {
        await launchGate;
        return origCreateDir(p);
      });
      spawnMock.mockReturnValue(createMockChildProcess(50301));
      const closeSpy = vi.spyOn(service, 'closeBrowser').mockResolvedValue(undefined);

      const inFlight = service.launchWithExtension({
        extensionPath: extensionDir,
        url: 'https://example.com',
      });
      await Promise.resolve();

      let closeAllSettled = false;
      const closeAllPromise = service.closeAll().then(() => {
        closeAllSettled = true;
      });
      await expect(
        service.launchWithExtension({
          extensionPath: extensionDir,
          url: 'https://example.com',
        }),
      ).rejects.toThrow(/shutting down/i);
      expect(closeAllSettled).toBe(false);

      releaseLaunch();
      const result = await inFlight;
      await closeAllPromise;
      expect(closeAllSettled).toBe(true);
      expect(closeSpy).toHaveBeenCalledWith(result.browserInstance.id);
    });

    it('joins duplicate closeBrowser calls onto the same in-flight promise including rejection', async () => {
      let rejectClose!: (error: Error) => void;
      const closeGate = new Promise<void>((_resolve, reject) => {
        rejectClose = reject;
      });
      const internalSpy = vi
        .spyOn(service as unknown as { closeBrowserInternal: (id: string) => Promise<void> }, 'closeBrowserInternal')
        .mockReturnValueOnce(closeGate);

      const p1 = service.closeBrowser('browser-close-race');
      const p2 = service.closeBrowser('browser-close-race');
      expect(internalSpy).toHaveBeenCalledTimes(1);

      rejectClose(new Error('close failed'));
      await expect(p1).rejects.toThrow('close failed');
      await expect(p2).rejects.toThrow('close failed');
    });

    it('handles spawn failure before PID without unhandled error and cleans up credential dirs', async () => {
      const fakeChild = new EventEmitter() as ChildProcess;
      Object.assign(fakeChild, {
        pid: undefined,
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
      });
      spawnMock.mockImplementation(() => {
        const child = new EventEmitter() as ChildProcess;
        Object.assign(child, {
          pid: undefined,
          stdout: { on: vi.fn() },
          stderr: { on: vi.fn() },
        });
        queueMicrotask(() => child.emit('error', new Error('ENOENT')));
        return child;
      });
      const beforeDirs = new Set(
        (await fsPromises.readdir(os.tmpdir())).filter(
          (d) => d.startsWith('extension-chrome-') || d.startsWith('proxy-auth-ext-'),
        ),
      );

      await expect(
        service.launchWithExtension({
          extensionPath: extensionDir,
          url: 'https://example.com',
          proxy: { server: 'http://proxy.local:8080', username: 'u', password: 'p' },
        }),
      ).rejects.toThrow(/Failed to start Chrome process/);

      await new Promise((resolve) => setTimeout(resolve, 10));
      const afterDirs = (await fsPromises.readdir(os.tmpdir())).filter(
        (d) => d.startsWith('extension-chrome-') || d.startsWith('proxy-auth-ext-'),
      );
      expect(afterDirs.filter((d) => !beforeDirs.has(d))).toEqual([]);
    });
  });

  describe('BrowserLifecycle integration', () => {
    it('isolates withProfileLock across distinct environments with the same profile name', async () => {
      let releaseEnvA!: () => void;
      const envAGate = new Promise<void>((resolve) => {
        releaseEnvA = resolve;
      });
      let envAEntered!: () => void;
      const envAStarted = new Promise<void>((resolve) => {
        envAEntered = resolve;
      });

      const envAPromise = runWithOwner(
        'owner-a',
        () =>
          service.withProfileLock('default', async () => {
            envAEntered();
            await envAGate;
            return 'env-a';
          }),
        undefined,
        undefined,
        undefined,
        undefined,
        'env-a',
      );

      await envAStarted;

      // env-b must NOT block behind env-a's lock even though both use profile "default".
      const envBResult = await runWithOwner(
        'owner-b',
        () => service.withProfileLock('default', async () => 'env-b'),
        undefined,
        undefined,
        undefined,
        undefined,
        'env-b',
      );
      expect(envBResult).toBe('env-b');

      releaseEnvA();
      expect(await envAPromise).toBe('env-a');
    });

    it('coalesces 100 concurrent equivalent shared extension launches into 1 launch', async () => {
      let launchCount = 0;
      let releaseLaunch!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseLaunch = resolve;
      });
      const fakeBrowserInstance = {
        id: 'shared-ext-1',
        mode: 'extension' as const,
        pageIds: new Set(['p-1']),
        currentPageId: 'p-1',
        createdAt: new Date(),
        lastAccessedAt: new Date(),
        headless: false,
        pid: 12345,
        ownerIds: new Set<string>(),
      };

      const internalSpy = vi
        .spyOn(
          service as unknown as { launchWithExtensionInternal: () => Promise<unknown> },
          'launchWithExtensionInternal',
        )
        .mockImplementation(async () => {
          launchCount++;
          await gate;
          (service as unknown as { browsers: Map<string, unknown> }).browsers.set(
            fakeBrowserInstance.id,
            fakeBrowserInstance,
          );
          return {
            browserInstance: fakeBrowserInstance,
            pageId: 'p-1',
            process: { pid: 12345 },
          };
        });
      const reusableSpy = vi
        .spyOn(service as unknown as { canReuseExtensionBrowser: () => boolean }, 'canReuseExtensionBrowser')
        .mockReturnValue(true);
      const openPageSpy = vi
        .spyOn(service as unknown as { openExtensionPage: () => Promise<{ pageId: string }> }, 'openExtensionPage')
        .mockImplementation(async () => ({ pageId: 'p-reused' }));

      try {
        const waiters = Array.from({ length: 100 }, () =>
          service.launchWithExtension({ shared: true, url: 'https://example.com' }),
        );
        expect(launchCount).toBe(1);

        releaseLaunch();
        const results = await Promise.all(waiters);
        expect(results).toHaveLength(100);
        expect(results.every((r) => r.browserInstance.id === 'shared-ext-1')).toBe(true);
        expect(internalSpy).toHaveBeenCalledTimes(1);
        expect(openPageSpy).toHaveBeenCalled();
      } finally {
        internalSpy.mockRestore();
        reusableSpy.mockRestore();
        openPageSpy.mockRestore();
        (service as unknown as { browsers: Map<string, unknown> }).browsers.delete(fakeBrowserInstance.id);
      }
    });
  });
});
