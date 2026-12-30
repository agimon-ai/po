import path from 'node:path';

import { defineConfig } from 'vitest/config';

// Runs tests/edge/** with the Worker build's variant resolution: `.edge` siblings win.
export default defineConfig({
  resolve: {
    extensions: ['.edge.ts', '.edge.tsx', '.ts', '.tsx', '.mjs', '.js', '.json'],
    // Wrangler compiles Photon's `.wasm` import into a module; Node cannot, so tests get a stub.
    alias: {
      'virtual:po-worker-async-context': path.resolve(
        import.meta.dirname,
        '../../cli/po-cloudflare/workerAsyncContext.ts',
      ),
      '@agimon-ai/po-agent/images/cloudflare': path.resolve(import.meta.dirname, 'tests/edge/fixtures/photonImages.ts'),
      'virtual:po-bundle': path.resolve(import.meta.dirname, 'tests/edge/fixtures/poBundle.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    include: [
      'tests/edge/**/*.test.ts',
      'tests/runtime/unit/services/sessionLifecycle.test.ts',
      'tests/runtime/unit/adapters/server/ephemeralFork*.test.ts',
    ],
  },
});
