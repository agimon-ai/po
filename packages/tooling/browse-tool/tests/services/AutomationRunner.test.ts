import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AutomationRunner } from '../../src/services/AutomationRunner.js';
import type { BrowserLaunchResult, IBrowserService } from '../../src/services/BrowserService.js';
import type { IPageRegistry } from '../../src/services/PageRegistry.js';
import type { ISetupRunner, SetupResult } from '../../src/services/SetupRunner.js';
import type { ISpecMetadataService } from '../../src/services/SpecMetadataService.js';
import type { ISpecRunner, SpecExecutionResult } from '../../src/services/SpecRunner.js';
import type { IWebServerManager, ServerStartResult } from '../../src/services/WebServerManager.js';
import type { PlaywrightMcpConfig } from '../../src/types/index.js';

const TEST_BROWSER_ID = 'browser-1';
const TEST_PAGE_ID = 'page-1';
const TEST_SPEC_PATH = '/path/to/spec.ts';
const TEST_SPEC_PATH_1 = '/spec1.ts';
const TEST_SPEC_PATH_2 = '/spec2.ts';
const TEST_DURATION_MS = 500;
const TOTAL_DURATION_MS = 1000;

const STATUS_COMPLETED = 'completed';
const STATUS_FAILED = 'failed';

const EXPECTED_SESSION_COUNT = 2;

const TEST_CUSTOM_ID = 'custom-spec-id';
const TEST_SESSION_ID = 'session-123';
const TEST_NONEXISTENT_ID = 'non-existent';
const TEST_ID_1 = 'id-1';
const TEST_ID_2 = 'id-2';
const TEST_STOP_ID = 'stop-test';
const TEST_COMPLETE_ID = 'complete-test';

const TEST_TITLE = 'test 1';
const TEST_FULL_TITLE = 'describe > test 1';
const MOCK_DATE = new Date('2024-01-01T00:00:00.000Z');
const ERROR_SPEC_FAILED = 'Spec failed';
const TOTAL_TESTS = 1;
const PASSED_COUNT = 1;
const FAILED_COUNT = 0;

const createMockBrowserService = (): IBrowserService => ({
  launchWithExtension: vi.fn(),
  getBrowserByProfile: vi.fn(),
  handleLastPageClosed: vi.fn(),
  openExtensionPage: vi.fn(),
  closeExtensionPage: vi.fn(),
  touchBrowser: vi.fn(),
  recordBrowserActivity: vi.fn(),
  registerExtensionBrowser: vi.fn(),
  registerExtensionBrowserWithId: vi.fn(),
  ensureExtensionRecordingActive: vi.fn(),
  startPageRecording: vi.fn(),
  finalizeExtensionRecording: vi.fn(),
  stopPageRecording: vi.fn(),
  persistExtensionRecordingArtifact: vi.fn(),
  persistExtensionRecordingChunk: vi.fn(),

  launch: vi.fn(),
  newPage: vi.fn(),
  getBrowser: vi.fn(),
  getDefaultBrowser: vi.fn(),
  getOrCreateDefaultBrowser: vi.fn(),
  setCurrentPage: vi.fn(),
  closeBrowser: vi.fn(),
  closeAll: vi.fn(),
  listBrowsers: vi.fn(),
  listRecentCrashes: vi.fn().mockReturnValue([]),
  registerExternalBrowser: vi.fn().mockReturnValue(TEST_BROWSER_ID),
});

const createMockSpecRunner = (): ISpecRunner => ({
  loadSpec: vi.fn(),
  executeSpec: vi.fn(),
  executeSpecEnhanced: vi.fn(),
});

const createMockSpecMetadataService = (): ISpecMetadataService => ({
  extractSpecMetadata: vi.fn(),
  loadPlaywrightConfig: vi.fn(),
  parseArgsFromEnv: vi.fn(),
});

const createMockSetupRunner = (): ISetupRunner => ({
  runSetup: vi.fn(),
});

const createMockWebServerManager = (): IWebServerManager => ({
  startServer: vi.fn(),
  waitForServer: vi.fn(),
  stopServer: vi.fn(),
  isServerRunning: vi.fn(),
  getCurrentUrl: vi.fn(),
});

const createMockServerStartResult = (): ServerStartResult => ({
  started: true,
  url: 'http://localhost:3000',
  reused: false,
});

const createMockSetupResult = (): SetupResult => ({
  state: { authToken: 'mock-token' },
  success: true,
});

