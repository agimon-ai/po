import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

import { vendoredPackages, writeVendoredPackages } from './scripts/vendor.mjs';

let vendored: Promise<void> | undefined;

/**
 * One entry per public subpath, unbundled so a consumer's bundler tree-shakes
 * component by component. The browser platform keeps node builtins out of a
 * package that only ever renders in a page; the extensions are pinned because
 * that platform would otherwise name the ESM output .js, and every Po
 * package publishes .mjs / .cjs.
 */
export const tsdownConfig = defineConfig({
  hooks: {
    // The hook runs once per format; both wait for one copy, so provenance always covers dist/vendor.
    'build:done': async () => {
      vendored ??= writeVendoredPackages();
      await vendored;
      return writeContentProvenance(import.meta.dirname);
    },
  },
  entry: { '*': 'src/exports/**/*.ts' },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  /**
   * Every dependency is external already. mermaid, pdfjs-dist and lucide-react are
   * dev dependencies shipped in dist/vendor; the dynamic imports stay dynamic, so
   * the consumer's bundler still code-splits them.
   */
  format: {
    esm: { plugins: [vendoredPackages('.mjs')] },
    cjs: { dts: false, plugins: [vendoredPackages('.cjs')] },
  },
  minify: {
    compress: true,
    mangle: { toplevel: true },
    codegen: { removeWhitespace: true },
  },
  platform: 'browser',
  outExtensions: ({ format }) => ({
    js: format === 'es' ? '.mjs' : '.cjs',
    dts: format === 'es' ? '.d.mts' : '.d.cts',
  }),
  sourcemap: true,
  unbundle: true,
});

export { tsdownConfig as default };
