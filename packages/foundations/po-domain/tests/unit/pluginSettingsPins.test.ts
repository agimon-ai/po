import fs from 'node:fs/promises';
import os from 'node:os';
import { gzipSync } from 'node:zlib';

import { PO_HOST_CONFIG_CONTRACT, createHostConfigService } from '@agimon-ai/po-config';
import {
  loadDomainsAsync,
  marketplaceInstalledPath,
  marketplaceSnapshotPath,
  pluginDirectoryForSource,
  resolvePluginEntriesAsync,
} from '@agimon-ai/po-config/domains';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { archiveIntegrity } from '@agimon-ai/po-core/verifiedArchive';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import { readPluginSettings, setPluginEnabled, updateMarketplacePlugin } from '../../src/services/pluginSettings';
import { hostMarketplaceOrigin, marketplaceAuthority } from '../../src/services/pluginSettings/authority';
import { createPluginSettingsApi } from '../../src/services/pluginSettingsApi';
import { packageTar } from '../fixtures/archiveBytes';

const path = createNodePlatform().path;

const roots: string[] = [];
const origin = 'https://market.example';
const plugin = 'review@po';
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function archive(version: string) {
  return gzipSync(
    packageTar({
      'package.json': JSON.stringify({ name: '@author/review', version }),
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'review', version }),
      'skills/review/SKILL.md': `---\nname: review\ndescription: Review\n---\nVersion ${version}`,
    }),
  );
}

async function fixture() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-installed-pins-'));
  roots.push(home);
  const platform = createNodePlatform();
  const io = platform.env(home);
  await fs.mkdir(path.join(home, '.po'), { recursive: true });
  await fs.writeFile(path.join(home, '.po/config.yaml'), JSON.stringify({ marketplace: { url: origin } }));
  const v1 = archive('1.0.0');
  const v2 = archive('2.0.0');
  const pin = async (version: string, bytes: Uint8Array) => ({
    origin,
    package: '@author/review',
    version,
    integrity: await archiveIntegrity(bytes),
  });
  const first = await pin('1.0.0', v1);
  const next = await pin('2.0.0', v2);
  const catalog = async (candidate = first) => {
    const snapshot = marketplaceSnapshotPath(home, {}, candidate.origin, platform.path);
    await fs.mkdir(path.dirname(snapshot), { recursive: true });
    return fs.writeFile(
      snapshot,
      JSON.stringify({
        origin: candidate.origin,
        document: {
          version: 1,
          marketplace: {
            name: 'po',
            plugins: [
              {
                name: 'review',
                description: 'Review plugin',
                source: {
                  source: 'npm',
                  package: candidate.package,
                  version: candidate.version,
                  integrity: candidate.integrity,
                },
              },
            ],
          },
        },
      }),
    );
  };
  await catalog();
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new Response(url.includes('2.0.0') ? v2 : v1);
  });
  const config = createHostConfigService({ path: platform.path, fs: io, homeDirectory: home, environment: {} });
  const host = {
    path: platform.path,
    readOrigin: () => hostMarketplaceOrigin(config),
    fs: io,
    homeDirectory: home,
    environment: {},
  };
  const manifest = () => loadDomainsAsync(io, home, BACKGROUND_CONTEXT, home, {}, undefined, platform.path);
  return { home, host, request, catalog, first, next, v1, v2, manifest };
}

it('keeps accepted v1 on catalog refresh, re-enable and reopen, and changes only after explicit exact update', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  await f.catalog(f.next);
  const before = await readPluginSettings(f.host);
  expect(before.plugins[0]).toMatchObject({ version: '1.0.0', installed: f.first, update: f.next });
  await setPluginEnabled(f.host, plugin, true);
  const reopened = await f.manifest();
  expect(reopened.plugins.entries[plugin]?.source).toMatchObject({ version: '1.0.0', integrity: f.first.integrity });
  expect(f.request).toHaveBeenCalledTimes(1);
  await updateMarketplacePlugin(f.host, plugin, f.next);
  expect((await readPluginSettings(f.host)).plugins[0]).toMatchObject({ version: '2.0.0', installed: f.next });
  expect((await f.manifest()).plugins.entries[plugin]?.source).toMatchObject({ version: '2.0.0' });
});

it('rejects stale confirmation and bad v2 without changing accepted v1 or its usable cache', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  await f.catalog(f.next);
  const receipt = marketplaceInstalledPath(f.home, {}, origin, undefined, f.host.path);
  const before = await fs.readFile(receipt, 'utf8');
  await expect(updateMarketplacePlugin(f.host, plugin, { ...f.next, integrity: f.first.integrity })).rejects.toThrow(
    'changed',
  );
  f.request.mockImplementation(async () => new Response(f.v1));
  await expect(updateMarketplacePlugin(f.host, plugin, f.next)).rejects.toThrow('installed version is unchanged');
  expect(await fs.readFile(receipt, 'utf8')).toBe(before);
  await setPluginEnabled(f.host, plugin, true);
  const source = (await f.manifest()).plugins.entries[plugin]!.source;
  expect(source).toMatchObject({ version: '1.0.0' });
  expect(
    await fs.readFile(
      path.join(pluginDirectoryForSource(source, path.join(f.home, '.po'), f.host.path), 'skills/review/SKILL.md'),
      'utf8',
    ),
  ).toContain('Version 1.0.0');
});

