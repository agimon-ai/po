// @scaffold-generated
import { defineConfig } from 'vitest/config';

// ponytail: floor at the coverage this code had when it moved out of po-core, which gated none; the boundary's
// integration test lives in po-remote beside the real trust store. Raise it as federation unit tests land.
const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 60;

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Unit tests run against an empty home, never the developer's ~/.po.
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    bail: 10,
    // Interrupted packaging can leave a staging copy whose dependencies carry their own tests.
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*', '.po-package-*/**'],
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
