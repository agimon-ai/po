/**
 * RunSpecTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Test input validation
 * - Verify ToolResult structure
 * - Check both success and error paths
 * - Mock external dependencies and services
 */

import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import type { IAutomationRunner, RunSpecResult } from '../../src/services/AutomationRunner';
import type { IExtensionPageProxy } from '../../src/services/ExtensionPageProxy';
import type { IExtensionSessionRegistry } from '../../src/services/ExtensionSessionRegistry';
import type { ExtensionSpecExecutionResult, IExtensionSpecRunner } from '../../src/services/ExtensionSpecRunner';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ISpecBundlerService } from '../../src/services/SpecBundlerService';
import type { ISpecMetadataService } from '../../src/services/SpecMetadataService';
import type { SpecExecutionResult } from '../../src/services/SpecRunner';
import { RunSpecTool } from '../../src/tools/RunSpecTool';
import { runWithOwner } from '../../src/utils/ownerContext';

const createMockAutomationRunner = (): IAutomationRunner => ({
  runSpec: vi.fn(),
  runSpecEnhanced: vi.fn(),
  getSession: vi.fn(),
  listSessions: vi.fn(),
  stop: vi.fn(),
});

const createMockSpecMetadataService = (): ISpecMetadataService => ({
  extractSpecMetadata: vi.fn(),
  loadPlaywrightConfig: vi.fn(),
  parseArgsFromEnv: vi.fn(),
});

const createMockExtensionSpecRunner = (): IExtensionSpecRunner => ({
  loadSpec: vi.fn(),
  executeSpec: vi.fn(),
});

const createMockSpecBundlerService = (): ISpecBundlerService => ({
  bundle: vi.fn(),
  bundleWithHooks: vi.fn(),
});

// The tool builds a proxy per call to isolate concurrent agents, so the test
// intercepts construction instead of injecting an instance.
const extensionProxyInstance = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../../src/services/ExtensionPageProxy', () => ({
  ExtensionPageProxy: vi.fn(function ExtensionPageProxyMock() {
    return extensionProxyInstance;
  }),
}));

const createMockExtensionPageProxy = (): IExtensionPageProxy => ({
  setTarget: vi.fn(),
  pageId: undefined,
  browserId: undefined,
  goto: vi.fn(),
  click: vi.fn(),
  fill: vi.fn(),
  type: vi.fn(),
  press: vi.fn(),
  hover: vi.fn(),
  selectOption: vi.fn(),
  waitForSelector: vi.fn(),
  waitForTimeout: vi.fn(),
  screenshot: vi.fn(),
  content: vi.fn(),
  title: vi.fn(),
  url: vi.fn(),
  evaluate: vi.fn(),
  getSnapshot: vi.fn(),
  textContent: vi.fn(),
  innerText: vi.fn(),
  inputValue: vi.fn(),
  evaluateHandle: vi.fn(),
  getByRole: vi.fn(),
  getByText: vi.fn(),
  getByLabel: vi.fn(),
  getByPlaceholder: vi.fn(),
  getByTestId: vi.fn(),
  locator: vi.fn(),
  context: vi.fn(),
  reload: vi.fn(),
  currentUrlAsync: vi.fn(),
  waitForResponse: vi.fn(),
  getStorageState: vi.fn(),
  clearStorageState: vi.fn(),
  startRecording: vi.fn(),
  stopRecording: vi.fn(),
});

const createExtensionPageEntry = (overrides: Partial<PageEntry> = {}): PageEntry =>
  ({
    id: 'page-1',
    mode: 'extension',
    browserId: 'browser-1',
    url: 'https://example.com',
    title: 'Example',
    createdAt: new Date(),
    lastAccessedAt: new Date(),
    ...overrides,
  }) as PageEntry;

const createMockPageRegistry = (): IPageRegistry =>
  ({
    get: vi.fn().mockReturnValue(createExtensionPageEntry()),
    findByBrowser: vi.fn().mockReturnValue([createExtensionPageEntry()]),
  }) as unknown as IPageRegistry;

