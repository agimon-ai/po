import { defineConfig } from 'tsdown';

// ESM only: Node >= 24 loads it from CJS callers through `require(esm)`.
export const tsdownConfig = defineConfig({
  entry: { '*': 'src/exports/**/*.ts' },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: { esm: {} },
  platform: 'node',
  sourcemap: true,
  unbundle: true,
});

export { tsdownConfig as default };
