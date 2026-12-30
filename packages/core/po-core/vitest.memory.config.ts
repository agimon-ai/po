import { defineConfig } from 'vitest/config';

export const memoryConfig = defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    include: ['tests/memory/**/*.test.ts'],
    testNamePattern: 'retention',
    pool: 'forks',
    execArgv: ['--expose-gc'],
    maxWorkers: 1,
    testTimeout: 300_000,
    hookTimeout: 30_000,
  },
});

export default memoryConfig;
