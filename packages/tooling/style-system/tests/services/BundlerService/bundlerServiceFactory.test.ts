/**
 * BundlerServiceFactory Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test factory pattern, caching, custom service loading
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import type { ChildProcess } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BaseBundlerService,
  DevServerResult,
  PrerenderResult,
  ServeComponentResult,
} from '../../../src/services/BundlerService';

const DEFAULT_MOCK_ID = 'mock';
const MOCK_DEV_SERVER_PORT = 3000;
const MOCK_DEV_SERVER_URL = 'http://localhost:3000';
const MOCK_COMPONENT_URL = 'http://localhost:3000/component';
const MOCK_PRERENDER_HTML_PATH = '/tmp/component.html';
const VITE_REACT_BUNDLER_KEY = 'vite-react';
const UNKNOWN_BUNDLER_KEY = 'unknown-bundler';
const CUSTOM_BUNDLER_KEY = 'custom-bundler';
const CUSTOM_BUNDLER_ID = 'custom';
const OVERRIDE_BUNDLER_ID = 'override';
const EMPTY_BUNDLER_KEY = '';
const EMPTY_KEY_BUNDLER_ID = 'empty-key';
const TEST_FRAMEWORK_ID = 'test';
const THROWING_BUNDLER_KEY = 'throwing-bundler';
const FACTORY_ERROR_MESSAGE = 'Factory error';
const WHITESPACE_BUNDLER_KEY = '   ';
const NONEXISTENT_CUSTOM_SERVICE_PATH = 'path/to/nonexistent-service.ts';

/**
 * Creates a mock bundler service with all required methods properly typed
 */
function createMockBundlerService(
  overrides: Partial<{
    bundlerId: string;
    frameworkId: string;
  }> = {},
): BaseBundlerService {
  const { bundlerId = DEFAULT_MOCK_ID, frameworkId = DEFAULT_MOCK_ID } = overrides;
  return {
    config: {},
    getBundlerId: vi.fn(() => bundlerId),
    getFrameworkId: vi.fn(() => frameworkId),
    startDevServer: vi.fn((): Promise<DevServerResult> =>
      Promise.resolve({
        url: MOCK_DEV_SERVER_URL,
        port: MOCK_DEV_SERVER_PORT,
      }),
    ),
    serveComponent: vi.fn((): Promise<ServeComponentResult> => Promise.resolve({ url: MOCK_COMPONENT_URL })),
    prerenderComponent: vi.fn((): Promise<PrerenderResult> =>
      Promise.resolve({ htmlFilePath: MOCK_PRERENDER_HTML_PATH }),
    ),
    isServerRunning: vi.fn(() => false),
    getServerUrl: vi.fn(() => null),
    getServerPort: vi.fn(() => null),
    getCurrentAppPath: vi.fn(() => null),
    cleanup: vi.fn((): Promise<void> => Promise.resolve()),
  } as unknown as BaseBundlerService;
}

const { mockViteService, MockChildBundlerService, mockWorkspaceRoot } = vi.hoisted(() => {
  const mockService = {
    getBundlerId: vi.fn(() => 'vite'),
    getFrameworkId: vi.fn(() => 'react'),
    startDevServer: vi.fn(),
    serveComponent: vi.fn(),
    prerenderComponent: vi.fn(),
    isServerRunning: vi.fn(() => false),
    getServerUrl: vi.fn(() => null),
    getServerPort: vi.fn(() => null),
    getCurrentAppPath: vi.fn(() => null),
    cleanup: vi.fn(),
  };

  const MockChildBundlerService = vi.fn(function (
    _bundler?: string,
    workspaceRoot?: string,
    launch?: (entry: URL) => ChildProcess,
  ) {
    return workspaceRoot || launch ? { ...mockService } : mockService;
  });

  return {
    mockViteService: mockService,
    MockChildBundlerService,
    mockWorkspaceRoot: '/mock/workspace',
  };
});

// Mock dependencies before importing
vi.mock('../../../src/utils/log', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../../src/utils/TemplatesManagerService', () => ({
  TemplatesManagerService: {
    getWorkspaceRoot: vi.fn(async (): Promise<string> => mockWorkspaceRoot),
  },
}));

// Spread the real module so its other exports stay in sync; only the workspace
// config read is faked.
vi.mock('../../../src/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/config')>()),
  getBundlerConfig: vi.fn(),
}));

vi.mock('../../../src/services/BundlerService/ChildBundlerService', () => ({
  ChildBundlerService: MockChildBundlerService,
}));

import { createNodeStyleSystemHost } from '../../../src/bin/nodeHost';
import { getBundlerConfig, StyleSystemConfigLoader } from '../../../src/config';
import { TemplatesManagerService } from '../../../src/utils/TemplatesManagerService';
import {
  bundlerRegistry,
  createDefaultBundlerService,
  getBundlerService,
  getBundlerServiceFromConfig,
  registerBundlerService,
  resetBundlerServiceCache,
} from '../../../src/services/BundlerService/BundlerServiceFactory';

