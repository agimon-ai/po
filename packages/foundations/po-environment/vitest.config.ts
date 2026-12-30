import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    clearMocks: true,
    env: { PO_HOME: '', PO_EXTENSION_RUNNER_HOST_REQUIRED: '' },
  },
});
