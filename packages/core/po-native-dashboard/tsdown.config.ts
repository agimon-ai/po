import { unistylesBabel, writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

/**
 * Built like po-native-components: unbundled ESM with every bare specifier external, so React,
 * React Native, Unistyles and the Expo modules resolve from the app's single copy. The Unistyles
 * Babel rewrite runs here, so the shipped dist already carries it.
 */
export const tsdownConfig = defineConfig({
  entry: { index: 'src/exports/index.ts', slotProps: 'src/exports/slotProps.ts' },
  onSuccess: () => {
    writeContentProvenance(import.meta.dirname);
  },
  clean: true,
  dts: true,
  exports: false,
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
