import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { catalogPackages, writePackageCatalog } from '../../../../../scripts/po-package-catalog.mjs';
import { assertSupportedDesktopTarget } from '../../scripts/desktopTarget.mjs';
import { desktopEntries } from '../../scripts/entries.mjs';
import { copyRuntimePackages, nativeDependency } from '../../scripts/stageRuntime';
const workspaceRoot = path.resolve(import.meta.dirname, '../../../../..');
function bundledPoPackages(root: string, target: string) {
  return catalogPackages(root, { target });
}
const LINUX_TARGETS = ['linux-arm64', 'linux-x64'] as const;

function packageManifests(...groups: string[][]): { name: string; version: string; private?: boolean }[] {
  return groups.flatMap((segments) => {
    const groupRoot = path.join(workspaceRoot, ...segments);
    return fs
      .readdirSync(groupRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(groupRoot, entry.name, 'package.json')))
      .map((entry) => JSON.parse(fs.readFileSync(path.join(groupRoot, entry.name, 'package.json'), 'utf8')));
  });
}

describe('desktop release targets', () => {
  it.each(['darwin-arm64', 'linux-x64', 'linux-arm64'])('accepts %s', (target) => {
    expect(() => assertSupportedDesktopTarget(...target.split('-'))).not.toThrow();
  });

  it.each(['win32-x64', 'darwin-x64', 'linux-ia32'])('rejects %s', (target) => {
    expect(() => assertSupportedDesktopTarget(...target.split('-'))).toThrow(/not supported/u);
  });
});

describe('desktop catalogue targets', () => {
  it.each(['darwin-arm64', ...LINUX_TARGETS])('installs Outback in the %s web composition', (target) => {
    expect(bundledPoPackages(workspaceRoot, target)).toContainEqual(
      expect.objectContaining({ name: '@agimon-ai/po-template-3d', feature: true }),
    );
  });

  it.each(LINUX_TARGETS)('includes the %s Runner payloads', (target) => {
    const names = bundledPoPackages(workspaceRoot, target).map((entry) => entry.name);
    expect(names).toContain(`@agimon-ai/po-runner-rmux-${target}`);
    expect(names).toContain(`@agimon-ai/po-runner-rtk-${target}`);
  });

  it('never catalogues the Cloudflare Workers host', () => {
    for (const target of [undefined, ...LINUX_TARGETS]) {
      expect(catalogPackages(workspaceRoot, { target }).map((entry) => entry.name)).not.toContain(
        '@agimon-ai/po-cloudflare',
      );
    }
  });
});

describe('desktop native dependencies', () => {
  it.each(LINUX_TARGETS)('includes glibc only for %s', (target) => {
    expect(nativeDependency('@rolldown/binding-' + target + '-gnu', target)).toBe(true);
    expect(nativeDependency('@rolldown/binding-' + target + '-musl', target)).toBe(false);
    expect(nativeDependency('@rolldown/binding-darwin-arm64', target)).toBe(false);
  });
});

