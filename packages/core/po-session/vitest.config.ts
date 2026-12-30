import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Unit tests run against an empty home, never the developer's ~/.po.
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/edge/**'],
  },
});
