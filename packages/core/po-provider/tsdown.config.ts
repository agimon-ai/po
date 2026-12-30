import { defineConfig, type TsdownPlugin } from 'tsdown';

/**
 * Pi publishes only an `import` export condition, so CJS chunks of ./pi require a sibling ESM re-export instead
 * (Node >=24 loads it through `require(esm)`). Adapted from po-transport/tsdown.config.ts; the `#interop/*` subpath
 * import in package.json resolves from any chunk depth.
 */
const ESM_INTEROP: Record<string, string> = {
  '@earendil-works/pi-ai': 'interop/piAi.mjs',
  '@earendil-works/pi-ai/providers/openai-codex': 'interop/piAiOpenaiCodex.mjs',
  '@earendil-works/pi-coding-agent': 'interop/piCodingAgent.mjs',
};

function requireEsmInterop(): TsdownPlugin {
  return {
    name: 'po-provider:require-esm-interop',
    resolveId: {
      order: 'pre',
      handler(source) {
        const file = ESM_INTEROP[source];
        return file ? { id: `#${file.slice(0, -'.mjs'.length)}`, external: true } : null;
      },
    },
    generateBundle() {
      for (const [specifier, fileName] of Object.entries(ESM_INTEROP)) {
        this.emitFile({ type: 'asset', fileName, source: `export * from '${specifier}';\n` });
      }
    },
  };
}

export const tsdownConfig = defineConfig({
  entry: { '*': 'src/exports/**/*.ts' },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: { esm: {}, cjs: { dts: false, plugins: [requireEsmInterop()] } },
  platform: 'node',
  sourcemap: true,
  unbundle: true,
});

export { tsdownConfig as default };
