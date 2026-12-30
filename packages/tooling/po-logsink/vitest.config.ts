import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      'ruvector-onnx-embeddings-wasm/loader.js': path.resolve(rootDir, 'tests/mocks/ruvector-onnx-embeddings-wasm.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    // Integration suites remain excluded pending isolation review.
    exclude: ['**/node_modules/**', '**/dist/**', '**/tests/integration/**'],
  },
});
