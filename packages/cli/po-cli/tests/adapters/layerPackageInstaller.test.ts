import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PresetsConfig } from '@agimon-ai/po-config/presets';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { InstallRuntimePackagesOptions } from '@agimon-ai/po-host-node/runtimePackages';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ExtensionLayerResolvers } from '../../src/builders/cli/extensionAssembler';
import {
  catalogInstallSpecifiers,
  installCuratedPackages,
  ensureLayerPackages,
  ensureManagedPackageManifest,
  missingLayerPackageSpecifiers,
  packageCatalogHash,
  SAFE_TRANSITIVE_OVERRIDES,
} from '../../src/composition/layerPackageInstaller';

const runtimePackages = vi.hoisted(() => ({
  installRuntimePackages: vi.fn(),
  resolveNewest: vi.fn(),
}));
vi.mock('@agimon-ai/po-host-node/runtimePackages', () => runtimePackages);
// The CLI package root decides where a bundled catalogue is looked up; a missing root
// keeps these tests independent of a catalogue written into this checkout's dist.
const packageRoot = vi.hoisted(() => ({ current: '/nonexistent-po-package-root' }));
vi.mock('../../src/builders/cli/entryResolution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/builders/cli/entryResolution')>()),
  poPackageRoot: () => packageRoot.current,
}));

const tempDirectories: string[] = [];

/** A Po root plus a Po home of its own; the shared runtime lives under that home. */
function workspace(): { root: string; home: string; runtime: string; environment: NodeJS.ProcessEnv } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-layer-packages-'));
  tempDirectories.push(root);
  const home = path.join(root, 'po-home');
  return { root, home, runtime: path.join(home, 'runtime'), environment: { PO_HOME: home } };
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  packageRoot.current = '/nonexistent-po-package-root';
  vi.clearAllMocks();
});

function config(
  selectedPackages: PresetsConfig['layers'][string]['packages'],
  defaultPackages?: PresetsConfig['layers'][string]['packages'],
): PresetsConfig {
  return {
    ...(defaultPackages
      ? { default: { baseDirectory: '/repo', filePath: '/repo/.po/presets.yaml', packages: defaultPackages } }
      : {}),
    defaultPreset: 'copilot',
    preset: {
      copilot: { description: 'Selected fixture mode.', layers: ['selected'] },
    },
    layers: {
      selected: { baseDirectory: '/repo', packages: selectedPackages },
      unselected: { baseDirectory: '/repo', packages: ['@scope/unselected'] },
    },
  };
}

function writeRuntimePackage(runtime: string, name: string, version: string): void {
  const directory = path.join(runtime, 'node_modules', ...name.split('/'));
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), `${JSON.stringify({ name, version })}\n`);
}

interface RuntimeManifest {
  dependencies: Record<string, string>;
  workspaces?: string[];
  overrides: Record<string, unknown>;
  pnpm: { overrides: Record<string, unknown> };
}

interface PackedManifest {
  name: string;
  version: string;
  devDependencies?: Record<string, string>;
}

/** Packs a manifest-only package the way npm does, with everything under `package/`. */
function packArchive(directory: string, manifest: PackedManifest): string {
  const staging = fs.mkdtempSync(path.join(directory, 'pack-'));
  fs.mkdirSync(path.join(staging, 'package'));
  fs.writeFileSync(path.join(staging, 'package', 'package.json'), JSON.stringify(manifest));
  const archive = path.join(directory, `${manifest.name.replace('@', '').replace('/', '-')}.tgz`);
  // Match npm's file paths without host-specific metadata or a root directory entry.
  // Owner 0 keeps ustar valid on hosts whose uid or gid exceeds its 7-digit octal field.
  execFileSync(
    'tar',
    ['--format=ustar', '--owner=0', '--group=0', '-czf', archive, '-C', staging, 'package/package.json'],
    {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    },
  );
  fs.rmSync(staging, { recursive: true, force: true });
  return archive;
}

function runtimeManifest(runtime: string): RuntimeManifest {
  return JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8')) as RuntimeManifest;
}

function resolvers(resolve: (specifier: string) => string[] | undefined): ExtensionLayerResolvers {
  return {
    ownEntry: (name) => `/own/${name}.mjs`,
    packageEntry: (specifier) => `/package/${specifier}`,
    optionalPackageEntry: (specifier) => resolve(specifier)?.[0],
    optionalPackageEntries: resolve,
    localEntry: () => undefined,
  };
}

/** An install seam that makes the given specifiers resolve once it has run. */
function installing(provides: (specifier: string) => string[] | undefined): {
  install: ReturnType<typeof vi.fn<(options: InstallRuntimePackagesOptions) => Promise<unknown>>>;
  resolvers: ExtensionLayerResolvers;
} {
  let installed = false;
  const install = vi.fn(async (_options: InstallRuntimePackagesOptions): Promise<unknown> => {
    installed = true;
    return undefined;
  });
  return { install, resolvers: resolvers((specifier) => (installed ? provides(specifier) : undefined)) };
}

function failure(code: string): Error {
  return Object.assign(new Error(`upm failed with ${code}`), { code });
}

describe('missingLayerPackageSpecifiers', () => {
  it('selects configured defaults before active layers and deduplicates missing specifiers', () => {
    const modes = config(
      ['@scope/shared/extensions/layer', '@scope/selected'],
      ['@scope/default', '@scope/shared/extensions/default', '@scope/default'],
    );

    expect(
      missingLayerPackageSpecifiers(
        modes,
        ['selected'],
        resolvers(() => undefined),
      ),
    ).toEqual([
      '@scope/default',
      '@scope/shared/extensions/default',
      '@scope/shared/extensions/layer',
      '@scope/selected',
    ]);
  });

  it('selects only unresolved required bare packages from active layers', () => {
    const modes = config([
      '@scope/missing/extensions/pi',
      '@scope/missing/extensions/secondary',
      'plain-missing',
      '@scope/ready',
      '@scope/broken',
      { name: '@scope/optional', optional: true },
      './extensions/local-package',
    ]);
    const resolve = resolvers((specifier) => {
      if (specifier === '@scope/ready') return ['/ready.mjs'];
      if (specifier === '@scope/broken') return [];
      return undefined;
    });

    expect(missingLayerPackageSpecifiers(modes, ['selected'], resolve)).toEqual([
      '@scope/missing/extensions/pi',
      '@scope/missing/extensions/secondary',
      'plain-missing',
    ]);
  });

  it('rejects an unknown selected layer', () => {
    expect(() =>
      missingLayerPackageSpecifiers(
        config([]),
        ['absent'],
        resolvers(() => undefined),
      ),
    ).toThrow('Unknown layer: absent');
  });
});