const createMockConfig = (): PlaywrightMcpConfig => ({
  baseURL: 'http://localhost:3000',
  setupFile: './setup/auth.ts',
  setupExport: 'default',
  webServer: {
    command: 'pnpm dev',
    url: 'http://localhost:3000',
    reuseExistingServer: true,
  },
});

const createMockLaunchResult = (): BrowserLaunchResult => ({
  browserInstance: {
    mode: 'playwright',
    lastAccessedAt: MOCK_DATE,
    id: TEST_BROWSER_ID,
    browser: {} as BrowserLaunchResult['browserInstance']['browser'],
    context: {} as BrowserLaunchResult['browserInstance']['context'],
    pageIds: new Set([TEST_PAGE_ID]),
    currentPageId: TEST_PAGE_ID,
    createdAt: MOCK_DATE,
  },
  pageId: TEST_PAGE_ID,
  page: { close: vi.fn().mockResolvedValue(undefined) } as unknown as BrowserLaunchResult['page'],
});

const createMockSpecResult = (): SpecExecutionResult => ({
  specPath: TEST_SPEC_PATH,
  totalTests: TOTAL_TESTS,
  passed: PASSED_COUNT,
  failed: FAILED_COUNT,
  testResults: [
    {
      title: TEST_TITLE,
      fullTitle: TEST_FULL_TITLE,
      passed: true,
      error: null,
      duration: TEST_DURATION_MS,
    },
  ],
  success: true,
  duration: TOTAL_DURATION_MS,
});

const createMockPageRegistry = (): IPageRegistry =>
  ({
    register: vi.fn().mockResolvedValue(TEST_PAGE_ID),
    get: vi.fn(),
    remove: vi.fn(),
    list: vi.fn().mockReturnValue([]),
    findByBrowser: vi.fn().mockReturnValue([]),
    findByProfile: vi.fn().mockReturnValue([]),
    updateMetadata: vi.fn(),
    touchPage: vi.fn(),
    clear: vi.fn(),
    registerExtensionPage: vi.fn(),
  }) as unknown as IPageRegistry;

