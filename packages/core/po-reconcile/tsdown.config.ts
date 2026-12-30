import { defineConfig } from 'tsdown';

export const tsdownConfig = defineConfig({
  entry: { '*': 'src/exports/**/*.ts' },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: { esm: {}, cjs: {} },
  platform: 'neutral',
  sourcemap: true,
  unbundle: true,
});

export { tsdownConfig as default };
