import fs from 'node:fs';

import { requireEsmInterop, writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

/**
 * Runtime entry points. Shared with the private Cloudflare Worker build, which maps
 * `@agimon-ai/po-core/<subpath>` to these source files instead of `dist/`.
 */
const runtimeEntries: Record<string, string | string[]> = JSON.parse(
  fs.readFileSync(new URL('./runtimeEntries.json', import.meta.url), 'utf8'),
);

export default defineConfig([
  {
    entry: ['src/exports/apiContracts.ts'],
    clean: true,
    dts: { incremental: true, parallel: false, eager: true },
    exports: false,
    format: { esm: {}, cjs: { dts: false, plugins: [requireEsmInterop()] } },
    platform: 'node',
    sourcemap: true,
    // Contract graphs consume only this public entry, so it must carry its
    // implementation rather than import private dist modules.
    unbundle: false,
  },
  {
    entry: runtimeEntries,
    onSuccess: () => {
      writeContentProvenance(import.meta.dirname);
    },
    clean: false,
    dts: { incremental: true, parallel: false, eager: true },
    exports: false,
    format: { esm: {}, cjs: { dts: false, plugins: [requireEsmInterop()] } },
    platform: 'node',
    sourcemap: true,
    unbundle: true,
  },
]);
