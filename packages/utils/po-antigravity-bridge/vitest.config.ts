import { defineConfig } from 'vitest/config';

export const vitestConfig = defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Tests must not reach the shared log collector.
    env: { AGENT_TELEMETRY_DISABLED: '1' },
  },
});

export { vitestConfig as default };
