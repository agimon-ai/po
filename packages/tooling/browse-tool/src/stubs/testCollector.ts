import { Deferred, Effect, Exit } from 'effect';
import type { Browser, BrowserContext, Page } from 'playwright';

import { SkipTestError } from '../dataTypes/SkipTestError.js';
import type { RunSpecTestInfo } from '../services/TestInfoAdapter.js';

/**
 * Fixtures passed to test functions.
 * Compatible with Playwright's test fixture pattern.
 * Browser is optional for extension mode which uses persistent context.
 */
export interface TestFixtures {
  page: Page;
  context: BrowserContext;
  browser?: Browser;
  /** Playwright module instance for creating API request contexts */
  playwright?: typeof import('playwright');
  /** API request context scoped to the test */
  request?: import('playwright').APIRequestContext;
  /** Extended fixtures added via test.extend() */
  [key: string]: unknown;
}

/**
 * Config collected from test.use() and test.describe.configure().
 * Unknown keys are preserved to keep the collector extensible.
 */
export interface CollectedScopeConfig {
  mode?: 'default' | 'parallel' | 'serial';
  use?: Record<string, unknown>;
  [key: string]: unknown;
}

const BUILTIN_RUNTIME_USE_KEYS = new Set([
  'acceptDownloads',
  'baseURL',
  'bypassCSP',
  'colorScheme',
  'deviceScaleFactor',
  'extraHTTPHeaders',
  'forcedColors',
  'geolocation',
  'hasTouch',
  'httpCredentials',
  'ignoreHTTPSErrors',
  'isMobile',
  'javaScriptEnabled',
  'locale',
  'offline',
  'permissions',
  'proxy',
  'recordHar',
  'reducedMotion',
  'screen',
  'serviceWorkers',
  'storageState',
  'timezoneId',
  'userAgent',
  'viewport',
]);

const BUILTIN_UNSUPPORTED_USE_KEYS = new Set([
  'browserName',
  'channel',
  'devtools',
  'headless',
  'launchOptions',
  'slowMo',
]);

const RESERVED_USE_FIXTURE_NAMES = new Set(['browser', 'context', 'page', 'playwright', 'request']);

/**
 * A single test block collected from the spec file.
 * The `fn` stores the RAW test function — fixture resolution happens in flattenTests.
 */
export interface TestBlock {
  /** Test title */
  title: string;
  /** Test function (raw — no fixture wrapping at collection time) */
  fn: (fixtures: TestFixtures, testInfo?: RunSpecTestInfo) => Promise<void>;
  /** Full path including describe blocks */
  fullTitle: string;
  /** Whether test is marked with test.only() */
  only: boolean;
  /** Whether test is marked with test.skip() */
  skip: boolean;
  /** Resolved config inherited from describe/use scopes. */
  config: CollectedScopeConfig;
  /** Nearest serial describe scope id, if serial mode is enabled. */
  serialScopeId?: number;
}

/**
 * Holds fixture definitions for a describe scope.
 * Fixtures are inherited from parent scopes and merged with local definitions.
 */
class FixtureScope {
  constructor(
    private readonly defs: Map<string, FixtureFunction>,
    private readonly parent: FixtureScope | null = null,
  ) {}

  /** Merges all fixture defs from root to this scope */
  getAllDefs(): Map<string, FixtureFunction> {
    const parentDefs = this.parent?.getAllDefs() ?? new Map<string, FixtureFunction>();
    return new Map([...parentDefs, ...this.defs]);
  }

  /** Creates a child scope that inherits from this one */
  extend(defs: Map<string, FixtureFunction>): FixtureScope {
    return new FixtureScope(defs, this);
  }
}

/**
 * A describe block containing tests and hooks.
 */