const builtinRegistry = new Map(bundlerRegistry);

describe('BundlerServiceFactory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetBundlerServiceCache();
    bundlerRegistry.clear();
    for (const [key, factory] of builtinRegistry) bundlerRegistry.set(key, factory);
  });

  describe('createDefaultBundlerService', () => {
    it('should cache the default child proxy for standalone callers', () => {
      const result = createDefaultBundlerService();

      expect(result).toBe(mockViteService);
      expect(createDefaultBundlerService()).toBe(result);
      expect(MockChildBundlerService).toHaveBeenCalledExactlyOnceWith('vite-react');
    });

    it('should create independent owner proxies with the explicit workspace root and injected launcher', () => {
      const launch = vi.fn((_entry: URL): ChildProcess => {
        throw new Error('must stay lazy');
      });
      const first = createDefaultBundlerService(mockWorkspaceRoot, launch);
      const second = createDefaultBundlerService(mockWorkspaceRoot, launch);

      expect(first).not.toBe(second);
      expect(first).not.toBe(createDefaultBundlerService());
      expect(MockChildBundlerService).toHaveBeenNthCalledWith(1, 'vite-react', mockWorkspaceRoot, launch);
      expect(MockChildBundlerService).toHaveBeenNthCalledWith(2, 'vite-react', mockWorkspaceRoot, launch);
      expect(launch).not.toHaveBeenCalled();
    });
  });

  describe('bundlerRegistry', () => {
    it('should have vite-react registered by default', () => {
      expect(bundlerRegistry.has(VITE_REACT_BUNDLER_KEY)).toBe(true);
    });
  });

  describe('getBundlerService', () => {
    it.each(['vite-react', 'vite-react-native', UNKNOWN_BUNDLER_KEY])(
      'should forward explicit owner root and launcher for %s',
      (key) => {
        const launch = vi.fn((_entry: URL): ChildProcess => {
          throw new Error('must stay lazy');
        });
        getBundlerService(key, mockWorkspaceRoot, launch);
        expect(MockChildBundlerService).toHaveBeenCalledExactlyOnceWith(
          key === 'vite-react-native' ? 'vite-react-native' : 'vite-react',
          mockWorkspaceRoot,
          launch,
        );
        expect(launch).not.toHaveBeenCalled();
      },
    );

    it('should return registered bundler service by key', () => {
      const result = getBundlerService(VITE_REACT_BUNDLER_KEY);

      expect(result).toBe(mockViteService);
    });

    it('should fall back to default bundler for unknown key', () => {
      const result = getBundlerService(UNKNOWN_BUNDLER_KEY);

      expect(result).toBe(mockViteService);
    });
  });

  describe('registerBundlerService', () => {
    it('should register a custom bundler service factory', () => {
      const customService = createMockBundlerService({
        bundlerId: CUSTOM_BUNDLER_ID,
        frameworkId: CUSTOM_BUNDLER_ID,
      });
      const customFactory = vi.fn(() => customService);

      registerBundlerService(CUSTOM_BUNDLER_KEY, customFactory);
      const launch = vi.fn((_entry: URL): ChildProcess => {
        throw new Error('must stay lazy');
      });
      const result = getBundlerService(CUSTOM_BUNDLER_KEY, mockWorkspaceRoot, launch);

      expect(result).toBe(customService);
      expect(customFactory).toHaveBeenCalledExactlyOnceWith();
    });

    it('should allow overriding existing bundler', () => {
      const customService = createMockBundlerService({
        bundlerId: OVERRIDE_BUNDLER_ID,
        frameworkId: OVERRIDE_BUNDLER_ID,
      });
      const customFactory = vi.fn(() => customService);

      registerBundlerService(VITE_REACT_BUNDLER_KEY, customFactory);
      const result = getBundlerService(VITE_REACT_BUNDLER_KEY);

      expect(result).toBe(customService);
    });
  });

  describe('getBundlerServiceFromConfig', () => {
    it('should use the explicit owner root and loader instead of ambient config or the standalone cache', async () => {
      const ownerRoot = '/owner/workspace';
      const loader = new StyleSystemConfigLoader(ownerRoot);
      const loadRoot = vi.spyOn(loader, 'loadRoot').mockResolvedValue({ root: true });
      vi.mocked(getBundlerConfig).mockResolvedValue(undefined);
      const standalone = await getBundlerServiceFromConfig();
      const owned = await getBundlerServiceFromConfig({ workspaceRoot: ownerRoot, configLoader: loader });
      const anotherOwned = await getBundlerServiceFromConfig({ workspaceRoot: ownerRoot, configLoader: loader });

      expect(owned).not.toBe(standalone);
      expect(anotherOwned).not.toBe(owned);
      expect(loadRoot).toHaveBeenCalledTimes(2);
      expect(getBundlerConfig).toHaveBeenCalledTimes(1);
      expect(TemplatesManagerService.getWorkspaceRoot).not.toHaveBeenCalled();
      expect(MockChildBundlerService).toHaveBeenNthCalledWith(1, 'vite-react', ownerRoot, undefined);
      expect(MockChildBundlerService).toHaveBeenNthCalledWith(2, 'vite-react', ownerRoot, undefined);
    });

    it('should validate custom service paths against the explicit root and use the owner fallback', async () => {
      const ownerRoot = '/owner/workspace';
      const loader = new StyleSystemConfigLoader(ownerRoot, undefined, createNodeStyleSystemHost());
      vi.spyOn(loader, 'loadRoot').mockResolvedValue({ root: true, bundler: { customService: '../outside.ts' } });
      const customDefault = createMockBundlerService();
      const defaultFactory = vi.fn(() => customDefault);

      const result = await getBundlerServiceFromConfig({
        workspaceRoot: ownerRoot,
        configLoader: loader,
        defaultFactory,
      });

      expect(result).toBe(customDefault);
      expect(defaultFactory).toHaveBeenCalledExactlyOnceWith();
      expect(TemplatesManagerService.getWorkspaceRoot).not.toHaveBeenCalled();
      expect(getBundlerConfig).not.toHaveBeenCalled();
      expect(MockChildBundlerService).not.toHaveBeenCalled();
    });

    it('should return cached service on subsequent calls', async () => {
      vi.mocked(getBundlerConfig).mockResolvedValue(undefined);

      const result1 = await getBundlerServiceFromConfig();
      const result2 = await getBundlerServiceFromConfig();

      expect(result1).toBe(result2);
      expect(getBundlerConfig).toHaveBeenCalledTimes(1);
    });

    it('should return default service when no custom service is configured', async () => {
      vi.mocked(getBundlerConfig).mockResolvedValue(undefined);

      const result = await getBundlerServiceFromConfig();

      expect(result).toBe(mockViteService);
    });

    it('should return default service when bundler config has no customService', async () => {
      vi.mocked(getBundlerConfig).mockResolvedValue({});

      const result = await getBundlerServiceFromConfig();

      expect(result).toBe(mockViteService);
    });

    it('should fall back to default service when custom service import fails', async () => {
      vi.mocked(getBundlerConfig).mockResolvedValue({
        customService: NONEXISTENT_CUSTOM_SERVICE_PATH,
      });

      const result = await getBundlerServiceFromConfig({ host: createNodeStyleSystemHost() });

      expect(result).toBe(mockViteService);
    });

    it('should reset cache correctly', async () => {
      vi.mocked(getBundlerConfig).mockResolvedValue(undefined);

      await getBundlerServiceFromConfig();
      resetBundlerServiceCache();

      // After reset, getBundlerConfig should be called again
      await getBundlerServiceFromConfig();

      expect(getBundlerConfig).toHaveBeenCalledTimes(2);
    });
  });

  describe('resetBundlerServiceCache', () => {
    it('should clear cached bundler service', async () => {
      vi.mocked(getBundlerConfig).mockResolvedValue(undefined);

      await getBundlerServiceFromConfig();
      expect(getBundlerConfig).toHaveBeenCalledTimes(1);

      resetBundlerServiceCache();
      await getBundlerServiceFromConfig();

      expect(getBundlerConfig).toHaveBeenCalledTimes(2);
    });
  });

  describe('edge cases', () => {
    it('should handle empty string bundler key by falling back to default', () => {
      const result = getBundlerService(EMPTY_BUNDLER_KEY);

      expect(result).toBe(mockViteService);
    });

    it('should handle registering bundler with empty string key', () => {
      const customService = createMockBundlerService({
        bundlerId: EMPTY_KEY_BUNDLER_ID,
        frameworkId: TEST_FRAMEWORK_ID,
      });
      const customFactory = vi.fn(() => customService);

      registerBundlerService(EMPTY_BUNDLER_KEY, customFactory);
      const result = getBundlerService(EMPTY_BUNDLER_KEY);

      expect(result).toBe(customService);
    });

    it('should handle factory that throws error by propagating the error', () => {
      const throwingFactory = vi.fn(() => {
        throw new Error(FACTORY_ERROR_MESSAGE);
      });

      registerBundlerService(THROWING_BUNDLER_KEY, throwingFactory);

      expect(() => getBundlerService(THROWING_BUNDLER_KEY)).toThrow(FACTORY_ERROR_MESSAGE);
    });

    it('should handle concurrent calls to getBundlerServiceFromConfig', async () => {
      vi.mocked(getBundlerConfig).mockResolvedValue(undefined);

      const [result1, result2, result3] = await Promise.all([
        getBundlerServiceFromConfig(),
        getBundlerServiceFromConfig(),
        getBundlerServiceFromConfig(),
      ]);

      expect(result1).toBe(result2);
      expect(result2).toBe(result3);
    });

    it('should handle whitespace-only bundler key', () => {
      const result = getBundlerService(WHITESPACE_BUNDLER_KEY);

      expect(result).toBe(mockViteService);
    });
  });
});
