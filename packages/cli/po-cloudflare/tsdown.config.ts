import { defineConfig } from 'tsdown';

import { buildComposition, edgeInputOptions } from './edgeBuild.ts';

// Wrangler keeps names. Shorten functions first, but retain class names for libraries that inspect constructor.name.
const keepNames = { class: true, function: false };
const personal = process.env.PO_CLOUDFLARE_PERSONAL === '1';
const splitImages = personal && process.env.PO_SPLIT_IMAGES === '1';
const splitProviders = personal && process.env.PO_SPLIT_PROVIDERS === '1';
const splitCodeMode = personal && process.env.PO_SPLIT_CODEMODE === '1';
const composition = await buildComposition(process.env.PO_PLUGIN_SELECTION, {
  personal,
});
const localeAssets = personal ? new Map<string, string>() : undefined;
const resourceAssets = personal ? new Map<string, string>() : undefined;
const edge = edgeInputOptions(composition.webPackages, localeAssets, {
  resourceAssets,
  splitProviders,
  splitImages,
  splitCodeMode,
});

export default defineConfig({
  entry: {
    worker: 'src/bin/worker.ts',
    ...(splitImages ? { images: 'src/bin/images.ts' } : {}),
    ...(splitProviders ? { providers: 'src/bin/providers.ts' } : {}),
    ...(splitCodeMode ? { codemode: 'src/bin/codeMode.ts' } : {}),
  },
  outDir: 'dist',
  format: 'esm',
  platform: 'neutral',
  dts: false,
  minify: personal && { compress: { keepNames }, mangle: { keepNames } },
  clean: true,
  // TypeBox 1.4 builds three pure pipelines on import. Checking JSON never uses those codecs.
  treeshake: {
    moduleSideEffects(id) {
      if (/\/typebox\/build\/value\/(?:codec\/(?:encode|decode)|parse\/parse)\.mjs$/.test(id)) return false;
      return undefined;
    },
  },
  define: {
    __PO_NO_SSO__: JSON.stringify(personal),
    __PO_PERSONAL__: JSON.stringify(personal),
  },
  ...edge,
  plugins: [
    ...edge.plugins,
    {
      name: 'po-worker-composition',
      // Resolve the workspace's pinned Drizzle once across pnpm peer contexts.
      resolveId(source, _importer, options) {
        if (source === 'drizzle-orm' || source.startsWith('drizzle-orm/'))
          return this.resolve(source, import.meta.filename, { ...options, skipSelf: true });
        return undefined;
      },
      async generateBundle(_, bundle) {
        for (const [file, body] of localeAssets ?? []) {
          this.emitFile({ type: 'asset', fileName: `po-locales/${file}`, source: body });
        }
        for (const [file, body] of resourceAssets ?? []) {
          this.emitFile({ type: 'asset', fileName: `po-resources/${file}`, source: body });
        }
        // Only po-agent/images consumes this private asset. Keep its codecs, transforms and wasm-bindgen ABI.
        const photon = bundle['photon_rs_bg.wasm'];
        if (personal && photon?.type === 'asset' && typeof photon.source !== 'string') {
          const { default: binaryen } = await import('binaryen');
          const wasm = binaryen.readBinary(photon.source);
          try {
            wasm.setFeatures(binaryen.Features.All);
            const used = new Set([
              'fliph',
              'flipv',
              'resize',
              'photonimage_new',
              'photonimage_new_from_byteslice',
              'photonimage_get_width',
              'photonimage_get_height',
              'photonimage_get_raw_pixels',
              'photonimage_get_bytes',
              'photonimage_get_bytes_jpeg',
            ]);
            for (let i = wasm.getNumExports() - 1; i >= 0; i--) {
              const { name, kind } = binaryen.getExportInfo(wasm.getExportByIndex(i));
              if (kind === binaryen.ExternalFunction && !name.startsWith('__') && !used.has(name))
                wasm.removeExport(name);
            }
            wasm.runPasses(['remove-unused-module-elements']);
            photon.source = wasm.emitBinary();
          } finally {
            wasm.dispose();
          }
        }
        this.emitFile({ type: 'asset', fileName: 'worker-composition.json', source: JSON.stringify(composition) });
      },
    },
  ],
});
