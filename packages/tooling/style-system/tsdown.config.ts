import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/cli.ts', 'src/vite-child.ts'],
  format: ['esm', 'cjs'],
  clean: true,
  shims: true,
  copy: [{ from: 'src/shims/**/*', to: 'dist/shims', flatten: true }],
  dts: true,
  hooks: { 'build:done': ({ options }) => writeContentProvenance(options.cwd) },
  // The worker ships in dist but is not a public package export.
  exports: false,
});
