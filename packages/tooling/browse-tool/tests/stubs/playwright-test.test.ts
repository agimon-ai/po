/**
 * playwright-test stub `expect` export tests
 *
 * Regression coverage for RXX2-70: the bundled run_spec context aliases
 * `@playwright/test` to this stub, whose `expect` export is a wrapper
 * function. The wrapper must carry ALL of Playwright expect's static
 * properties (objectContaining, poll, arrayContaining, any, ...) or specs
 * using those statics fail with e.g. `expect.objectContaining is not a function`.
 *
 * TESTING PATTERNS:
 * - Pure exports — no mocks needed
 * - Cover statics presence, functional asymmetric matchers, and proxy routing
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Test behavior, not implementation
 */

import { expect as playwrightExpect } from '@playwright/test';
import { describe, expect, it } from 'vitest';

import { LOCATOR_PROXY_BRAND } from '../../src/services/LocatorProxy';
import { expect as stubExpect } from '../../src/stubs/playwright-test';
import { PAGE_PROXY_BRAND } from '../../src/utils/extension-expect';

describe('playwright-test stub expect export', () => {
  describe('static properties (RXX2-70 regression)', () => {
    it.each([
      'objectContaining',
      'poll',
      'arrayContaining',
      'any',
      'stringContaining',
      'stringMatching',
      'soft',
      'configure',
    ] as const)('should expose expect.%s as a function', (staticName) => {
      expect(typeof (stubExpect as unknown as Record<string, unknown>)[staticName]).toBe('function');
    });

    it('should expose negated asymmetric matchers on expect.not', () => {
      const not = (stubExpect as unknown as { not?: Record<string, unknown> }).not;

      expect(not).toBeDefined();
      expect(typeof not?.objectContaining).toBe('function');
      expect(typeof not?.arrayContaining).toBe('function');
      expect(typeof not?.stringContaining).toBe('function');
      expect(typeof not?.stringMatching).toBe('function');
    });

    it('should support expect.objectContaining in an assertion', () => {
      stubExpect({ id: 1, name: 'page' }).toEqual(stubExpect.objectContaining({ id: 1 }));
    });

    it('should support expect.arrayContaining in an assertion', () => {
      stubExpect([1, 2, 3]).toEqual(stubExpect.arrayContaining([2]));
    });

    it('should support expect.any in an assertion', () => {
      stubExpect({ count: 5 }).toEqual({ count: stubExpect.any(Number) });
    });

    it('should support expect.stringContaining and expect.stringMatching in assertions', () => {
      stubExpect('hello world').toEqual(stubExpect.stringContaining('world'));
      stubExpect('hello world').toEqual(stubExpect.stringMatching(/^hello/));
    });
  });

  describe('proxy-brand routing (must not regress with the statics fix)', () => {
    it('should route non-proxy targets to real Playwright expect matchers', () => {
      const assertions = stubExpect(42);

      expect(typeof assertions.toBe).toBe('function');
      assertions.toBe(42);
    });

    it('should route PAGE_PROXY_BRAND targets to extension-mode page assertions', () => {
      const pageProxy = { [PAGE_PROXY_BRAND]: true };

      const assertions = stubExpect(pageProxy) as unknown as Record<string, unknown>;

      expect(typeof assertions.toHaveTitle).toBe('function');
      expect(typeof assertions.toHaveURL).toBe('function');
    });

    it('should route LOCATOR_PROXY_BRAND targets to extension-mode locator assertions', () => {
      const locatorProxy = { [LOCATOR_PROXY_BRAND]: true };

      const assertions = stubExpect(locatorProxy) as unknown as Record<string, unknown>;

      expect(typeof assertions.toBeVisible).toBe('function');
    });

    it('should keep wrapper statics consistent with real Playwright expect statics', () => {
      const stub = stubExpect as unknown as Record<string, unknown>;
      const real = playwrightExpect as unknown as Record<string, unknown>;

      for (const staticName of ['objectContaining', 'poll', 'arrayContaining', 'any'] as const) {
        expect(typeof stub[staticName]).toBe(typeof real[staticName]);
      }
    });
  });

  describe('collector isolation', () => {
    it('should serialize critical sections across separate module copies via globalThis', async () => {
      const { vi } = await import('vitest');
      const copyA = await import('../../src/stubs/testCollector.js');
      vi.resetModules();
      const copyB = await import('../../src/stubs/testCollector.js');

      const events: string[] = [];
      let active = 0;
      let maxActive = 0;

      const task = (label: string, lockFn: typeof copyA.withCollectorLock) =>
        lockFn(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          events.push(`start:${label}`);
          await Promise.resolve();
          await Promise.resolve();
          events.push(`end:${label}`);
          active--;
        });

      await Promise.all([
        task('a1', copyA.withCollectorLock),
        task('b1', copyB.withCollectorLock),
        task('a2', copyA.withCollectorLock),
        task('b2', copyB.withCollectorLock),
      ]);

      expect(maxActive).toBe(1);
      expect(events).toEqual(['start:a1', 'end:a1', 'start:b1', 'end:b1', 'start:a2', 'end:a2', 'start:b2', 'end:b2']);
    });

    it('should release the collector lock when a callback throws', async () => {
      const { withCollectorLock } = await import('../../src/stubs/testCollector.js');

      await expect(
        withCollectorLock(async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      const value = await withCollectorLock(async () => 'recovered');
      expect(value).toBe('recovered');
    });

    it('should restore or delete process.__pw_initiator__ accurately', async () => {
      const { saveProcessInitiator } = await import('../../src/stubs/testCollector.js');
      const proc = process as unknown as Record<string, unknown>;
      const hadOriginal = Object.hasOwn(proc, '__pw_initiator__');
      const originalValue = proc.__pw_initiator__;

      try {
        delete proc.__pw_initiator__;
        const restoreAbsent = saveProcessInitiator(proc);
        proc.__pw_initiator__ = 'temp';
        restoreAbsent();
        expect(Object.hasOwn(proc, '__pw_initiator__')).toBe(false);

        proc.__pw_initiator__ = 'existing';
        const restoreExisting = saveProcessInitiator(proc);
        proc.__pw_initiator__ = undefined;
        restoreExisting();
        expect(proc.__pw_initiator__).toBe('existing');
      } finally {
        if (hadOriginal) {
          proc.__pw_initiator__ = originalValue;
        } else {
          delete proc.__pw_initiator__;
        }
      }
    });

    it('should exit describe scope even when the describe callback throws', async () => {
      const { getCollectedSuite, initCollector, test } = await import('../../src/stubs/testCollector.js');
      initCollector('/describe-throw.spec.ts');

      expect(() => {
        test.describe('outer', () => {
          throw new Error('describe exploded');
        });
      }).toThrow('describe exploded');

      test('after throw', async () => {});
      const suite = getCollectedSuite();
      expect(suite.allTests[0]?.fullTitle).toBe('after throw');
    });
  });
});
