/**
 * PlaywrightTestStub - Proxy module for @playwright/test
 *
 * DESIGN PATTERNS:
 * - Proxy pattern to intercept Playwright test API calls
 * - Collector pattern to gather test blocks for sequential execution
 * - Module aliasing compatible structure
 *
 * CODING STANDARDS:
 * - Collect test blocks into retrievable TestSuite structure
 * - Support test(), test.describe(), test.beforeEach(), test.afterEach()
 * - Re-export real expect from @playwright/test
 * - Clear collected tests after retrieval
 *
 * AVOID:
 * - Executing tests immediately (defer to SpecRunner)
 * - Modifying the real @playwright/test behavior
 * - Global state that persists across spec files
 */

import { expect as playwrightExpect } from '@playwright/test';

import { LOCATOR_PROXY_BRAND } from '../services/LocatorProxy.js';
import { createExtensionExpect, PAGE_PROXY_BRAND } from '../utils/extension-expect.js';

// The bundler leaves this import external so the stub shares the host test instance.
export {
  request,
  chromium,
  firefox,
  webkit,
  devices,
  selectors,
  defineConfig,
  mergeExpects,
  mergeTests,
} from '@playwright/test';

export { SkipTestError } from '../dataTypes/SkipTestError.js';
export * from './testCollector.js';

/**
 * Wrapper around Playwright's expect that detects proxy objects
 * and routes assertions through extension-mode DOM evaluation.
 * Falls back to real Playwright expect for non-proxy targets.
 *
 * Implemented as a Proxy with only an `apply` trap so every static property
 * (`expect.objectContaining`, `expect.poll`, `expect.soft`, `expect.not`, ...)
 * resolves on the real Playwright export. A plain wrapper function would drop
 * them — Playwright's own `expect` is itself a Proxy that synthesizes
 * `soft`/`poll`/`configure` in its `get` trap, so they cannot be copied with
 * `Object.assign` either (RXX2-70).
 */
export const expect: typeof playwrightExpect = new Proxy(playwrightExpect, {
  apply(target, thisArg, args: [unknown, ...unknown[]]) {
    const obj = args[0] as Record<symbol, boolean>;
    if (obj?.[LOCATOR_PROXY_BRAND] || obj?.[PAGE_PROXY_BRAND]) {
      return createExtensionExpect(args[0]);
    }
    return Reflect.apply(target, thisArg, args);
  },
});
