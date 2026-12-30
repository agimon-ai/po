import { defineConfig } from 'vitest/config';

export const vitestConfig = defineConfig({
  test: {
    globals: true,
    environment: 'node',
    exclude: ['node_modules/**', 'dist/**', 'coverage/**'],
    // Storage behaviour is tested where the Node host binds it, in @agimon-ai/po-host-node.
    passWithNoTests: true,
  },
});

export { vitestConfig as default };
