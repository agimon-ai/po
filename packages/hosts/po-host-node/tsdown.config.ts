import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { defineConfig } from 'tsdown';

/**
 * Ship the resolver correction with the published Node host, including upm's workers.
 * Remove when an upgraded upm resolves bottom-sheet 5.2.14's malformed peer itself.
 * Fail closed on upgrades: neither other packages nor other invalid ranges are relaxed.
 *
 * Also teach upm's config loader an `npmrcFiles` option: extra `.npmrc` files read after
 * the user config and before `<dir>/.npmrc`, so a workspace's own registry routes and
 * credentials reach installs into Po's shared runtime without being copied there.
 */
function shipCompatibleUpm(): void {
  const source = path.dirname(createRequire(import.meta.url).resolve('upm'));
  const destination = path.resolve('dist/vendor/upm');
  fs.cpSync(source, destination, { recursive: true });
  fs.copyFileSync(path.join(source, '..', 'LICENSE'), path.join(destination, 'LICENSE'));
  patchOnce(
    path.join(destination, '_chunks/resolve.mjs'),
    'function me(e,t,n){',
    'if(t.name===`@gorhom/bottom-sheet`&&t.version===`5.2.14`&&t.peerDependencies?.["react-native-reanimated"]===`>=3.16.0 || >=4.0.0-`)t={...t,peerDependencies:{...t.peerDependencies,"react-native-reanimated":`>=3.16.0 || >=4.0.0-0`}};',
  );
  // Inside the loader `Ue(dir, options)`: `o` is the user config, `c` is `<dir>/.npmrc`, `r` the env.
  const loader = path.join(destination, '_chunks/main.mjs');
  patchOnce(loader, 'c=Le(Ge(b.path.join(e,Me)),r),', 'poNpmrcFiles=(t.npmrcFiles??[]).map(f=>Le(Ge(f),r)),');
  replaceOnce(loader, 'ze([s,o,c,i,l],t.registry)', 'ze([s,o,...poNpmrcFiles,c,i,l],t.registry)');
}

/** Inserts `addition` right after the one occurrence of `anchor`. */
function patchOnce(file: string, anchor: string, addition: string): void {
  replaceOnce(file, anchor, anchor + addition);
}

function replaceOnce(file: string, anchor: string, replacement: string): void {
  const original = fs.readFileSync(file, 'utf8');
  if (original.split(anchor).length !== 2) throw new Error(`The upm patch anchor changed in ${path.basename(file)}.`);
  fs.writeFileSync(
    file,
    original.replace(anchor, () => replacement),
  );
}

// ESM only: Node >= 24 loads it from CJS callers through `require(esm)`.
export const tsdownConfig = defineConfig({
  entry: {
    directoryWatchWorker: 'src/services/nodeDirectoryWatch/darwinWorker.ts',
    '*': 'src/exports/**/*.ts',
    bundlePublicationWorker: 'src/services/bundlePublication/worker.ts',
  },
  onSuccess: () => {
    shipCompatibleUpm();
  },
  clean: true,
  dts: { incremental: true, parallel: false, eager: true },
  exports: false,
  format: { esm: {} },
  platform: 'node',
  sourcemap: true,
  unbundle: true,
});

export { tsdownConfig as default };
