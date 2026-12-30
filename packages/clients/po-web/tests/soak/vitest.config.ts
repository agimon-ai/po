import { defineConfig } from 'vitest/config';

import base from '../../vitest.config.ts';

// Run from po-web with vitest run --config tests/soak/vitest.config.ts.
export const soakConfig = defineConfig({
  resolve: base.resolve,
  test: {
    setupFiles: ['tests/support/vitestEnv.ts'],
    include: ['tests/soak/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});

export default soakConfig;
