import { defineConfig } from 'vitest/config';

const threshold = process.env.THRESHOLD ? Number.parseInt(process.env.THRESHOLD, 10) : 80;

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['tests/support/vitestEnv.ts'],
    testTimeout: 15_000,
    include: [
      'tests/**/*.test.ts',
      'tests/unit/quietTurn.test.tsx',
      'tests/unit/tabLabel.test.tsx',
      'tests/unit/childConversation.test.tsx',
      'tests/unit/sessionSharingView.test.tsx',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      include: ['src/web/lib/**', 'src/web/stores/**'],
      enabled: true,
      skipFull: true,
      thresholds: { branches: threshold, functions: threshold, lines: threshold, statements: threshold },
    },
  },
});