export interface DescribeBlock {
  /** Stable id for this describe scope. */
  id: number;
  /** Describe block title */
  title: string;
  /** Tests within this describe */
  tests: TestBlock[];
  /** beforeAll hooks (run once before first test in block) */
  beforeAllHooks?: TestFunction[];
  /** afterAll hooks (run once after last test in block) */
  afterAllHooks?: TestFunction[];
  /** beforeEach hooks (raw — not fixture-wrapped) */
  beforeEachHooks: TestFunction[];
  /** afterEach hooks (raw — not fixture-wrapped) */
  afterEachHooks: TestFunction[];
  /** Nested describe blocks */
  children: DescribeBlock[];
  /** Parent describe block (null for root) */
  parent: DescribeBlock | null;
  /** Fixture scope for this describe block — merged from test.extend() calls */
  fixtureScope: FixtureScope | null;
  /** Scope config declared via test.use() and test.describe.configure(). */
  config: CollectedScopeConfig;
}

/**
 * Complete test suite collected from a spec file.
 */
export interface TestSuite {
  /** Spec file path or identifier */
  specPath: string;
  /** Root describe block (unnamed) */
  root: DescribeBlock;
  /** Flattened list of all tests in execution order */
  allTests: TestBlock[];
  /** Total test count */
  testCount: number;
}

/**
 * Global collector state for the current spec file.
 * Reset when a new spec is loaded or after retrieval.
 */
class TestCollector {
  private currentSpecPath = '';
  private nextDescribeId = 0;
  private rootDescribe: DescribeBlock;
  private currentDescribe: DescribeBlock;

  constructor() {
    this.rootDescribe = this.createDescribeBlock('', null);
    this.currentDescribe = this.rootDescribe;
  }

  private createDescribeBlock(title: string, parent: DescribeBlock | null): DescribeBlock {
    return {
      id: this.nextDescribeId++,
      title,
      tests: [],
      beforeEachHooks: [],
      afterEachHooks: [],
      children: [],
      parent,
      fixtureScope: null,
      config: {},
    };
  }

  /**
   * Sets the current spec file path.
   */
  setSpecPath(specPath: string): void {
    this.currentSpecPath = specPath;
  }

  /**
   * Resets the collector for a new spec file.
   */
  reset(): void {
    this.currentSpecPath = '';
    this.nextDescribeId = 0;
    this.rootDescribe = this.createDescribeBlock('', null);
    this.currentDescribe = this.rootDescribe;
  }

  /**
   * Adds a test to the current describe block.
   * Returns the TestBlock for flag modification (only/skip).
   */
  addTest(title: string, fn: TestFunction, only = false, skip = false): TestBlock {
    const fullTitle = this.getFullTitle(title);
    const testBlock: TestBlock = {
      title,
      fn: (fixtures, testInfo) => fn(fixtures, testInfo as RunSpecTestInfo),
      fullTitle,
      only,
      skip,
      config: {},
    };
    this.currentDescribe.tests.push(testBlock);
    return testBlock;
  }

  /**
   * Sets or merges fixture definitions on the current describe block.
   * Called by createTestFunction when tests/hooks are registered.
   */
  ensureFixtureScope(defs: Map<string, FixtureFunction>): void {
    if (defs.size === 0) return;
    // Only set once per describe block — subsequent calls with the same
    // or subset defs are no-ops. This prevents duplicate fixture entries
    // when multiple tests/hooks register in the same block.
    if (this.currentDescribe.fixtureScope) return;

    // Find parent scope from ancestor describe blocks
    let parentScope: FixtureScope | null = null;
    let ancestor = this.currentDescribe.parent;
    while (ancestor) {
      if (ancestor.fixtureScope) {
        parentScope = ancestor.fixtureScope;
        break;
      }
      ancestor = ancestor.parent;
    }
    this.currentDescribe.fixtureScope = new FixtureScope(defs, parentScope);
  }

  /**
   * Merges scope config into the current describe block.
   */
  configureDescribe(config: CollectedScopeConfig): void {
    this.currentDescribe.config = mergeScopeConfig(this.currentDescribe.config, config);
  }