describe('desktop runtime dependency placement', () => {
  it('loads the built core catalog from staged dependencies without the checkout', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-core-catalog-')));
    const modules = path.join(root, 'node_modules');
    try {
      copyRuntimePackages(
        workspaceRoot,
        modules,
        new Set(['@agimon-ai/po-core']),
        path.join(workspaceRoot, 'packages/cli/po-cli'),
      );
      const schema = pathToFileURL(path.join(modules, '@agimon-ai/po-core/dist/src/schemas/pluginCatalog.mjs')).href;
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { pluginCatalogSchema } = await import(${JSON.stringify(schema)}); pluginCatalogSchema.parse({ packageTiers: {}, layers: [] });`,
        ],
        { cwd: root, env: { ...process.env, NODE_PATH: '' }, stdio: 'pipe' },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
  it.each([
    { roots: ['left', 'right', 'cache'], rightVersion: '2.0.0' },
    { roots: ['cache', 'right', 'left'], rightVersion: '2.0.0' },
    { roots: ['left', 'right', 'cache'], rightVersion: '1.0.0' },
  ])('preserves conflicting sources, roots, and cycles: $roots ($rightVersion)', ({ roots, rightVersion }) => {
    const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-deps-')));
    const source = path.join(temporary, 'source');
    const output = path.join(temporary, 'output', 'node_modules');
    const packageAt = (
      directory: string,
      name: string,
      version: string,
      dependencies: Record<string, string>,
      code: string,
    ): void => {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version, dependencies }));
      fs.writeFileSync(path.join(directory, 'index.js'), code);
    };
    try {
      for (const [name, version] of [
        ['left', '1.0.0'],
        ['right', rightVersion],
        ['extra', '4.0.0'],
      ]) {
        const directory = path.join(source, 'node_modules', name!);
        packageAt(
          directory,
          name!,
          '1.0.0',
          { cache: version!, ...(name === 'extra' ? {} : { shared: '1.0.0' }) },
          `exports.cache = require('cache'); ${name === 'extra' ? '' : "exports.shared = require('shared');"}`,
        );
        packageAt(
          path.join(directory, 'node_modules/cache'),
          'cache',
          version!,
          {},
          `module.exports = { id: '${name}' };`,
        );
      }
      packageAt(path.join(source, 'node_modules/cache'), 'cache', '3.0.0', {}, "module.exports = { id: 'root' };");
      packageAt(
        path.join(source, 'node_modules/shared'),
        'shared',
        '1.0.0',
        { left: '1.0.0' },
        "exports.left = require('left');",
      );
      const sharedRoot = path.join(source, 'node_modules/shared');
      const variants = ['debug', 'release'];
      for (const variant of variants) {
        const mobile = path.join(sharedRoot, 'prebuilds/output', variant, 'xcframeworks');
        fs.mkdirSync(mobile, { recursive: true });
        fs.writeFileSync(path.join(mobile, 'IOSFramework.tar.gz'), 'mobile-only');
      }
      const desktop = path.join(sharedRoot, 'prebuilds/darwin-arm64');
      fs.mkdirSync(desktop, { recursive: true });
      fs.writeFileSync(path.join(desktop, 'binding.node'), 'desktop-runtime');
      const copied = new Map<string, string>();
      copyRuntimePackages(source, output, new Set(roots), source, new Set(), copied);
      copyRuntimePackages(source, output, new Set(['extra']), source, new Set(), copied);
      const relocated = path.join(temporary, 'relocated');
      fs.cpSync(path.dirname(output), relocated, { recursive: true });
      fs.rmSync(source, { recursive: true });
      const require = createRequire(path.join(relocated, 'package.json'));
      const left = require('left') as { cache: { id: string }; shared: { left: unknown } };
      const right = require('right') as typeof left;
      expect(left.cache.id).toBe('left');
      expect(right.cache.id).toBe('right');
      expect((require('cache') as { id: string }).id).toBe('root');
      expect((require('extra') as { cache: { id: string } }).cache.id).toBe('extra');
      expect(left.shared).toBe(right.shared);
      expect(left.shared.left).toBe(left);
      for (const variant of variants) {
        expect(
          fs.existsSync(path.join(relocated, 'node_modules/shared/prebuilds/output', variant, 'xcframeworks')),
        ).toBe(false);
      }
      expect(
        fs.readFileSync(path.join(relocated, 'node_modules/shared/prebuilds/darwin-arm64/binding.node'), 'utf8'),
      ).toBe('desktop-runtime');
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });
  it('copies published layer payloads without workspace previews, source maps or unselected optional peers', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-payload-')));
    const source = path.join(root, 'source');
    const feature = path.join(source, 'layers', 'design', 'feature');
    const output = path.join(root, 'output', 'node_modules');
    try {
      fs.mkdirSync(path.join(source, 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(feature, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(feature, '.tmp'), { recursive: true });
      fs.writeFileSync(
        path.join(feature, 'package.json'),
        JSON.stringify({
          name: 'feature',
          main: 'dist/index.cjs',
          files: ['dist'],
          dependencies: { required: '1.0.0' },
          peerDependencies: { mobile: '1.0.0', selected: '1.0.0' },
          peerDependenciesMeta: { mobile: { optional: true }, selected: { optional: true } },
        }),
      );
      fs.writeFileSync(path.join(feature, 'dist/index.cjs'), "module.exports = require('required');");
      fs.writeFileSync(path.join(feature, 'dist/index.cjs.map'), 'debug-only');
      fs.writeFileSync(path.join(feature, 'dist/lookup.map'), 'runtime-data');
      fs.writeFileSync(path.join(feature, '.tmp/preview.html'), 'workspace-only');
      fs.symlinkSync(feature, path.join(source, 'node_modules/feature'), 'dir');
      for (const name of ['required', 'mobile', 'selected']) {
        const directory = path.join(source, 'node_modules', name);
        fs.mkdirSync(directory);
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, main: 'index.js' }));
        fs.writeFileSync(path.join(directory, 'index.js'), 'module.exports = 7;');
        fs.writeFileSync(path.join(directory, 'index.js.map'), 'debug-only');
        fs.mkdirSync(path.join(directory, 'demo'));
        fs.writeFileSync(path.join(directory, 'demo/index.html'), 'demo-only');
      }
      copyRuntimePackages(source, output, new Set(['feature', 'selected']), source);
      fs.rmSync(source, { recursive: true });
      const require = createRequire(path.join(root, 'output/package.json'));
      expect(require('feature')).toBe(7);
      expect(require('selected')).toBe(7);
      expect(fs.existsSync(path.join(output, 'mobile'))).toBe(false);
      expect(fs.existsSync(path.join(output, 'feature/.tmp'))).toBe(false);
      expect(fs.existsSync(path.join(output, 'feature/dist/index.cjs.map'))).toBe(false);
      expect(fs.existsSync(path.join(output, 'required/index.js.map'))).toBe(false);
      expect(fs.existsSync(path.join(output, 'required/demo'))).toBe(false);
      expect(fs.readFileSync(path.join(output, 'feature/dist/lookup.map'), 'utf8')).toBe('runtime-data');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('stages native UI build inputs and dependencies without phone-shell peers', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-native-ui-')));
    const source = path.join(root, 'source');
    const output = path.join(root, 'output', 'node_modules');
    try {
      for (const [name, manifest, code] of [
        [
          '@agimon-ai/po-native-components',
          { dependencies: { required: '1.0.0' }, peerDependencies: { 'react-native': '0.88.0' } },
          "module.exports = require('required');",
        ],
        ['required', { peerDependencies: { react: '19.3.1' } }, 'module.exports = 7;'],
        ['react', {}, 'module.exports = 19;'],
        ['react-native', {}, 'module.exports = "phone-only";'],
      ] as const) {
        const directory = path.join(source, 'node_modules', name);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, main: 'index.js', ...manifest }));
        fs.writeFileSync(path.join(directory, 'index.js'), code);
      }
      copyRuntimePackages(source, output, new Set(['@agimon-ai/po-native-components']), source);
      fs.rmSync(source, { recursive: true });
      const require = createRequire(path.join(root, 'output/package.json'));
      expect(require('@agimon-ai/po-native-components')).toBe(7);
      expect(require('react')).toBe(19);
      expect(fs.existsSync(path.join(output, 'react-native'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('uses published entries without reaching into sources', () => {
  for (const entry of [...Object.values(desktopEntries), '@agimon-ai/po-web/bin/serve', '@agimon-ai/po-web']) {
    expect(fs.existsSync(new URL(import.meta.resolve(entry))), entry).toBe(true);
  }
});

describe('desktop Po package catalog', () => {
  it('includes selectable layer packages', () => {
    const names = bundledPoPackages(workspaceRoot, `${process.platform}-${process.arch}`).map((entry) => entry.name);

    expect(names).toEqual(
      expect.arrayContaining([
        '@agimon-ai/po-computer-use',
        `@agimon-ai/po-runner-rmux-${process.platform}-${process.arch}`,
        `@agimon-ai/po-runner-rtk-${process.platform}-${process.arch}`,
        '@agimon-ai/po-sandbox',
        '@agimon-ai/po-task',
        '@agimon-ai/po-team',
        '@agimon-ai/po-user-feedback',
      ]),
    );
  });
});

describe('shared Po package catalogue writer', () => {
  it('lists exactly the public feature packages and default client payloads in the install set', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-catalog-'));
    try {
      const catalog = writePackageCatalog({ root: workspaceRoot, outDir });
      const layerGroups = fs
        .readdirSync(path.join(workspaceRoot, 'layers'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => ['layers', entry.name]);
      const features = packageManifests(['packages', 'default'], ['packages', 'modes'], ...layerGroups)
        .filter((manifest) => manifest.private !== true && manifest.name !== '@agimon-ai/po-template-3d')
        .map((manifest) => manifest.name)
        .sort((left, right) => left.localeCompare(right));

      const identity = '@agimon-ai/po-identity';
      const desktop = '@agimon-ai/po-template-desktop';
      const elegant = '@agimon-ai/po-template-elegant';
      const clientPayloads = [identity];
      expect(catalog.install).toEqual(
        [...features, ...clientPayloads].sort((left, right) => left.localeCompare(right)),
      );
      expect(
        catalog.pluginCatalog.layers.find(({ id }) => id === 'identity')?.packages.map(({ name }) => name),
      ).toEqual(['@agimon-ai/po-auth-server', identity]);
      expect(
        catalog.pluginCatalog.layers.find(({ id }) => id === 'template')?.packages.map(({ name }) => name),
      ).toEqual(['@agimon-ai/po-backdrop-bamboo', '@agimon-ai/po-template-advanced', desktop, elegant]);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, 'index.json'), 'utf8'))).toEqual(catalog);
      const versions = new Map(
        packageManifests(
          ['packages', 'cli'],
          ['packages', 'core'],
          ['packages', 'hosts'],
          ['packages', 'tooling'],
          ['packages', 'foundations'],
          ['packages', 'default'],
          ['packages', 'modes'],
          ['packages', 'utils'],
          ...layerGroups,
        ).map((manifest) => [manifest.name, manifest.version]),
      );
      const clientManifests = packageManifests(['packages', 'clients']);
      for (const client of clientPayloads) {
        const manifest = clientManifests.find(({ name }) => name === client);
        if (!manifest) throw new Error(`Missing client manifest: ${client}`);
        versions.set(client, manifest.version);
      }
      for (const [name, entry] of Object.entries(catalog.packages)) {
        expect(entry.archive, name).toBeUndefined();
        expect(entry.version, name).toBe(versions.get(name));
        expect(name).not.toMatch(/-(darwin|linux)-(arm64|x64)$/u);
        for (const dependency of entry.dependencies) expect(catalog.packages).toHaveProperty([dependency]);
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
