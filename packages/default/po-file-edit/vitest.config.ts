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
    bail: 10,
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: [
        'node_modules/',
        'dist/',
        'tests/',
        'src/services/fileEditRuntime.ts',
        '**/*.d.ts',
        '**/*.config.*',
        '**/coverage/**',
        // Components are rendered to static markup in tests/web, which proves
        // they mount and read the props the host sends but can never reach a
        // click handler or an effect. Counting those lines toward a threshold
        // only buys assertions that pad it. Their behaviour is the cockpit's
        // Playwright suite's, the same split po-web-components makes for
        // its portal-rendered primitives. The plain modules beside them,
        // stores and render helpers, stay counted.
        'src/extensions/**/_components/**/*.tsx',
      ],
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
        find: '@agimon-ai/po-native-components',
        replacement: source('../../core/po-native-components/src/exports/index.ts'),
      },
      {
        find: '@agimon-ai/po-ui/poOverlay',
        replacement: source('../../foundations/po-ui/src/exports/poOverlay.ts'),
      },
      {
        find: '@agimon-ai/po-session/childProcess',
        replacement: source('../../core/po-session/src/exports/childProcess'),
      },
      {
        find: /^@agimon-ai\/po-config\/(.*)$/,
        replacement: `${source('../../foundations/po-config/src/exports/')}$1.ts`,
      },
      {
        find: '@agimon-ai/po-config',
        replacement: source('../../foundations/po-config/src/exports'),
      },
      {
        find: /^@agimon-ai\/po-ui\/(.*)$/,
        replacement: `${source('../../foundations/po-ui/src/exports/')}$1.ts`,
      },
    ],
  },
});