  /**
   * Enters a new describe block.
   */
  enterDescribe(title: string): void {
    const newDescribe = this.createDescribeBlock(title, this.currentDescribe);
    this.currentDescribe.children.push(newDescribe);
    this.currentDescribe = newDescribe;
  }

  /**
   * Exits the current describe block.
   */
  exitDescribe(): void {
    if (this.currentDescribe.parent) {
      this.currentDescribe = this.currentDescribe.parent;
    }
  }

  /**
   * Adds a beforeAll hook to the current describe block.
   * In the stub, beforeAll runs once before the first test in the describe.
   */
  addBeforeAll(fn: TestFunction): void {
    if (!this.currentDescribe.beforeAllHooks) {
      this.currentDescribe.beforeAllHooks = [];
    }
    this.currentDescribe.beforeAllHooks.push(fn);
  }

  /**
   * Adds an afterAll hook to the current describe block.
   */
  addAfterAll(fn: TestFunction): void {
    if (!this.currentDescribe.afterAllHooks) {
      this.currentDescribe.afterAllHooks = [];
    }
    this.currentDescribe.afterAllHooks.push(fn);
  }

  /**
   * Adds a beforeEach hook to the current describe block.
   */
  addBeforeEach(fn: TestFunction): void {
    this.currentDescribe.beforeEachHooks.push(fn);
  }

  /**
   * Adds an afterEach hook to the current describe block.
   */
  addAfterEach(fn: TestFunction): void {
    this.currentDescribe.afterEachHooks.push(fn);
  }

  /**
   * Marks all tests in the current describe block as skipped.
   * Used when test.skip(true) is called inside a describe block.
   */
  markCurrentDescribeSkipped(): void {
    for (const test of this.currentDescribe.tests) {
      test.skip = true;
    }
    for (const child of this.currentDescribe.children) {
      this.markDescribeSkipped(child);
    }
  }

  private markDescribeSkipped(describe: DescribeBlock): void {
    for (const test of describe.tests) {
      test.skip = true;
    }
    for (const child of describe.children) {
      this.markDescribeSkipped(child);
    }
  }

  /**
   * Gets the full title path for a test.
   */
  private getFullTitle(testTitle: string): string {
    const parts: string[] = [];
    let current: DescribeBlock | null = this.currentDescribe;

    while (current) {
      if (current.title) {
        parts.unshift(current.title);
      }
      current = current.parent;
    }

    parts.push(testTitle);
    return parts.join(' > ');
  }

  /**
   * Flattens all tests into execution order, including hooks.
   */
  /**
   * Collects fixture defs from the describe block and all ancestors.
   */
  private collectFixtureDefs(describe: DescribeBlock): Map<string, FixtureFunction> {
    return describe.fixtureScope?.getAllDefs() ?? new Map();
  }

