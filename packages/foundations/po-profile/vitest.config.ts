// @scaffold-generated
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;

/**
 * A home directory with no Po configuration in it.
 *
 * These suites assert what the global `.po` scope contributes, so they only
 * pass on a machine that has none. Anyone running Po has `profiles.yaml`
 * in `~/.po`, which is every developer and no CI runner: the tests went
 * green in CI and red on the machines that could see the bug.
 */
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-home-'));

export default defineConfig({
  resolve: {
    // Resolve workspace exports before Vite substitutes optional-peer stubs during coverage.
    alias: [
      {
        find: /^@agimon-ai\/po-core\/(.+)$/,
        replacement: '$1',
        customResolver: (subpath) => fileURLToPath(import.meta.resolve(`@agimon-ai/po-core/${subpath}`)),
      },
    ],
  },
  ssr: {
    // With V8 coverage, Vite can resolve the workspace peer to an optional-peer stub.
    // Let Node load the real package exports.
    external: ['@agimon-ai/po-core', '@agimon-ai/po-host-node', '@agimon-ai/po-core/platform'],
  },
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
});
