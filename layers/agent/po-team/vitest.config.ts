import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;
const poUiExports = fileURLToPath(new URL('../../../packages/foundations/po-ui/src/exports/', import.meta.url));

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Unit tests run against an empty home, never the developer's ~/.po.
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    setupFiles: ['./tests/setup.ts'],
    bail: 10,
    include: ['tests/unit/**/*.test.ts', 'tests/unit/**/*.test.tsx'],
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      include: ['src/**/*.ts'],
      exclude: ['node_modules/', 'dist/', 'tests/', '**/*.d.ts', '**/*.config.*', '**/coverage/**'],
      reportOnFailure: false,
      enabled: true,
      skipFull: true,
      cleanOnRerun: true,
      thresholds: { branches: threshold, functions: threshold, lines: threshold, statements: threshold },
    },
  },
  resolve: {
    alias: [
      {
        find: '@agimon-ai/po-task/extensions/server',
        replacement: fileURLToPath(new URL('../po-task/generated/server.ts', import.meta.url)),
      },
      {
        find: '@agimon-ai/po-mcp/mcpToolResolver',
        replacement: fileURLToPath(
          new URL('../../../packages/default/po-mcp/src/exports/mcpToolResolver.ts', import.meta.url),
        ),
      },
      {
        find: '@agimon-ai/po-core/server',
        replacement: fileURLToPath(new URL('../../../packages/core/po-core/src/exports/server.ts', import.meta.url)),
      },
      {
        find: /^@agimon-ai\/po-session$/,
        replacement: fileURLToPath(new URL('../../../packages/core/po-session/src/exports/index.ts', import.meta.url)),
      },
      {
        find: /^@agimon-ai\/po-network$/,
        replacement: fileURLToPath(
          new URL('../../../packages/foundations/po-network/src/exports/index.ts', import.meta.url),
        ),
      },
      { find: '@agimon-ai/po-ui/poOverlay', replacement: `${poUiExports}poOverlay.ts` },
      { find: /^@agimon-ai\/po-ui\/(.*)$/, replacement: `${poUiExports}$1.ts` },
    ],
  },
});
