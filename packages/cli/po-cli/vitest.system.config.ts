import { poHostPlugin } from '@agimon-ai/po-build/rolldown';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [poHostPlugin({ target: 'node' })],
  test: {
    // Snapshot plugins use native import. Their host must share the same capability WeakMaps.
    server: { deps: { external: [/\/packages\/core\/po-(?:core|di)\/dist\//u] } },
    globals: true,
    execArgv: ['--expose-gc'],
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/system/**/*.system.test.ts'],
    exclude: [
      'node_modules/**/*',
      'dist/**/*',
      'coverage/**/*',
      // Quality runs the manifest suite separately. Release preparation runs both suites here.
      ...(process.env.VITEST_SKIP_PACK_SUITES === '1'
        ? ['tests/system/packManifest.system.test.ts', 'tests/system/packInstall.system.test.ts']
        : []),
    ],
    // One file at a time. These suites pack and launch real processes, so
    // running two of them at once can push a busy machine past its budgets.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 180_000,
    coverage: { enabled: false },
  },
});
