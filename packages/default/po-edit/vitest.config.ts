import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;

export default defineConfig({
  resolve: {
    alias: {
      'virtual:po-worker-path': new URL('../../cli/po-cloudflare/workerPath.ts', import.meta.url).pathname,
    },
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: [],
    bail: 10,
    // Interrupted packaging can leave a staging copy whose dependencies carry their own tests.
    exclude: ['node_modules/**/*', 'dist/**/*', 'coverage/**/*', '.po-package-*/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      exclude: [
        'node_modules/',
        'dist/',
        'tests/',
        'src/exports/',
        'src/extensions/pi.ts',
        '**/*.d.ts',
        '**/*.config.*',
        '**/coverage/**',
      ],
      reportOnFailure: false,
      enabled: true,
      skipFull: true,
      cleanOnRerun: true,
      thresholds: { branches: threshold, functions: threshold, lines: threshold, statements: threshold },
    },
  },
});