describe('ensureLayerPackages', () => {
  it('pins runtime compatibility and vulnerable version ranges without changing security repair lines', () => {
    expect(SAFE_TRANSITIVE_OVERRIDES).toEqual({
      '@earendil-works/pi-codemode': '1.10.0',
      '@hono/node-server@2.0.0 - 2.0.9': '^2.0.10',
      '@opentelemetry/core@2.0.0 - 2.7.999': '2.8.0',
      'brace-expansion@1.0.0 - 1.1.20': '^1.1.21',
      'brace-expansion@5.0.0 - 5.0.11': '^5.0.12',
      'hono@4.0.0 - 4.13.25': '4.13.26',
      'js-yaml@4.0.0 - 4.3.1': '^4.3.2',
      'js-yaml@5.0.0 - 5.2.1': '^5.2.2',
      'liquidjs@10.0.0 - 10.27.1': '^10.27.2',
      'minimatch@11.0.0 - 11.0.24': '^11.0.25',
      'protobufjs@8.0.0 - 8.7.1': '^8.7.2',
      'semver@7.0.0 - 7.8.5': '^7.8.6',
      'undici@7.0.0 - 7.30.0': '^7.30.1',
      'ws@8.0.0 - 8.22.999': '^8.23.0',
    });
  });

  it('writes the complete secure package graph into the shared runtime and installs it once', async () => {
    const { root, home, runtime, environment } = workspace();
    const seam = installing((specifier) => {
      if (specifier === '@scope/default/extensions/pi') return ['/runtime/default.mjs'];
      if (specifier.startsWith('@scope/missing/')) return [`/runtime/${specifier}.mjs`];
      if (specifier === 'plain-missing') return ['/runtime/plain-missing.mjs'];
      return undefined;
    });

    await expect(
      ensureLayerPackages(
        {
          repoRoot: root,
          config: config(
            ['@scope/missing/extensions/secondary', 'plain-missing'],
            ['@scope/default/extensions/pi', '@scope/missing/extensions/pi'],
          ),
          layers: ['selected'],
          environment,
        },
        seam,
      ),
    ).resolves.toEqual({
      installed: ['npm:@scope/default', 'npm:@scope/missing', 'npm:plain-missing'],
      updated: [],
      unchecked: [],
    });

    expect(seam.install).toHaveBeenCalledOnce();
    expect(seam.install).toHaveBeenCalledWith({
      dir: runtime,
      poHome: home,
      // The root's own .npmrc routes and authenticates its layers' registries.
      npmrcFiles: [path.join(root, '.npmrc')],
      preferOffline: true,
      environment,
      log: expect.any(Function),
    });
    // Nothing lands in the root itself.
    expect(fs.existsSync(path.join(root, '.pi'))).toBe(false);
    const manifest = runtimeManifest(runtime);
    expect(manifest.dependencies).toEqual({
      '@scope/default': '*',
      '@scope/missing': '*',
      'plain-missing': '*',
    });
    expect(manifest.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
    expect(manifest.pnpm.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
  });

  it('defaults the shared runtime to ~/.po/runtime under the environment HOME', async () => {
    const { root } = workspace();
    const home = path.join(root, 'user');
    const seam = installing(() => ['/runtime/missing.mjs']);

    await ensureLayerPackages(
      { repoRoot: root, config: config(['@scope/missing']), layers: ['selected'], environment: { HOME: home } },
      seam,
    );

    expect(seam.install).toHaveBeenCalledWith(
      expect.objectContaining({ dir: path.join(home, '.po', 'runtime'), poHome: path.join(home, '.po') }),
    );
    expect(runtimeManifest(path.join(home, '.po', 'runtime')).dependencies).toEqual({ '@scope/missing': '*' });
  });

  it('installs with upm by default and forwards only its warnings as progress', async () => {
    const { root, environment } = workspace();
    let installed = false;
    runtimePackages.installRuntimePackages.mockImplementation(async (options: InstallRuntimePackagesOptions) => {
      options.log?.('resolving demo', 'info');
      options.log?.('demo-b gives no publish dates', 'warn');
      installed = true;
    });
    const progress: string[] = [];

    await ensureLayerPackages(
      {
        repoRoot: root,
        config: config(['@scope/missing']),
        layers: ['selected'],
        environment,
        onProgress: (message) => progress.push(message),
      },
      { resolvers: resolvers(() => (installed ? ['/runtime/missing.mjs'] : undefined)) },
    );

    expect(runtimePackages.installRuntimePackages).toHaveBeenCalledOnce();
    expect(progress).toEqual(['installing 1 missing package', 'demo-b gives no publish dates']);
  });

  it('stages catalog archives as runtime workspaces the manifest depends on', async () => {
    const { root, runtime, environment } = workspace();
    const catalogRoot = path.join(root, 'catalog');
    const catalog = path.join(catalogRoot, 'index.json');
    fs.mkdirSync(catalogRoot, { recursive: true });
    const archive = packArchive(catalogRoot, {
      name: '@agimon-ai/po-help',
      version: '1.0.0',
      devDependencies: { x: '1' },
    });
    const dependencyArchive = packArchive(catalogRoot, { name: '@agimon-ai/po-core', version: '1.0.0' });
    const unusedArchive = packArchive(catalogRoot, { name: '@agimon-ai/po-unused', version: '1.0.0' });
    fs.writeFileSync(
      catalog,
      JSON.stringify({
        version: 1,
        packages: {
          '@agimon-ai/po-help': { archive: path.basename(archive), dependencies: ['@agimon-ai/po-core'] },
          '@agimon-ai/po-core': { archive: path.basename(dependencyArchive), dependencies: [] },
          '@agimon-ai/po-unused': { archive: path.basename(unusedArchive), dependencies: [] },
        },
      }),
    );
    const seam = installing((specifier) => {
      if (specifier === '@agimon-ai/po-help') return ['/runtime/help.mjs'];
      if (specifier === '@scope/external') return ['/runtime/external.mjs'];
      return undefined;
    });

    await expect(
      ensureLayerPackages(
        {
          repoRoot: root,
          config: config(['@agimon-ai/po-help', '@scope/external']),
          layers: ['selected'],
          environment: { ...environment, PO_PACKAGE_CATALOG: catalog },
        },
        seam,
      ),
    ).resolves.toEqual({
      installed: ['npm:@agimon-ai/po-help@workspace:*', 'npm:@scope/external'],
      updated: [],
      unchecked: [],
    });

    const manifest = runtimeManifest(runtime);
    expect(manifest.dependencies).toEqual({
      '@agimon-ai/po-help': 'workspace:*',
      '@scope/external': '*',
      '@agimon-ai/po-core': 'workspace:*',
    });
    expect(manifest.workspaces).toHaveLength(2);
    const stagedNames = (manifest.workspaces ?? []).map((directory) => {
      expect(directory).toMatch(/^catalog\/[0-9a-f]{64}$/);
      return (JSON.parse(fs.readFileSync(path.join(runtime, directory, 'package.json'), 'utf8')) as PackedManifest)
        .name;
    });
    expect(stagedNames.sort()).toEqual(['@agimon-ai/po-core', '@agimon-ai/po-help']);
    const help = (manifest.workspaces ?? []).find((directory) =>
      fs.readFileSync(path.join(runtime, directory, 'package.json'), 'utf8').includes('po-help'),
    );
    expect(fs.readFileSync(path.join(runtime, help!, 'package.json'), 'utf8')).not.toContain('devDependencies');
    expect(fs.readdirSync(path.join(runtime, 'catalog'))).toHaveLength(2);
    expect(manifest.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
    expect(manifest.pnpm.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
  });

  it('drops catalog archives another process wrote when this run has no catalog', async () => {
    const { root, runtime, environment } = workspace();
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(
      path.join(runtime, 'package.json'),
      JSON.stringify({
        dependencies: { '@agimon-ai/po-help': 'file:../../Po.app/catalog/po-help.tgz', other: '^1.0.0' },
        overrides: { '@agimon-ai/po-core': 'file:../../Po.app/catalog/po-core.tgz', custom: '1.0.0' },
        pnpm: { overrides: { '@agimon-ai/po-core': 'file:../../Po.app/catalog/po-core.tgz' } },
      }),
    );
    const seam = installing(() => ['/runtime/help.mjs']);

    await ensureLayerPackages(
      { repoRoot: root, config: config(['@agimon-ai/po-help']), layers: ['selected'], environment },
      seam,
    );

    const manifest = runtimeManifest(runtime);
    expect(manifest.dependencies).toEqual({ '@agimon-ai/po-help': '*', other: '^1.0.0' });
    expect(manifest.overrides).toEqual({ custom: '1.0.0', ...SAFE_TRANSITIVE_OVERRIDES });
    expect(manifest.pnpm.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
    expect(seam.install).toHaveBeenCalledOnce();
  });

  it('does not create or install the runtime when every package resolves outside it', async () => {
    const { root, runtime, environment } = workspace();
    const install = vi.fn();

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/ready']), layers: ['selected'], environment },
        { install, resolvers: resolvers(() => ['/ready.mjs']) },
      ),
    ).resolves.toEqual({ installed: [], updated: [], unchecked: [] });

    expect(install).not.toHaveBeenCalled();
    expect(fs.existsSync(runtime)).toBe(false);
  });

  it('keeps packages a root resolves from its own tree out of a runtime another root created', async () => {
    const { root, runtime, environment } = workspace();
    await ensureManagedPackageManifest(runtime, ['npm:@scope/other-root']);
    const before = fs.readFileSync(path.join(runtime, 'package.json'), 'utf8');
    const install = vi.fn();

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/ready']), layers: ['selected'], environment, refresh: true },
        { install, resolvers: resolvers(() => ['/repo/node_modules/ready.mjs']), publishedVersion: vi.fn() },
      ),
    ).resolves.toEqual({ installed: [], updated: [], unchecked: [] });

    expect(install).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8')).toBe(before);
  });

  it('adds each root to the one runtime without dropping what another root installed', async () => {
    const first = workspace();
    const second = { ...workspace(), environment: first.environment };
    const firstSeam = installing(() => ['/runtime/first.mjs']);
    const secondSeam = installing(() => ['/runtime/second.mjs']);

    await ensureLayerPackages(
      { repoRoot: first.root, config: config(['@scope/first']), layers: ['selected'], environment: first.environment },
      firstSeam,
    );
    await ensureLayerPackages(
      {
        repoRoot: second.root,
        config: config(['@scope/second']),
        layers: ['selected'],
        environment: second.environment,
      },
      secondSeam,
    );

    expect(secondSeam.install).toHaveBeenCalledWith(expect.objectContaining({ dir: first.runtime }));
    expect(runtimeManifest(first.runtime).dependencies).toEqual({ '@scope/first': '*', '@scope/second': '*' });
  });

  it('reconciles a stale graph once while preserving unrelated policy and removing conflicting rules', async () => {
    const { root, runtime, environment } = workspace();
    const manifestPath = path.join(runtime, 'package.json');
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        name: 'po-runtime',
        private: true,
        dependencies: { '@scope/ready': '^1.0.0', custom: '2.0.0' },
        overrides: {
          custom: '2.0.1',
          'hono@^4.0.0': '4.12.1',
          parent: { '.': '1.0.0', hono: '4.12.1', nested: '2.0.0' },
        },
        pnpm: {
          overrides: {
            custom: '2.0.1',
            parent: { hono: '4.12.1', nested: '2.0.0' },
          },
        },
      }),
    );
    const install = vi.fn();
    const dependencies = { install, resolvers: resolvers(() => ['/ready.mjs']) };
    const options = { repoRoot: root, config: config(['@scope/ready']), layers: ['selected'], environment };

    await expect(ensureLayerPackages(options, dependencies)).resolves.toEqual({
      installed: [],
      updated: [],
      unchecked: [],
    });
    await expect(ensureLayerPackages(options, dependencies)).resolves.toEqual({
      installed: [],
      updated: [],
      unchecked: [],
    });

    expect(install).toHaveBeenCalledOnce();
    const manifest = runtimeManifest(runtime);
    expect(manifest.dependencies).toEqual({ '@scope/ready': '^1.0.0', custom: '2.0.0' });
    expect(manifest.overrides).toEqual({
      custom: '2.0.1',
      parent: { '.': '1.0.0', nested: '2.0.0' },
      ...SAFE_TRANSITIVE_OVERRIDES,
    });
    expect(manifest.pnpm.overrides).toEqual({
      custom: '2.0.1',
      parent: { nested: '2.0.0' },
      ...SAFE_TRANSITIVE_OVERRIDES,
    });
  });

  it('rejects a runtime manifest that is not a JSON object', async () => {
    const { root, runtime, environment } = workspace();
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'package.json'), '[]');

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/missing']), layers: ['selected'], environment },
        { install: vi.fn(), resolvers: resolvers(() => undefined) },
      ),
    ).rejects.toThrow(`Po runtime package manifest at ${path.join(runtime, 'package.json')} must be a JSON object.`);
  });

  it('restores missing modules from an already secure runtime manifest', async () => {
    const { root, runtime, environment } = workspace();
    await ensureManagedPackageManifest(runtime, ['npm:@scope/missing']);
    const seam = installing(() => ['/runtime/missing.mjs']);

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/missing']), layers: ['selected'], environment },
        seam,
      ),
    ).resolves.toEqual({ installed: ['npm:@scope/missing'], updated: [], unchecked: [] });

    expect(seam.install).toHaveBeenCalledOnce();
  });

  it('preserves an install failure as the installation error cause without retrying offline', async () => {
    const { root, environment } = workspace();
    const cause = failure('ETARGET');
    const install = vi.fn().mockRejectedValue(cause);

    const promise = ensureLayerPackages(
      { repoRoot: root, config: config(['@scope/missing']), layers: ['selected'], environment },
      { install, resolvers: resolvers(() => undefined) },
    );

    await expect(promise).rejects.toThrow('Failed to reconcile Po layer package(s): npm:@scope/missing');
    await expect(promise).rejects.toMatchObject({ cause });
    expect(install).toHaveBeenCalledOnce();
  });

  it('names only the missing sources when an unchanged manifest fails to install', async () => {
    const { root, runtime, environment } = workspace();
    await ensureManagedPackageManifest(runtime, ['npm:@scope/missing', 'npm:@scope/ready']);
    const install = vi.fn().mockRejectedValue(new Error('disk full'));

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/missing', '@scope/ready']), layers: ['selected'], environment },
        { install, resolvers: resolvers((specifier) => (specifier === '@scope/ready' ? ['/ready.mjs'] : undefined)) },
      ),
    ).rejects.toThrow('Failed to reconcile Po layer package(s): npm:@scope/missing');
  });

  it.each(['ENETWORK', 'ETIMEDOUT', 'EREGISTRY'])(
    'retries offline from the store when the registry fails with %s',
    async (code) => {
      const { root, runtime, environment } = workspace();
      let installed = false;
      const install = vi
        .fn<(options: InstallRuntimePackagesOptions) => Promise<unknown>>()
        .mockRejectedValueOnce(failure(code))
        .mockImplementationOnce(async () => {
          installed = true;
        });
      const progress: string[] = [];

      await expect(
        ensureLayerPackages(
          {
            repoRoot: root,
            config: config(['@scope/missing']),
            layers: ['selected'],
            environment,
            onProgress: (message) => progress.push(message),
          },
          { install, resolvers: resolvers(() => (installed ? ['/runtime/missing.mjs'] : undefined)) },
        ),
      ).resolves.toEqual({ installed: ['npm:@scope/missing'], updated: [], unchecked: [] });

      expect(install).toHaveBeenCalledTimes(2);
      expect(install.mock.calls[1]?.[0]).toMatchObject({ dir: runtime, offline: true, preferOffline: false });
      expect(progress).toContain(`the registry is unreachable (${code}); installing offline from the store`);
    },
  );

  it('reports the network failure when the offline retry cannot install either', async () => {
    const { root, environment } = workspace();
    const cause = failure('ENETWORK');
    const install = vi.fn().mockRejectedValueOnce(cause).mockRejectedValueOnce(failure('EOFFLINE'));

    const promise = ensureLayerPackages(
      { repoRoot: root, config: config(['@scope/missing']), layers: ['selected'], environment },
      { install, resolvers: resolvers(() => undefined) },
    );

    await expect(promise).rejects.toMatchObject({ cause });
    expect(install).toHaveBeenCalledTimes(2);
  });

  it('does not retry offline for a failure without an error code', async () => {
    const { root, environment } = workspace();
    const install = vi.fn().mockRejectedValue('not an error object');

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/missing']), layers: ['selected'], environment },
        { install, resolvers: resolvers(() => undefined) },
      ),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'not an error object', cause: 'not an error object' }),
    });
    expect(install).toHaveBeenCalledOnce();
  });

  it('fails when installation does not expose the configured Pi extension', async () => {
    const { root, environment } = workspace();

    await expect(
      ensureLayerPackages(
        {
          repoRoot: root,
          config: config(['@scope/missing/extensions/pi']),
          layers: ['selected'],
          environment,
        },
        { install: vi.fn().mockResolvedValue(undefined), resolvers: resolvers(() => undefined) },
      ),
    ).rejects.toThrow(
      'Installed Po layer package(s) did not expose the configured Pi extension: @scope/missing/extensions/pi',
    );
  });
});

