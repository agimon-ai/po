/**
 * SpecRunner
 *
 * DESIGN PATTERNS:
 * - Service pattern for spec file loading and execution
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Single responsibility: spec loading and test execution
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Bundle spec files to alias @playwright/test imports
 * - Collect test blocks using PlaywrightTestStub collector
 *
 * AVOID:
 * - Mixing spec execution with browser management (delegate to services)
 * - Global state for spec sessions
 */

import type { Path } from 'effect';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';

import { SkipTestError } from '../dataTypes/SkipTestError.js';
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
import { BrowserProcessAdmission, type processCapacity } from './BrowserProcessAdmission.js';
import type { ISpecBundlerService } from './SpecBundlerService.js';
import { createRunSpecTestInfo, type RunSpecAttachment, type TestInfoFs } from './TestInfoAdapter.js';

/**
 * Result of a single test execution.
 */
export interface TestResult {
  /** Test title */
  title: string;
  /** Full test title including describe blocks */
  fullTitle: string;
  /** Test passed */
  passed: boolean;
  /** Error message if failed */
  error: string | null;
  /** Execution duration in ms */
  duration: number;
  /** Evidence attached through testInfo.attach(). */
  attachments?: RunSpecAttachment[];
}

/**
 * Result of executing a spec file.
 */
export interface SpecExecutionResult {
  /** Spec file path */
  specPath: string;
  /** Total tests executed */
  totalTests: number;
  /** Tests passed */
  passed: number;
  /** Tests failed */
  failed: number;
  /** Individual test results */
  testResults: TestResult[];
  /** Overall success */
  success: boolean;
  /** Total execution duration in ms */
  duration: number;
  /** Non-fatal compatibility and cleanup warnings collected while running the spec. */
  warnings?: string[];
  /** Browser instance kept open when keepBrowserOpen is true. */
  browser?: Browser;
  /** Pages kept open when keepBrowserOpen is true — one per test that ran. */
  keptPages?: { page: Page; context: BrowserContext }[];
}

function createContextOptions(
  baseURL: string | undefined,
  useConfig: Record<string, unknown> | undefined,
): {
  options: BrowserContextOptions;
  warnings: string[];
} {
  const { runtimeUse, unsupportedKeys } = splitUseConfig(useConfig);
  const options: BrowserContextOptions = {
    ...(baseURL ? { baseURL } : {}),
    ...(runtimeUse as BrowserContextOptions),
  };

  return {
    options,
    warnings:
      unsupportedKeys.length > 0 ? [`test.use() ignores unsupported fixture keys: ${unsupportedKeys.join(', ')}`] : [],
  };
}

/**
 * Options for executing a spec file with fixtures.
 */
export interface SpecExecuteOptions {
  /** Spec file path to execute */
  specPath: string;
  /** Session ID for pause control */
  sessionId: string;
  /** Playwright browser type to launch */
  browserType?: 'chromium' | 'firefox' | 'webkit';
  /** Run browser in headless mode */
  headless?: boolean;
  /** Optional hooks file path to bundle with the spec */
  hooksPath?: string;
  /** Base URL for per-test context creation */
  baseURL?: string;
  /** When true, keep the browser and test contexts open after spec execution */
  keepBrowserOpen?: boolean;
}

/**
 * Extended fixtures that include spec arguments.
 */
export interface TestFixturesEnhanced extends TestFixtures {
  /** Arguments passed to the spec */
  specArgs?: Record<string, unknown>;
}

/**
 * Enhanced options for executing a spec with filtering and arguments.
 */
export interface SpecExecuteOptionsEnhanced extends SpecExecuteOptions {
  /** Filter to select which tests to run */
  testFilter?: TestFilter;
  /** Arguments to pass to the spec */
  specArgs?: Record<string, unknown>;
}

export interface ISpecRunner {
  /**
   * Loads a spec file and collects test blocks.
   * When hooksPath is provided, hooks setup() runs inside the bundle
   * before any spec module-level code executes.
   */
  loadSpec(specPath: string, hooksPath?: string): Promise<TestSuite>;

  /**
   * Executes a loaded spec with the provided fixtures.
   */
  executeSpec(options: SpecExecuteOptions): Promise<SpecExecutionResult>;

  /**
   * Executes a spec with filtering and enhanced options.
   */
  executeSpecEnhanced(options: SpecExecuteOptionsEnhanced): Promise<SpecExecutionResult>;
}

export interface SpecRunnerLogger {
  readonly warn: (message: string, context?: Record<string, unknown>) => void;
}

async function closeContext(context: BrowserContext, warnings: Set<string>, logger?: SpecRunnerLogger): Promise<void> {
  try {
    await context.close();
  } catch (error) {
    // Preserve spec result and fallback cleanup without exposing browser/context internals.
    const warning = 'Could not confirm browser context cleanup.';
    warnings.add(warning);
    logger?.warn(`[SpecRunner] ${warning}`, {
      errorKind: error instanceof Error ? 'Error' : typeof error,
    });
  }
}

