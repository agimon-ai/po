import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Bundle the opted-in public entries again, preferring local Worker implementations. */
export function workerEntries(server = 'generated/server.ts', outDir = 'dist') {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const entry = {};
  for (const [key, target] of Object.entries(manifest.exports)) {
    if (!target.workerd) continue;
    const name = key === '.' ? 'index' : key.slice(2);
    entry[name] = name === 'extensions/server' ? server : `src/exports/${name}.ts`;
  }
  return {
    entry,
    outDir: `${outDir}/worker`,
    clean: false,
    exports: false,
    platform: 'neutral',
    format: ['esm'],
    dts: true,
    outExtensions: () => ({ js: '.mjs', dts: '.d.ts' }),
    inputOptions: {
      resolve: {
        extensions: ['.edge.ts', '.edge.tsx', '.ts', '.tsx', '.mjs', '.js', '.json'],
        alias: {
          'virtual:po-worker-path': fileURLToPath(
            new URL('../packages/cli/po-cloudflare/workerPath.ts', import.meta.url),
          ),
          'virtual:po-worker-buffer': fileURLToPath(
            new URL('../packages/cli/po-cloudflare/workerBuffer.ts', import.meta.url),
          ),
        },
      },
    },
  };
}
