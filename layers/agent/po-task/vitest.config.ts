import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;
const poExtensionContractsExports = fileURLToPath(
  new URL('../../../packages/core/po-core/src/exports/', import.meta.url),
);
const poUiExports = fileURLToPath(new URL('../../../packages/foundations/po-ui/src/exports/', import.meta.url));

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Unit tests run against an empty home, never the developer's ~/.po.
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    setupFiles: ['./tests/setup'],
    bail: 10,
    // Interrupted packaging can leave a staging copy whose dependencies carry their own tests.
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*', '.po-package-*/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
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
        find: '@agimon-ai/po-core/runtimeExtensionRunnerHost',
        replacement: `${poExtensionContractsExports}../pi/extensionRunnerHost.ts`,
      },
      {
        find: '@agimon-ai/po-core/extensionRunnerHost',
        replacement: `${poExtensionContractsExports}extensionRunnerHost.ts`,
      },
      {
        find: '@agimon-ai/po-core/contextContributions',
        replacement: `${poExtensionContractsExports}contextContributions.ts`,
      },
      {
        find: '@agimon-ai/po-session/delegation',
        replacement: fileURLToPath(
          new URL('../../../packages/core/po-session/src/exports/delegation.ts', import.meta.url),
        ),
      },
      {
        find: '@agimon-ai/po-core/backgroundWork',
        replacement: `${poExtensionContractsExports}backgroundWork.ts`,
      },
      {
        find: '@agimon-ai/po-session/childProcess',
        replacement: new URL('../../../packages/core/po-session/src/exports/childProcess.ts', import.meta.url).pathname,
      },
      // po-wake's dist predates its Effect contract; read the source export until it is rebuilt.
      {
        find: '@agimon-ai/po-wake/wakeRecords',
        replacement: fileURLToPath(
          new URL('../../../packages/foundations/po-wake/src/exports/wakeRecords.ts', import.meta.url),
        ),
      },
      { find: '@agimon-ai/po-ui/poOverlay', replacement: `${poUiExports}poOverlay.ts` },
      { find: /^@agimon-ai\/po-ui\/(.*)$/, replacement: `${poUiExports}$1.ts` },
    ],
  },
});
