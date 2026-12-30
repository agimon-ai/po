import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeTestInfoFs } from '../../src/container/index.js';
import type { IExtensionPageProxy } from '../../src/services/ExtensionPageProxy.js';
import type { IExtensionSessionRegistry } from '../../src/services/ExtensionSessionRegistry.js';
import { ExtensionSpecRunner } from '../../src/services/ExtensionSpecRunner.js';
import type { ISpecBundlerService } from '../../src/services/SpecBundlerService.js';
import { getCollectedSuite, initCollector, resetCollector, test } from '../../src/stubs/playwright-test.js';

const createMockBundlerService = (): ISpecBundlerService => ({
  bundle: vi.fn(),
  bundleWithHooks: vi.fn(),
});

const createMockPageProxy = (): IExtensionPageProxy =>
  ({
    setTarget: vi.fn(),
    pageId: 'page-1',
    browserId: 'browser-1',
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
    url: vi.fn().mockReturnValue('about:blank'),
    evaluate: vi.fn(),
    getSnapshot: vi.fn().mockResolvedValue('snapshot'),
    getByRole: vi.fn(),
    getByText: vi.fn(),
    getByLabel: vi.fn(),
    getByPlaceholder: vi.fn(),
    getByTestId: vi.fn(),
    locator: vi.fn(),
    context: vi.fn(),
    reload: vi.fn(),
    currentUrlAsync: vi.fn().mockResolvedValue('https://example.com/live'),
    waitForResponse: vi.fn(),
    getStorageState: vi.fn(),
    clearStorageState: vi.fn(),
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
  }) as unknown as IExtensionPageProxy;

const createMockSessionRegistry = (): IExtensionSessionRegistry =>
  ({
    setActiveSpec: vi.fn(),
    getSession: vi.fn().mockReturnValue({ id: 'session-1', handoffRequested: false }),
    requestHandoff: vi.fn().mockReturnValue(undefined),
    register: vi.fn(),
    heartbeat: vi.fn(),
    acknowledgeHandoff: vi.fn(),
    getSessionByBrowserId: vi.fn(),
    listSessions: vi.fn(),
    removeSession: vi.fn(),
    setControlMode: vi.fn(),
    cleanupStaleSessions: vi.fn(),
  }) as unknown as IExtensionSessionRegistry;

describe('ExtensionSpecRunner', () => {
  let specRunner: ExtensionSpecRunner;
  let mockPageProxy: IExtensionPageProxy;
  let mockSessionRegistry: IExtensionSessionRegistry;

  beforeEach(() => {
    resetCollector();
    vi.restoreAllMocks();
    mockPageProxy = createMockPageProxy();
    mockSessionRegistry = createMockSessionRegistry();
    specRunner = new ExtensionSpecRunner(
      createMockBundlerService(),
      mockPageProxy,
      mockSessionRegistry,
      path,
      nodeTestInfoFs(),
    );
  });

  it('should return attachments captured through testInfo', async () => {
    initCollector('/extension-attachment.spec.ts');
    test('attachment test', async (_fixtures, testInfo) => {
      await testInfo.attach('extension-note', {
        body: 'extension evidence',
        contentType: 'text/plain',
      });
    });

    const suite = getCollectedSuite();
    vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

    const result = await specRunner.executeSpec({
      specPath: '/extension-attachment.spec.ts',
      sessionId: 'session-1',
    });

    expect(result.success).toBe(true);
    expect(result.outcome).toBe('completed');
    expect(result.testResults[0].attachments).toEqual([
      expect.objectContaining({ name: 'extension-note', contentType: 'text/plain' }),
    ]);
  });

  it('should hand off with the live URL instead of the cached placeholder', async () => {
    initCollector('/extension.spec.ts');
    test('handoff test', async ({ requestHandoff }) => {
      if (typeof requestHandoff !== 'function') throw new Error('Missing requestHandoff fixture');
      await requestHandoff('need attention');
    });

    const suite = getCollectedSuite();
    vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

    const result = await specRunner.executeSpec({
      specPath: '/extension.spec.ts',
      sessionId: 'session-1',
    });

    expect(result.success).toBe(true);
    expect(mockPageProxy.currentUrlAsync).toHaveBeenCalled();
    expect(mockSessionRegistry.requestHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        pageState: expect.objectContaining({
          url: 'https://example.com/live',
        }),
      }),
    );
  });

  it('returns incomplete when the spec discovers no tests', async () => {
    initCollector('/empty-extension.spec.ts');
    const suite = getCollectedSuite();
    vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

    const result = await specRunner.executeSpec({
      specPath: '/empty-extension.spec.ts',
      sessionId: 'session-1',
    });

    expect(result).toMatchObject({
      discoveredTests: 0,
      totalTests: 0,
      success: false,
      outcome: 'incomplete',
      incompleteReason: 'no_tests_discovered',
    });
  });

  it('returns incomplete when filters match no discovered tests', async () => {
    initCollector('/filtered-extension.spec.ts');
    test('existing test', async () => {});
    const suite = getCollectedSuite();
    vi.spyOn(specRunner, 'loadSpec').mockResolvedValue(suite);

    const result = await specRunner.executeSpec({
      specPath: '/filtered-extension.spec.ts',
      sessionId: 'session-1',
      testFilter: { testName: 'missing test' },
    });

    expect(result).toMatchObject({
      discoveredTests: 1,
      totalTests: 0,
      success: false,
      outcome: 'incomplete',
      incompleteReason: 'no_tests_matched',
    });
  });

  it('serializes concurrent loadSpec calls and restores __pw_initiator__', async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const collectorModuleUrl = new URL('../../src/stubs/testCollector.ts', import.meta.url).href;

    const rootDir = await mkdtemp(join(tmpdir(), 'ext-spec-runner-isolation-'));
    const bundler = createMockBundlerService();
    vi.mocked(bundler.bundle).mockImplementation(async (specPath: string) => ({
      outputPath: specPath,
      cleanup: vi.fn().mockResolvedValue(undefined),
    }));
    const runner = new ExtensionSpecRunner(bundler, mockPageProxy, mockSessionRegistry, path, nodeTestInfoFs());
    const proc = process as unknown as Record<string, unknown>;
    const hadOriginal = Object.hasOwn(proc, '__pw_initiator__');
    const originalInitiator = proc.__pw_initiator__;
    delete proc.__pw_initiator__;

    try {
      const specPaths = await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const dir = join(rootDir, `ext-${i}`);
          await mkdir(dir, { recursive: true });
          const specFile = join(dir, 'shared.spec.mjs');
          await writeFile(
            specFile,
            [
              `import { test } from ${JSON.stringify(collectorModuleUrl)};`,
              'await Promise.resolve();',
              `test("ext-spec-${i}", async () => {});`,
            ].join('\n'),
            'utf8',
          );
          return specFile;
        }),
      );

      const suites = await Promise.all(specPaths.map((specPath) => runner.loadSpec(specPath)));

      for (let i = 0; i < specPaths.length; i++) {
        expect(suites[i].specPath).toBe(specPaths[i]);
        expect(suites[i].testCount).toBe(1);
        expect(suites[i].allTests[0]?.title).toBe(`ext-spec-${i}`);
      }
      expect(Object.hasOwn(proc, '__pw_initiator__')).toBe(false);
    } finally {
      if (hadOriginal) {
        proc.__pw_initiator__ = originalInitiator;
      } else {
        delete proc.__pw_initiator__;
      }
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
