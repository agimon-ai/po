import path from 'node:path';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      'virtual:po-worker-async-context': path.join(import.meta.dirname, 'workerAsyncContext.ts'),
      'virtual:po-worker-crypto': path.join(import.meta.dirname, 'workerCrypto.ts'),
      'virtual:po-worker-bindings': path.join(import.meta.dirname, 'workerBindings.ts'),
    },
  },
  test: { include: ['tests/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 180_000 },
});
