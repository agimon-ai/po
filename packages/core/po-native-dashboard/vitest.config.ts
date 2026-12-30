import { defineConfig } from 'vitest/config';

export default defineConfig({
  // po-core/native is a host singleton sharing the app's React; tests resolve one copy as Metro does.
  resolve: { dedupe: ['react', '@tanstack/react-store'] },
  test: { environment: 'node', include: ['tests/**/*.test.{ts,tsx}'] },
});
