import fs from 'node:fs';
import path from 'node:path';

import { defineConfig } from 'vitest/config';

// Runs tests/edge/** the way the Worker build resolves code: `.edge` siblings win, and po-core resolves to its
// source (named runtime entries, else src/exports) so its own `.edge` variants apply as well.
const core = path.resolve(import.meta.dirname, '../../core/po-core');
const coreEntries = JSON.parse(fs.readFileSync(path.join(core, 'runtimeEntries.json'), 'utf8')) as Record<
  string,
  unknown
>;

export default defineConfig({
  plugins: [
    {
      name: 'po-core-source',
      enforce: 'pre',
      resolveId(source) {
        if (!source.startsWith('@agimon-ai/po-core/')) return undefined;
        const subpath = source.slice('@agimon-ai/po-core/'.length);
        const entry = coreEntries[subpath];
        return path.join(core, typeof entry === 'string' ? entry : `src/exports/${subpath}.ts`);
      },
    },
  ],
  resolve: {
    alias: {
      'virtual:po-bundle': path.resolve(core, 'tests/edge/fixtures/poBundle.ts'),
      'virtual:po-worker-buffer': path.resolve(import.meta.dirname, '../../cli/po-cloudflare/workerBuffer.ts'),
      'virtual:po-worker-crypto': path.resolve(import.meta.dirname, '../../cli/po-cloudflare/workerCrypto.ts'),
      'virtual:po-worker-async-context': path.resolve(
        import.meta.dirname,
        '../../cli/po-cloudflare/workerAsyncContext.ts',
      ),
    },
    extensions: ['.edge.ts', '.edge.tsx', '.ts', '.tsx', '.mjs', '.js', '.json'],
  },
  test: {
    globals: true,
    environment: 'node',
    globalSetup: ['../../../configs/vitest/isolateHome.ts'],
    include: ['tests/edge/**/*.test.ts'],
  },
});
