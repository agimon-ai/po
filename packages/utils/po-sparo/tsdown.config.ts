import { defineConfig } from 'tsdown';

export const config = defineConfig({
  entry: { index: 'src/exports/index.ts', 'bin/cli': 'src/bin/cli.ts', commands: 'src/server/commands/index.ts' },
  format: ['esm', 'cjs'],
  dts: true,
  exports: false,
  clean: true,
});
export default config;
