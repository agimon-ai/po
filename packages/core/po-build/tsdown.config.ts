import fs from 'node:fs';
import path from 'node:path';

import { defineConfig } from 'tsdown';

const HOST_ENTRY_TYPES = 'virtualHostEntry.d.ts';

export const tsdownConfig = defineConfig({
  entry: { '*': 'src/exports/**/*.ts', 'bin/cli': 'src/bin/cli.ts', 'bin/models': 'src/bin/models.ts' },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: { esm: {}, cjs: { dts: false } },
  minify: {
    compress: true,
    mangle: { toplevel: true },
    codegen: { removeWhitespace: true },
  },
  platform: 'node',
  sourcemap: true,
  unbundle: true,
  hooks: {
    // Published consumers resolve `virtual:po-host-entry` through the ./rolldown declaration, without source paths.
    'build:done': () => {
      fs.copyFileSync(path.join('src/types', HOST_ENTRY_TYPES), path.join('dist', HOST_ENTRY_TYPES));
      const declaration = path.join('dist', 'rolldown.d.mts');
      const reference = `/// <reference path="./${HOST_ENTRY_TYPES}" />\n`;
      const source = fs.readFileSync(declaration, 'utf8');
      if (!source.startsWith(reference)) fs.writeFileSync(declaration, reference + source);
    },
  },
});

export { tsdownConfig as default };
