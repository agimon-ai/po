import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;
const poConfigExports = fileURLToPath(new URL('../../../packages/foundations/po-config/src/exports/', import.meta.url));
const poExtensionContractsExports = fileURLToPath(
  new URL('../../../packages/core/po-core/src/exports/', import.meta.url),
);

/**
 * A home directory with no Po configuration in it.
 *
 * Guidance is read from the global `.po` scope and then the repository one,
 * so "no guidance file exists" is only true on a machine with an empty home.
 * Anyone running Po has `model-guidance.yaml` in `~/.po`, and the
 * suite read theirs instead of the fixture it had just written.
 */
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-model-guidance-home-'));

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: [],
    env: {
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      // An exported PO_HOME would move the global scope out of the isolated home.
      PO_HOME: '',
      // Set by a running Po session and inherited by a test run started
      // inside one, where it turns the standalone host fallback these suites
      // rely on into a hard failure.
      PO_EXTENSION_RUNNER_HOST_REQUIRED: '',
    },
    bail: 10,
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: ['node_modules/', 'dist/', 'generated/**', 'tests/', '**/*.d.ts', '**/*.config.*', '**/coverage/**'],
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
      { find: '@agimon-ai/po-config/layeredConfig', replacement: `${poConfigExports}layeredConfig.ts` },
      { find: /^@agimon-ai\/po-config\/(.*)$/, replacement: `${poConfigExports}$1.ts` },
      { find: '@agimon-ai/po-config', replacement: `${poConfigExports}index.ts` },
    ],
  },
});
