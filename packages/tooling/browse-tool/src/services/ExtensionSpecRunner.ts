/**
 * ExtensionSpecRunner
 *
 * DESIGN PATTERNS:
 * - Service pattern for spec execution
 * - Adapter pattern for Playwright compatibility
 * - Observer pattern for handoff signaling
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Support handoff mechanism for AI control
 * - Use ExtensionPageProxy for browser operations
 *
 * AVOID:
 * - Direct Playwright usage (use proxy instead)
 * - Blocking spec execution
 * - Missing handoff handling
 */

import type { Path } from 'effect';

import {
  getCollectedSuite,
  initCollector,
  resetCollector,
  saveProcessInitiator,
  splitUseConfig,
  type TestBlock,
  type TestFixtures,
  type TestSuite,
  withCollectorLock,
} from '../stubs/testCollector.js';
import type { TestFilter } from '../types/index.js';
import type { IExtensionPageProxy } from './ExtensionPageProxy.js';
import type { IExtensionSessionRegistry } from './ExtensionSessionRegistry.js';
import type { ISpecBundlerService } from './SpecBundlerService.js';
import { createRunSpecTestInfo, type RunSpecAttachment, type TestInfoFs } from './TestInfoAdapter.js';

/**
 * Result of a single test execution
 */
export interface ExtensionTestResult {
  title: string;
  fullTitle: string;
  passed: boolean;
  error: string | null;
  duration: number;
  handoffTriggered?: boolean;
  attachments?: RunSpecAttachment[];
}

/**
 * Result of executing a spec file with extension mode
 */
export interface ExtensionSpecExecutionResult {
  specPath: string;
  discoveredTests: number;
  totalTests: number;
  passed: number;
  failed: number;
  testResults: ExtensionTestResult[];
  success: boolean;
  outcome: 'completed' | 'failed' | 'incomplete';
  incompleteReason?: 'no_tests_discovered' | 'no_tests_matched';
  duration: number;
  handoffOccurred: boolean;
  sessionId?: string;
  videoPath?: string;
  warnings?: string[];
}

/**
 * Options for executing a spec with extension mode
 */
export interface ExtensionSpecExecuteOptions {
  specPath: string;
  sessionId: string;
  testFilter?: TestFilter;
  specArgs?: Record<string, unknown>;
  onHandoff?: (sessionId: string) => Promise<void>;
  /**
   * Page proxy to drive the spec with. Callers that serve concurrent agents pass
   * their own per-call proxy; omitting it falls back to the shared instance.
   */
  page?: IExtensionPageProxy;
}

/**
 * Extended fixtures for extension mode
 */
export interface ExtensionTestFixtures {
  page: IExtensionPageProxy;
  requestHandoff: (reason?: string) => Promise<void>;
  specArgs?: Record<string, unknown>;
}

export interface IExtensionSpecRunner {
  loadSpec(specPath: string): Promise<TestSuite>;
  executeSpec(options: ExtensionSpecExecuteOptions): Promise<ExtensionSpecExecutionResult>;
}

export class ExtensionSpecRunner implements IExtensionSpecRunner {
  constructor(
    private readonly bundler: ISpecBundlerService,
    private readonly pageProxy: IExtensionPageProxy,
    private readonly sessionRegistry: IExtensionSessionRegistry,
    private readonly paths: Pick<Path.Path, 'extname' | 'join'>,
    private readonly testInfoFs: TestInfoFs,
    private readonly processTarget?: Record<string, unknown>,
  ) {}

  /**
   * Load a spec file and collect test blocks
   */
  async loadSpec(specPath: string): Promise<TestSuite> {
    const bundleResult = await this.bundler.bundle(specPath);

    try {
      return await withCollectorLock(async () => {
        const restoreInitiator = saveProcessInitiator(this.processTarget);

        try {
          initCollector(specPath);
          if (this.processTarget) {
            this.processTarget.__pw_initiator__ = undefined;
          }
          // NOTE: Dynamic import required - bundled spec is generated at runtime in temp directory
          await import(`${bundleResult.outputPath}?t=${Date.now()}&u=${globalThis.crypto.randomUUID()}`);

          return getCollectedSuite();
        } catch (error) {
          resetCollector();
          throw new Error(
            `Failed to load spec "${specPath}": ${error instanceof Error ? error.message : String(error)}`,
            {
              cause: error,
            },
          );
        } finally {
          restoreInitiator();
        }
      });
    } finally {
      await bundleResult.cleanup();
    }
  }

