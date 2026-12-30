import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/stubs/playwright-test.ts'],
  format: ['esm', 'cjs'],
  clean: true,
  shims: true,
  // Older Node 20 cannot require ESM-only Effect (directly or via po-config/inputTemplate). Keep the stub entry independent.
  deps: { alwaysBundle: [/^effect(?:\/|$)/, /^@agimon-ai\/po-config\/inputTemplate$/] },
  // The package advertises types in package.json, so they have to be emitted.
  dts: true,
  exports: true,
  minify: true,
});
