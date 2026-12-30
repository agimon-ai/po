import { Effect } from 'effect';
/**
 * Extension Expect - Custom assertion wrapper for proxy objects
 *
 * DESIGN PATTERNS:
 * - Adapter pattern to bridge Playwright expect with proxy objects
 * - Polling pattern for async DOM assertions
 * - Pure functions with no side effects (except polling)
 *
 * CODING STANDARDS:
 * - Export individual functions, not classes
 * - Use descriptive function names with verbs
 * - Keep functions small and focused
 *
 * AVOID:
 * - Direct Playwright expect usage on proxy objects
 * - Blocking operations without timeout
 * - Missing negation support
 */

import { LOCATOR_PROXY_BRAND, type LocatorProxy } from '../services/LocatorProxy.js';

/**
 * Brand symbol for identifying ExtensionPageProxy instances
 */
export const PAGE_PROXY_BRAND = Symbol.for('__pageProxyBrand__');

/**
 * Interface for page proxy objects that support URL checking
 */
interface PageProxyLike {
  [PAGE_PROXY_BRAND]: boolean;
  currentUrlAsync(): Promise<string>;
}

/**
 * Polling configuration
 */
const POLL_INTERVAL_MS = 100;
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Polls a condition until it passes or times out.
 * Throws assertion error on timeout.
 */
async function pollUntil(
  check: () => Promise<boolean>,
  errorMessage: string,
  timeout: number = DEFAULT_TIMEOUT_MS,
): Promise<void> {
  const start = Date.now();

  while (Date.now() - start < timeout) {
    const passed = await check();
    if (passed) return;
    await Effect.runPromise(Effect.sleep(POLL_INTERVAL_MS));
  }

  throw new Error(errorMessage);
}

/**
 * Assertion options with optional timeout
 */
interface AssertionOptions {
  timeout?: number;
}

/**
 * Assertion set for locator proxy objects
 */
interface LocatorAssertions {
  toBeVisible(options?: AssertionOptions): Promise<void>;
  toBeHidden(options?: AssertionOptions): Promise<void>;
  toBeDisabled(options?: AssertionOptions): Promise<void>;
  toBeEnabled(options?: AssertionOptions): Promise<void>;
  toBeChecked(options?: AssertionOptions): Promise<void>;
  toHaveValue(expected: string | RegExp, options?: AssertionOptions): Promise<void>;
  toHaveText(expected: string | RegExp, options?: AssertionOptions): Promise<void>;
  toContainText(expected: string | RegExp, options?: AssertionOptions): Promise<void>;
  toHaveCount(expected: number, options?: AssertionOptions): Promise<void>;
  not: LocatorAssertions;
}

/**
 * Assertion set for page proxy objects
 */
interface PageAssertions {
  toHaveURL(expected: string | RegExp, options?: AssertionOptions): Promise<void>;
  toHaveTitle(expected: string | RegExp, options?: AssertionOptions): Promise<void>;
  not: PageAssertions;
}

/**
 * Checks if a string matches the expected value (string or RegExp)
 */
function matchesExpected(actual: string | null | undefined, expected: string | RegExp): boolean {
  if (actual == null) return false;
  if (expected instanceof RegExp) return expected.test(actual);
  return actual === expected;
}

/**
 * Checks if a string contains the expected value (string or RegExp)
 */
function containsExpected(actual: string | null | undefined, expected: string | RegExp): boolean {
  if (actual == null) return false;
  if (expected instanceof RegExp) return expected.test(actual);
  return actual.includes(expected);
}

/**
 * Creates locator assertions for a LocatorProxy target.
 */
