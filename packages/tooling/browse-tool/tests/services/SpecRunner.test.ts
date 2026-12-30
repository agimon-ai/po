/**
 * SpecRunner Tests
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

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Browser, BrowserContext, Page } from 'playwright';
import playwright from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeTestInfoFs } from '../../src/container/index';
import type { ISpecBundlerService } from '../../src/services/SpecBundlerService';
import { SpecRunner } from '../../src/services/SpecRunner';
import { getCollectedSuite, initCollector, resetCollector, test } from '../../src/stubs/playwright-test';

vi.mock('playwright', async (importOriginal) => {
  const actual = await importOriginal<typeof import('playwright')>();
  const mockPage = {} as Page;
  const mockContext = {
    newPage: vi.fn().mockResolvedValue(mockPage),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as BrowserContext;
  const mockBrowser = {
    newContext: vi.fn().mockResolvedValue(mockContext),
    close: vi.fn().mockResolvedValue(undefined),
    contexts: vi.fn().mockReturnValue([]),
  } as unknown as Browser;

  return {
    ...actual,
    default: {
      ...actual,
      chromium: {
        ...actual.chromium,
        launch: vi.fn().mockResolvedValue(mockBrowser),
      },
    },
  };
});

const createMockBundlerService = (): ISpecBundlerService => ({
  bundle: vi.fn().mockImplementation(async (specPath: string) => ({
    outputPath: specPath,
    cleanup: vi.fn().mockResolvedValue(undefined),
  })),
  bundleWithHooks: vi.fn().mockImplementation(async ({ specPath }: { specPath: string }) => ({
    outputPath: specPath,
    cleanup: vi.fn().mockResolvedValue(undefined),
  })),
});

const fixturePath = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

it('keeps a spec process charged through handoff until disconnect', async () => {
  const release = vi.fn();
  let disconnect: (() => void) | undefined;
  const { default: playwright } = await import('playwright');
  const browser = await playwright.chromium.launch();
  Object.assign(browser, {
    isConnected: () => true,
    once: (event: string, listener: () => void) => {
      if (event === 'disconnected') disconnect = listener;
    },
  });
  const runner = new SpecRunner(createMockBundlerService(), { acquire: async () => release }, path, nodeTestInfoFs());
  const result = await runner.executeSpec({
    sessionId: 'handoff',
    specPath: fixturePath('compat-use-spec.ts'),
    keepBrowserOpen: true,
  });
  expect(result.browser).toBe(browser);
  expect(release).not.toHaveBeenCalled();
  disconnect?.();
  expect(release).toHaveBeenCalledOnce();
});

describe('PlaywrightTestStub Collector', () => {
  beforeEach(() => {
    resetCollector();
  });

  describe('initCollector()', () => {
    it('should set spec path in collected suite', () => {
      initCollector('/path/to/spec.ts');
      const suite = getCollectedSuite();

      expect(suite.specPath).toBe('/path/to/spec.ts');
    });

    it('should reset collector state', () => {
      initCollector('/path/to/spec1.ts');
      test('test1', async () => {
        // Empty test for collector validation
      });
      let suite = getCollectedSuite();
      expect(suite.testCount).toBe(1);

      initCollector('/path/to/spec2.ts');
      suite = getCollectedSuite();

      expect(suite.specPath).toBe('/path/to/spec2.ts');
      expect(suite.testCount).toBe(0);
    });
  });

  describe('test()', () => {
    it('should collect a single test', () => {
      initCollector('/test.ts');
      const testFn = vi.fn();
      test('should work', testFn);

      const suite = getCollectedSuite();

      expect(suite.testCount).toBe(1);
      expect(suite.allTests[0].title).toBe('should work');
      expect(suite.allTests[0].fullTitle).toBe('should work');
    });

    it('should collect multiple tests in order', () => {
      initCollector('/test.ts');
      test('first test', async () => {
        // Empty test
      });
      test('second test', async () => {
        // Empty test
      });
      test('third test', async () => {
        // Empty test
      });

      const suite = getCollectedSuite();

      expect(suite.testCount).toBe(3);
      expect(suite.allTests[0].title).toBe('first test');
      expect(suite.allTests[1].title).toBe('second test');
      expect(suite.allTests[2].title).toBe('third test');
    });
  });

  describe('test.describe()', () => {
    it('should group tests under describe block', () => {
      initCollector('/test.ts');
      test.describe('User Login', () => {
        test('should login successfully', async () => {
          // Empty test
        });
        test('should show error on invalid credentials', async () => {
          // Empty test
        });
      });

      const suite = getCollectedSuite();

      expect(suite.testCount).toBe(2);
      expect(suite.allTests[0].fullTitle).toBe('User Login > should login successfully');
      expect(suite.allTests[1].fullTitle).toBe('User Login > should show error on invalid credentials');
    });

    it('should support nested describe blocks', () => {
      initCollector('/test.ts');
      test.describe('Auth', () => {
        test.describe('Login', () => {
          test('should work', async () => {
            // Empty test
          });
        });
      });

      const suite = getCollectedSuite();

      expect(suite.testCount).toBe(1);
      expect(suite.allTests[0].fullTitle).toBe('Auth > Login > should work');
    });
  });

  describe('test.beforeEach() and test.afterEach()', () => {
    it('should wrap test with beforeEach hook', async () => {
      initCollector('/test.ts');
      const order: string[] = [];

      test.beforeEach(async () => {
        order.push('beforeEach');
      });

      test('test', async () => {
        order.push('test');
      });

      const suite = getCollectedSuite();
      const mockFixtures = {
        page: {} as Page,
        context: {} as BrowserContext,
        browser: {} as Browser,
      };

      await suite.allTests[0].fn(mockFixtures);

      expect(order).toEqual(['beforeEach', 'test']);
    });

    it('should wrap test with afterEach hook', async () => {
      initCollector('/test.ts');
      const order: string[] = [];

      test.afterEach(async () => {
        order.push('afterEach');
      });

      test('test', async () => {
        order.push('test');
      });

      const suite = getCollectedSuite();
      const mockFixtures = {
        page: {} as Page,
        context: {} as BrowserContext,
        browser: {} as Browser,
      };

      await suite.allTests[0].fn(mockFixtures);

      expect(order).toEqual(['test', 'afterEach']);
    });

    it('should execute hooks in correct order: beforeEach -> test -> afterEach', async () => {
      initCollector('/test.ts');
      const order: string[] = [];

      test.beforeEach(async () => {
        order.push('beforeEach');
      });

      test.afterEach(async () => {
        order.push('afterEach');
      });

      test('test', async () => {
        order.push('test');
      });

      const suite = getCollectedSuite();
      const mockFixtures = {
        page: {} as Page,
        context: {} as BrowserContext,
        browser: {} as Browser,
      };

      await suite.allTests[0].fn(mockFixtures);

      expect(order).toEqual(['beforeEach', 'test', 'afterEach']);
    });

    it('should inherit parent describe hooks', async () => {
      initCollector('/test.ts');
      const order: string[] = [];

      test.describe('Suite', () => {
        test.beforeEach(async () => {
          order.push('parent-beforeEach');
        });

        test.describe('Nested', () => {
          test.beforeEach(async () => {
            order.push('child-beforeEach');
          });

          test('test', async () => {
            order.push('test');
          });
        });
      });

      const suite = getCollectedSuite();
      const mockFixtures = {
        page: {} as Page,
        context: {} as BrowserContext,
        browser: {} as Browser,
      };

      await suite.allTests[0].fn(mockFixtures);

      expect(order).toEqual(['parent-beforeEach', 'child-beforeEach', 'test']);
    });
  });

  describe('getCollectedSuite()', () => {
    it('should reset collector after retrieval', () => {
      initCollector('/test.ts');
      test('test1', async () => {
        // Empty test for retrieval validation
      });

      const suite1 = getCollectedSuite();
      expect(suite1.testCount).toBe(1);

      const suite2 = getCollectedSuite();
      expect(suite2.testCount).toBe(0);
    });
  });
});

describe('SpecRunner', () => {
  let specRunner: SpecRunner;
  let mockBundler: ISpecBundlerService;

  beforeEach(() => {
    mockBundler = createMockBundlerService();
    specRunner = new SpecRunner(mockBundler, undefined, path, nodeTestInfoFs());
    vi.restoreAllMocks();
    resetCollector();
  });

  describe('executeSpec()', () => {
    it('should pass attachment-compatible testInfo to tests and hooks', async () => {
      initCollector('/test-info.ts');
      test.beforeEach(async (_fixtures, testInfo) => {
        await testInfo.attach('hook-note', {
          body: 'hook evidence',
          contentType: 'text/plain',
        });
      });
      test('attachment test', async (_fixtures, testInfo) => {
        await testInfo.attach('test-note', {
          body: 'test evidence',
          contentType: 'text/plain',
        });
      });
      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpec({
        specPath: '/test-info.ts',
        sessionId: 'test-info-session',
      });

      expect(result.success).toBe(true);
      expect(result.testResults[0].attachments).toEqual([
        expect.objectContaining({ name: 'hook-note', contentType: 'text/plain' }),
        expect.objectContaining({ name: 'test-note', contentType: 'text/plain' }),
      ]);
    });

    it('should execute tests and return results', async () => {
      initCollector('/test.ts');
      test('passing test', async () => {
        // Test execution
      });
      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpec({
        specPath: '/test.ts',
        sessionId: 'test-session',
      });

      expect(result.success).toBe(true);
      expect(result.totalTests).toBe(1);
      expect(result.passed).toBe(1);
      expect(result.failed).toBe(0);
    });

    it('should track failed tests', async () => {
      initCollector('/test.ts');
      test('failing test', async () => {
        throw new Error('Test failed');
      });

      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpec({
        specPath: '/test.ts',
        sessionId: 'test-session',
      });

      expect(result.success).toBe(false);
      expect(result.totalTests).toBe(1);
      expect(result.passed).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.testResults[0].error).toBe('Test failed');
    });

    it('should track mixed pass/fail results', async () => {
      initCollector('/test.ts');
      test('passing test', async () => {
        // Passing test
      });
      test('failing test', async () => {
        throw new Error('Failed');
      });
      test('another passing test', async () => {
        // Another passing test
      });

      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpec({
        specPath: '/test.ts',
        sessionId: 'test-session',
      });

      expect(result.success).toBe(false);
      expect(result.totalTests).toBe(3);
      expect(result.passed).toBe(2);
      expect(result.failed).toBe(1);
    });

    it('should measure test duration', async () => {
      initCollector('/test.ts');
      test('slow test', async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpec({
        specPath: '/test.ts',
        sessionId: 'test-session',
      });

      expect(result.testResults[0].duration).toBeGreaterThanOrEqual(40);
      expect(result.duration).toBeGreaterThanOrEqual(40);
    });

    it('should keep the test context open when keepBrowserOpen is true', async () => {
      initCollector('/test.ts');
      test('passing test', async () => {
        // Test execution
      });

      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpec({
        specPath: '/test.ts',
        sessionId: 'test-session',
        keepBrowserOpen: true,
      });

      expect(result.success).toBe(true);
      expect(result.keptPages).toBeDefined();
      expect(result.browser).toBeDefined();
    });

    it('should collect describe.configure serial mode from a real fixture spec', async () => {
      const suite = await specRunner.loadSpec(fixturePath('compat-serial-spec.ts'));

      expect(suite.allTests[0].config.mode).toBe('serial');
      expect(suite.allTests[0].serialScopeId).toBeDefined();
      expect(suite.root.children[0].config.mode).toBe('serial');
    });

    it('should honor serial describes by skipping later tests after a failure', async () => {
      initCollector('/serial.ts');
      const executionOrder: string[] = [];

      test.describe('Serial suite', () => {
        test.describe.configure({ mode: 'serial' });

        test('first test', async () => {
          executionOrder.push('first');
          throw new Error('boom');
        });

        test('second test', async () => {
          executionOrder.push('second');
        });
      });

      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpec({
        specPath: '/serial.ts',
        sessionId: 'serial-session',
      });

      expect(result.success).toBe(false);
      expect(result.passed).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.testResults[0].passed).toBe(false);
      expect(result.testResults[1].passed).toBe(true);
      expect(result.testResults[1].duration).toBe(0);
      expect(executionOrder).toEqual(['first']);
    });

    it.each(['executeSpec', 'executeSpecEnhanced'] as const)(
      'preserves the original %s failure and reports redacted cleanup warnings',
      async (method) => {
        const closeContext = vi.fn().mockRejectedValue(new Error('private context details'));
        const closeBrowser = vi.fn().mockRejectedValue(new Error('private browser details'));
        const warn = vi.fn();
        const loggedRunner = new SpecRunner(createMockBundlerService(), undefined, path, nodeTestInfoFs(), undefined, {
          warn,
        });
        vi.mocked(playwright.chromium.launch).mockResolvedValueOnce({
          contexts: () => [{ close: closeContext }],
          close: closeBrowser,
        } as unknown as Browser);
        const load = vi.spyOn(loggedRunner, 'loadSpec').mockRejectedValueOnce(new Error('fixture failure'));
        try {
          const result = await loggedRunner[method]({ specPath: 'fixture.ts', sessionId: 'cleanup' });
          expect(result.testResults[0].error).toBe('fixture failure');
          expect(result.warnings).toEqual([
            'Could not confirm browser context cleanup.',
            'Could not confirm browser cleanup.',
          ]);
          expect(closeBrowser).toHaveBeenCalledOnce();
          expect(warn).toHaveBeenCalledWith('[SpecRunner] Could not confirm browser context cleanup.', {
            errorKind: 'Error',
          });
          expect(JSON.stringify(warn.mock.calls)).not.toContain('private context details');
          expect(JSON.stringify(warn.mock.calls)).not.toContain('private browser details');
        } finally {
          load.mockRestore();
        }
      },
    );

    it('should apply viewport from test.use when creating the context', async () => {
      const mockPage = {} as Page;
      const mockContext = {
        newPage: vi.fn().mockResolvedValue(mockPage),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as BrowserContext;
      const newContext = vi.fn().mockResolvedValue(mockContext);
      const customBrowser = { newContext, close: vi.fn(), contexts: vi.fn().mockReturnValue([]) } as unknown as Browser;
      vi.mocked(playwright.chromium.launch).mockResolvedValue(customBrowser);

      const result = await specRunner.executeSpec({
        specPath: fixturePath('compat-use-spec.ts'),
        sessionId: 'viewport-session',
      });

      expect(result.success).toBe(true);
      expect(newContext).toHaveBeenCalledWith(
        expect.objectContaining({
          viewport: { width: 1280, height: 720 },
        }),
      );
    });

    it('should honor mixed extend() plus use() overrides from a real fixture spec', async () => {
      const mockPage = {} as Page;
      const mockContext = {
        newPage: vi.fn().mockResolvedValue(mockPage),
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as BrowserContext;
      const newContext = vi.fn().mockResolvedValue(mockContext);
      const customBrowser = { newContext, close: vi.fn(), contexts: vi.fn().mockReturnValue([]) } as unknown as Browser;
      vi.mocked(playwright.chromium.launch).mockResolvedValue(customBrowser);

      const result = await specRunner.executeSpec({
        specPath: fixturePath('compat-extend-use-spec.ts'),
        sessionId: 'mixed-session',
      });

      expect(result.success).toBe(true);
      expect(result.testResults).toHaveLength(1);
      expect(result.testResults[0].passed).toBe(true);
      expect(newContext).toHaveBeenCalledWith(
        expect.objectContaining({
          viewport: { width: 1440, height: 900 },
        }),
      );
    });

    it('should restore __pw_initiator__ after a load failure', async () => {
      const proc = process as unknown as Record<string, unknown>;
      const originalInitiator = 'sentinel-initiator';
      proc.__pw_initiator__ = originalInitiator;

      await expect(specRunner.loadSpec(fixturePath('loader-failure-spec.ts'))).rejects.toThrow(
        'intentional import failure',
      );

      expect(proc.__pw_initiator__).toBe(originalInitiator);
    });

    it('should delete __pw_initiator__ when it was originally absent', async () => {
      const proc = process as unknown as Record<string, unknown>;
      const hadOriginal = Object.hasOwn(proc, '__pw_initiator__');
      const originalInitiator = proc.__pw_initiator__;
      delete proc.__pw_initiator__;

      try {
        await expect(specRunner.loadSpec(fixturePath('loader-failure-spec.ts'))).rejects.toThrow(
          'intentional import failure',
        );
        expect(Object.hasOwn(proc, '__pw_initiator__')).toBe(false);
      } finally {
        if (hadOriginal) {
          proc.__pw_initiator__ = originalInitiator;
        } else {
          delete proc.__pw_initiator__;
        }
      }
    });

    it('should isolate 1000 concurrent same-basename specs without a live browser', async () => {
      const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const collectorModuleUrl = new URL('../../src/stubs/testCollector.ts', import.meta.url).href;

      const rootDir = await mkdtemp(join(tmpdir(), 'spec-runner-isolation-'));
      const proc = process as unknown as Record<string, unknown>;
      const originalInitiator = 'concurrent-sentinel';
      proc.__pw_initiator__ = originalInitiator;

      try {
        const specCount = 1000;
        const specPaths = await Promise.all(
          Array.from({ length: specCount }, async (_, i) => {
            const dir = join(rootDir, `run-${i}`);
            await mkdir(dir, { recursive: true });
            const specFile = join(dir, 'shared.spec.mjs');
            // Yield across a microtask before registering the test to maximize interleaving if unlocked.
            await writeFile(
              specFile,
              [
                `import { test } from ${JSON.stringify(collectorModuleUrl)};`,
                'await Promise.resolve();',
                `test("spec-${i}", async () => {});`,
              ].join('\n'),
              'utf8',
            );
            return specFile;
          }),
        );

        const suites = await Promise.all(specPaths.map((specPath) => specRunner.loadSpec(specPath)));

        expect(suites).toHaveLength(specCount);
        for (let i = 0; i < specCount; i++) {
          expect(suites[i].specPath).toBe(specPaths[i]);
          expect(suites[i].testCount).toBe(1);
          expect(suites[i].allTests[0]?.title).toBe(`spec-${i}`);
        }
        expect(proc.__pw_initiator__).toBe(originalInitiator);
      } finally {
        delete proc.__pw_initiator__;
        await rm(rootDir, { recursive: true, force: true });
      }
    }, 30_000);
  });

  describe('executeSpecEnhanced()', () => {
    it('should keep the test context open when keepBrowserOpen is true', async () => {
      initCollector('/test.ts');
      test('passing test', async () => {
        // Test execution
      });

      const suite = getCollectedSuite();
      vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

      const result = await specRunner.executeSpecEnhanced({
        specPath: '/test.ts',
        sessionId: 'test-session',
        specArgs: {},
        keepBrowserOpen: true,
      });

      expect(result.success).toBe(true);
      expect(result.keptPages).toBeDefined();
      expect(result.browser).toBeDefined();
    });
  });
});