  private flattenTests(
    describe: DescribeBlock,
    ancestorBeforeEach: TestFunction[],
    ancestorAfterEach: TestFunction[],
    inheritedConfig: CollectedScopeConfig = {},
    inheritedSerialScopeId?: number,
  ): TestBlock[] {
    const tests: TestBlock[] = [];

    const currentBeforeEach = [...ancestorBeforeEach, ...describe.beforeEachHooks];
    const currentAfterEach = [...describe.afterEachHooks, ...ancestorAfterEach];
    const beforeAllHooks = describe.beforeAllHooks ?? [];
    const afterAllHooks = describe.afterAllHooks ?? [];
    const currentConfig = mergeScopeConfig(inheritedConfig, describe.config);
    const currentSerialScopeId = currentConfig.mode === 'serial' ? describe.id : inheritedSerialScopeId;

    // Build ONE fixture wrapper from the describe scope — shared by all tests + hooks
    const fixtureDefs = this.collectFixtureDefs(describe);
    const { fixtureOverrides } = splitUseConfig(currentConfig.use);
    const wrapWithFixtures = createFixtureWrapper(fixtureDefs, fixtureOverrides);

    let beforeAllRan = false;
    const allTestsInBlock: TestBlock[] = [];

    for (const test of describe.tests) {
      // Combine hooks + test body into one raw function,
      // then wrap with fixtures ONCE. Fixtures resolve once and are
      // shared between beforeAll, beforeEach, test body, and afterEach.
      const combinedFn = async (fixtures: TestFixtures, testInfo?: RunSpecTestInfo): Promise<void> => {
        if (!beforeAllRan && beforeAllHooks.length > 0) {
          beforeAllRan = true;
          for (const hook of beforeAllHooks) {
            await hook(fixtures, testInfo as RunSpecTestInfo);
          }
        }

        for (const hook of currentBeforeEach) {
          await hook(fixtures, testInfo as RunSpecTestInfo);
        }

        await test.fn(fixtures, testInfo);

        for (const hook of currentAfterEach) {
          await hook(fixtures, testInfo as RunSpecTestInfo);
        }
      };

      allTestsInBlock.push({
        title: test.title,
        fullTitle: test.fullTitle,
        fn: wrapWithFixtures(combinedFn),
        only: test.only,
        skip: test.skip,
        config: currentConfig,
        serialScopeId: currentSerialScopeId,
      });
    }

    for (const child of describe.children) {
      allTestsInBlock.push(
        ...this.flattenTests(child, currentBeforeEach, currentAfterEach, currentConfig, currentSerialScopeId),
      );
    }

    // Wrap the last test to run afterAll hooks after it completes
    if (afterAllHooks.length > 0 && allTestsInBlock.length > 0) {
      const lastTest = allTestsInBlock[allTestsInBlock.length - 1];
      const originalFn = lastTest.fn;
      lastTest.fn = async (fixtures: TestFixtures, testInfo?: RunSpecTestInfo): Promise<void> => {
        try {
          await originalFn(fixtures, testInfo);
        } finally {
          for (const hook of afterAllHooks) {
            await hook(fixtures, testInfo as RunSpecTestInfo);
          }
        }
      };
    }

    tests.push(...allTestsInBlock);
    return tests;
  }

  /**
   * Retrieves the collected test suite and resets for the next spec.
   */
  retrieveAndReset(): TestSuite {
    const allTests = this.flattenTests(this.rootDescribe, [], []);

    const suite: TestSuite = {
      specPath: this.currentSpecPath,
      root: this.rootDescribe,
      allTests,
      testCount: allTests.length,
    };

    this.reset();
    return suite;
  }

  /**
   * Retrieves the collected test suite without resetting.
   * Useful for inspection.
   */
  peek(): TestSuite {
    const allTests = this.flattenTests(this.rootDescribe, [], []);

    return {
      specPath: this.currentSpecPath,
      root: this.rootDescribe,
      allTests,
      testCount: allTests.length,
    };
  }
}

/**
 * Global test collector instance.
 * Uses globalThis to ensure the bundled code and SpecRunner share the same collector.
 */
const COLLECTOR_KEY = '__playwrightMcpTestCollector__';
const COLLECTOR_LOCK_KEY = Symbol.for('@agimon-ai/po-browse-tool/specCollectorLock');

interface GlobalCollectorLockState {
  tail: Promise<void>;
}

const globalAny = globalThis as unknown as Record<PropertyKey, unknown>;
if (!globalAny[COLLECTOR_KEY]) {
  globalAny[COLLECTOR_KEY] = new TestCollector();
}
const collector = globalAny[COLLECTOR_KEY] as TestCollector;

function getGlobalCollectorLockState(): GlobalCollectorLockState {
  const existing = globalAny[COLLECTOR_LOCK_KEY] as GlobalCollectorLockState | undefined;
  if (existing && existing.tail instanceof Promise) {
    return existing;
  }
  const state: GlobalCollectorLockState = { tail: Promise.resolve() };
  globalAny[COLLECTOR_LOCK_KEY] = state;
  return state;
}

/**
 * Serializes access to the process-global test collector and related globals
 * across all module copies sharing globalThis in the same JS realm.
 */
