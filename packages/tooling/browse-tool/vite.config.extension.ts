/**
 * Vite Configuration for Chrome Extension Build
 *
 * Builds the Chrome extension that provides bot-detection-free browser automation.
 * Output goes to dist/extension/ for Chrome to load.
 */

import { build } from 'esbuild';
import { defineConfig, loadEnv, normalizePath } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const extensionSrc = `${normalizePath(import.meta.dirname)}/src/extension`;

export default defineConfig(({ mode }) => ({
  plugins: [
    {
      // MV3 injects classic scripts. A shared Vite graph would import the worker's Effect chunk.
      name: 'standalone-content-scripts',
      async buildStart() {
        const result = await build({
          entryPoints: {
            content: `${extensionSrc}/content/index.ts`,
            pickerGuard: `${extensionSrc}/content/pickerGuard.ts`,
          },
          bundle: true,
          format: 'iife',
          platform: 'browser',
          target: 'esnext',
          outdir: 'dist/extension',
          write: false,
          sourcemap: loadEnv(mode, false, 'NODE_ENV').NODE_ENV !== 'production',
          metafile: true,
        });
        for (const file of Object.keys(result.metafile.inputs)) this.addWatchFile(file);
        for (const file of result.outputFiles) {
          const path = normalizePath(file.path);
          this.emitFile({ type: 'asset', fileName: path.slice(path.lastIndexOf('/') + 1), source: file.contents });
        }
      },
    },
    viteStaticCopy({
      targets: [
        { src: `${extensionSrc}/manifest.json`, dest: '.', rename: { stripBase: true } },
        { src: `${extensionSrc}/popup/popup.html`, dest: '.', rename: { stripBase: true } },
        { src: `${extensionSrc}/offscreen/offscreen.html`, dest: '.', rename: { stripBase: true } },
        { src: `${extensionSrc}/recorder/recorder.html`, dest: '.', rename: { stripBase: true } },
      ],
    }),
  ],
  build: {
    outDir: 'dist/extension',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        background: `${extensionSrc}/background/index.ts`,
        offscreen: `${extensionSrc}/offscreen/offscreen.ts`,
        popup: `${extensionSrc}/popup/popup.ts`,
        recorder: `${extensionSrc}/recorder/recorder.ts`,
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
    target: 'esnext',
    minify: false,
    // Off for release: the maps are ~770KB and ship inside the npm package.
    sourcemap: loadEnv(mode, false, 'NODE_ENV').NODE_ENV !== 'production',
  },
  resolve: {
    alias: {
      '@extension': extensionSrc,
    },
  },
}));
