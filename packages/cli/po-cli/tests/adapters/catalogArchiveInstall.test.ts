import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import type { PresetsConfig } from '@agimon-ai/po-config/presets';
import { installRuntimePackages } from '@agimon-ai/po-host-node/runtimePackages';
import { afterEach, describe, expect, it } from 'vitest';

import { ensureLayerPackages, pruneStagedCatalogArchives } from '../../src/composition/layerPackageInstaller';

const PACKAGE_A = '@po-test/catalog-a';
const PACKAGE_B = '@po-test/catalog-b';
const PACKAGE_C = '@po-test/catalog-c';
const NO_LAYERS: PresetsConfig = { layers: {}, preset: {} } as unknown as PresetsConfig;

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Packs a one-file package the way npm does, with everything under `package/`. */
function packArchive(directory: string, manifest: Record<string, unknown>, source: string): string {
  const staging = fs.mkdtempSync(path.join(directory, 'pack-'));
  fs.mkdirSync(path.join(staging, 'package'));
  fs.writeFileSync(path.join(staging, 'package', 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(staging, 'package', 'index.js'), source);
  const archive = path.join(directory, `${String(manifest.name).replace('@', '').replace('/', '-')}.tgz`);
  execFileSync('tar', ['-czf', archive, '-C', staging, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  fs.rmSync(staging, { recursive: true, force: true });
  return archive;
}

describe('catalogue archives through real upm', () => {
  it('installs archives that depend on other archives offline', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-catalog-archives-'));
    temporaryRoots.push(root);
    const catalogDirectory = path.join(root, 'catalog');
    fs.mkdirSync(catalogDirectory);
    const archiveB = packArchive(
      catalogDirectory,
      { name: PACKAGE_B, version: '1.0.0', main: 'index.js' },
      "module.exports = 'b';\n",
    );
    const archiveC = packArchive(
      catalogDirectory,
      { name: PACKAGE_C, version: '1.0.0', main: 'index.js', dependencies: { [PACKAGE_B]: '1.0.0' } },
      `module.exports = 'c' + require('${PACKAGE_B}');\n`,
    );
    const archiveA = packArchive(
      catalogDirectory,
      {
        name: PACKAGE_A,
        version: '1.0.0',
        main: 'index.js',
        // A range the catalogue's copy does not satisfy still gets the catalogue's copy.
        dependencies: { [PACKAGE_B]: '0.0.0', [PACKAGE_C]: '1.0.0' },
        // Not published anywhere: staging must drop it, or the offline install fails.
        devDependencies: { '@po-test/unpublished-dev-tool': '1.0.0' },
      },
      `module.exports = 'a' + require('${PACKAGE_B}') + require('${PACKAGE_C}');\n`,
    );
    const catalog = path.join(catalogDirectory, 'index.json');
    fs.writeFileSync(
      catalog,
      JSON.stringify({
        version: 1,
        packages: {
          [PACKAGE_A]: { archive: path.basename(archiveA), version: '1.0.0', dependencies: [PACKAGE_B, PACKAGE_C] },
          [PACKAGE_C]: { archive: path.basename(archiveC), version: '1.0.0', dependencies: [PACKAGE_B] },
          [PACKAGE_B]: { archive: path.basename(archiveB), version: '1.0.0', dependencies: [] },
        },
        install: [PACKAGE_A],
      }),
    );
    const poHome = path.join(root, 'po-home');
    const environment = { HOME: root, PO_HOME: poHome, PO_PACKAGE_CATALOG: catalog };
    const runtime = path.join(poHome, 'runtime');
    const install = (options: Parameters<typeof installRuntimePackages>[0]) =>
      installRuntimePackages({ ...options, preferOffline: false, offline: true });

    await ensureLayerPackages(
      { repoRoot: root, config: NO_LAYERS, layers: [], environment, specifiers: [PACKAGE_A], exactManifest: true },
      { install },
    );

    const runtimeRequire = createRequire(path.join(runtime, 'package.json'));
    expect(runtimeRequire(PACKAGE_A)).toBe('abcb');
    const stagedA = fs.realpathSync(path.join(runtime, 'node_modules', ...PACKAGE_A.split('/')));
    expect(stagedA.startsWith(fs.realpathSync(path.join(runtime, 'catalog')))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(stagedA, 'package.json'), 'utf8'))).not.toHaveProperty(
      'devDependencies',
    );

    // A new archive for the same name is staged afresh. The install keeps the superseded copy,
    // which a running server may still import from; sync's gated prune removes it.
    const stagedBefore = fs.readdirSync(path.join(runtime, 'catalog')).sort();
    packArchive(catalogDirectory, { name: PACKAGE_B, version: '1.0.0', main: 'index.js' }, "module.exports = 'B';\n");
    await ensureLayerPackages(
      { repoRoot: root, config: NO_LAYERS, layers: [], environment, specifiers: [PACKAGE_A], exactManifest: true },
      { install },
    );

    expect(fs.readdirSync(path.join(runtime, 'catalog'))).toHaveLength(4);
    const superseded = stagedBefore.filter(
      (entry) => !fs.readFileSync(path.join(runtime, 'package.json'), 'utf8').includes(entry),
    );
    expect(superseded).toHaveLength(1);
    expect(await pruneStagedCatalogArchives(runtime)).toEqual(superseded);
    const stagedAfter = fs.readdirSync(path.join(runtime, 'catalog')).sort();
    expect(stagedAfter).toHaveLength(3);
    expect(stagedAfter.filter((entry) => stagedBefore.includes(entry))).toHaveLength(2);
    const output = execFileSync(process.execPath, ['-e', `process.stdout.write(require('${PACKAGE_A}'))`], {
      cwd: runtime,
      encoding: 'utf8',
    });
    expect(output).toBe('aBcB');
  });
});