describe('ensureLayerPackages package catalog', () => {
  function withCatalog(content: unknown, files: string[] = []): { root: string; environment: NodeJS.ProcessEnv } {
    const { root, environment } = workspace();
    const catalog = path.join(root, 'catalog.json');
    fs.writeFileSync(catalog, typeof content === 'string' ? content : JSON.stringify(content));
    for (const file of files) fs.writeFileSync(path.join(root, file), 'fixture');
    return { root, environment: { ...environment, PO_PACKAGE_CATALOG: catalog } };
  }

  it('hashes the original catalog bytes including non-ASCII characters', async () => {
    const content = JSON.stringify({ version: 1, packages: {}, label: 'café' });
    const { environment } = withCatalog(content);
    expect(await packageCatalogHash(environment)).toBe(createHash('sha256').update(content).digest('hex'));
  });

  async function run(root: string, environment: NodeJS.ProcessEnv): Promise<unknown> {
    return ensureLayerPackages(
      { repoRoot: root, config: config(['@scope/missing']), layers: ['selected'], environment },
      { install: vi.fn(), resolvers: resolvers(() => undefined) },
    );
  }

  it.each([
    { content: { version: 2, packages: {} }, message: 'Unsupported Po package catalog' },
    { content: { version: 1, packages: { a: { archive: 1 } } }, message: 'Invalid package entry for a' },
    { content: { version: 1, packages: { a: { dependencies: [] } } }, message: 'Invalid package entry for a' },
    {
      content: { version: 1, packages: { a: { version: 1, dependencies: [] } } },
      message: 'Invalid package entry for a',
    },
    {
      content: { version: 1, packages: { a: { version: '1.0.0', dependencies: [] } }, install: 'a' },
      message: 'Invalid install list',
    },
    {
      content: { version: 1, packages: { a: { version: '1.0.0', dependencies: [] } }, install: ['a', 'b'] },
      message: 'Po package catalog installs unlisted package(s): b',
    },
    {
      content: { version: 1, packages: { a: { archive: 'a.tgz', dependencies: [1] } } },
      message: 'Invalid dependencies for a',
    },
    {
      content: { version: 1, packages: { a: { archive: 'absent.tgz', dependencies: [] } } },
      message: 'Po package catalog archive is missing',
    },
  ])('names the catalog problem: $message', async ({ content, message }) => {
    const { root, environment } = withCatalog(content, ['a.tgz']);

    await expect(run(root, environment)).rejects.toThrow(message);
  });
});

