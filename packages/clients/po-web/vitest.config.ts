import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;

export default defineConfig({
  resolve: {
    alias: ['views', 'types', 'testing', 'core', 'index'].map((entry) => ({
      find: entry === 'index' ? /^@agimon-ai\/po-web-dashboard$/ : `@agimon-ai/po-web-dashboard/${entry}`,
      replacement: fileURLToPath(new URL(`../../core/po-web-dashboard/src/exports/${entry}.ts`, import.meta.url)),
    })),
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['tests/support/vitestEnv.ts'],
    testTimeout: 15_000,
    bail: 10,
    // Component tests are .tsx and opt into a DOM with `// @vitest-environment jsdom`.
    include: ['tests/unit/**/*.test.{ts,tsx}', 'tests/integration/**/*.test.ts', 'tests/contract/**/*.test.ts'],
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*', 'tests/e2e/**/*'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      include: ['src/services/**', 'src/adapters/**', 'src/web/lib/**', 'src/web/stores/**'],
      exclude: ['node_modules/', 'dist/', 'tests/', '**/*.d.ts', '**/*.config.*', '**/coverage/**'],
      reportOnFailure: false,
      enabled: true,
      skipFull: true,
      cleanOnRerun: true,
      thresholds: { branches: threshold, functions: threshold, lines: threshold, statements: threshold },
    },
  },
});
