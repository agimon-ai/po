import { defineConfig } from 'vitest/config';

// Real browser fixtures share the runner's CPU and process budget with the unit suite.
export default defineConfig({ test: { globals: true, environment: 'node', maxWorkers: 1 } });
