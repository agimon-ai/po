import { defineConfig } from 'vitest/config';

/** 200-agent lifecycle soak (plan Phase 8): host (heapUsed + external) per agent must stay at or under ~7 MB. */
export const soakConfig = defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    include: ['tests/soak/**/*.soak.test.ts'],
    pool: 'forks',
    execArgv: ['--expose-gc', '--max-old-space-size=8192'],
    maxWorkers: 1,
    testTimeout: 1_800_000,
    hookTimeout: 300_000,
  },
});

export default soakConfig;
