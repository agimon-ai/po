import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { extensions: ['.edge.ts', '.edge.tsx', '.ts', '.tsx', '.mjs', '.js', '.json'] },
  test: {
    environment: 'node',
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    include: ['tests/edge/**/*.test.ts'],
  },
});
