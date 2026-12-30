import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Story-rendering tests run real Vite builds; keep neighbours from timing out under CPU contention
    testTimeout: 30_000,
  },
});
