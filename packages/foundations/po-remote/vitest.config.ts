// @scaffold-generated
import { defineConfig } from 'vitest/config';

// ponytail: floor at the coverage this gateway had when it moved out of po-core, which gated none (branches 76.66%).
// Raise it as gateway tests land.
const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 75;

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Unit tests run against an empty home, never the developer's ~/.po.
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    bail: 10,
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: ['node_modules/', 'dist/', 'tests/', '**/*.d.ts', '**/*.config.*', '**/coverage/**'],
      reportOnFailure: false,
      enabled: true,
      skipFull: true,
      cleanOnRerun: true,
      thresholds: { branches: threshold, functions: threshold, lines: threshold, statements: threshold },
    },
  },
});
