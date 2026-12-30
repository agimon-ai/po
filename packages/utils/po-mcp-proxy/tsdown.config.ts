import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';
import Raw from 'unplugin-raw/rolldown';

export default defineConfig({
  hooks: { 'build:done': () => writeContentProvenance(import.meta.dirname) },
  entry: ['src/index.ts', 'src/cli.ts'],
  format: ['esm', 'cjs'],
  clean: true,
  shims: true,
  dts: true,
  exports: true,
  minify: true,
  plugins: [Raw()],
});