describe('ensureLayerPackages refresh', () => {
  async function readyWorkspace(installedVersion?: string): Promise<ReturnType<typeof workspace>> {
    const fixture = workspace();
    if (installedVersion) writeRuntimePackage(fixture.runtime, '@scope/ready', installedVersion);
    await ensureManagedPackageManifest(fixture.runtime, ['npm:@scope/ready']);
    return fixture;
  }

  it('pins every outdated package to the newest allowed version and installs the set once', async () => {
    const { root, runtime, environment } = await readyWorkspace('1.0.0');
    const install = vi.fn();
    const progress: string[] = [];

    await expect(
      ensureLayerPackages(
        {
          repoRoot: root,
          config: config(['@scope/ready']),
          layers: ['selected'],
          environment,
          refresh: true,
          onProgress: (message) => progress.push(message),
        },
        {
          install,
          resolvers: resolvers(() => ['/ready.mjs']),
          publishedVersion: async () => '1.1.0',
        },
      ),
    ).resolves.toEqual({
      installed: [],
      updated: [{ name: '@scope/ready', from: '1.0.0', to: '1.1.0' }],
      unchecked: [],
    });

    expect(install).toHaveBeenCalledOnce();
    // Sync revalidates registry documents rather than trusting kept ones.
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ dir: runtime, preferOffline: false }));
    // The exact pin is the update: the lockfile keeps a version under any range that still admits it.
    expect(runtimeManifest(runtime).dependencies).toEqual({ '@scope/ready': '1.1.0' });
    expect(progress).toEqual(['@scope/ready 1.0.0 -> 1.1.0', 'installing 1 update']);
  });

  it('reads the newest allowed version with upm by default', async () => {
    const { root, home, runtime, environment } = await readyWorkspace('1.0.0');
    runtimePackages.resolveNewest.mockResolvedValue('1.0.0');

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/ready']), layers: ['selected'], environment, refresh: true },
        { install: vi.fn(), resolvers: resolvers(() => ['/ready.mjs']) },
      ),
    ).resolves.toEqual({ installed: [], updated: [], unchecked: [] });

    expect(runtimePackages.resolveNewest).toHaveBeenCalledWith('@scope/ready', {
      dir: runtime,
      poHome: home,
      npmrcFiles: [path.join(root, '.npmrc')],
      environment,
    });
  });

  it('installs nothing when every runtime package already runs the newest version', async () => {
    const { root, runtime, environment } = await readyWorkspace('1.0.0');
    const install = vi.fn();

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/ready']), layers: ['selected'], environment, refresh: true },
        {
          install,
          resolvers: resolvers(() => ['/ready.mjs']),
          publishedVersion: async () => '1.0.0',
        },
      ),
    ).resolves.toEqual({ installed: [], updated: [], unchecked: [] });

    expect(install).not.toHaveBeenCalled();
    expect(runtimeManifest(runtime).dependencies).toEqual({ '@scope/ready': '*' });
  });

  it('keeps the installed version and reports the package when the registry cannot be read', async () => {
    const { root, environment } = await readyWorkspace('1.0.0');
    const install = vi.fn();
    const progress: string[] = [];

    await expect(
      ensureLayerPackages(
        {
          repoRoot: root,
          config: config(['@scope/ready']),
          layers: ['selected'],
          environment,
          refresh: true,
          onProgress: (message) => progress.push(message),
        },
        {
          install,
          resolvers: resolvers(() => ['/ready.mjs']),
          publishedVersion: async () => {
            throw new Error('request to registry failed\n  at trace');
          },
        },
      ),
    ).resolves.toEqual({ installed: [], updated: [], unchecked: ['@scope/ready'] });

    expect(install).not.toHaveBeenCalled();
    expect(progress).toEqual(['kept @scope/ready 1.0.0: request to registry failed']);
  });

  it('reports a non-Error registry failure as is', async () => {
    const { root, environment } = await readyWorkspace('1.0.0');
    const progress: string[] = [];

    await ensureLayerPackages(
      {
        repoRoot: root,
        config: config(['@scope/ready']),
        layers: ['selected'],
        environment,
        refresh: true,
        onProgress: (message) => progress.push(message),
      },
      {
        install: vi.fn(),
        resolvers: resolvers(() => ['/ready.mjs']),
        publishedVersion: () => Promise.reject('offline'),
      },
    );

    expect(progress).toEqual(['kept @scope/ready 1.0.0: offline']);
  });

  it('treats an unreadable installed manifest as not installed', async () => {
    const { root, runtime, environment } = await readyWorkspace();
    const directory = path.join(runtime, 'node_modules', '@scope', 'ready');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), '{ not json');
    const publishedVersion = vi.fn();

    await ensureLayerPackages(
      { repoRoot: root, config: config(['@scope/ready']), layers: ['selected'], environment, refresh: true },
      { install: vi.fn(), resolvers: resolvers(() => ['/ready.mjs']), publishedVersion },
    );

    expect(publishedVersion).not.toHaveBeenCalled();
  });

  it('checks only the packages the runtime holds', async () => {
    const { root, environment } = await readyWorkspace();
    const install = vi.fn();
    const publishedVersion = vi.fn();

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@scope/ready']), layers: ['selected'], environment, refresh: true },
        { install, resolvers: resolvers(() => ['/ready.mjs']), publishedVersion },
      ),
    ).resolves.toEqual({ installed: [], updated: [], unchecked: [] });

    expect(publishedVersion).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });
});

