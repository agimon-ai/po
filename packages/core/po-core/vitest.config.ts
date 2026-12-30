import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Unit tests run against an empty home, never the developer's ~/.po.
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    // tests/edge/** runs under vitest.edge.config.ts, which resolves `.edge` variants; tests/soak/** under vitest.soak.config.ts.
    exclude: ['node_modules/**', 'dist/**', 'coverage/**', 'tests/edge/**', 'tests/memory/**', 'tests/soak/**'],
  },
});
