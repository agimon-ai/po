import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;
const source = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  test: {
    // Unit tests run against an empty home, never the developer's ~/.po.
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    globals: true,
    environment: 'node',
    // Native inference and audio pipeline fixtures contend heavily when Vitest
    // multiplies workers inside the already parallel Nx test matrix. Serial
    // files keep the contention bounded, and the raised timeout keeps that
    // contention from being reported as a failure: the heaviest pipeline cases
    // run for about a second on an idle machine and several times that beside
    // the rest of the matrix.
    fileParallelism: false,
    testTimeout: 30_000,
    bail: 10,
    include: ['tests/setup.ts', 'tests/**/*.test.ts'],
    // Interrupted packaging can leave a staging copy whose dependencies carry their own tests.
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*', '.po-package-*/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: ['node_modules/**', 'dist/**', 'tests/**', '**/*.d.ts', '**/*.config.*', '**/coverage/**'],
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
        find: /^@agimon-ai\/po-config\/(.*)$/,
        replacement: `${source('../../foundations/po-config/src/exports/')}$1.ts`,
      },
      { find: '@agimon-ai/po-config', replacement: source('../../foundations/po-config/src/exports/index.ts') },
      {
        find: /^@agimon-ai\/po-ui\/(.*)$/,
        replacement: `${source('../../foundations/po-ui/src/exports/')}$1.ts`,
      },
      {
        find: '@agimon-ai/po-core/headlessProtocol',
        replacement: source('../../core/po-core/src/server/headlessProtocol.ts'),
      },
      {
        find: '@agimon-ai/po-core/extensionRunnerHost',
        replacement: source('../../core/po-core/src/exports/extensionRunnerHost.ts'),
      },
      {
        find: '@agimon-ai/po-core/packageApi',
        replacement: source('../../core/po-core/src/exports/packageApi.ts'),
      },
      {
        find: '@agimon-ai/po-core/profileIdentity',
        replacement: source('../../core/po-core/src/exports/profileIdentity.ts'),
      },
      {
        find: '@agimon-ai/po-voice/voiceTools',
        replacement: source('src/exports/voiceTools.ts'),
      },
      {
        find: '@agimon-ai/po-voice/voiceReloadHandoff',
        replacement: source('src/exports/voiceReloadHandoff.ts'),
      },
      {
        find: '@agimon-ai/po-core/serverPlugin',
        replacement: source('../../core/po-core/src/exports/serverPlugin.ts'),
      },
      {
        find: '@agimon-ai/po-core/toolSurface',
        replacement: source('../../core/po-core/src/exports/toolSurface.ts'),
      },
      {
        find: '@agimon-ai/po-core/hubChannel',
        replacement: source('../../core/po-core/src/exports/hubChannel.ts'),
      },
    ],
  },
});