describe('AutomationRunner', () => {
  let mockBrowserService: IBrowserService;
  let mockSpecRunner: ISpecRunner;
  let mockSpecMetadataService: ISpecMetadataService;
  let mockSetupRunner: ISetupRunner;
  let mockWebServerManager: IWebServerManager;
  let mockPageRegistry: IPageRegistry;
  let runner: AutomationRunner;

  beforeEach(() => {
    mockBrowserService = createMockBrowserService();
    mockSpecRunner = createMockSpecRunner();
    mockSpecMetadataService = createMockSpecMetadataService();
    mockSetupRunner = createMockSetupRunner();
    mockWebServerManager = createMockWebServerManager();
    mockPageRegistry = createMockPageRegistry();

    vi.mocked(mockBrowserService.launch).mockResolvedValue(createMockLaunchResult());
    vi.mocked(mockSpecRunner.executeSpec).mockResolvedValue(createMockSpecResult());

    runner = new AutomationRunner(
      mockBrowserService,
      mockSpecRunner,
      mockSpecMetadataService,
      mockSetupRunner,
      mockWebServerManager,
      mockPageRegistry,
      path,
    );
  });

  describe('runSpec()', () => {
    it('should create session and run spec file', async () => {
      const result = await runner.runSpec({
        specPath: TEST_SPEC_PATH,
      });

      expect(result.automationId).toBeDefined();
      expect(result.status).toBe(STATUS_COMPLETED);
      expect(result.specResult).toBeDefined();
      expect(result.specResult?.success).toBe(true);
      expect(mockBrowserService.launch).not.toHaveBeenCalled();
      expect(mockSpecRunner.executeSpec).toHaveBeenCalled();
    });

    it('should use provided automationId', async () => {
      const result = await runner.runSpec({
        specPath: TEST_SPEC_PATH,
        automationId: TEST_CUSTOM_ID,
      });

      expect(result.automationId).toBe(TEST_CUSTOM_ID);
    });

    it('should keep browser open when keepBrowserOpen is true', async () => {
      const mockBrowser = {} as never;
      const mockPage = {} as never;
      const mockContext = {} as never;
      vi.mocked(mockSpecRunner.executeSpec).mockResolvedValue({
        ...createMockSpecResult(),
        browser: mockBrowser,
        keptPages: [{ page: mockPage, context: mockContext }],
      });

      const result = await runner.runSpec({
        specPath: TEST_SPEC_PATH,
        keepBrowserOpen: true,
      });

      expect(result.status).toBe(STATUS_COMPLETED);
      expect(result.pageIds).toContain(TEST_PAGE_ID);
      expect(result.browserId).toBe(TEST_BROWSER_ID);
      expect(mockBrowserService.registerExternalBrowser).toHaveBeenCalledWith(mockBrowser);
      expect(mockPageRegistry.register).toHaveBeenCalled();
    });

    it('should return empty pageIds when keepBrowserOpen is false', async () => {
      const result = await runner.runSpec({
        specPath: TEST_SPEC_PATH,
        keepBrowserOpen: false,
      });

      expect(result.status).toBe(STATUS_COMPLETED);
      expect(result.pageIds).toEqual([]);
      expect(result.browserId).toBeNull();
    });

    it('should handle spec execution failure', async () => {
      vi.mocked(mockSpecRunner.executeSpec).mockRejectedValue(new Error(ERROR_SPEC_FAILED));

      const result = await runner.runSpec({
        specPath: TEST_SPEC_PATH,
      });

      expect(result.status).toBe(STATUS_FAILED);
      expect(runner.getSession(result.automationId)?.error).toBe(ERROR_SPEC_FAILED);
      expect(result.pageIds).toEqual([]);
      expect(result.browserId).toBeNull();
    });
  });

  describe('getSession()', () => {
    it('should return session by ID', async () => {
      await runner.runSpec({
        specPath: TEST_SPEC_PATH,
        automationId: TEST_SESSION_ID,
      });

      const session = runner.getSession(TEST_SESSION_ID);

      expect(session).toBeDefined();
      expect(session?.id).toBe(TEST_SESSION_ID);
      expect(session?.scriptPath).toBe(TEST_SPEC_PATH);
    });

    it('should return undefined for non-existent session', () => {
      const session = runner.getSession(TEST_NONEXISTENT_ID);

      expect(session).toBeUndefined();
    });
  });

  describe('listSessions()', () => {
    it('should return all sessions', async () => {
      await runner.runSpec({ specPath: TEST_SPEC_PATH_1, automationId: TEST_ID_1 });
      await runner.runSpec({ specPath: TEST_SPEC_PATH_2, automationId: TEST_ID_2 });

      const sessions = runner.listSessions();

      expect(sessions).toHaveLength(EXPECTED_SESSION_COUNT);
      expect(sessions.map((s) => s.id)).toContain(TEST_ID_1);
      expect(sessions.map((s) => s.id)).toContain(TEST_ID_2);
    });

    it('should return empty array when no sessions', () => {
      const sessions = runner.listSessions();

      expect(sessions).toEqual([]);
    });
  });

  describe('stop()', () => {
    beforeEach(() => {
      vi.mocked(mockSpecRunner.executeSpec).mockResolvedValue({
        ...createMockSpecResult(),
        browser: {} as never,
        keptPages: [{ page: {} as never, context: {} as never }],
      });
    });

    it('should stop session and close browser', async () => {
      await runner.runSpec({ specPath: TEST_SPEC_PATH, automationId: TEST_STOP_ID, keepBrowserOpen: true });

      const result = await runner.stop(TEST_STOP_ID);

      expect(result).toBe(true);
      expect(mockBrowserService.closeBrowser).toHaveBeenCalledWith(TEST_BROWSER_ID);
    });

    it('should return false for non-existent session', async () => {
      const result = await runner.stop(TEST_NONEXISTENT_ID);

      expect(result).toBe(false);
    });

    it('should update session status to completed', async () => {
      await runner.runSpec({ specPath: TEST_SPEC_PATH, automationId: TEST_COMPLETE_ID, keepBrowserOpen: true });
      await runner.stop(TEST_COMPLETE_ID);

      const session = runner.getSession(TEST_COMPLETE_ID);
      expect(session?.status).toBe(STATUS_COMPLETED);
    });
  });

  describe('runSpecEnhanced()', () => {
    beforeEach(() => {
      vi.mocked(mockSpecRunner.executeSpecEnhanced).mockResolvedValue(createMockSpecResult());
    });

    it('should run spec with test filter', async () => {
      const testFilter = { testName: 'specific test' };

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        testFilter,
      });

      expect(result.status).toBe(STATUS_COMPLETED);
      expect(mockSpecRunner.executeSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          specPath: TEST_SPEC_PATH,
          testFilter,
        }),
      );
    });

    it('should run spec with specArgs', async () => {
      const specArgs = { username: 'test', password: 'secret' };

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        specArgs,
      });

      expect(result.status).toBe(STATUS_COMPLETED);
      expect(mockSpecRunner.executeSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          specPath: TEST_SPEC_PATH,
          specArgs,
        }),
      );
    });

    it('should run spec with both testFilter and specArgs', async () => {
      const testFilter = { onlyMarked: true };
      const specArgs = { url: 'http://example.com' };

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        testFilter,
        specArgs,
      });

      expect(result.status).toBe(STATUS_COMPLETED);
      expect(mockSpecRunner.executeSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          testFilter,
          specArgs,
        }),
      );
    });

    it('should keep browser open when keepBrowserOpen is true', async () => {
      vi.mocked(mockSpecRunner.executeSpecEnhanced).mockResolvedValue({
        ...createMockSpecResult(),
        browser: {} as never,
        keptPages: [{ page: {} as never, context: {} as never }],
      });

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        keepBrowserOpen: true,
      });

      expect(result.pageIds).toContain(TEST_PAGE_ID);
      expect(result.browserId).toBe(TEST_BROWSER_ID);
      expect(mockBrowserService.registerExternalBrowser).toHaveBeenCalled();
    });

    it('should handle execution failure', async () => {
      vi.mocked(mockSpecRunner.executeSpecEnhanced).mockRejectedValue(new Error(ERROR_SPEC_FAILED));

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
      });

      expect(result.status).toBe(STATUS_FAILED);
      expect(runner.getSession(result.automationId)?.error).toBe(ERROR_SPEC_FAILED);
    });

    it('should start server when startServer is true and config has webServer', async () => {
      vi.mocked(mockSpecMetadataService.loadPlaywrightConfig).mockResolvedValue(createMockConfig());
      vi.mocked(mockWebServerManager.startServer).mockResolvedValue(createMockServerStartResult());

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        configPath: '/path/to/playwright.config.ts',
        startServer: true,
      });

      expect(result.status).toBe(STATUS_COMPLETED);
      expect(mockSpecMetadataService.loadPlaywrightConfig).toHaveBeenCalledWith('/path/to/playwright.config.ts');
      expect(mockWebServerManager.startServer).toHaveBeenCalled();
      expect(result.serverResult).toBeDefined();
      expect(result.serverResult?.started).toBe(true);
    });

    it('should run setup when runSetup is true and config has setupFile', async () => {
      vi.mocked(mockSpecMetadataService.loadPlaywrightConfig).mockResolvedValue(createMockConfig());
      vi.mocked(mockSetupRunner.runSetup).mockResolvedValue(createMockSetupResult());

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        configPath: '/path/to/playwright.config.ts',
        runSetup: true,
      });

      expect(result.status).toBe(STATUS_COMPLETED);
      expect(mockSetupRunner.runSetup).toHaveBeenCalled();
      expect(result.setupResult).toBeDefined();
      expect(result.setupResult?.success).toBe(true);
    });

    it('should pass setup state to specArgs', async () => {
      vi.mocked(mockSpecMetadataService.loadPlaywrightConfig).mockResolvedValue(createMockConfig());
      vi.mocked(mockSetupRunner.runSetup).mockResolvedValue(createMockSetupResult());

      await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        configPath: '/path/to/playwright.config.ts',
        runSetup: true,
        specArgs: { existingArg: 'value' },
      });

      expect(mockSpecRunner.executeSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          specArgs: expect.objectContaining({
            existingArg: 'value',
            authToken: 'mock-token',
          }),
        }),
      );
    });

    it('should stop server after spec when stopServerAfter is true', async () => {
      vi.mocked(mockSpecMetadataService.loadPlaywrightConfig).mockResolvedValue(createMockConfig());
      vi.mocked(mockWebServerManager.startServer).mockResolvedValue(createMockServerStartResult());

      await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        configPath: '/path/to/playwright.config.ts',
        startServer: true,
        stopServerAfter: true,
      });

      expect(mockWebServerManager.stopServer).toHaveBeenCalled();
    });

    it('should not stop server when stopServerAfter is false', async () => {
      vi.mocked(mockSpecMetadataService.loadPlaywrightConfig).mockResolvedValue(createMockConfig());
      vi.mocked(mockWebServerManager.startServer).mockResolvedValue(createMockServerStartResult());

      await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        configPath: '/path/to/playwright.config.ts',
        startServer: true,
        stopServerAfter: false,
      });

      expect(mockWebServerManager.stopServer).not.toHaveBeenCalled();
    });

    it('should fail when setup fails', async () => {
      vi.mocked(mockSpecMetadataService.loadPlaywrightConfig).mockResolvedValue(createMockConfig());
      vi.mocked(mockSetupRunner.runSetup).mockResolvedValue({
        state: {},
        success: false,
        error: 'Setup failed',
      });

      const result = await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        configPath: '/path/to/playwright.config.ts',
        runSetup: true,
      });

      expect(result.status).toBe(STATUS_FAILED);
    });

    it('should stop server on failure when it was started', async () => {
      vi.mocked(mockSpecMetadataService.loadPlaywrightConfig).mockResolvedValue(createMockConfig());
      vi.mocked(mockWebServerManager.startServer).mockResolvedValue(createMockServerStartResult());
      vi.mocked(mockSpecRunner.executeSpecEnhanced).mockRejectedValue(new Error(ERROR_SPEC_FAILED));

      await runner.runSpecEnhanced({
        specPath: TEST_SPEC_PATH,
        configPath: '/path/to/playwright.config.ts',
        startServer: true,
        stopServerAfter: true,
      });

      expect(mockWebServerManager.stopServer).toHaveBeenCalled();
    });
  });

  describe('session retention bound', () => {
    it('evicts oldest settled sessions once maxSessions is reached without evicting active ones', async () => {
      const boundedRunner = new AutomationRunner(
        mockBrowserService,
        mockSpecRunner,
        mockSpecMetadataService,
        mockSetupRunner,
        mockWebServerManager,
        mockPageRegistry,
        path,
        { maxSessions: 2 },
      );

      await boundedRunner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 's-1' });

      let releaseActive!: () => void;
      vi.mocked(mockSpecRunner.executeSpec).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseActive = () => resolve(createMockSpecResult());
          }),
      );
      const activeRun = boundedRunner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 's-active' });
      await Promise.resolve();

      await boundedRunner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 's-3' });

      expect(boundedRunner.getSession('s-1')).toBeUndefined();
      expect(boundedRunner.getSession('s-active')?.status).toBe('running');
      expect(boundedRunner.getSession('s-3')?.status).toBe('completed');
      expect(boundedRunner.listSessions()).toHaveLength(2);

      releaseActive();
      await activeRun;
    });

    it('refuses admission when all slots are active', async () => {
      const runner = new AutomationRunner(
        mockBrowserService,
        mockSpecRunner,
        mockSpecMetadataService,
        mockSetupRunner,
        mockWebServerManager,
        mockPageRegistry,
        path,
        { maxSessions: 1 },
      );
      let finish!: () => void;
      vi.mocked(mockSpecRunner.executeSpec).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(createMockSpecResult());
          }),
      );
      const active = runner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 'busy' });
      try {
        await expect(runner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 'busy' })).rejects.toThrow(
          'already active',
        );
        await expect(runner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 'next' })).rejects.toThrow('capacity');
        expect(runner.listSessions()).toHaveLength(1);
      } finally {
        finish();
        await active;
      }
    });

    it('evicts oldest settled sessions once maxBytes is exceeded without evicting active ones', async () => {
      const boundedRunner = new AutomationRunner(
        mockBrowserService,
        mockSpecRunner,
        mockSpecMetadataService,
        mockSetupRunner,
        mockWebServerManager,
        mockPageRegistry,
        path,
        { maxSessions: 100, maxBytes: 250 },
      );

      vi.mocked(mockSpecRunner.executeSpec).mockRejectedValueOnce(new Error('x'.repeat(240)));
      await boundedRunner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 'big-failed' });

      let releaseActive!: () => void;
      vi.mocked(mockSpecRunner.executeSpec).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseActive = () => resolve(createMockSpecResult());
          }),
      );
      const activeRun = boundedRunner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 'active-run' });
      await Promise.resolve();

      await boundedRunner.runSpec({ specPath: TEST_SPEC_PATH, automationId: 'after-evict' });

      expect(boundedRunner.getSession('big-failed')).toBeUndefined();
      expect(boundedRunner.getSession('active-run')?.status).toBe('running');
      expect(boundedRunner.getSession('after-evict')?.status).toBe('completed');

      releaseActive();
      await activeRun;
    });
  });
});
