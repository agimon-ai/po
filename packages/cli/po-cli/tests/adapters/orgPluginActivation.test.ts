import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadDomainsAsync, resolvePluginEntriesAsync } from '@agimon-ai/po-config/domains';
import { readPoConfigSourcesAsync } from '@agimon-ai/po-config/layeredConfig';
import { readPresetsConfig } from '@agimon-ai/po-config/presets';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import {
  declaredServerPackagesOf,
  loadServerPackages,
  type LiveServerPackageEntry,
} from '@agimon-ai/po-core/serverPlugin';
import { collectResources } from '@agimon-ai/po-domain/resources';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { createOrgPluginActivation } from '../../src/composition/orgPluginActivation';
import { createOrgPluginLibrary, type OrgLibraryRelease } from '../../src/composition/orgPluginLibrary';

const roots: string[] = [];
const io = BACKGROUND_CONTEXT;
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function host() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-org-activation-')));
  roots.push(home);
  const filesystem = createNodePlatform().env(home);
  const reconcile = vi.fn(async (_packages: readonly string[]) => {});
  const options = {
    fs: filesystem,
    homeDirectory: home,
    environment: {},
    globalRoot: path.join(home, '.po'),
    reconcile,
  };
  const activation = createOrgPluginActivation(options, { lock: async (action) => action() });
  return { home, filesystem, options, activation, reconcile };
}
function archive(home: string, kind: 'agent' | 'runtime', version = '1.0.0', extra: Record<string, unknown> = {}) {
  const staging = fs.mkdtempSync(path.join(home, 'archive-'));
  const root = path.join(staging, 'package');
  fs.mkdirSync(path.join(root, 'skills', 'private-guide'), { recursive: true });
  const identity = { name: '@private/example', version };
  if (kind === 'runtime') {
    fs.mkdirSync(path.join(root, 'dist'));
    // Repository-authored inert fixture, no downloaded commands, imports, or lifecycle apply.
    fs.writeFileSync(
      path.join(root, 'dist/server.mjs'),
      "export default {_tag:'po/effect-server-plugin',abi:1,name:'private-fixture',injects:{},publishes:{}};\n",
    );
  }
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      ...identity,
      ...(kind === 'runtime'
        ? { poServer: { entry: './dist/server.mjs', dist: './dist/server.mjs', scopes: ['host'] } }
        : {}),
      ...extra,
    }),
  );
  if (kind === 'agent')
    fs.writeFileSync(
      path.join(root, 'plugin.json'),
      JSON.stringify({ ...identity, $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' }),
    );
  fs.writeFileSync(
    path.join(root, 'skills', 'private-guide', 'SKILL.md'),
    '---\nname: private-guide\ndescription: Private fixture\n---\nVerified private resource.\n',
  );
  const target = path.join(staging, 'archive.tgz');
  // Owner 0 keeps ustar valid on hosts whose uid or gid exceeds its 7-digit octal field.
  execFileSync('tar', ['--format=ustar', '--owner=0', '--group=0', '-czf', target, '-C', staging, 'package']);
  const bytes = fs.readFileSync(target);
  const release: OrgLibraryRelease = {
    ...identity,
    issuer: 'https://identity.example',
    org: 'org-a',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    kind,
    size: bytes.byteLength,
    removed: false,
  };
  return { bytes, release };
}
async function domains(h: ReturnType<typeof host>) {
  return loadDomainsAsync(h.filesystem, h.home, io, h.home, {}, undefined, cliHost.path);
}
async function presets(h: ReturnType<typeof host>) {
  return readPresetsConfig(h.filesystem, h.home, io, { path: cliHost.path, homeDirectory: h.home, environment: {} });
}

describe('private exact-pin host activation', () => {
  it('retains the personal owner in verified activation membership', async () => {
    const h = host();
    const { release, bytes } = archive(h.home, 'agent');
    const personal = { ...release, personalOwner: 'alice' };
    await h.activation.activate(personal, bytes, async () => {});
    expect(await h.activation.retain?.([personal])).toMatchObject([{ personalOwner: 'alice' }]);
    await h.activation.revokePersonal();
    expect(await h.activation.retain?.([personal])).toEqual([]);
  });
  it('activates a personal archive independently on two computers and revokes only the signed-out home', async () => {
    const a = host();
    const b = host();
    const { release, bytes } = archive(a.home, 'agent');
    const { issuer, org, name, version, sha256, integrity } = release;
    const pin = { issuer, org, name, version, sha256, integrity, personalOwner: 'alice' };
    let signedIn = true;
    const library = (h: ReturnType<typeof host>) =>
      createOrgPluginLibrary({
        fs: h.filesystem,
        directory: path.join(h.home, '.po'),
        activation: h.activation,
        account: {
          status: async () => ({ signedIn: h === b || signedIn, issuer, org, verified: true, subject: 'alice' }),
          list: async () => ({ origin: issuer, org, releases: [{ ...release, ...pin }] }),
          download: async () => bytes,
        },
      });
    const first = library(a);
    const second = library(b);
    await first.enable(pin);
    expect((await domains(a)).standalone).toHaveLength(1);
    expect((await second.sync()).releases).toMatchObject([pin]);
    expect((await domains(b)).standalone ?? []).toEqual([]);
    await second.enable(pin);
    signedIn = false;
    expect((await first.sync()).pins).toEqual([]);
    expect((await domains(a)).standalone ?? []).toEqual([]);
    expect((await second.sync()).pins).toMatchObject([{ pin, enabled: true }]);
    expect((await domains(b)).standalone).toHaveLength(1);
  });

  it('coordinates real two-home activation, sign-out revocation and orphan crash cleanup without polling or network', async () => {
    const a = host();
    const b = host();
    const fixture = archive(a.home, 'agent');
    let signedIn = true;
    const account = {
      status: async () => ({ signedIn, issuer: fixture.release.issuer, org: fixture.release.org }),
      list: async () => ({ origin: fixture.release.issuer, org: fixture.release.org, releases: [fixture.release] }),
      download: async () => fixture.bytes,
    };
    const library = (h: ReturnType<typeof host>) =>
      createOrgPluginLibrary({
        fs: h.filesystem,
        directory: path.join(h.home, '.po'),
        account,
        activation: h.activation,
      });
    const first = library(a);
    const second = library(b);
    const { issuer, org, name, version, sha256, integrity } = fixture.release;
    await first.enable({ issuer, org, name, version, sha256, integrity });
    expect((await domains(a)).standalone).toHaveLength(1);
    expect((await second.sync()).pins).toEqual([]);
    expect((await domains(b)).standalone ?? []).toEqual([]);
    signedIn = false;
    await first.sync();
    expect((await domains(a)).standalone ?? []).toEqual([]);
    signedIn = true;
    // Simulate crash after membership publication but before a durable coordinator receipt.
    await b.activation.activate(fixture.release, fixture.bytes, async () => {});
    expect((await domains(b)).standalone).toHaveLength(1);
    await second.sync();
    expect((await domains(b)).standalone ?? []).toEqual([]);
  });

  it('loads agent resource membership in one home only, and deactivates without deleting cache', async () => {
    const a = host();
    const b = host();
    const fixture = archive(a.home, 'agent');
    await a.activation.activate(fixture.release, fixture.bytes, async () => {});
    const entries = await resolvePluginEntriesAsync(
      a.filesystem,
      a.home,
      [],
      [],
      io,
      a.home,
      {},
      undefined,
      cliHost.path,
    );
    expect(entries).toHaveLength(1);
    const resources = await collectResources(a.home, entries, {
      fs: cliHost.files(a.home),
      path: cliHost.path,
      agents: false,
      mcp: false,
      sharedSkills: false,
      temporaryDirectory: path.join(a.home, 'resources'),
      skillCacheDirectory: path.join(a.home, 'skill-cache'),
      environment: {},
    });
    expect(resources.skillSources.map((skill) => skill.name)).toEqual(['private-guide']);
    const directory = entries[0]!.directory;
    expect(fs.readFileSync(path.join(directory, 'skills/private-guide/SKILL.md'), 'utf8')).toContain(
      'Verified private resource',
    );
    expect((await domains(b)).standalone ?? []).toEqual([]);
    const sources = await readPoConfigSourcesAsync<{ plugins?: { standalone?: string[] } }>(
      a.filesystem,
      'domains.yaml',
      a.home,
      io,
      a.home,
      {},
      cliHost.path,
    );
    expect(sources.at(-1)?.document.plugins?.standalone).toEqual((await domains(a)).standalone);
    await a.activation.deactivate(fixture.release);
    expect(
      await resolvePluginEntriesAsync(a.filesystem, a.home, [], [], io, a.home, {}, undefined, cliHost.path),
    ).toEqual([]);
    expect(fs.existsSync(directory)).toBe(true);
    expect(a.reconcile).toHaveBeenLastCalledWith([]);
  });

  it('adds the exact runtime root to real presets while preserving user defaults and never invoking an installer', async () => {
    const a = host();
    const b = host();
    fs.mkdirSync(path.join(a.home, '.po'), { recursive: true });
    fs.writeFileSync(path.join(a.home, '.po/presets.yaml'), 'default:\n  packages: [existing-package]\n');
    const fixture = archive(a.home, 'runtime');
    await a.activation.activate(fixture.release, fixture.bytes, async () => {});
    const packages = (await presets(a)).default!.packages!;
    expect(packages[0]).toBe('existing-package');
    expect(packages[1]).toMatch(/\/runtime\/catalog\/[a-f0-9]+$/u);
    expect((await presets(b)).default?.packages ?? []).toEqual([]);
    expect(a.reconcile).toHaveBeenCalledWith(['@private/example']);
    expect(fs.existsSync(path.join(a.home, '.po/runtime/node_modules'))).toBe(false);
    await a.activation.deactivate(fixture.release);
    expect((await presets(a)).default!.packages).toEqual(['existing-package']);
  });

  it('imports a known inert private runtime through the real server loader and removes its selected plan on deactivation', async () => {
    const a = host();
    const fixture = archive(a.home, 'runtime');
    let loadedNames: string[] = [];
    const activation = createOrgPluginActivation(
      {
        ...a.options,
        reconcile: async () => {
          const config = await presets(a);
          const entries: LiveServerPackageEntry[] = [];
          for (const directory of config.default?.packages ?? []) {
            if (typeof directory !== 'string' || !path.isAbsolute(directory)) continue;
            const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')) as Record<
              string,
              unknown
            >;
            for (const declaration of declaredServerPackagesOf(directory, manifest)) {
              const module = path.resolve(directory, declaration.dist);
              entries.push({
                packageName: declaration.packageName,
                entry: declaration.entry,
                module,
                url: pathToFileURL(module).href,
                scopes: declaration.scopes,
                owners: [{ preset: config.defaultPreset, layer: 'default' }],
                required: true,
              });
            }
          }
          const loaded = await loadServerPackages('host', { preset: config.defaultPreset, activeLayers: [], entries });
          loadedNames = loaded.packages.map(({ plugin }) => plugin.name);
        },
      },
      { lock: async (action) => action() },
    );
    await activation.activate(fixture.release, fixture.bytes, async () => {});
    expect(loadedNames).toEqual(['private-fixture']);
    await activation.deactivate(fixture.release);
    expect(loadedNames).toEqual([]);
  });

  it('replaces a pin and ignores old-version or foreign issuer/org revocations, including after restart', async () => {
    const a = host();
    const first = archive(a.home, 'agent');
    const second = archive(a.home, 'agent', '2.0.0');
    await a.activation.activate(first.release, first.bytes, async () => {});
    await a.activation.activate(second.release, second.bytes, async () => {});
    const restarted = createOrgPluginActivation(a.options, { lock: async (action) => action() });
    for (const pin of [
      first.release,
      { ...second.release, org: 'other-org' },
      { ...second.release, issuer: 'https://other.example' },
    ])
      await restarted.deactivate(pin);
    expect((await domains(a)).standalone).toHaveLength(1);
    const entries = await resolvePluginEntriesAsync(
      a.filesystem,
      a.home,
      [],
      [],
      io,
      a.home,
      {},
      undefined,
      cliHost.path,
    );
    expect(JSON.parse(fs.readFileSync(path.join(entries[0]!.directory, 'plugin.json'), 'utf8')).version).toBe('2.0.0');
    await restarted.deactivate(second.release);
    expect((await domains(a)).standalone ?? []).toEqual([]);
  });

  it('preserves prior membership on staging, commit and reconcile failures', async () => {
    const a = host();
    const first = archive(a.home, 'agent');
    const second = archive(a.home, 'agent', '2.0.0');
    await a.activation.activate(first.release, first.bytes, async () => {});
    const before = (await domains(a)).standalone;
    await expect(a.activation.activate(second.release, first.bytes, async () => {})).rejects.toThrow(
      'exact archive pin',
    );
    await expect(
      a.activation.activate(second.release, second.bytes, async () => {
        throw new Error('receipt save failed');
      }),
    ).rejects.toThrow('receipt save failed');
    expect((await domains(a)).standalone).toEqual(before);
    a.reconcile.mockRejectedValueOnce(new Error('reload failed'));
    await expect(a.activation.activate(second.release, second.bytes, async () => {})).rejects.toThrow('reload failed');
    expect((await domains(a)).standalone).toEqual(before);
  });

  it.each([
    { extensions: './dist/server.mjs', error: 'Invalid private runtime extensions' },
    { extensions: [42], error: 'Invalid private runtime contribution' },
    { extensions: ['./dist/missing.mjs'], error: 'not in the verified archive' },
    { extensions: [], error: 'no supported contribution' },
  ])('rejects a runtime with Pi extensions $extensions before publishing membership', async ({ extensions, error }) => {
    const a = host();
    const { release, bytes } = archive(a.home, 'runtime', '1.0.0', { poServer: undefined, pi: { extensions } });
    const commit = vi.fn(async () => {});
    await expect(a.activation.activate(release, bytes, commit)).rejects.toThrow(error);
    expect((await presets(a)).default?.packages ?? []).toEqual([]);
    expect(commit).not.toHaveBeenCalled();
    expect(a.reconcile).not.toHaveBeenCalled();
  });

  it('publishes a verified Pi-only runtime through the default sync lock', async () => {
    const a = host();
    const { release, bytes } = archive(a.home, 'runtime', '1.0.0', {
      poServer: undefined,
      pi: { extensions: ['./dist/server.mjs'] },
    });
    await createOrgPluginActivation(a.options).activate(release, bytes, async () => {});
    expect((await presets(a)).default!.packages).toHaveLength(1);
    expect(a.reconcile).toHaveBeenCalledWith([release.name]);
  });

  it('rejects an archive whose package identity differs from its release pin', async () => {
    const a = host();
    const { bytes, release } = archive(a.home, 'agent');
    await expect(a.activation.activate({ ...release, version: '2.0.0' }, bytes, async () => {})).rejects.toThrow(
      'Private package identity mismatch',
    );
    expect((await domains(a)).standalone ?? []).toEqual([]);
    expect(a.reconcile).not.toHaveBeenCalled();
  });

  it('restores the previous runtime pin even if rollback reconciliation also fails', async () => {
    const a = host();
    const first = archive(a.home, 'runtime');
    const second = archive(a.home, 'runtime', '2.0.0');
    await a.activation.activate(first.release, first.bytes, async () => {});
    const previous = (await presets(a)).default!.packages;
    const reload = new Error('updated runtime reload failed');
    const rollback = new Error('restored runtime reload failed');
    a.reconcile.mockClear().mockRejectedValueOnce(reload).mockRejectedValueOnce(rollback);

    await expect(a.activation.activate(second.release, second.bytes, async () => {})).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [reload, rollback],
    });
    expect((await presets(a)).default!.packages).toEqual(previous);
    expect(a.reconcile.mock.calls).toEqual([[[first.release.name]], [[first.release.name]]]);
  });

  it('keeps revocation removed when reconciliation fails and retries unload even when already absent', async () => {
    const a = host();
    const fixture = archive(a.home, 'agent');
    await a.activation.activate(fixture.release, fixture.bytes, async () => {});
    a.reconcile.mockRejectedValueOnce(new Error('unload failed'));
    await expect(a.activation.deactivate(fixture.release)).rejects.toThrow('unload failed');
    expect((await domains(a)).standalone ?? []).toEqual([]);
    await a.activation.deactivate(fixture.release);
    expect(a.reconcile).toHaveBeenCalledTimes(3);
  });

  it.each(['changed', 'added', 'symlink'])(
    'rejects %s extracted resource content on subsequent async and sync loads',
    async (change) => {
      const a = host();
      const fixture = archive(a.home, 'agent');
      await a.activation.activate(fixture.release, fixture.bytes, async () => {});
      const entries = await resolvePluginEntriesAsync(
        a.filesystem,
        a.home,
        [],
        [],
        io,
        a.home,
        {},
        undefined,
        cliHost.path,
      );
      const root = entries[0]!.directory;
      const file = path.join(root, change === 'added' ? 'skills/injected.md' : 'skills/private-guide/SKILL.md');
      if (change === 'symlink') {
        fs.unlinkSync(file);
        fs.symlinkSync(path.join(root, 'plugin.json'), file);
      } else fs.writeFileSync(file, 'tampered');
      await expect(domains(a)).rejects.toThrow(/organization plugin|Organization plugin/u);
      await expect(
        readPoConfigSourcesAsync(a.filesystem, 'domains.yaml', a.home, io, a.home, {}, cliHost.path),
      ).rejects.toThrow(/organization plugin|Organization plugin/u);
      await a.activation.deactivate(fixture.release);
      expect((await domains(a)).standalone ?? []).toEqual([]);
    },
  );

  it('accepts inert script metadata without ever running install lifecycle scripts', async () => {
    const a = host();
    const marker = path.join(a.home, 'postinstall-ran');
    const fixture = archive(a.home, 'runtime', '1.0.0', { scripts: { postinstall: `touch ${marker}` } });
    await a.activation.activate(fixture.release, fixture.bytes, async () => {});
    expect((await presets(a)).default!.packages).toHaveLength(1);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(a.home, '.po/runtime/node_modules'))).toBe(false);
  });

  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'])(
    'does not install or execute private %s',
    async (field) => {
      const a = host();
      const fixture = archive(a.home, 'runtime', '1.0.0', { [field]: { unsafe: '1.0.0' } });
      await expect(a.activation.activate(fixture.release, fixture.bytes, async () => {})).rejects.toThrow(field);
      expect((await presets(a)).default?.packages ?? []).toEqual([]);
      expect(fs.existsSync(path.join(a.home, '.po/runtime/node_modules'))).toBe(false);
    },
  );
});
