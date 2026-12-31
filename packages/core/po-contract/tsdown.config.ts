import { defineConfig } from 'tsdown';

export const tsdownConfig = defineConfig({
  entry: { '*': 'src/exports/**/*.ts' },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: {
    esm: {},
    // Bundle ESM-only dependencies to keep require() synchronous without Node's require(esm) support.
    cjs: { unbundle: false, deps: { alwaysBundle: [/^(?:typebox|effect|@noble\/hashes)(?:\/|$)/] } },
  },
  platform: 'neutral',
  sourcemap: true,
  unbundle: true,
});

export { tsdownConfig as default };