async function closeBrowser(
  browser: Browser,
  warnings: Set<string>,
  afterFailure = false,
  logger?: SpecRunnerLogger,
): Promise<void> {
  for (const context of browser.contexts()) await closeContext(context, warnings, logger);
  try {
    await browser.close();
  } catch (error) {
    if (!afterFailure) throw error;
    // Keep the original spec failure, without including browser internals in the warning.
    warnings.add('Could not confirm browser cleanup.');
  }
}
export class SpecRunner implements ISpecRunner {
  private readonly admission?: BrowserProcessAdmission;
  constructor(
    private readonly bundler: ISpecBundlerService,
    capacity: ReturnType<typeof processCapacity> | undefined,
    private readonly paths: Pick<Path.Path, 'extname' | 'join'>,
    private readonly testInfoFs: TestInfoFs,
    private readonly processTarget?: Record<string, unknown>,
    private readonly logger?: SpecRunnerLogger,
  ) {
    if (capacity) this.admission = new BrowserProcessAdmission(capacity);
  }
  private async launch(browserType: NonNullable<SpecExecuteOptions['browserType']>, headless: boolean) {
    const { default: playwright } = await import('playwright');
    const start = () => playwright[browserType].launch({ channel: 'chrome', headless });
    // The disconnect listener follows the process into the kept-page owner.
    const browser = await (this.admission ? this.admission.launch(start) : start());
    return { browser, playwright };
  }

