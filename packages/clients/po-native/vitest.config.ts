import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Shared dashboard components must see the same mocked native modules as the app.
    dedupe: ['react-native', 'react-native-unistyles', '@tanstack/react-store'],
    alias: {
      'react-native-quick-base64': new URL('./tests/quickBase64.ts', import.meta.url).pathname,
      'expo-modules-core': new URL('./tests/expoModulesCore.ts', import.meta.url).pathname,
    },
  },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
});
