import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      'virtual:po-worker-path': fileURLToPath(
        new URL('../../../packages/cli/po-cloudflare/workerPath.ts', import.meta.url),
      ),
      // Resolve the installed dev dependency before Vite substitutes its optional-peer stub.
      '@agimon-ai/po-native-components': fileURLToPath(import.meta.resolve('@agimon-ai/po-native-components')),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*', '.po-package-*/**'],
  },
});