function createLocatorAssertions(target: LocatorProxy, negated: boolean): LocatorAssertions {
  const assert = (condition: boolean): boolean => (negated ? !condition : condition);

  const assertions: LocatorAssertions = {
    async toBeVisible(options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => assert(await target.isVisible()),
        negated ? 'Expected element to not be visible' : 'Expected element to be visible',
        options?.timeout,
      );
    },

    async toBeHidden(options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => assert(!(await target.isVisible())),
        negated ? 'Expected element to not be hidden' : 'Expected element to be hidden',
        options?.timeout,
      );
    },

    async toBeDisabled(options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => assert(!!(await target.evaluateProperty('disabled'))),
        negated ? 'Expected element to not be disabled' : 'Expected element to be disabled',
        options?.timeout,
      );
    },

    async toBeEnabled(options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => assert(!(await target.evaluateProperty('disabled'))),
        negated ? 'Expected element to not be enabled' : 'Expected element to be enabled',
        options?.timeout,
      );
    },

    async toBeChecked(options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => assert(!!(await target.evaluateProperty('checked'))),
        negated ? 'Expected element to not be checked' : 'Expected element to be checked',
        options?.timeout,
      );
    },

    async toHaveValue(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => {
          const value = (await target.evaluateProperty('value')) as string;
          return assert(matchesExpected(value, expected));
        },
        negated
          ? `Expected element to not have value "${String(expected)}"`
          : `Expected element to have value "${String(expected)}"`,
        options?.timeout,
      );
    },

    async toHaveText(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => {
          const text = await target.textContent();
          return assert(matchesExpected(text?.trim() ?? null, expected));
        },
        negated
          ? `Expected element to not have text "${String(expected)}"`
          : `Expected element to have text "${String(expected)}"`,
        options?.timeout,
      );
    },

    async toContainText(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => {
          const text = await target.textContent();
          return assert(containsExpected(text, expected));
        },
        negated
          ? `Expected element to not contain text "${String(expected)}"`
          : `Expected element to contain text "${String(expected)}"`,
        options?.timeout,
      );
    },

    async toHaveCount(expected: number, options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => {
          const count = await target.count();
          return assert(count === expected);
        },
        negated ? `Expected element count to not be ${expected}` : `Expected element count to be ${expected}`,
        options?.timeout,
      );
    },

    get not(): LocatorAssertions {
      return createLocatorAssertions(target, !negated);
    },
  };

  return assertions;
}

/**
 * Creates page assertions for a page proxy target.
 */
function createPageAssertions(target: PageProxyLike, negated: boolean): PageAssertions {
  const assert = (condition: boolean): boolean => (negated ? !condition : condition);

  const assertions: PageAssertions = {
    async toHaveURL(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => {
          const currentUrl = await target.currentUrlAsync();
          return assert(matchesExpected(currentUrl, expected));
        },
        negated
          ? `Expected page to not have URL "${String(expected)}"`
          : `Expected page to have URL "${String(expected)}"`,
        options?.timeout,
      );
    },

    async toHaveTitle(expected: string | RegExp, options?: AssertionOptions): Promise<void> {
      await pollUntil(
        async () => {
          const page = target as unknown as { title(): Promise<string> };
          const title = await page.title();
          return assert(matchesExpected(title, expected));
        },
        negated
          ? `Expected page to not have title "${String(expected)}"`
          : `Expected page to have title "${String(expected)}"`,
        options?.timeout,
      );
    },

    get not(): PageAssertions {
      return createPageAssertions(target, !negated);
    },
  };

  return assertions;
}

/**
 * Creates an extension-mode expect wrapper for proxy objects.
 * Detects LocatorProxy and PageProxy via brand symbols and returns
 * the appropriate assertion set with polling semantics.
 */
export function createExtensionExpect(target: unknown): LocatorAssertions | PageAssertions {
  const obj = target as Record<symbol, boolean>;

  if (obj[LOCATOR_PROXY_BRAND]) {
    return createLocatorAssertions(target as LocatorProxy, false);
  }

  if (obj[PAGE_PROXY_BRAND]) {
    return createPageAssertions(target as PageProxyLike, false);
  }

  throw new Error('createExtensionExpect called with unsupported target');
}
