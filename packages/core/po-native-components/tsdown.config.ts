import { unistylesBabel, writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

/**
 * ESM entries, unbundled so Metro resolves each component module on its
 * own. ESM only: an `import` and a `require` build side by side could load two
 * copies in Metro, and the bottom sheet's context needs exactly one.
 *
 * Every bare specifier stays external, so React, React Native, Unistyles and
 * each native library resolve from the app's single copy. The Unistyles Babel
 * rewrite runs here, over the authored source, so the shipped dist already
 * carries it and po-native's Babel config does not change.
 */
export const tsdownConfig = defineConfig({
  hooks: { 'build:done': () => writeContentProvenance(import.meta.dirname) },
  entry: {
    index: 'src/exports/index.ts',
    shell: 'src/exports/shell.ts',
    surfaceActivity: 'src/exports/surfaceActivity.ts',
  },
  clean: true,
  dts: true,
  exports: false,
  // A predicate rather than a pattern: rolldown tests `external` against the
  // resolved id, and an absolute path to this package's own source is not bare.
  external: (id: string) => !id.startsWith('.') && !id.startsWith('/') && !id.startsWith('\0'),
  format: { esm: {} },
  fixedExtension: true,
  minify: false,
  platform: 'neutral',
  plugins: [unistylesBabel(import.meta.dirname)],
  sourcemap: true,
  unbundle: true,
});

export { tsdownConfig as default };
