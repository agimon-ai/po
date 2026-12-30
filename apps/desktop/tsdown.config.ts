import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { inkLayout } from '@agimon-ai/po-backdrop-bamboo/inkGeometry';
import { defineConfig } from 'tsdown';

const require = createRequire(import.meta.url);
const BAMBOO_DAY_LAYERS = ['day-grain.webp', 'day-top-left.webp', 'day-bottom-left.webp', 'day-right.webp'] as const;

/**
 * Electron loads the main process and the preload as CommonJS.
 *
 * A sandboxed preload has no module loader of its own, so it must be a single
 * self-contained CJS file; the main process is emitted the same way rather than
 * split across two module systems for one app. `electron` itself stays external
 * because it is supplied by the runtime, not bundled.
 */
export default defineConfig({
  define: { __PO_CLOUD_SIGN_IN__: String(process.env.PO_DESKTOP_CLOUD_SIGN_IN !== 'false') },
  entry: {
    'bin/main': 'src/bin/main.ts',
    'bin/preload': 'src/bin/preload.ts',
  },
  copy: [
    ...BAMBOO_DAY_LAYERS.map((file) => ({
      from: require.resolve('@agimon-ai/po-backdrop-bamboo/assets/' + file),
      to: 'dist/assets/bamboo',
    })),
    { from: 'resources/icon-512.png', to: 'dist/assets', rename: 'startup-icon.png' },
    { from: 'resources/po-one-light.json', to: 'dist/assets' },
  ],
  async onSuccess() {
    const target = path.join('dist', 'assets', 'bamboo');
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'layout.json'), `${JSON.stringify(inkLayout(), null, 2)}\n`);
  },
  clean: true,
  dts: false,
  exports: false,
  format: ['cjs'],
  outExtensions: () => ({ js: '.cjs' }),
  platform: 'node',
  external: ['electron'],
  deps: { alwaysBundle: [/^effect(\/|$)/, /^@agimon-ai\/po-(config|contract|core|identity|host-node)(\/|$)/] },
  sourcemap: true,
  unbundle: false,
});