export async function withCollectorLock<T>(fn: () => Promise<T>): Promise<T> {
  const state = getGlobalCollectorLockState();
  const previous = state.tail;
  const gate = Deferred.makeUnsafe<void>();
  const release = () => {
    Deferred.doneUnsafe(gate, Exit.void);
  };
  state.tail = Effect.runPromise(Deferred.await(gate));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Saves the current own-property state of process.__pw_initiator__ and returns
 * a function that restores (or deletes) it.
 */
export function saveProcessInitiator(target?: Record<string, unknown>): () => void {
  if (!target) {
    return () => {};
  }
  const hadInitiator = Object.hasOwn(target, '__pw_initiator__');
  const savedInitiator = target.__pw_initiator__;
  return () => {
    if (hadInitiator) {
      target.__pw_initiator__ = savedInitiator;
    } else {
      delete target.__pw_initiator__;
    }
  };
}

/**
 * Test function type that matches Playwright's test() signature.
 */
type TestFunction = (fixtures: TestFixtures, testInfo: RunSpecTestInfo) => Promise<void>;

type DescribeFunction = ((title: string, fn: () => void) => void) & {
  configure: (config: CollectedScopeConfig) => void;
};

interface TestApi {
  (title: string, fn: TestFunction): void;
  only(title: string, fn: TestFunction): void;
  skip(titleOrCondition?: string | boolean, fnOrReason?: TestFunction | string): void;
  describe: DescribeFunction;
  beforeAll(fn: TestFunction): void;
  afterAll(fn: TestFunction): void;
  beforeEach(fn: TestFunction): void;
  afterEach(fn: TestFunction): void;
  use(useConfig: Record<string, unknown>): void;
  extend(fixtures: Record<string, unknown>): TestApi;
}

/**
 * Fixture definition function following Playwright's async use() pattern.
 * Setup runs before use(), teardown runs after use() returns.
 */
type FixtureFunction = (fixtures: Record<string, unknown>, use: (value: unknown) => Promise<void>) => Promise<void>;

/**
 * Parses fixture definitions from the object passed to test.extend().
 * Supports both direct functions and [options, fn] tuple format.
 */
function parseFixtureDefs(fixtures: Record<string, unknown>): Map<string, FixtureFunction> {
  const defs = new Map<string, FixtureFunction>();
  for (const [name, definition] of Object.entries(fixtures)) {
    if (typeof definition === 'function') {
      defs.set(name, definition as FixtureFunction);
    } else if (Array.isArray(definition) && definition.length === 2 && typeof definition[1] === 'function') {
      defs.set(name, definition[1] as FixtureFunction);
    }
  }
  return defs;
}

function mergeScopeConfig(base: CollectedScopeConfig, patch: CollectedScopeConfig): CollectedScopeConfig {
  const merged: CollectedScopeConfig = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'use') {
      merged.use = { ...base.use, ...(value as Record<string, unknown> | undefined) };
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

export function splitUseConfig(useConfig: Record<string, unknown> | undefined): {
  runtimeUse: Record<string, unknown>;
  fixtureOverrides: Record<string, unknown>;
  unsupportedKeys: string[];
} {
  const runtimeUse: Record<string, unknown> = {};
  const fixtureOverrides: Record<string, unknown> = {};
  const unsupportedKeys: string[] = [];

  if (!useConfig) {
    return { runtimeUse, fixtureOverrides, unsupportedKeys };
  }

  for (const [key, value] of Object.entries(useConfig)) {
    if (BUILTIN_RUNTIME_USE_KEYS.has(key)) {
      runtimeUse[key] = value;
      continue;
    }

    if (BUILTIN_UNSUPPORTED_USE_KEYS.has(key)) {
      unsupportedKeys.push(key);
      continue;
    }

    if (RESERVED_USE_FIXTURE_NAMES.has(key)) {
      unsupportedKeys.push(key);
      continue;
    }

    fixtureOverrides[key] = value;
  }

  return { runtimeUse, fixtureOverrides, unsupportedKeys };
}

/**
 * Wraps a test/hook function to resolve custom fixtures before execution.
 * Uses recursive continuation chaining so each fixture's use() callback
 * scopes the next fixture setup, enabling proper teardown in reverse order.
 */
function createFixtureWrapper(
  fixtureDefs: Map<string, FixtureFunction>,
  fixtureOverrides: Record<string, unknown>,
): (
  fn: (fixtures: TestFixtures, testInfo?: RunSpecTestInfo) => Promise<void>,
) => (fixtures: TestFixtures, testInfo?: RunSpecTestInfo) => Promise<void> {
  if (fixtureDefs.size === 0 && Object.keys(fixtureOverrides).length === 0) return (fn) => fn;

  const entries = [...fixtureDefs.entries()];

  return (fn) => {
    return async (baseFixtures: TestFixtures, testInfo?: RunSpecTestInfo) => {
      const resolved: TestFixtures = { ...baseFixtures, ...fixtureOverrides };

      async function resolveChain(index: number): Promise<void> {
        if (index >= entries.length) {
          await fn(resolved, testInfo);
          return;
        }

        const [name, setup] = entries[index];
        if (Object.hasOwn(fixtureOverrides, name)) {
          resolved[name] = fixtureOverrides[name];
          await resolveChain(index + 1);
          return;
        }
        await setup(resolved, async (value: unknown) => {
          resolved[name] = value;
          await resolveChain(index + 1);
        });
      }

      await resolveChain(0);
    };
  };
}

/**
 * Creates a test function with optional custom fixture definitions.
 * Returned function has the same API surface as Playwright's test().
 */
function createTestFunction(fixtureDefs: Map<string, FixtureFunction>): TestApi {
  // Push fixture defs to the current describe scope whenever a test/hook is registered.
  // This ensures the scope is set even if extend() is called before describe().
  function ensureScope(): void {
    collector.ensureFixtureScope(fixtureDefs);
  }

  function extendedTest(title: string, fn: TestFunction): void {
    ensureScope();
    collector.addTest(title, fn);
  }

  extendedTest.only = function extendedOnly(title: string, fn: TestFunction): void {
    ensureScope();
    collector.addTest(title, fn, true, false);
  };

  extendedTest.skip = function extendedSkip(
    titleOrCondition?: string | boolean,
    fnOrReason?: TestFunction | string,
  ): void {
    if (titleOrCondition === undefined || titleOrCondition === true) {
      throw new SkipTestError({ reason: typeof fnOrReason === 'string' ? fnOrReason : 'Skipped' });
    }
    if (titleOrCondition === false) return;
    if (typeof titleOrCondition === 'string' && typeof fnOrReason === 'function') {
      ensureScope();
      collector.addTest(titleOrCondition, fnOrReason as TestFunction, false, true);
    }
  };

  const extendedDescribe = function extendedDescribe(title: string, fn: () => void): void {
    collector.enterDescribe(title);
    try {
      fn();
    } catch (error) {
      if (error instanceof SkipTestError) {
        collector.markCurrentDescribeSkipped();
      } else {
        throw error;
      }
    } finally {
      collector.exitDescribe();
    }
  };
  extendedDescribe.configure = function extendedDescribeConfigure(config: CollectedScopeConfig): void {
    collector.configureDescribe(config);
  };
  extendedTest.describe = extendedDescribe;

  extendedTest.beforeAll = function extendedBeforeAll(fn: TestFunction): void {
    ensureScope();
    collector.addBeforeAll(fn);
  };

  extendedTest.afterAll = function extendedAfterAll(fn: TestFunction): void {
    ensureScope();
    collector.addAfterAll(fn);
  };

  extendedTest.beforeEach = function extendedBeforeEach(fn: TestFunction): void {
    ensureScope();
    collector.addBeforeEach(fn);
  };

  extendedTest.afterEach = function extendedAfterEach(fn: TestFunction): void {
    ensureScope();
    collector.addAfterEach(fn);
  };

  extendedTest.use = function extendedUse(useConfig: Record<string, unknown>): void {
    collector.configureDescribe({ use: useConfig });
  };

  extendedTest.extend = function extendAgain(newFixtures: Record<string, unknown>): TestApi {
    const merged = new Map([...fixtureDefs, ...parseFixtureDefs(newFixtures)]);
    return createTestFunction(merged);
  };

  return extendedTest as TestApi;
}

/**
 * Proxy test function that collects tests instead of executing them.
 * Exported directly with methods attached to match Playwright's API surface.
 */
const testImpl = function test(title: string, fn: TestFunction): void {
  collector.addTest(title, fn);
};
export const test = testImpl as TestApi;

function testOnly(title: string, fn: TestFunction): void {
  collector.addTest(title, fn, true, false);
}

/**
 * Handles both overloads of test.skip():
 * - test.skip(title, fn) — define a skipped test
 * - test.skip(condition, reason) — skip current test conditionally (inside test body)
 * - test.skip() — unconditionally skip current test (inside test body)
 */
function testSkip(titleOrCondition?: string | boolean, fnOrReason?: TestFunction | string): void {
  // test.skip() or test.skip(true) inside a test body — throw to skip
  if (titleOrCondition === undefined || titleOrCondition === true) {
    throw new SkipTestError({ reason: typeof fnOrReason === 'string' ? fnOrReason : 'Skipped' });
  }
  // test.skip(false, reason) — don't skip, just continue
  if (titleOrCondition === false) {
    return;
  }
  // test.skip(title, fn) — register a skipped test
  if (typeof titleOrCondition === 'string' && typeof fnOrReason === 'function') {
    collector.addTest(titleOrCondition, fnOrReason as TestFunction, false, true);
  }
}

function describe(title: string, fn: () => void): void {
  collector.enterDescribe(title);
  try {
    fn();
  } catch (error) {
    if (error instanceof SkipTestError) {
      // test.skip(true) inside describe — mark all collected tests in this block as skipped
      collector.markCurrentDescribeSkipped();
    } else {
      throw error;
    }
  } finally {
    collector.exitDescribe();
  }
}

function beforeAll(fn: TestFunction): void {
  collector.addBeforeAll(fn);
}

function afterAll(fn: TestFunction): void {
  collector.addAfterAll(fn);
}

function beforeEach(fn: TestFunction): void {
  collector.addBeforeEach(fn);
}

function afterEach(fn: TestFunction): void {
  collector.addAfterEach(fn);
}

const describeApi = describe as DescribeFunction;
describeApi.configure = function configureDescribe(config: CollectedScopeConfig): void {
  collector.configureDescribe(config);
};
test.describe = describeApi;
test.beforeAll = beforeAll;
test.afterAll = afterAll;
test.beforeEach = beforeEach;
test.afterEach = afterEach;
test.use = function use(useConfig: Record<string, unknown>): void {
  collector.configureDescribe({ use: useConfig });
};
test.only = testOnly;
test.skip = testSkip;

/**
 * Extends test with custom fixtures.
 * Returns a new test function that resolves fixtures using the use() continuation pattern.
 * Supports chaining: test.extend({...}).extend({...})
 */
test.extend = function extend(fixtures: Record<string, unknown>): TestApi {
  return createTestFunction(parseFixtureDefs(fixtures));
};

/**
 * Initializes the collector for a new spec file.
 * Call this before loading a spec file.
 */
export function initCollector(specPath: string): void {
  collector.reset();
  collector.setSpecPath(specPath);
}

/**
 * Retrieves the collected test suite and resets the collector.
 * Call this after loading a spec file.
 */
export function getCollectedSuite(): TestSuite {
  return collector.retrieveAndReset();
}

/**
 * Peeks at the current collected test suite without resetting.
 */
export function peekCollectedSuite(): TestSuite {
  return collector.peek();
}

/**
 * Resets the collector without retrieving.
 * Useful for cleanup on error.
 */
export function resetCollector(): void {
  collector.reset();
}
