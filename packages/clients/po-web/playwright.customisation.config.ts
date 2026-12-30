import { defineConfig } from '@playwright/test';

import base from './playwright.config';

/**
 * The customisation run: the same cockpit with a person's own package installed. Kept out
 * of the normal e2e run, so that run never pays for a second global build.
 */
export default defineConfig({
  ...base,
  testDir: './tests/e2e-customisation',
  globalSetup: './tests/support/customisationSetup.ts',
});
