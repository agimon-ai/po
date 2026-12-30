/**
 * Sample Playwright Spec File
 *
 * This file is a test fixture used by integration tests to verify
 * the spec runner flow. It uses the PlaywrightTestStub module.
 *
 * USAGE:
 * This spec is loaded by the SpecRunner service during integration tests
 * to verify test collection, beforeEach/afterEach hooks, and execution.
 */

import { expect, test } from '../../src/stubs/playwright-test';

test.describe('Sample Test Suite', () => {
  test.beforeEach(async ({ page }) => {
    // Navigate to a test page in beforeEach hook
    await page.goto('https://example.com');
  });

  test('should verify page title', async ({ page }) => {
    const title = await page.title();
    expect(title).toBeDefined();
  });

  test('should find main heading', async ({ page }) => {
    const heading = page.locator('h1');
    const count = await heading.count();
    expect(count).toBeGreaterThanOrEqual(0);
  });

  test.afterEach(async () => {
    // Cleanup after each test
  });
});

test.describe('Second Test Suite', () => {
  test('should pass with no assertions', async () => {
    // Simple passing test
  });

  test('should handle async operations', async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});
