import { defineConfig } from 'tsdown';

// Expo loads config plugins with require(), so the plugin ships as CommonJS only.
export const tsdownConfig = defineConfig({
  entry: { index: 'src/index.ts' },
  clean: true,
  dts: true,
  exports: false,
  fixedExtension: true,
  format: { cjs: {} },
  outputOptions: { exports: 'named' },
  platform: 'node',
  sourcemap: true,
});

export { tsdownConfig as default };
