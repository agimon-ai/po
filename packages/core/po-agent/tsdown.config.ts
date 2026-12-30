import { defineConfig } from 'tsdown';

import { writeContentProvenance } from '../po-build/dist/tsdown.mjs';

export const tsdownConfig = defineConfig({
  entry: { '*': 'src/exports/**/*.ts' },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: { esm: {} },
  platform: 'node',
  sourcemap: true,
  unbundle: true,
  onSuccess: () => {
    writeContentProvenance(import.meta.dirname);
  },
});

export { tsdownConfig as default };
