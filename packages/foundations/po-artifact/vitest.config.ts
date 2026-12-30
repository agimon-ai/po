import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    globals: true,
    environment: 'node',
    exclude: ['node_modules/**', 'dist/**', '.tmp/**'],
  },
});