describe('ensureLayerPackages registry catalogue and pins', () => {
  const registryCatalog = {
    version: 1,
    packages: {
      '@agimon-ai/po-help': { version: '1.2.3', dependencies: ['@agimon-ai/po-core'] },
      '@agimon-ai/po-core': { version: '1.0.0', dependencies: [] },
      '@agimon-ai/po-voice': { version: '2.0.0', dependencies: ['@agimon-ai/po-core'] },
    },
    install: ['@agimon-ai/po-help', '@agimon-ai/po-voice'],
  };

  /** Writes the catalogue a release bundles at `<cli package root>/dist/catalog/index.json`. */
  function bundleCatalog(root: string, content: unknown = registryCatalog): void {
    const cliRoot = path.join(root, 'cli');
    fs.mkdirSync(path.join(cliRoot, 'dist', 'catalog'), { recursive: true });
    fs.writeFileSync(path.join(cliRoot, 'dist', 'catalog', 'index.json'), JSON.stringify(content));
    packageRoot.current = cliRoot;
  }

  it('reads the bundled catalogue and pins its registry versions exactly, without overrides', async () => {
    const { root, runtime, environment } = workspace();
    bundleCatalog(root);
    const seam = installing((specifier) => (specifier === '@agimon-ai/po-help' ? ['/runtime/help.mjs'] : undefined));

    await expect(
      ensureLayerPackages(
        { repoRoot: root, config: config(['@agimon-ai/po-help']), layers: ['selected'], environment },
        seam,
      ),
    ).resolves.toEqual({ installed: ['npm:@agimon-ai/po-help@1.2.3'], updated: [], unchecked: [] });

    const manifest = runtimeManifest(runtime);
    expect(manifest.dependencies).toEqual({ '@agimon-ai/po-help': '1.2.3', '@agimon-ai/po-core': '1.0.0' });
    expect(manifest.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
    expect(manifest.pnpm.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
  });

  it('prefers PO_PACKAGE_CATALOG over the bundled catalogue', async () => {
    const { root, runtime, environment } = workspace();
    bundleCatalog(root);
    const desktopCatalog = path.join(root, 'desktop.json');
    fs.writeFileSync(
      desktopCatalog,
      JSON.stringify({ version: 1, packages: { '@agimon-ai/po-help': { version: '9.0.0', dependencies: [] } } }),
    );
    const seam = installing(() => ['/runtime/help.mjs']);

    await ensureLayerPackages(
      {
        repoRoot: root,
        config: config(['@agimon-ai/po-help']),
        layers: ['selected'],
        environment: { ...environment, PO_PACKAGE_CATALOG: desktopCatalog },
      },
      seam,
    );

    expect(runtimeManifest(runtime).dependencies).toEqual({ '@agimon-ai/po-help': '9.0.0' });
  });

  it('lists the catalogue install set as exact specifiers, and nothing without a catalogue', async () => {
    const { root, environment } = workspace();
    expect(await catalogInstallSpecifiers(environment)).toEqual([]);

    bundleCatalog(root);

    expect(await catalogInstallSpecifiers(environment)).toEqual([
      '@agimon-ai/po-help@1.2.3',
      '@agimon-ai/po-voice@2.0.0',
    ]);
  });

  it('writes a specifier pin exactly and installs it even when the root resolves nothing itself', async () => {
    const { root, runtime, environment } = workspace();
    const install = vi.fn(async () => {
      writeRuntimePackage(runtime, '@scope/feature', '2.0.0');
    });
    const options = {
      repoRoot: root,
      config: config([]),
      layers: ['selected'],
      environment,
      specifiers: ['@scope/feature@2.0.0'],
    };

    await expect(ensureLayerPackages(options, { install, resolvers: resolvers(() => undefined) })).resolves.toEqual({
      installed: ['npm:@scope/feature@2.0.0'],
      updated: [],
      unchecked: [],
    });
    expect(runtimeManifest(runtime).dependencies).toEqual({ '@scope/feature': '2.0.0' });

    // Installed at its pin, the package needs no second install.
    await expect(ensureLayerPackages(options, { install, resolvers: resolvers(() => undefined) })).resolves.toEqual({
      installed: [],
      updated: [],
      unchecked: [],
    });
    expect(install).toHaveBeenCalledOnce();
  });

  it('reinstalls a specifier whose installed version differs from its pin', async () => {
    const { root, runtime, environment } = workspace();
    await ensureManagedPackageManifest(runtime, ['npm:@scope/feature@2.0.0'], new Map([['@scope/feature', '2.0.0']]));
    writeRuntimePackage(runtime, '@scope/feature', '1.0.0');
    const install = vi.fn();

    await expect(
      ensureLayerPackages(
        {
          repoRoot: root,
          config: config([]),
          layers: ['selected'],
          environment,
          specifiers: ['@scope/feature@2.0.0'],
        },
        { install, resolvers: resolvers(() => undefined) },
      ),
    ).resolves.toEqual({ installed: ['npm:@scope/feature@2.0.0'], updated: [], unchecked: [] });
    expect(install).toHaveBeenCalledOnce();
  });

  it('drops unlisted names with exactManifest and keeps them without it', async () => {
    const { root, runtime, environment } = workspace();
    await ensureManagedPackageManifest(runtime, ['npm:@scope/ready', 'npm:@scope/stale', 'npm:@scope/other-root']);
    const install = vi.fn();
    const options = {
      repoRoot: root,
      config: config(['@scope/ready']),
      layers: ['selected'],
      environment,
      specifiers: ['@scope/feature@2.0.0'],
    };
    const dependencies = { install, resolvers: resolvers(() => ['/ready.mjs']) };

    await ensureLayerPackages(options, dependencies);
    expect(Object.keys(runtimeManifest(runtime).dependencies).sort()).toEqual([
      '@scope/feature',
      '@scope/other-root',
      '@scope/ready',
      '@scope/stale',
    ]);

    await ensureLayerPackages({ ...options, exactManifest: true }, dependencies);
    expect(runtimeManifest(runtime).dependencies).toEqual({ '@scope/ready': '*', '@scope/feature': '2.0.0' });
  });

  it('empties the manifest with exactManifest when nothing is requested', async () => {
    const { root, runtime, environment } = workspace();
    await ensureManagedPackageManifest(runtime, ['npm:@scope/stale']);
    const install = vi.fn();

    await ensureLayerPackages(
      { repoRoot: root, config: config([]), layers: ['selected'], environment, exactManifest: true },
      { install, resolvers: resolvers(() => undefined) },
    );

    expect(runtimeManifest(runtime).dependencies).toEqual({});
    expect(install).toHaveBeenCalledOnce();
  });

  it('never refreshes a catalogue name or a pinned specifier', async () => {
    const { root, runtime, environment } = workspace();
    bundleCatalog(root);
    for (const [name, version] of [
      ['@agimon-ai/po-help', '1.2.3'],
      ['@agimon-ai/po-core', '1.0.0'],
      ['@scope/feature', '2.0.0'],
      ['@scope/ready', '1.0.0'],
    ] as const) {
      writeRuntimePackage(runtime, name, version);
    }
    await ensureManagedPackageManifest(runtime, ['npm:@agimon-ai/po-help', 'npm:@scope/ready']);
    const publishedVersion = vi.fn(async () => '9.9.9');

    await expect(
      ensureLayerPackages(
        {
          repoRoot: root,
          config: config(['@agimon-ai/po-help', '@scope/ready']),
          layers: ['selected'],
          environment,
          refresh: true,
          specifiers: ['@scope/feature@2.0.0'],
        },
        { install: vi.fn(), resolvers: resolvers(() => ['/resolved.mjs']), publishedVersion },
      ),
    ).resolves.toEqual({
      installed: [],
      updated: [{ name: '@scope/ready', from: '1.0.0', to: '9.9.9' }],
      unchecked: [],
    });

    expect(publishedVersion.mock.calls).toEqual([['@scope/ready']]);
    expect(runtimeManifest(runtime).dependencies).toEqual({
      '@agimon-ai/po-help': '1.2.3',
      '@scope/ready': '9.9.9',
      '@scope/feature': '2.0.0',
      '@agimon-ai/po-core': '1.0.0',
    });
  });

  it('rewrites old desktop file: targets to registry pins instead of failing', async () => {
    const { root, runtime, environment } = workspace();
    bundleCatalog(root);
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(
      path.join(runtime, 'package.json'),
      JSON.stringify({
        dependencies: {
          '@agimon-ai/po-help': 'file:../../Po.app/catalog/po-help.tgz',
          '@agimon-ai/po-core': 'file:../../Po.app/catalog/po-core.tgz',
          '@agimon-ai/po-gone': 'file:../../Po.app/catalog/po-gone.tgz',
        },
        overrides: { '@agimon-ai/po-core': 'file:../../Po.app/catalog/po-core.tgz' },
        pnpm: { overrides: { '@agimon-ai/po-core': 'file:../../Po.app/catalog/po-core.tgz' } },
      }),
    );
    const seam = installing(() => ['/runtime/help.mjs']);

    await ensureLayerPackages(
      { repoRoot: root, config: config(['@agimon-ai/po-help']), layers: ['selected'], environment },
      seam,
    );

    const manifest = runtimeManifest(runtime);
    expect(manifest.dependencies).toEqual({
      '@agimon-ai/po-help': '1.2.3',
      '@agimon-ai/po-core': '1.0.0',
      '@agimon-ai/po-gone': '*',
    });
    expect(manifest.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
    expect(manifest.pnpm.overrides).toEqual(SAFE_TRANSITIVE_OVERRIDES);
    expect(seam.install).toHaveBeenCalledOnce();
  });
});

it('does not reinstall a selected, version-matched Desktop payload dependency into an empty home', async () => {
  const { root, environment } = workspace();
  const name = '@agimon-ai/po-blocker';
  const bundled = path.join(root, 'payload/prebuilt/.po');
  const directory = path.join(root, 'payload/node_modules', name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  const install = vi.fn();
  await ensureLayerPackages(
    {
      repoRoot: root,
      config: config([name]),
      layers: ['selected'],
      environment: { ...environment, PO_DISTRIBUTION: 'desktop', PO_DESKTOP_PREBUILT: bundled },
      specifiers: [name],
      exactManifest: true,
    },
    {
      install,
      resolvers: resolvers(() => [path.join(directory, 'dist/extensions/server.mjs')]),
      catalog: {
        packages: new Map([[name, { version: '1.0.0', archive: path.join(root, 'feature.tgz'), dependencies: [] }]]),
        install: [],
      },
    },
  );
  // Sync may initialize an empty manifest, but must not stage a second copy of the payload package.
  expect(runtimeManifest(path.join(environment.PO_HOME!, 'runtime')).dependencies).toEqual({});
});

describe('checkout test sync', () => {
  it('excludes mapped configured and version-pinned catalogue packages while still installing third parties', async () => {
    const { root, runtime, environment } = workspace();
    environment.PO_ENVIRONMENT = 'test';
    environment.PO_CHECKOUT_PACKAGES = JSON.stringify({ '@scope/local': '/checkout/local' });
    const deps = installing(() => ['/ready.mjs']);
    await ensureLayerPackages(
      {
        repoRoot: root,
        config: config(['@scope/local', '@scope/third-party']),
        layers: ['selected'],
        environment,
        specifiers: ['@scope/local@1.2.3'],
        exactManifest: true,
      },
      deps,
    );
    expect(runtimeManifest(runtime).dependencies).toEqual({ '@scope/third-party': '*' });
    expect(deps.install).toHaveBeenCalledOnce();
  });
});

describe('curated archive verification', () => {
  it.each([
    ['integrity', /integrity mismatch/i],
    ['extraction', undefined],
    ['target', /target mismatch/i],
  ] as const)('refuses failed %s before invoking upm', async (failure, error) => {
    const fixture = workspace();
    const name = '@agimon-ai/po-calendar';
    const archive = packArchive(fixture.root, {
      name: failure === 'target' ? '@agimon-ai/po-other' : name,
      version: '1.2.3',
    });
    const bytes = failure === 'extraction' ? Buffer.from('not gzip') : fs.readFileSync(archive);
    const integrity = `sha512-${createHash('sha512')
      .update(failure === 'integrity' ? Buffer.from('wrong') : bytes)
      .digest('base64')}`;
    const fetch = vi.fn(async () => new Response(bytes));
    await expect(
      installCuratedPackages({
        fs: createNodePlatform().env(fixture.root),
        repoRoot: fixture.root,
        homeDirectory: fixture.home,
        environment: fixture.environment,
        packages: [{ name, version: '1.2.3', integrity }],
        signal: new AbortController().signal,
        fetch: fetch as typeof globalThis.fetch,
      }),
    ).rejects.toThrow(error);
    expect(runtimePackages.installRuntimePackages).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(fixture.runtime, 'package.json'))).toBe(false);
  });
});

it('stages an authenticated private release without consulting a public registry', async () => {
  const fixture = workspace();
  const name = '@home/private-plugin';
  const bytes = fs.readFileSync(packArchive(fixture.root, { name, version: '1.2.3' }));
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const fetch = vi.fn();
  const read = vi.fn(async () => bytes);
  const install = (hash: string) =>
    installCuratedPackages({
      fs: createNodePlatform().env(fixture.root),
      repoRoot: fixture.root,
      homeDirectory: fixture.home,
      environment: fixture.environment,
      packages: [{ name, version: '1.2.3', integrity, privateArchive: { sha256: hash, read } }],
      signal: new AbortController().signal,
      fetch,
    });
  await expect(install('0'.repeat(64))).rejects.toThrow('archive digest mismatch');
  expect(runtimePackages.installRuntimePackages).not.toHaveBeenCalled();
  await install(sha256);
  expect(fs.existsSync(path.join(fixture.runtime, 'org-library', `${sha256}.tgz`))).toBe(true);
  expect(runtimePackages.installRuntimePackages).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});
it('installs only verified pinned archives through upm and preserves other staged workspaces', async () => {
  const fixture = workspace();
  const name = '@agimon-ai/po-calendar';
  const archive = packArchive(fixture.root, { name, version: '1.2.3' });
  const bytes = fs.readFileSync(archive);
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const previous = path.join(fixture.runtime, 'catalog', 'previous');
  fs.mkdirSync(previous, { recursive: true });
  fs.writeFileSync(
    path.join(previous, 'package.json'),
    JSON.stringify({ name: '@agimon-ai/po-previous', version: '1.0.0' }),
  );
  fs.writeFileSync(
    path.join(fixture.runtime, 'package.json'),
    JSON.stringify({
      name: 'runtime',
      dependencies: { '@agimon-ai/po-previous': 'workspace:*' },
      workspaces: ['catalog/previous'],
    }),
  );
  const fetch = vi.fn(async () => new Response(bytes));
  await installCuratedPackages({
    fs: createNodePlatform().env(fixture.root),
    repoRoot: fixture.root,
    homeDirectory: fixture.home,
    environment: fixture.environment,
    packages: [{ name, version: '1.2.3', integrity }],
    signal: new AbortController().signal,
    fetch: fetch as typeof globalThis.fetch,
  });
  expect(fetch).toHaveBeenCalledWith(
    'https://registry.npmjs.org/@agimon-ai/po-calendar/-/po-calendar-1.2.3.tgz',
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(runtimePackages.installRuntimePackages).toHaveBeenCalledOnce();
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.runtime, 'package.json'), 'utf8'));
  expect(manifest.workspaces).toContain('catalog/previous');
  expect(manifest.dependencies['@agimon-ai/po-previous']).toBe('workspace:*');
  expect(manifest.dependencies[name]).toBe('workspace:*');
});

