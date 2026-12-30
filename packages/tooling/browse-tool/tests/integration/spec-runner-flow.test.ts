import path from 'node:path';

import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import type { IAutomationRunner, RunSpecResult } from '../../src/services/AutomationRunner';
import type { IBrowserService } from '../../src/services/BrowserService';
import type { IElementLocatorService } from '../../src/services/ElementLocatorService';
import type { IExtensionSpecRunner } from '../../src/services/ExtensionSpecRunner';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ISpecMetadataService } from '../../src/services/SpecMetadataService';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { ClickTool } from '../../src/tools/ClickTool';
import { RunSpecTool } from '../../src/tools/RunSpecTool';

const TEST_PAGE_ID = 'page-1';
const TEST_BROWSER_ID = 'browser-1';
const TEST_SPEC_PATH = '/path/to/sample.spec.ts';
const TEST_INVALID_SPEC_PATH = '/path/to/invalid.spec.ts';
const TEST_AUTOMATION_ID = 'spec-123';
const ALTERNATE_AUTOMATION_ID = 'spec-456';
const BROWSER_OPTIONS_AUTOMATION_ID = 'spec-789';
const TEST_URL = 'https://example.com';
const TEST_TITLE = 'Example Page';
const TOTAL_TESTS = 2;
const TEST_DURATION_MS = 100;
const STATUS_COMPLETED = 'completed';
const STATUS_RUNNING = 'running';
const TEST_SELECTOR = '#login-button';
const SPEC_COMPLETED_MESSAGE = 'Spec completed.';
const BROWSER_FIREFOX = 'firefox';
const MOCK_DATE = new Date('2024-01-01T00:00:00.000Z');
const FAILED_COUNT = 0;
const EXPECTED_CONTENT_LENGTH = 1;

const createMockLocator = (): Partial<Locator> => {
  return {
    click: vi.fn().mockResolvedValue(undefined),
    fill: vi.fn().mockResolvedValue(undefined),
    count: vi.fn().mockResolvedValue(1),
  };
};

const createMockPage = (): Partial<Page> => {
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    click: vi.fn().mockResolvedValue(undefined),
    fill: vi.fn().mockResolvedValue(undefined),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-screenshot')),
    waitForSelector: vi.fn().mockResolvedValue({}),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    url: vi.fn().mockReturnValue(TEST_URL),
    title: vi.fn().mockResolvedValue(TEST_TITLE),
    close: vi.fn().mockResolvedValue(undefined),
    isClosed: vi.fn().mockReturnValue(false),
    locator: vi.fn().mockReturnValue(createMockLocator()),
  };
};

const createMockBrowser = (): Partial<Browser> => ({});

const createMockContext = (): Partial<BrowserContext> => ({});

const createMockPageEntry = (pageId: string): Partial<PageEntry> => ({
  id: pageId,
  page: createMockPage() as Page,
  browser: createMockBrowser() as Browser,
  context: createMockContext() as BrowserContext,
  browserId: TEST_BROWSER_ID,
  url: TEST_URL,
  title: TEST_TITLE,
  createdAt: MOCK_DATE,
});

const createMockAutomationRunner = (): Partial<IAutomationRunner> => ({
  runSpec: vi.fn(),
  getSession: vi.fn(),
  listSessions: vi.fn(),
  stop: vi.fn(),
});

const createMockPageRegistry = (): Partial<IPageRegistry> => ({
  register: vi.fn(),
  get: vi.fn(),
  remove: vi.fn(),
  list: vi.fn(),
  findByBrowser: vi.fn(),
  findByProfile: vi.fn(),
  updateMetadata: vi.fn(),
  clear: vi.fn(),
});

const createMockBrowserService = (): Partial<IBrowserService> => ({
  getBrowser: vi.fn(),
  setCurrentPage: vi.fn(),
});

const createMockElementLocatorService = (): Partial<IElementLocatorService> => ({
  locate: vi.fn().mockResolvedValue(createMockLocator()),
  locateAll: vi.fn().mockResolvedValue(createMockLocator()),
  waitForElement: vi.fn().mockResolvedValue(createMockLocator()),
});