const createMockExtensionSessionRegistry = (): IExtensionSessionRegistry =>
  ({
    getSessionByBrowserId: vi.fn().mockReturnValue({
      id: 'session-1',
      browserId: 'browser-1',
      createdAt: new Date(),
      lastHeartbeatAt: new Date(),
      controlMode: 'manual',
      handoffRequested: false,
    }),
  }) as unknown as IExtensionSessionRegistry;

const createMockSpecResult = (): SpecExecutionResult => ({
  specPath: '/path/to/test.spec.ts',
  totalTests: 2,
  passed: 2,
  failed: 0,
  testResults: [
    { title: 'test 1', fullTitle: 'Suite > test 1', passed: true, error: null, duration: 100 },
    { title: 'test 2', fullTitle: 'Suite > test 2', passed: true, error: null, duration: 150 },
  ],
  success: true,
  duration: 250,
});

describe('RunSpecTool', () => {
  let mockAutomationRunner: IAutomationRunner;
  let mockSpecMetadataService: ISpecMetadataService;
  let mockExtensionSpecRunner: IExtensionSpecRunner;
  let mockExtensionPageProxy: IExtensionPageProxy;
  let mockSpecBundlerService: ISpecBundlerService;
  let mockPageRegistry: IPageRegistry;
  let mockExtensionSessionRegistry: IExtensionSessionRegistry;
  let tool: RunSpecTool;

  beforeEach(() => {
    mockAutomationRunner = createMockAutomationRunner();
    mockSpecMetadataService = createMockSpecMetadataService();
    mockExtensionSpecRunner = createMockExtensionSpecRunner();
    for (const key of Object.keys(extensionProxyInstance)) {
      delete extensionProxyInstance[key];
    }
    Object.assign(extensionProxyInstance, createMockExtensionPageProxy());
    mockExtensionPageProxy = extensionProxyInstance as unknown as IExtensionPageProxy;
    mockSpecBundlerService = createMockSpecBundlerService();
    mockPageRegistry = createMockPageRegistry();
    mockExtensionSessionRegistry = createMockExtensionSessionRegistry();
    tool = new RunSpecTool(
      mockAutomationRunner,
      mockSpecMetadataService,
      mockExtensionSpecRunner,
      {} as ExtensionTaskQueue,
      mockSpecBundlerService,
      mockPageRegistry,
      mockExtensionSessionRegistry,
      path,
      nodeToolFs(),
    );
  });

  it('should have correct tool name', () => {
    expect(RunSpecTool.TOOL_NAME).toBe('run_spec');
  });

  it('should have correct definition', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('run_spec');
    expect(definition.description).toContain('Playwright spec file');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.properties).toHaveProperty('specPath');
    expect(definition.inputSchema.properties).toHaveProperty('keepBrowserOpen');
    expect(definition.inputSchema.required).toContain('specPath');
  });

  it('should execute successfully and return spec results', async () => {
    const mockResult: RunSpecResult = {
      automationId: 'spec-123',
      status: 'completed',
      pageIds: [],
      browserId: null,
      specResult: createMockSpecResult(),
    };
    vi.mocked(mockAutomationRunner.runSpec).mockResolvedValue(mockResult);

    const result = await tool.execute({
      specPath: '/path/to/test.spec.ts',
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeUndefined();

    const parsed = JSON.parse((result.content[0] as { text: string }).text);
    expect(parsed.automationId).toBe('spec-123');
    expect(parsed.status).toBe('completed');
    expect(parsed.specResult).toBeDefined();
    expect(parsed.specResult.passed).toBe(2);
    expect(parsed.message).toBe('Spec completed.');
    expect(result.structuredContent).toEqual({
      outcome: {
        category: 'success',
        failedTests: 0,
        passedTests: 2,
        timings: {
          executionMs: expect.any(Number),
          hooksMs: expect.any(Number),
          totalMs: expect.any(Number),
        },
      },
    });
  });

  it('should mark failed Playwright mode runs as errors', async () => {
    const mockResult: RunSpecResult = {
      automationId: 'spec-failed',
      status: 'failed',
      pageIds: [],
      browserId: null,
      specResult: {
        ...createMockSpecResult(),
        passed: 1,
        failed: 1,
        success: false,
      },
    };
    vi.mocked(mockAutomationRunner.runSpec).mockResolvedValue(mockResult);

    const result = await tool.execute({
      specPath: '/path/to/test.spec.ts',
    });

    expect(result.isError).toBe(true);
    const parsed = JSON.parse((result.content[0] as { text: string }).text);
    expect(parsed.status).toBe('failed');
    expect(parsed.specResult.success).toBe(false);
    expect(result.structuredContent).toEqual({
      outcome: {
        category: 'spec_failure',
        failedTests: 1,
        passedTests: 1,
        timings: {
          executionMs: expect.any(Number),
          hooksMs: expect.any(Number),
          totalMs: expect.any(Number),
        },
      },
    });
  });

  it('should execute with keepBrowserOpen and return pageIds', async () => {
    const mockResult: RunSpecResult = {
      automationId: 'spec-456',
      status: 'completed',
      pageIds: ['page-1'],
      browserId: 'browser-1',
      specResult: createMockSpecResult(),
    };
    vi.mocked(mockAutomationRunner.runSpec).mockResolvedValue(mockResult);

    const result = await tool.execute({
      specPath: '/path/to/test.spec.ts',
      keepBrowserOpen: true,
    });

    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse((result.content[0] as { text: string }).text);
    expect(parsed.status).toBe('completed');
    expect(parsed.pageIds).toContain('page-1');
    expect(parsed.browserId).toBe('browser-1');
    expect(parsed.message).toContain('Browser kept open');
  });

  it('should handle errors gracefully', async () => {
    vi.mocked(mockAutomationRunner.runSpec).mockRejectedValue(new Error('Failed to load spec'));

    const result = await tool.execute({
      specPath: '/path/to/invalid.spec.ts',
    });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Failed to load spec');
  });

  it('should pass browser options to automation runner', async () => {
    const mockResult: RunSpecResult = {
      automationId: 'spec-789',
      status: 'completed',
      pageIds: [],
      browserId: null,
      specResult: createMockSpecResult(),
    };
    vi.mocked(mockAutomationRunner.runSpec).mockResolvedValue(mockResult);

    await tool.execute({
      specPath: '/path/to/test.spec.ts',
      browserType: 'firefox',
      headless: false,
    });

    expect(mockAutomationRunner.runSpec).toHaveBeenCalledWith(
      expect.objectContaining({
        specPath: '/path/to/test.spec.ts',
        browserOptions: expect.objectContaining({
          browserType: 'firefox',
          headless: false,
        }),
      }),
    );
  });

  it('should pass baseURL to browser options', async () => {
    const mockResult: RunSpecResult = {
      automationId: 'spec-base-url',
      status: 'completed',
      pageIds: [],
      browserId: null,
      specResult: createMockSpecResult(),
    };
    vi.mocked(mockAutomationRunner.runSpec).mockResolvedValue(mockResult);

    await tool.execute({
      specPath: '/path/to/test.spec.ts',
      baseURL: 'http://localhost:3004',
    });

    expect(mockAutomationRunner.runSpec).toHaveBeenCalledWith(
      expect.objectContaining({
        specPath: '/path/to/test.spec.ts',
        browserOptions: expect.objectContaining({
          baseURL: 'http://localhost:3004',
        }),
      }),
    );
  });

  it('should pass keepBrowserOpen to automation runner', async () => {
    const mockResult: RunSpecResult = {
      automationId: 'spec-keep-open',
      status: 'completed',
      pageIds: ['page-1'],
      browserId: 'browser-1',
      specResult: createMockSpecResult(),
    };
    vi.mocked(mockAutomationRunner.runSpec).mockResolvedValue(mockResult);

    await tool.execute({
      specPath: '/path/to/test.spec.ts',
      keepBrowserOpen: true,
    });

    expect(mockAutomationRunner.runSpec).toHaveBeenCalledWith(
      expect.objectContaining({
        specPath: '/path/to/test.spec.ts',
        keepBrowserOpen: true,
      }),
    );
  });

  describe('enhanced execution', () => {
    it('should use runSpecEnhanced when testFilter options are provided', async () => {
      const mockResult: RunSpecResult = {
        automationId: 'spec-filtered',
        status: 'completed',
        pageIds: [],
        browserId: null,
        specResult: createMockSpecResult(),
      };
      vi.mocked(mockAutomationRunner.runSpecEnhanced).mockResolvedValue(mockResult);

      await tool.execute({
        specPath: '/path/to/test.spec.ts',
        testName: 'specific test',
      });

      expect(mockAutomationRunner.runSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          specPath: '/path/to/test.spec.ts',
          testFilter: expect.objectContaining({
            testName: 'specific test',
          }),
        }),
      );
      expect(mockAutomationRunner.runSpec).not.toHaveBeenCalled();
    });

    it('should pass testPattern filter to runSpecEnhanced', async () => {
      const mockResult: RunSpecResult = {
        automationId: 'spec-pattern',
        status: 'completed',
        pageIds: [],
        browserId: null,
        specResult: createMockSpecResult(),
      };
      vi.mocked(mockAutomationRunner.runSpecEnhanced).mockResolvedValue(mockResult);

      await tool.execute({
        specPath: '/path/to/test.spec.ts',
        testPattern: 'login.*success',
      });

      expect(mockAutomationRunner.runSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          testFilter: expect.objectContaining({
            testPattern: 'login.*success',
          }),
        }),
      );
    });

    it('should pass onlyMarked filter to runSpecEnhanced', async () => {
      const mockResult: RunSpecResult = {
        automationId: 'spec-only',
        status: 'completed',
        pageIds: [],
        browserId: null,
        specResult: createMockSpecResult(),
      };
      vi.mocked(mockAutomationRunner.runSpecEnhanced).mockResolvedValue(mockResult);

      await tool.execute({
        specPath: '/path/to/test.spec.ts',
        onlyMarked: true,
      });

      expect(mockAutomationRunner.runSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          testFilter: expect.objectContaining({
            onlyMarked: true,
          }),
        }),
      );
    });

    it('should pass describeFilter to runSpecEnhanced', async () => {
      const mockResult: RunSpecResult = {
        automationId: 'spec-describe',
        status: 'completed',
        pageIds: [],
        browserId: null,
        specResult: createMockSpecResult(),
      };
      vi.mocked(mockAutomationRunner.runSpecEnhanced).mockResolvedValue(mockResult);

      await tool.execute({
        specPath: '/path/to/test.spec.ts',
        describeFilter: 'Authentication',
      });

      expect(mockAutomationRunner.runSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          testFilter: expect.objectContaining({
            describeFilter: 'Authentication',
          }),
        }),
      );
    });

    it('should load args from env when loadArgsFromEnv is true', async () => {
      const mockResult: RunSpecResult = {
        automationId: 'spec-env-args',
        status: 'completed',
        pageIds: [],
        browserId: null,
        specResult: createMockSpecResult(),
      };
      vi.mocked(mockAutomationRunner.runSpecEnhanced).mockResolvedValue(mockResult);

      const mockSchema = { parse: vi.fn((data) => data) };
      vi.mocked(mockSpecMetadataService.extractSpecMetadata).mockResolvedValue({
        argsSchema: mockSchema,
        envPrefix: 'SPEC_LOGIN_',
        hasDynamicArgs: true,
      });
      vi.mocked(mockSpecMetadataService.parseArgsFromEnv).mockReturnValue({
        username: 'testuser',
        password: 'testpass',
      });

      await tool.execute({
        specPath: '/path/to/test.spec.ts',
        loadArgsFromEnv: true,
      });

      expect(mockSpecMetadataService.extractSpecMetadata).toHaveBeenCalledWith('/path/to/test.spec.ts');
      expect(mockSpecMetadataService.parseArgsFromEnv).toHaveBeenCalledWith(mockSchema, 'SPEC_LOGIN_');
      expect(mockAutomationRunner.runSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          specArgs: expect.objectContaining({
            username: 'testuser',
            password: 'testpass',
          }),
        }),
      );
    });

    it('should merge specArgs with env args when both provided', async () => {
      const mockResult: RunSpecResult = {
        automationId: 'spec-merged-args',
        status: 'completed',
        pageIds: [],
        browserId: null,
        specResult: createMockSpecResult(),
      };
      vi.mocked(mockAutomationRunner.runSpecEnhanced).mockResolvedValue(mockResult);

      const mockSchema = { parse: vi.fn((data) => data) };
      vi.mocked(mockSpecMetadataService.extractSpecMetadata).mockResolvedValue({
        argsSchema: mockSchema,
        envPrefix: 'SPEC_',
        hasDynamicArgs: true,
      });
      vi.mocked(mockSpecMetadataService.parseArgsFromEnv).mockReturnValue({
        fromEnv: 'envValue',
        override: 'envOverride',
      });

      await tool.execute({
        specPath: '/path/to/test.spec.ts',
        loadArgsFromEnv: true,
        specArgs: { fromInput: 'inputValue', override: 'inputOverride' },
      });

      expect(mockAutomationRunner.runSpecEnhanced).toHaveBeenCalledWith(
        expect.objectContaining({
          specArgs: expect.objectContaining({
            fromEnv: 'envValue',
            fromInput: 'inputValue',
            override: 'inputOverride',
          }),
        }),
      );
    });
  });

  describe('definition schema', () => {
    it('should include all new filter properties in schema', () => {
      const definition = tool.getDefinition();
      const properties = definition.inputSchema.properties;

      expect(properties).toHaveProperty('testName');
      expect(properties).toHaveProperty('testPattern');
      expect(properties).toHaveProperty('onlyMarked');
      expect(properties).toHaveProperty('describeFilter');
      expect(properties).toHaveProperty('specArgs');
      expect(properties).toHaveProperty('loadArgsFromEnv');
    });

    it('should include extension mode properties in schema', () => {
      const definition = tool.getDefinition();
      const properties = definition.inputSchema.properties;

      expect(properties).toHaveProperty('mode');
      expect(properties).toHaveProperty('browserId');
      expect(properties).toHaveProperty('pageId');
    });
  });

  describe('extension mode execution', () => {
    it('should return error when pageId is missing in extension mode', async () => {
      const result = await tool.execute({
        specPath: '/path/to/test.spec.ts',
        mode: 'extension',
        browserId: 'browser-1',
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain('pageId and browserId are required');
    });

    it('should return error when browserId is missing in extension mode', async () => {
      const result = await tool.execute({
        specPath: '/path/to/test.spec.ts',
        mode: 'extension',
        pageId: 'page-1',
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain('pageId and browserId are required');
    });

    it('should execute via extension spec runner when mode is extension', async () => {
      const mockExtensionResult: ExtensionSpecExecutionResult = {
        specPath: '/path/to/test.spec.ts',
        sessionId: 'ext-spec-123',
        success: true,
        outcome: 'completed',
        discoveredTests: 2,
        totalTests: 2,
        passed: 2,
        failed: 0,
        duration: 300,
        handoffOccurred: false,
        testResults: [
          { title: 'test 1', fullTitle: 'Suite > test 1', passed: true, error: null, duration: 100 },
          { title: 'test 2', fullTitle: 'Suite > test 2', passed: true, error: null, duration: 150 },
        ],
      };
      vi.mocked(mockExtensionSpecRunner.executeSpec).mockResolvedValue(mockExtensionResult);

      const result = await tool.execute({
        specPath: '/path/to/test.spec.ts',
        mode: 'extension',
        browserId: 'browser-1',
        pageId: 'page-1',
      });

      expect(mockExtensionPageProxy.setTarget).toHaveBeenCalledWith('page-1', 'browser-1');
      expect(mockExtensionSpecRunner.executeSpec).toHaveBeenCalledWith(
        expect.objectContaining({
          specPath: '/path/to/test.spec.ts',
        }),
      );
      expect(result.isError).toBeFalsy();

      const parsed = JSON.parse((result.content[0] as { text: string }).text);
      expect(parsed.status).toBe('completed');
      expect(parsed.passed).toBe(2);
    });

    it('should return error result when extension spec fails', async () => {
      const mockExtensionResult: ExtensionSpecExecutionResult = {
        specPath: '/path/to/test.spec.ts',
        sessionId: 'ext-spec-456',
        success: false,
        outcome: 'failed',
        discoveredTests: 2,
        totalTests: 2,
        passed: 1,
        failed: 1,
        duration: 200,
        handoffOccurred: false,
        testResults: [
          { title: 'test 1', fullTitle: 'Suite > test 1', passed: true, error: null, duration: 100 },
          { title: 'test 2', fullTitle: 'Suite > test 2', passed: false, error: 'Assertion failed', duration: 100 },
        ],
      };
      vi.mocked(mockExtensionSpecRunner.executeSpec).mockResolvedValue(mockExtensionResult);

      const result = await tool.execute({
        specPath: '/path/to/test.spec.ts',
        mode: 'extension',
        browserId: 'browser-1',
        pageId: 'page-1',
      });

      expect(result.isError).toBe(true);
      const parsed = JSON.parse((result.content[0] as { text: string }).text);
      expect(parsed.status).toBe('failed');
      expect(parsed.failed).toBe(1);
    });

    it('remaps one stale page before extension execution', async () => {
      vi.mocked(mockPageRegistry.get).mockReturnValue(undefined);
      vi.mocked(mockPageRegistry.findByBrowser).mockReturnValue([createExtensionPageEntry({ id: 'page-recovered' })]);
      vi.mocked(mockExtensionSpecRunner.executeSpec).mockResolvedValue({
        specPath: '/path/to/test.spec.ts',
        sessionId: 'ext-spec-recovered',
        success: true,
        outcome: 'completed',
        discoveredTests: 1,
        totalTests: 1,
        passed: 1,
        failed: 0,
        duration: 10,
        handoffOccurred: false,
        testResults: [],
      });

      const result = await tool.execute({
        specPath: '/path/to/test.spec.ts',
        mode: 'extension',
        browserId: 'browser-1',
        pageId: 'page-stale',
      });

      expect(result.isError).toBeFalsy();
      expect(mockExtensionPageProxy.setTarget).toHaveBeenCalledWith('page-recovered', 'browser-1');
      const parsed = JSON.parse((result.content[0] as { text: string }).text);
      expect(parsed.preflight).toMatchObject({
        requestedPageId: 'page-stale',
        pageId: 'page-recovered',
        remapped: true,
      });
    });

    it('returns incomplete when the extension heartbeat is stale', async () => {
      vi.mocked(mockExtensionSessionRegistry.getSessionByBrowserId).mockReturnValue({
        id: 'session-stale',
        browserId: 'browser-1',
        createdAt: new Date(0),
        lastHeartbeatAt: new Date(0),
        controlMode: 'manual',
        handoffRequested: false,
      });

      const result = await tool.execute({
        specPath: '/path/to/test.spec.ts',
        mode: 'extension',
        browserId: 'browser-1',
        pageId: 'page-1',
      });

      expect(result.isError).toBe(true);
      const parsed = JSON.parse((result.content[0] as { text: string }).text);
      expect(parsed).toMatchObject({
        status: 'incomplete',
        code: 'BROWSER_EXTENSION_SESSION_STALE',
      });
      expect(mockExtensionSpecRunner.executeSpec).not.toHaveBeenCalled();
    });

    it('returns incomplete when the requested extension page belongs to another agent', async () => {
      vi.mocked(mockPageRegistry.get).mockReturnValue(createExtensionPageEntry({ ownerId: 'agent-other' }));

      const result = await runWithOwner('agent-current', () =>
        tool.execute({
          specPath: '/path/to/test.spec.ts',
          mode: 'extension',
          browserId: 'browser-1',
          pageId: 'page-1',
        }),
      );

      expect(result.isError).toBe(true);
      const parsed = JSON.parse((result.content[0] as { text: string }).text);
      expect(parsed).toMatchObject({
        status: 'incomplete',
        code: 'BROWSER_EXTENSION_PAGE_OWNERSHIP_MISMATCH',
      });
      expect(mockExtensionSpecRunner.executeSpec).not.toHaveBeenCalled();
    });
  });
});
