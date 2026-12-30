import { defineConfig } from 'vitest/config';

export const vitestConfig = defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Each PGlite engine boots a WASM Postgres, which takes seconds when test files run in parallel.
    testTimeout: 30_000,
    exclude: ['node_modules/**', 'dist/**', 'coverage/**'],
  },
});

export { vitestConfig as default };
