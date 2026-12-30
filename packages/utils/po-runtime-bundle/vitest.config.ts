import { defineConfig } from 'vitest/config';

export const vitestConfig = defineConfig({
  test: {
    globals: true,
    environment: 'node',
    bail: 10,
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules/**/*', 'build/**/*', 'coverage/**/*'],
  },
});

export { vitestConfig as default };
