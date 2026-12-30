import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/system/**/*.system.test.ts'],
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*'],
    // A real container engine: one file at a time, and the first image build downloads the browser.
    fileParallelism: false,
    testTimeout: 900_000,
    hookTimeout: 120_000,
    coverage: { enabled: false },
  },
});