it('re-verifies remote packages at the same installed version and stages fresh workspaces', async () => {
  const fixture = workspace();
  const name = '@submitter/feature';
  const bytes = fs.readFileSync(packArchive(fixture.root, { name, version: '1.2.3' }));
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  fs.mkdirSync(path.join(fixture.runtime, 'node_modules', name), { recursive: true });
  fs.writeFileSync(
    path.join(fixture.runtime, 'node_modules', name, 'package.json'),
    JSON.stringify({ name, version: '1.2.3' }),
  );
  fs.writeFileSync(path.join(fixture.runtime, 'package.json'), JSON.stringify({ dependencies: { [name]: '1.2.3' } }));
  const fetch = vi.fn(async () => new Response(bytes));
  const options = {
    fs: createNodePlatform().env(fixture.root),
    repoRoot: fixture.root,
    homeDirectory: fixture.home,
    environment: fixture.environment,
    packages: [{ name, version: '1.2.3', integrity, registry: 'https://market.example/registry' }],
    signal: new AbortController().signal,
    fetch,
  };
  await installCuratedPackages(options);
  await installCuratedPackages(options);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith(
    'https://market.example/registry/@submitter/feature/-/feature-1.2.3.tgz',
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(runtimePackages.installRuntimePackages).toHaveBeenCalledTimes(2);
});

it('does not download or reinstall already declared curated versions when turning them on', async () => {
  const fixture = workspace();
  const name = '@agimon-ai/po-calendar';
  fs.mkdirSync(path.join(fixture.runtime, 'node_modules', name), { recursive: true });
  fs.writeFileSync(
    path.join(fixture.runtime, 'node_modules', name, 'package.json'),
    JSON.stringify({ name, version: '1.2.3' }),
  );
  fs.writeFileSync(path.join(fixture.runtime, 'package.json'), JSON.stringify({ dependencies: { [name]: '1.2.3' } }));
  const fetch = vi.fn();
  await installCuratedPackages({
    fs: createNodePlatform().env(fixture.root),
    repoRoot: fixture.root,
    homeDirectory: fixture.home,
    environment: fixture.environment,
    packages: [{ name, version: '1.2.3', integrity: `sha512-${Buffer.alloc(64).toString('base64')}` }],
    signal: new AbortController().signal,
    fetch,
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(runtimePackages.installRuntimePackages).not.toHaveBeenCalled();
});
