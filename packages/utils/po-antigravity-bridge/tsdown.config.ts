import { defineConfig } from 'tsdown';

export const tsdownConfig = defineConfig({
  entry: { index: 'index.ts' },
  clean: true,
  dts: true,
  exports: false,
  format: 'esm',
  platform: 'node',
});

export { tsdownConfig as default };