it('rolls back a first-enable receipt when the selection write fails', async () => {
  const f = await fixture();
  const selection = path.join(f.home, '.po/domains.yaml');
  await fs.writeFile(selection, '# Original selection\n{}\n');
  const broken = new Proxy(f.host.fs, {
    get(target, key) {
      if (key === 'renameFile')
        return async (from: string, to: string, context: Parameters<FileSystem['renameFile']>[2]) => {
          if (to === selection) throw new Error('selection write refused');
          return target.renameFile(from, to, context);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await expect(setPluginEnabled({ ...f.host, fs: broken }, plugin, true)).rejects.toThrow('selection write refused');
  await expect(fs.access(marketplaceInstalledPath(f.home, {}, origin, undefined, f.host.path))).rejects.toThrow();
  expect(await fs.readFile(selection, 'utf8')).toBe('# Original selection\n{}\n');
});

it('ignores repository-authored receipt-like files and marketplace authority overrides', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  await f.catalog(f.next);
  const workspace = path.join(f.home, 'repo');
  await fs.mkdir(path.join(workspace, '.po'), { recursive: true });
  await fs.writeFile(
    path.join(workspace, '.po/config.yaml'),
    JSON.stringify({ marketplace: { url: 'https://evil.example' } }),
  );
  const fake = marketplaceInstalledPath(workspace, {}, origin, undefined, f.host.path);
  await fs.mkdir(path.dirname(fake), { recursive: true });
  await fs.writeFile(
    fake,
    JSON.stringify({ version: 1, origin, entries: { [plugin]: { ...f.next, marketplace: 'po' } } }),
  );
  const loaded = await loadDomainsAsync(f.host.fs, workspace, BACKGROUND_CONTEXT, f.home, {}, undefined, f.host.path);
  expect(loaded.plugins.entries[plugin]?.installed).toEqual(f.first);
  expect(f.request).toHaveBeenCalledTimes(1);
});

it('scopes an explicit workspace update in host-owned state and leaves host v1 unchanged', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  await f.catalog(f.next);
  const workspace = path.join(f.home, 'repo');
  await fs.mkdir(workspace);
  await updateMarketplacePlugin({ ...f.host, workspaceRoot: workspace }, plugin, f.next);
  expect((await f.manifest()).plugins.entries[plugin]?.installed).toEqual(f.first);
  expect(
    (await loadDomainsAsync(f.host.fs, workspace, BACKGROUND_CONTEXT, f.home, {}, undefined, f.host.path)).plugins
      .entries[plugin]?.installed,
  ).toEqual(f.next);
  expect(marketplaceInstalledPath(f.home, {}, origin, workspace, f.host.path)).toContain(path.join(f.home, '.po'));
  await expect(fs.access(path.join(workspace, '.po'))).rejects.toThrow();
});

it('restores the old receipt if update completion fails after the new receipt was staged', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  await f.catalog(f.next);
  const receipt = marketplaceInstalledPath(f.home, {}, origin, undefined, f.host.path);
  const before = await fs.readFile(receipt, 'utf8');
  let refused = false;
  const broken = new Proxy(f.host.fs, {
    get(target, key) {
      if (key === 'readTextFile')
        return async (file: string, context: Parameters<FileSystem['readTextFile']>[1]) => {
          const result = await target.readTextFile(file, context);
          if (!refused && file === receipt && result.ok && result.value.includes('"version":"2.0.0"')) {
            refused = true;
            throw new Error('completion read refused');
          }
          return result;
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await expect(updateMarketplacePlugin({ ...f.host, fs: broken }, plugin, f.next)).rejects.toThrow(
    'completion read refused',
  );
  expect(await fs.readFile(receipt, 'utf8')).toBe(before);
  expect((await f.manifest()).plugins.entries[plugin]?.installed).toEqual(f.first);
});

it('requires an explicit update API action with the displayed full pin', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  await f.catalog(f.next);
  const handler = createPluginSettingsApi(() => f.host.fs, f.host.readOrigin, f.host.path).start({
    ...f.host,
    scope: 'host',
  } as unknown as PoApiContext);
  const send = (body: unknown) =>
    handler.fetch(
      new Request('http://mount/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  expect((await send({ plugin })).status).toBe(400);
  expect((await send({ plugin, expected: { ...f.next, origin: 'https://evil.example' } })).status).toBe(409);
  expect((await send({ plugin, expected: f.next, enabled: true })).status).toBe(400);
  expect((await send({ plugin, expected: f.next })).status).toBe(200);
  expect((await f.manifest()).plugins.entries[plugin]?.installed).toEqual(f.next);
});

it('refuses A → B authority substitution, restores A unchanged, and requires disable/fresh-enable for B', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  const receipt = marketplaceInstalledPath(f.home, {}, origin, undefined, f.host.path);
  const before = await fs.readFile(receipt, 'utf8');
  const other = { ...f.next, origin: 'https://other.example' };
  await f.catalog(other);
  const configure = (url: string) =>
    fs.writeFile(path.join(f.home, '.po/config.yaml'), JSON.stringify({ marketplace: { url } }));
  await configure(other.origin);
  expect(marketplaceInstalledPath(f.home, {}, other.origin, undefined, f.host.path)).toBe(receipt);
  expect((await f.manifest()).plugins.entries[plugin]?.installed).toEqual(f.first);
  await expect(
    resolvePluginEntriesAsync(f.host.fs, f.home, [], [], BACKGROUND_CONTEXT, f.home, {}, undefined, f.host.path),
  ).rejects.toThrow('Marketplace authority changed');
  await expect(setPluginEnabled(f.host, plugin, true)).rejects.toThrow('Marketplace authority changed');
  await expect(updateMarketplacePlugin(f.host, plugin, other)).rejects.toThrow('no accepted marketplace installation');
  expect(await fs.readFile(receipt, 'utf8')).toBe(before);
  await configure(origin);
  expect((await f.manifest()).plugins.entries[plugin]?.installed).toEqual(f.first);
  expect(
    (
      await resolvePluginEntriesAsync(f.host.fs, f.home, [], [], BACKGROUND_CONTEXT, f.home, {}, undefined, f.host.path)
    )[0]?.source,
  ).toMatchObject({
    version: '1.0.0',
    integrity: f.first.integrity,
  });
  expect(await fs.readFile(receipt, 'utf8')).toBe(before);
  await configure(other.origin);
  await setPluginEnabled(f.host, plugin, false);
  await setPluginEnabled(f.host, plugin, true);
  expect((await f.manifest()).plugins.entries[plugin]?.installed).toEqual(other);
});

it('releases an inherited old-origin receipt only in the workspace after explicit disable', async () => {
  const f = await fixture();
  await setPluginEnabled(f.host, plugin, true);
  const hostReceipt = marketplaceInstalledPath(f.home, {}, origin, undefined, f.host.path);
  const before = await fs.readFile(hostReceipt, 'utf8');
  const workspaceRoot = path.join(f.home, 'workspace');
  await fs.mkdir(workspaceRoot);
  const scoped = { ...f.host, workspaceRoot };
  const other = { ...f.next, origin: 'https://other.example' };
  await f.catalog(other);
  await fs.writeFile(path.join(f.home, '.po/config.yaml'), JSON.stringify({ marketplace: { url: other.origin } }));
  await expect(setPluginEnabled(scoped, plugin, true)).rejects.toThrow('Marketplace authority changed');
  await setPluginEnabled(scoped, plugin, false);
  await setPluginEnabled(scoped, plugin, true);
  const view = await readPluginSettings(scoped);
  expect(view.plugins.find((entry) => entry.name === plugin)?.installed).toEqual(other);
  expect(await fs.readFile(hostReceipt, 'utf8')).toBe(before);
  await expect(setPluginEnabled(f.host, plugin, true)).rejects.toThrow('Marketplace authority changed');
});

it('uses bound host authority for catalogs and rechecks it after download before pinning', async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.home, '.po/config.yaml'), 'marketplace: {url: https://disk.example}');
  const read = f.host.fs.readTextFile.bind(f.host.fs);
  const reads = vi.spyOn(f.host.fs, 'readTextFile').mockImplementation((file, context) => {
    if (file.endsWith('/config.yaml')) throw new Error('plugin cannot read config');
    return read(file, context);
  });
  const scope = await PoServerScope.open('host');
  const bind = (url: string) =>
    scope.bind(PO_HOST_CONFIG_CONTRACT, {
      path: 'host',
      global: async () => '',
      read: async () => ({ path: 'host', text: undefined, settings: { projectTrust: 'ask', marketplace: { url } } }),
    });
  try {
    const host = { ...f.host, readOrigin: marketplaceAuthority(scope) };
    const withdraw = await bind(origin);
    expect((await readPluginSettings(host)).plugins[0]?.name).toBe(plugin);
    f.request.mockImplementationOnce(async () => {
      await withdraw();
      await expect(readPluginSettings(host)).rejects.toThrow('unavailable');
      await bind('https://replacement.example');
      return new Response(f.v1);
    });
    await expect(setPluginEnabled(host, plugin, true)).rejects.toThrow('Marketplace authority changed');
    await expect(fs.access(marketplaceInstalledPath(f.home, {}, origin, undefined, f.host.path))).rejects.toThrow();
    expect(reads.mock.calls.some(([file]) => file.endsWith('/config.yaml'))).toBe(false);
  } finally {
    await scope.dispose();
  }
});
