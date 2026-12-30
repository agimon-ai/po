import { defineConfig } from 'vitest/config';

export const vitestConfig = defineConfig({
  // po-core/native is a host singleton sharing the app's React; tests resolve one copy as Metro does.
  resolve: { dedupe: ['react'] },
  test: {
    environment: 'node',
    bail: 10,
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*'],
  },
});

export { vitestConfig as default };