  /**
   * Loads a spec file and collects test blocks using PlaywrightTestStub.
   * Bundles the spec file to alias @playwright/test imports to our stub.
   * When hooksPath is provided, hooks are bundled into the same output
   * so setup() runs before any spec module-level code.
   */
  async loadSpec(specPath: string, hooksPath?: string): Promise<TestSuite> {
    const bundleResult = hooksPath
      ? await this.bundler.bundleWithHooks({ specPath, hooksPath })
      : await this.bundler.bundle(specPath);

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
   * Executes a loaded spec with the provided fixtures.
   */
  async executeSpec(options: SpecExecuteOptions): Promise<SpecExecutionResult> {
    const { specPath, browserType = 'chromium', headless = true, hooksPath, baseURL, keepBrowserOpen } = options;

    const startTime = Date.now();
    const testResults: TestResult[] = [];
    let passed = 0;
    let failed = 0;
    const warnings = new Set<string>();
    const serialFailures = new Set<number>();
    const keptPages: { page: Page; context: BrowserContext }[] = [];

    const { browser, playwright } = await this.launch(browserType, headless);

    try {
      const suite = await this.loadSpec(specPath, hooksPath);

      for (const test of suite.allTests) {
        const { options: contextOptions, warnings: configWarnings } = createContextOptions(baseURL, test.config.use);
        for (const warning of configWarnings) {
          warnings.add(warning);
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

        const createContext = () => browser.newContext(contextOptions);
        const testContext = await (this.admission ? this.admission.open('context', createContext) : createContext());
        const createPage = () => testContext.newPage();
        const testPage = await (this.admission ? this.admission.open('page', createPage) : createPage());
        const fixtures: TestFixtures = { page: testPage, context: testContext, browser, playwright };
        const testStartTime = Date.now();
        const testInfoAdapter = createRunSpecTestInfo(options.sessionId, test.fullTitle, this.paths, this.testInfoFs);

        try {
          await test.fn(fixtures, testInfoAdapter.testInfo);

          testResults.push({
            title: test.title,
            fullTitle: test.fullTitle,
            passed: true,
            error: null,
            duration: Date.now() - testStartTime,
            attachments: testInfoAdapter.getAttachments(),
          });
          passed++;
        } catch (error) {
          if (error instanceof SkipTestError || (error instanceof Error && 'isSkip' in error)) {
            testResults.push({
              title: test.title,
              fullTitle: test.fullTitle,
              passed: true,
              error: null,
              duration: Date.now() - testStartTime,
              attachments: testInfoAdapter.getAttachments(),
            });
            passed++;
          } else {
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
        } finally {
          if (!keepBrowserOpen) {
            await closeContext(testContext, warnings, this.logger);
          } else {
            keptPages.push({ page: testPage, context: testContext });
          }
        }
      }

      if (!keepBrowserOpen) {
        await closeBrowser(browser, warnings, false, this.logger);
      }

      return {
        specPath,
        totalTests: suite.testCount,
        passed,
        failed,
        testResults,
        success: failed === 0,
        duration: Date.now() - startTime,
        warnings: warnings.size > 0 ? [...warnings] : undefined,
        browser: keepBrowserOpen ? browser : undefined,
        keptPages: keptPages.length > 0 ? keptPages : undefined,
      };
    } catch (error) {
      await closeBrowser(browser, warnings, true, this.logger);

      return {
        specPath,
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
        duration: Date.now() - startTime,
        warnings: warnings.size > 0 ? [...warnings] : undefined,
      };
    }
  }

  /**
   * Executes a spec with filtering and enhanced options.
   * Filters tests based on TestFilter criteria and injects specArgs into fixtures.
   */
  async executeSpecEnhanced(options: SpecExecuteOptionsEnhanced): Promise<SpecExecutionResult> {
    const {
      specPath,
      browserType = 'chromium',
      headless = true,
      testFilter,
      specArgs,
      hooksPath,
      baseURL,
      keepBrowserOpen,
    } = options;

    const startTime = Date.now();
    const testResults: TestResult[] = [];
    let passed = 0;
    let failed = 0;
    const warnings = new Set<string>();
    const serialFailures = new Set<number>();
    const keptPages: { page: Page; context: BrowserContext }[] = [];

    const { browser, playwright } = await this.launch(browserType, headless);

    try {
      const suite = await this.loadSpec(specPath, hooksPath);

      const testsToRun = testFilter ? this.filterTests(suite.allTests, testFilter) : suite.allTests;

      for (const test of testsToRun) {
        const { options: contextOptions, warnings: configWarnings } = createContextOptions(baseURL, test.config.use);
        for (const warning of configWarnings) {
          warnings.add(warning);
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

        const createContext = () => browser.newContext(contextOptions);
        const testContext = await (this.admission ? this.admission.open('context', createContext) : createContext());
        const createPage = () => testContext.newPage();
        const testPage = await (this.admission ? this.admission.open('page', createPage) : createPage());
        const fixtures: TestFixturesEnhanced = { page: testPage, context: testContext, browser, playwright, specArgs };
        const testStartTime = Date.now();
        const testInfoAdapter = createRunSpecTestInfo(options.sessionId, test.fullTitle, this.paths, this.testInfoFs);

        try {
          await test.fn(fixtures, testInfoAdapter.testInfo);

          testResults.push({
            title: test.title,
            fullTitle: test.fullTitle,
            passed: true,
            error: null,
            duration: Date.now() - testStartTime,
            attachments: testInfoAdapter.getAttachments(),
          });
          passed++;
        } catch (error) {
          if (error instanceof SkipTestError || (error instanceof Error && 'isSkip' in error)) {
            testResults.push({
              title: test.title,
              fullTitle: test.fullTitle,
              passed: true,
              error: null,
              duration: Date.now() - testStartTime,
              attachments: testInfoAdapter.getAttachments(),
            });
            passed++;
          } else {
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
        } finally {
          if (!keepBrowserOpen) {
            await closeContext(testContext, warnings, this.logger);
          } else {
            keptPages.push({ page: testPage, context: testContext });
          }
        }
      }

      if (!keepBrowserOpen) {
        await closeBrowser(browser, warnings, false, this.logger);
      }

      return {
        specPath,
        totalTests: testsToRun.length,
        passed,
        failed,
        testResults,
        success: failed === 0,
        duration: Date.now() - startTime,
        warnings: warnings.size > 0 ? [...warnings] : undefined,
        browser: keepBrowserOpen ? browser : undefined,
        keptPages: keptPages.length > 0 ? keptPages : undefined,
      };
    } catch (error) {
      await closeBrowser(browser, warnings, true, this.logger);

      return {
        specPath,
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
        duration: Date.now() - startTime,
        warnings: warnings.size > 0 ? [...warnings] : undefined,
      };
    }
  }

  /**
   * Filters tests based on TestFilter criteria.
   * Filtering logic:
   * - If onlyMarked, prefer tests with only=true (if any exist)
   * - Filter by exact testName match
   * - Filter by testPattern regex on fullTitle
   * - Filter by describeFilter regex on fullTitle
   */
  private filterTests(tests: TestBlock[], filter: TestFilter): TestBlock[] {
    let filtered = [...tests];

    // If onlyMarked is true, prefer tests marked with only=true
    if (filter.onlyMarked) {
      const onlyTests = filtered.filter((t) => t.only);
      if (onlyTests.length > 0) {
        filtered = onlyTests;
      }
    }

    // Filter by exact test name
    if (filter.testName) {
      filtered = filtered.filter((t) => t.title === filter.testName);
    }

    // Filter by test pattern (regex on fullTitle)
    if (filter.testPattern) {
      const pattern = new RegExp(filter.testPattern, 'i');
      filtered = filtered.filter((t) => pattern.test(t.fullTitle));
    }

    // Filter by describe block pattern
    if (filter.describeFilter) {
      const pattern = new RegExp(filter.describeFilter, 'i');
      filtered = filtered.filter((t) => pattern.test(t.fullTitle));
    }

    return filtered;
  }
}
