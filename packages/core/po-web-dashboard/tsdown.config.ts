import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export const tsdownConfig = defineConfig({
  entry: {
    index: 'src/exports/index.ts',
    core: 'src/exports/core.ts',
    views: 'src/exports/views.ts',
    types: 'src/exports/types.ts',
    testing: 'src/exports/testing.ts',
  },
  format: { esm: {}, cjs: { dts: false } },
  platform: 'browser',
  outExtensions: ({ format }) => ({
    js: format === 'es' ? '.mjs' : '.cjs',
    dts: format === 'es' ? '.d.mts' : '.d.cts',
  }),
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  unbundle: true,
  copy: [
    { from: 'src/web/features/plugins/artwork/*.webp', to: 'dist/web/features/plugins/artwork' },
    { from: 'src/web/features/plugins/showcase/*.webp', to: 'dist/web/features/plugins/showcase' },
  ],
  onSuccess: () => {
    writeContentProvenance(import.meta.dirname);
  },
  clean: true,
  sourcemap: true,
});

export { tsdownConfig as default };