const createMockSpecMetadataService = (): ISpecMetadataService =>
  ({
    extractSpecMetadata: vi.fn().mockResolvedValue({ argsSchema: undefined, envPrefix: undefined }),
    loadPlaywrightConfig: vi.fn().mockResolvedValue(undefined),
  }) as unknown as ISpecMetadataService;

const createMockExtensionSpecRunner = (): IExtensionSpecRunner =>
  ({
    loadSpec: vi.fn().mockResolvedValue({ tests: [] }),
    executeSpec: vi.fn().mockResolvedValue({ success: true, results: [] }),
  }) as unknown as IExtensionSpecRunner;

describe('Spec Runner Flow Integration', () => {
  let mockAutomationRunner: Partial<IAutomationRunner>;
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let mockElementLocator: Partial<IElementLocatorService>;
  let mockSpecMetadataService: ISpecMetadataService;
  let mockExtensionSpecRunner: IExtensionSpecRunner;
  let mockExtensionTaskQueue: ExtensionTaskQueue;

  beforeEach(() => {
    mockAutomationRunner = createMockAutomationRunner();
    mockPageRegistry = createMockPageRegistry();
    mockBrowserService = createMockBrowserService();
    mockElementLocator = createMockElementLocatorService();
    mockSpecMetadataService = createMockSpecMetadataService();
    mockExtensionSpecRunner = createMockExtensionSpecRunner();
    mockExtensionTaskQueue = { queueTask: vi.fn() } as unknown as ExtensionTaskQueue;

    vi.mocked(mockPageRegistry.get!).mockReturnValue(createMockPageEntry(TEST_PAGE_ID) as PageEntry);
  });

  describe('Complete Spec Flow', () => {
    it('should run spec and return completed status with results', async () => {
      const completedResult: RunSpecResult = {
        automationId: TEST_AUTOMATION_ID,
        status: STATUS_COMPLETED,
        pageIds: [],
        browserId: null,
        specResult: {
          specPath: TEST_SPEC_PATH,
          totalTests: TOTAL_TESTS,
          passed: TOTAL_TESTS,
          failed: FAILED_COUNT,
          testResults: [],
          success: true,
          duration: TEST_DURATION_MS,
        },
      };
      vi.mocked(mockAutomationRunner.runSpec!).mockResolvedValue(completedResult);

      const runSpecTool = new RunSpecTool(
        mockAutomationRunner as IAutomationRunner,
        mockSpecMetadataService,
        mockExtensionSpecRunner,
        mockExtensionTaskQueue,
        { bundle: vi.fn(), bundleWithHooks: vi.fn() },
        undefined,
        undefined,
        path,
        nodeToolFs(),
      );

      const result = await runSpecTool.execute({
        specPath: TEST_SPEC_PATH,
      });

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse((result.content[0] as { text: string }).text);
      expect(parsed.status).toBe(STATUS_COMPLETED);
      expect(parsed.automationId).toBe(TEST_AUTOMATION_ID);
      expect(parsed.specResult).toBeDefined();
      expect(parsed.message).toBe(SPEC_COMPLETED_MESSAGE);
    });

    it('should run spec with keepBrowserOpen and return pageIds', async () => {
      const completedResult: RunSpecResult = {
        automationId: ALTERNATE_AUTOMATION_ID,
        status: STATUS_COMPLETED,
        pageIds: [TEST_PAGE_ID],
        browserId: TEST_BROWSER_ID,
        specResult: {
          specPath: TEST_SPEC_PATH,
          totalTests: TOTAL_TESTS,
          passed: TOTAL_TESTS,
          failed: FAILED_COUNT,
          testResults: [],
          success: true,
          duration: TEST_DURATION_MS,
        },
      };
      vi.mocked(mockAutomationRunner.runSpec!).mockResolvedValue(completedResult);

      const runSpecTool = new RunSpecTool(
        mockAutomationRunner as IAutomationRunner,
        mockSpecMetadataService,
        mockExtensionSpecRunner,
        mockExtensionTaskQueue,
        { bundle: vi.fn(), bundleWithHooks: vi.fn() },
        undefined,
        undefined,
        path,
        nodeToolFs(),
      );

      const result = await runSpecTool.execute({
        specPath: TEST_SPEC_PATH,
        keepBrowserOpen: true,
      });

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse((result.content[0] as { text: string }).text);
      expect(parsed.status).toBe(STATUS_COMPLETED);
      expect(parsed.automationId).toBe(ALTERNATE_AUTOMATION_ID);
      expect(parsed.pageIds).toContain(TEST_PAGE_ID);
      expect(parsed.browserId).toBe(TEST_BROWSER_ID);
      expect(mockAutomationRunner.runSpec).toHaveBeenCalledWith(
        expect.objectContaining({
          specPath: TEST_SPEC_PATH,
          keepBrowserOpen: true,
        }),
      );
    });

    it('should allow LLM to use browser tools on spec pages', async () => {
      const mockPageEntry = createMockPageEntry(TEST_PAGE_ID);
      const mockLocator = createMockLocator();
      vi.mocked(mockPageRegistry.get!).mockReturnValue(mockPageEntry as PageEntry);
      vi.mocked(mockElementLocator.locate!).mockResolvedValue(mockLocator as Locator);

      const mockToolExecutor = {
        execute: vi
          .fn()
          .mockImplementation(
            (
              _toolName: string,
              _pageId: string,
              _args: Record<string, unknown>,
              playwrightExecutor: () => Promise<unknown>,
            ) => playwrightExecutor(),
          ),
      } as unknown as ToolExecutor;

      const clickTool = new ClickTool(
        mockPageRegistry as IPageRegistry,
        mockBrowserService as IBrowserService,
        mockToolExecutor,
        mockElementLocator as IElementLocatorService,
      );

      const result = await clickTool.execute({
        pageId: TEST_PAGE_ID,
        selector: TEST_SELECTOR,
      });

      expect(result.content).toHaveLength(EXPECTED_CONTENT_LENGTH);
      expect(result.isError).toBeUndefined();
      expect(mockPageRegistry.get).toHaveBeenCalledWith(TEST_PAGE_ID);
      expect(mockElementLocator.locate).toHaveBeenCalled();
      expect(mockLocator.click).toHaveBeenCalled();
    });
  });

  describe('Error Handling', () => {
    it('should handle spec run errors gracefully', async () => {
      const errorMessage = 'Failed to load spec file';
      vi.mocked(mockAutomationRunner.runSpec!).mockRejectedValue(new Error(errorMessage));

      const runSpecTool = new RunSpecTool(
        mockAutomationRunner as IAutomationRunner,
        mockSpecMetadataService,
        mockExtensionSpecRunner,
        mockExtensionTaskQueue,
        { bundle: vi.fn(), bundleWithHooks: vi.fn() },
        undefined,
        undefined,
        path,
        nodeToolFs(),
      );

      const result = await runSpecTool.execute({
        specPath: TEST_INVALID_SPEC_PATH,
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain(errorMessage);
    });
  });

  describe('Browser Type Options', () => {
    it('should pass browser type to automation runner', async () => {
      const runningResult: RunSpecResult = {
        automationId: BROWSER_OPTIONS_AUTOMATION_ID,
        status: STATUS_RUNNING,
        pageIds: [TEST_PAGE_ID],
        browserId: TEST_BROWSER_ID,
      };
      vi.mocked(mockAutomationRunner.runSpec!).mockResolvedValue(runningResult);

      const runSpecTool = new RunSpecTool(
        mockAutomationRunner as IAutomationRunner,
        mockSpecMetadataService,
        mockExtensionSpecRunner,
        mockExtensionTaskQueue,
        { bundle: vi.fn(), bundleWithHooks: vi.fn() },
        undefined,
        undefined,
        path,
        nodeToolFs(),
      );

      await runSpecTool.execute({
        specPath: TEST_SPEC_PATH,
        browserType: BROWSER_FIREFOX,
        headless: false,
      });

      expect(mockAutomationRunner.runSpec).toHaveBeenCalledWith(
        expect.objectContaining({
          browserOptions: expect.objectContaining({
            browserType: BROWSER_FIREFOX,
            headless: false,
          }),
        }),
      );
    });
  });
});
