// @scaffold-generated
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;

/** A home with no Po state in it, so no suite opens the developer's own `~/.po` vault or database. */
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-vault-home-'));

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
      // Set by a running Po session and inherited by a test run started inside one.
      PO_EXTENSION_RUNNER_HOST_REQUIRED: '',
    },
    bail: 10,
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: ['node_modules/', 'dist/', 'tests/', 'generated/', '**/*.d.ts', '**/*.config.*', '**/coverage/**'],
      reportOnFailure: false,
      enabled: true,
      skipFull: true,
      cleanOnRerun: true,
      thresholds: { branches: threshold, functions: threshold, lines: threshold, statements: threshold },
    },
  },
});
