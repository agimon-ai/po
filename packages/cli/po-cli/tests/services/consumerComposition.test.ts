import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type PresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import { FIXED_CORE_PACKAGES } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLayerResolvers, resolveExtensionComposition } from '../../src/builders/cli/extensionAssembler';
import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import { serverPackageCandidates } from '../../src/builders/server';
import { mcpPluginCandidates } from '../../src/builders/server/mcpBundle';
import { compositionPackageRoots } from '../../src/builders/web';
import { scanWebPlugins } from '../../src/builders/web/webPluginScan';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

const WORKSPACE_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const PACKAGE_MANIFEST = fileURLToPath(new URL('../../package.json', import.meta.url));
const temporaryRoots: string[] = [];

/** The fixed host packages Po itself declares, plus the core every one of them builds on. */
const FIXED_CORE_DEPENDENCIES = [
  ...FIXED_CORE_PACKAGES.filter((name) => name !== '@agimon-ai/po-cli'),
  '@agimon-ai/po-core',
];

interface PackageManifest {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function readManifest(): PackageManifest {
  return JSON.parse(fs.readFileSync(PACKAGE_MANIFEST, 'utf8')) as PackageManifest;
}

function selectablePackageNames(): string[] {
  const manifests = fs.globSync('{packages/default/*,packages/modes/*,layers/*/*}/package.json', {
    cwd: WORKSPACE_ROOT,
  });
  return manifests
    .map((manifest) => {
      const parsed = JSON.parse(fs.readFileSync(path.join(WORKSPACE_ROOT, manifest), 'utf8')) as { name?: unknown };
      if (typeof parsed.name !== 'string') throw new Error(`Package manifest has no name: ${manifest}`);
      return parsed.name;
    })
    .sort();
}

function makeRepository(): string {
  // Exercise the installed consumer, not the parent process's checkout overrides.
  vi.stubEnv('PO_CHECKOUT_PACKAGES', undefined);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-consumer-composition-')));
  temporaryRoots.push(root);
  installPoFixturePackages(root);
  return root;
}

/**
 * Installs a web-only package into the repository's own node_modules, or `managed` into the
 * shared runtime of a test Po home, and returns its manifest: the package's discovery anchor.
 */
function installWebPackage(root: string, name: string, managed = false): string {
  const poHome = path.join(root, '.po-home');
  if (managed) vi.stubEnv('PO_HOME', poHome);
  const packageRoot = path.join(managed ? path.join(poHome, 'runtime') : root, 'node_modules', name);
  fs.mkdirSync(packageRoot, { recursive: true });
  const manifestPath = path.join(packageRoot, 'package.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ name, type: 'module', poWeb: { pluginId: name } }));
  return fs.realpathSync(manifestPath);
}

function configuredPackages(root: string): PresetsConfig {
  return {
    default: { baseDirectory: root, packages: ['@scope/baseline'] },
    layers: {
      team: {
        baseDirectory: root,
        packages: ['@scope/team', { name: '@scope/optional-companion', optional: true }],
      },
    },
    defaultPreset: 'baseline',
    preset: {
      baseline: { description: 'Only configured defaults.', layers: [] },
      combined: { description: 'Defaults plus the selected layer.', layers: ['team'] },
    },
  };
}

function assemble(root: string, config: PresetsConfig, preset: string): readonly string[] {
  return resolveExtensionComposition({
    preset,
    presetsConfig: config,
    layers: resolveLayers(config, preset),
    resolvers: createLayerResolvers(root),
  }).packageEntries;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Po selectable package boundary', () => {
  it('keeps every default, mode, and layer package out of the root runtime closure', () => {
    const manifest = readManifest();
    const runtimeDependencies = {
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    };

    for (const name of selectablePackageNames()) expect(runtimeDependencies).not.toHaveProperty(name);
  });

  it('retains the fixed host foundation as workspace dependencies', () => {
    const { dependencies = {} } = readManifest();

    for (const name of FIXED_CORE_DEPENDENCIES) expect(dependencies[name]).toBe('workspace:*');
  });

  it('composes only the packages configured by the consumer', () => {
    const root = makeRepository();
    const baselineEntry = installWebPackage(root, '@scope/baseline');
    const teamEntry = installWebPackage(root, '@scope/team', true);
    const config = configuredPackages(root);

    const baseline = assemble(root, config, 'baseline');
    const combined = assemble(root, config, 'combined');

    const compact = path.join(root, 'node_modules/@agimon-ai/po-autocompact/dist/extensions/server.mjs');
    for (const entries of [baseline, combined]) {
      expect(entries.filter((entry) => entry.includes('po-autocompact'))).toEqual([compact]);
    }
    expect(baseline).toContain(baselineEntry);
    expect(baseline).not.toContain(teamEntry);
    expect(combined).toContain(baselineEntry);
    expect(combined).toContain(teamEntry);
    expect(combined.indexOf(baselineEntry)).toBeLessThan(combined.indexOf(teamEntry));
  });

  it('rejects an installed package that declares no Po contribution', () => {
    const root = makeRepository();
    const manifestPath = installWebPackage(root, '@scope/baseline');
    fs.writeFileSync(manifestPath, JSON.stringify({ name: '@scope/baseline', type: 'module' }));

    expect(createLayerResolvers(root).packageEntries?.('@scope/baseline')).toEqual([]);
    expect(() => assemble(root, configuredPackages(root), 'baseline')).toThrow(
      'declares no Po server, web or MCP contribution',
    );
  });

  it('discovers built environment server and vault fills without preset features', async () => {
    const packageEntries = assemble(
      WORKSPACE_ROOT,
      {
        layers: {},
        defaultPreset: 'empty',
        preset: { empty: { description: 'Empty', layers: [] } },
      },
      'empty',
    );
    const packageDir = path.join(WORKSPACE_ROOT, 'packages/foundations/po-environment');
    const server = path.join(packageDir, 'dist/extensions/server.mjs');
    expect(packageEntries).toContain(server);
    expect(fs.existsSync(server)).toBe(true);
    const roots = await compositionPackageRoots([{ packageEntries }]);
    expect(roots).toContain(packageDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    for (const field of ['poWeb', 'poNative'] as const) {
      const plugins = await scanWebPlugins(undefined, roots, undefined, field);
      const environment = plugins.filter((plugin) => plugin.packageDir === packageDir);
      expect(environment).toHaveLength(1);
      const client = field === 'poWeb' ? 'web' : 'native';
      expect(environment[0]?.client.entry).toBe('./dist/extensions/' + client + '.mjs');
      expect(manifest[field].brain.fills).toContainEqual(
        expect.objectContaining({ id: 'environment', slot: 'vault.environment' }),
      );
    }
  });

  it('discovers real native-only manifests through their server plugins', async () => {
    const root = makeRepository();
    const realPackages = [
      ['@agimon-ai/po-user-feedback', 'layers/agent/po-user-feedback'],
      ['@agimon-ai/po-model-guidance', 'layers/platform/po-model-guidance'],
    ] as const;
    for (const [name, directory] of realPackages) {
      const target = path.join(root, 'node_modules', name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const source = path.join(WORKSPACE_ROOT, directory);
      fs.mkdirSync(target, { recursive: true });
      fs.copyFileSync(path.join(source, 'package.json'), path.join(target, 'package.json'));
      fs.cpSync(path.join(source, 'dist'), path.join(target, 'dist'), { recursive: true, dereference: true });
      const manifest = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
      expect(manifest.pi).toBeUndefined();
      expect(manifest.exports['./extensions/pi']).toBeUndefined();
    }
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(
      path.join(root, '.po', 'presets.yaml'),
      `default:
  packages: ["@agimon-ai/po-user-feedback", "@agimon-ai/po-model-guidance"]
layers: {}
defaultPreset: native
preset:
  native:
    description: Native-only fixture.
    layers: []
`,
    );
    const [composition] = await rootCompositions({ root, homeDirectory: root, environment: {} });
    if (!composition) throw new Error('Expected the native mode composition.');
    const expectedNames = [
      '@agimon-ai/po-network',
      '@agimon-ai/po-pi-extension',
      ...realPackages.map(([name]) => name),
    ];
    const candidates = await serverPackageCandidates([composition]);
    for (const name of expectedNames) {
      expect(candidates.map((candidate) => candidate.declaration.packageName)).toContain(name);
      const candidate = candidates.find((candidate) => candidate.declaration.packageName === name)!;
      expect(candidate.owners).toEqual([{ preset: 'native', layer: 'default' }]);
      expect(composition.packageEntries).toContain(candidate.module);
      expect(await compositionPackageRoots([composition])).toContain(candidate.declaration.packageDir);
      const manifest = JSON.parse(fs.readFileSync(path.join(candidate.declaration.packageDir, 'package.json'), 'utf8'));
      expect(manifest.pi).toBeUndefined();
      expect(manifest.exports['./extensions/pi']).toBeUndefined();
    }
    expect((await mcpPluginCandidates([composition])).map((candidate) => candidate.declaration.packageName)).toContain(
      '@agimon-ai/po-model-guidance',
    );
    expect(composition.selections).toHaveLength(2);
    // Auto-stop only ever loaded for interactive Pi, which headless never was.
    expect(candidates.map((candidate) => candidate.declaration.packageName)).not.toContain('@agimon-ai/po-autostop');

    const localConfig: PresetsConfig = {
      default: { baseDirectory: root, packages: realPackages.map(([name]) => `./node_modules/${name}`) },
      layers: {},
      defaultPreset: 'native',
      preset: { native: { description: 'Native', layers: [] } },
    };
    const local = resolveExtensionComposition({
      preset: 'native',
      layers: [],
      presetsConfig: localConfig,
      resolvers: createLayerResolvers(root),
    });
    expect((await serverPackageCandidates([local])).map((candidate) => candidate.declaration.packageName)).toEqual(
      candidates.map((candidate) => candidate.declaration.packageName),
    );
  });

  it('requires valid native declarations and the real published server export for installed and local packages', () => {
    const root = makeRepository();
    const name = '@agimon-ai/po-user-feedback';
    const source = path.join(WORKSPACE_ROOT, 'layers/agent/po-user-feedback');
    const target = path.join(root, 'node_modules', name);
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(path.join(source, 'dist'), path.join(target, 'dist'), { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    const manifestPath = path.join(target, 'package.json');
    const resolvers = createLayerResolvers(root);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(resolvers.packageEntries?.(name)).toEqual([fs.realpathSync(path.join(target, manifest.poServer.dist))]);
    expect(resolvers.optionalPackageEntries?.(name)).toEqual(resolvers.packageEntries?.(name));
    const localSpecifier = './node_modules/@agimon-ai/po-user-feedback';
    expect(resolvers.localPackageEntries?.(localSpecifier, root)).toEqual(resolvers.packageEntries?.(name));

    const missingExport = { ...manifest, exports: { ...manifest.exports } };
    delete missingExport.exports['./extensions/server'];
    fs.writeFileSync(manifestPath, JSON.stringify(missingExport));
    expect(() => resolvers.packageEntries?.(name)).toThrow('must export its built poServer dist');
    expect(() => resolvers.localPackageEntries?.(localSpecifier, root)).toThrow('must export its built poServer dist');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, poServer: { ...manifest.poServer, dist: '../escape.mjs' } }),
    );
    expect(() => resolvers.packageEntries?.(name)).toThrow();
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, poServer: { ...manifest.poServer, scopes: ['invalid'] } }),
    );
    expect(() => resolvers.packageEntries?.(name)).toThrow();

    // A package declaring only Pi extensions contributes nothing to a Po host.
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ name, type: 'module', exports: manifest.exports, pi: { extensions: ['./dist/x.mjs'] } }),
    );
    expect(resolvers.packageEntries?.(name)).toEqual([]);
    expect(resolvers.localPackageEntries?.(localSpecifier, root)).toEqual([]);
  });

  it('does not resolve an absent selectable package through Po private dependencies', () => {
    const root = makeRepository();
    const resolvers = createLayerResolvers(root);

    expect(resolvers.optionalPackageEntries?.('@agimon-ai/po-plan')).toBeUndefined();
    expect(() => resolvers.packageEntries?.('@agimon-ai/po-plan')).toThrow(
      'Cannot resolve configured package "@agimon-ai/po-plan"',
    );
  });

  it('allows fixed host entries to resolve from the installed Po closure', () => {
    const root = makeRepository();
    const entry = createLayerResolvers(root).packageEntry('@agimon-ai/po-config/extensions/server');

    expect(entry).toBe(path.join(root, 'node_modules/@agimon-ai/po-config/dist/extensions/server.mjs'));
    expect(fs.existsSync(entry)).toBe(true);
  });
});