  /**
   * Execute a spec using extension mode
   */
  async executeSpec(options: ExtensionSpecExecuteOptions): Promise<ExtensionSpecExecutionResult> {
    const { specPath, sessionId, testFilter, specArgs, onHandoff } = options;
    const pageProxy = options.page ?? this.pageProxy;

    const startTime = Date.now();
    const testResults: ExtensionTestResult[] = [];
    let passed = 0;
    let failed = 0;
    let handoffOccurred = false;
    const warnings = new Set<string>();
    const serialFailures = new Set<number>();

    this.sessionRegistry.setActiveSpec(sessionId, specPath);

    try {
      const suite = await this.loadSpec(specPath);
      const testsToRun = testFilter ? this.filterTests(suite.allTests, testFilter) : suite.allTests;
      if (testsToRun.length === 0) {
        const incompleteReason = suite.allTests.length === 0 ? 'no_tests_discovered' : 'no_tests_matched';
        return {
          specPath,
          discoveredTests: suite.allTests.length,
          totalTests: 0,
          passed: 0,
          failed: 0,
          testResults: [],
          success: false,
          outcome: 'incomplete',
          incompleteReason,
          duration: Date.now() - startTime,
          handoffOccurred: false,
          sessionId,
        };
      }

      const requestHandoff = async (reason?: string): Promise<void> => {
        const session = this.sessionRegistry.getSession(sessionId);
        if (!session) {
          throw new Error(`Session ${sessionId} not found`);
        }

        const snapshot = await pageProxy.getSnapshot();
        let url: string;
        try {
          url = await pageProxy.currentUrlAsync();
        } catch {
          warnings.add('Could not refresh the page URL for handoff. Using the cached URL.');
          url = pageProxy.url();
        }

        this.sessionRegistry.requestHandoff({
          sessionId,
          reason,
          pageState: {
            url,
            snapshot,
          },
        });

        handoffOccurred = true;

        if (onHandoff) {
          await onHandoff(sessionId);
        }
      };

      const fixtures: ExtensionTestFixtures = {
        page: pageProxy,
        requestHandoff,
        specArgs,
      };

      for (const test of testsToRun) {
        const { runtimeUse, unsupportedKeys, fixtureOverrides } = splitUseConfig(test.config.use);

        if (unsupportedKeys.length > 0) {
          warnings.add(`test.use() ignores unsupported fixture keys in extension mode: ${unsupportedKeys.join(', ')}`);
        }

        if (Object.keys(runtimeUse).length > 0) {
          warnings.add(
            `test.use() runtime browser config is not applied in extension mode: ${Object.keys(runtimeUse).join(', ')}`,
          );
        }

        const serialScopeId = test.serialScopeId;
        const shouldSkipDueToSerial = serialScopeId !== undefined && serialFailures.has(serialScopeId);

        if (test.skip || shouldSkipDueToSerial) {
          testResults.push({
            title: test.title,
            fullTitle: test.fullTitle,
            passed: true,
            error: null,
            duration: 0,
          });
          passed++;
          continue;
        }

        const session = this.sessionRegistry.getSession(sessionId);
        if (session?.handoffRequested) {
          break;
        }

        const testStartTime = Date.now();
        const testInfoAdapter = createRunSpecTestInfo(sessionId, test.fullTitle, this.paths, this.testInfoFs);

        try {
          await test.fn({ ...fixtures, ...fixtureOverrides } as unknown as TestFixtures, testInfoAdapter.testInfo);

          testResults.push({
            title: test.title,
            fullTitle: test.fullTitle,
            passed: true,
            error: null,
            duration: Date.now() - testStartTime,
            handoffTriggered: session?.handoffRequested,
            attachments: testInfoAdapter.getAttachments(),
          });
          passed++;
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          testResults.push({
            title: test.title,
            fullTitle: test.fullTitle,
            passed: false,
            error: errorMessage,
            duration: Date.now() - testStartTime,
            attachments: testInfoAdapter.getAttachments(),
          });
          failed++;
          if (serialScopeId !== undefined) {
            serialFailures.add(serialScopeId);
          }
        }
      }

      return {
        specPath,
        discoveredTests: suite.allTests.length,
        totalTests: testsToRun.length,
        passed,
        failed,
        testResults,
        success: failed === 0,
        outcome: failed === 0 ? 'completed' : 'failed',
        duration: Date.now() - startTime,
        handoffOccurred,
        sessionId,
        warnings: warnings.size > 0 ? [...warnings] : undefined,
      };
    } catch (error) {
      return {
        specPath,
        discoveredTests: 0,
        totalTests: 0,
        passed: 0,
        failed: 1,
        testResults: [
          {
            title: 'Spec Loading',
            fullTitle: `Failed to load: ${specPath}`,
            passed: false,
            error: error instanceof Error ? error.message : String(error),
            duration: Date.now() - startTime,
          },
        ],
        success: false,
        outcome: 'failed',
        duration: Date.now() - startTime,
        handoffOccurred: false,
        sessionId,
        warnings: warnings.size > 0 ? [...warnings] : undefined,
      };
    } finally {
      this.sessionRegistry.setActiveSpec(sessionId, undefined);
    }
  }

  /**
   * Filter tests based on criteria
   */
  private filterTests(tests: TestBlock[], filter: TestFilter): TestBlock[] {
    let filtered = [...tests];

    if (filter.onlyMarked) {
      const onlyTests = filtered.filter((t) => t.only);
      if (onlyTests.length > 0) {
        filtered = onlyTests;
      }
    }

    if (filter.testName) {
      filtered = filtered.filter((t) => t.title === filter.testName);
    }

    if (filter.testPattern) {
      const pattern = new RegExp(filter.testPattern, 'i');
      filtered = filtered.filter((t) => pattern.test(t.fullTitle));
    }

    if (filter.describeFilter) {
      const pattern = new RegExp(filter.describeFilter, 'i');
      filtered = filtered.filter((t) => pattern.test(t.fullTitle));
    }

    return filtered;
  }
}
