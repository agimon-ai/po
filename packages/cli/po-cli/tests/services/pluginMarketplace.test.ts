import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { readPresetsView, withSettingsWrite, writePreset } from '@agimon-ai/po-config/presets';
import { PluginMarketplaceCatalogSchema, type PluginMarketplaceCatalog } from '@agimon-ai/po-core/apiContracts';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { installCuratedPackages, readCuratedCatalog } from '../../src/composition/layerPackageInstaller';
import { createMarketplaceCatalogReader } from '../../src/composition/marketplaceCatalog';
import {
  createPluginMarketplace,
  type PluginMarketplaceDependencies,
  type PluginMarketplaceOptions,
} from '../../src/composition/pluginMarketplace';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const name = '@agimon-ai/po-calendar';
const version = '1.2.3';
const integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
const input = { layer: 'calendar', scope: 'host', name: '', expectedHash: 'original' };
const headers = {
  'content-type': 'application/json',
  'x-po-api-caller-locality': 'remote',
  'x-po-api-caller-device-id': 'phone',
  'x-po-api-caller-step-up': 'verified',
};
const catalog = () => ({
  pluginCatalog: {
    packageTiers: {},
    layers: [
      {
        id: 'calendar',
        name: 'Schedule',
        description: '',
        category: 'other',
        icon: 'calendar',
        packages: [{ name, version, integrity }],
        publisher: 'Po',
        tier: 'plugin',
      },
    ],
  },
});

function setup(overrides: PluginMarketplaceDependencies = {}, environment: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-'));
  roots.push(root);
  const runtime = path.join(root, '.po/runtime');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'package.json'), '{"name":"before","private":true}');
  fs.writeFileSync(path.join(runtime, 'upm.lock'), 'previous lock');
  const commit = vi.fn<PluginMarketplaceOptions['commit']>(async () => Response.json({ ok: true }));
  const reconcile = vi.fn(async () => undefined);
  const install = vi.fn(async () => {
    fs.writeFileSync(
      path.join(runtime, 'package.json'),
      JSON.stringify({ name: 'after', dependencies: { [name]: version } }),
    );
  });
  const rollback = vi.fn(async () => undefined);
  const handler = createPluginMarketplace(
    {
      fs: createNodePlatform().env(root),
      homeDirectory: root,
      environment,
      globalRoot: path.join(root, '.po'),
      workspaces: () => [{ id: 'repo', root: path.join(root, 'repo') }],
      commit,
      reconcile,
      signal: new AbortController().signal,
    },
    {
      catalog: async () => catalog(),
      configs: async () => [],
      install,
      verify: async () => undefined,
      rollback,
      ...overrides,
    },
  );
  const request = (method: string, route: string, body?: unknown, requestHeaders: Record<string, string> = headers) =>
    handler.fetch(
      new Request(`http://po.local${route}`, {
        method,
        headers: requestHeaders,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const start = async (body: unknown = input) => {
    const response = await request('POST', '/installs', body);
    return { response, body: (await response.json()) as { id: string; error?: string } };
  };
  const status = async (id: string) =>
    (await request('GET', `/installs/${id}`)).json() as Promise<{
      state: string;
      error?: string;
      rollbackError?: string;
      membershipCommitted: boolean;
    }>;
  const done = async (id: string) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const result = await status(id);
      if (['failed', 'cancelled', 'succeeded'].includes(result.state)) return result;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Operation did not finish.');
  };
  return { root, handler, runtime, commit, reconcile, install, rollback, request, start, status, done };
}

describe('curated install operation', () => {
  it('uses the authenticated phone transport and commits server pins after verification', async () => {
    const fixture = setup();
    const { response, body } = await fixture.start();
    expect(response.status).toBe(202);
    expect(await fixture.done(body.id)).toMatchObject({ state: 'succeeded', membershipCommitted: true });
    // Bare names: the loader resolves a name, never `name@version`.
    expect(fixture.commit).toHaveBeenCalledWith(input, { packages: [name] }, expect.any(Headers));
    expect(fixture.reconcile).toHaveBeenCalledExactlyOnceWith([name]);
  });
  it('rejects a changed inherited default at workspace membership commit and rolls back the install', async () => {
    const fixture = setup();
    const files = createNodePlatform().env(fixture.root);
    const repo = path.join(fixture.root, 'repo');
    const host = path.join(fixture.root, '.po', 'presets.yaml');
    const original = 'defaultPreset: daily\npreset:\n  daily: { description: Daily, layers: [] }\n';
    fs.writeFileSync(host, original);
    const view = await readPresetsView(files, fixture.root, {}, repo, cliHost.path);
    const request = {
      ...input,
      scope: 'workspace:repo',
      name: view.defaultPreset,
      expectedHash: view.hash,
      expectedHostHash: view.hostHash,
    };
    const edited = original.replace('Daily', 'Updated');
    fixture.install.mockImplementationOnce(async () => {
      fs.writeFileSync(host, edited);
    });
    fixture.commit.mockImplementation(async (body, definition) => {
      const result = await writePreset(
        files,
        fixture.root,
        {},
        'add-layer',
        { ...body, scope: 'workspace:repo', definition },
        repo,
        [],
        cliHost.path,
      );
      return Response.json(result, { status: 'error' in result && result.conflict ? 409 : 200 });
    });
    const { response, body } = await fixture.start(request);
    expect(response.status).toBe(202);
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      conflict: true,
      membershipCommitted: false,
      error: 'Your presets changed since this page loaded.',
    });
    expect(fixture.commit).toHaveBeenCalledWith(request, { packages: [name] }, expect.any(Headers));
    expect(fixture.rollback).toHaveBeenCalledOnce();
    expect(fs.readFileSync(host, 'utf8')).toBe(edited);
    expect(fs.existsSync(path.join(repo, '.po', 'presets.yaml'))).toBe(false);
  });
  it('refuses missing authentication or step-up before reading the catalog', async () => {
    const read = vi.fn(async () => catalog());
    const fixture = setup({ catalog: read });
    expect((await fixture.request('POST', '/installs', input, {} as typeof headers)).status).toBe(401);
    expect(
      (await fixture.request('POST', '/installs', input, { ...headers, 'x-po-api-caller-step-up': 'not-required' }))
        .status,
    ).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });
  it.each([
    { ...input, layer: 'unknown' },
    { ...input, packages: [name] },
    { ...input, version: 'latest' },
    { ...input, url: 'https://evil.test/a.tgz' },
    { ...input, scope: 'workspace:unknown' },
  ])('refuses unknown ids, scopes and client install targets: %j', async (body) => {
    const fixture = setup();
    const result = await fixture.start(body);
    expect(result.response.status).toBeGreaterThanOrEqual(400);
    expect(fixture.install).not.toHaveBeenCalled();
  });
  it.each(['name', 'version', 'integrity'] as const)('refuses absent %s', async (field) => {
    const data = catalog();
    delete (data.pluginCatalog.layers[0]!.packages[0] as Partial<Record<typeof field, string>>)[field];
    const fixture = setup({ catalog: async () => data });
    expect((await fixture.start()).response.status).toBe(422);
  });
  it.each(['https://evil.test/a.tgz', '@agimon-ai/po-calendar@latest', '../../escape'])(
    'refuses a tampered catalog target %s',
    async (target) => {
      const data = catalog();
      data.pluginCatalog.layers[0]!.packages[0]!.name = target;
      const fixture = setup({ catalog: async () => data });
      expect((await fixture.start()).response.status).toBe(422);
    },
  );
  it('refuses the other version with the owning preset and scope', async () => {
    const fixture = setup({
      configs: async () => [
        {
          scope: 'workspace:writing',
          config: {
            defaultPreset: 'writing',
            preset: { writing: { description: '', layers: ['old'] } },
            layers: { old: { baseDirectory: '/repo', packages: [`${name}@1.0.0`] } },
          },
        },
      ],
    });
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('writing (workspace:writing)'),
      clash: { preset: 'writing', installedVersion: '1.0.0', wantedVersion: version },
    });
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.commit).not.toHaveBeenCalled();
  });
  it('rechecks clashes inside the settings write queue after download and rolls back', async () => {
    let conflict = false;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = setup({
      configs: async () =>
        conflict
          ? [
              {
                scope: 'workspace:writing',
                config: {
                  defaultPreset: 'writing',
                  preset: { writing: { description: '', layers: ['old'] } },
                  layers: { old: { baseDirectory: '/repo', packages: [`${name}@1.0.0`] } },
                },
              },
            ]
          : [],
      install: async () => wait,
    });
    const { body } = await fixture.start();
    await vi.waitFor(async () => expect((await fixture.status(body.id)).state).toBe('installing'));
    let finishWrite!: () => void;
    const writeWait = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const write = withSettingsWrite(async () => {
      await writeWait;
      conflict = true;
    });
    release();
    await vi.waitFor(async () => expect((await fixture.status(body.id)).state).toBe('committing'));
    expect(fixture.commit).not.toHaveBeenCalled();
    finishWrite();
    await write;
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      membershipCommitted: false,
      clash: { preset: 'writing', installedVersion: '1.0.0', wantedVersion: version },
    });
    expect(fixture.commit).not.toHaveBeenCalled();
    expect(fixture.rollback).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(fixture.runtime, 'package.json'), 'utf8')).toContain('before');
    expect(fs.readFileSync(path.join(fixture.runtime, 'upm.lock'), 'utf8')).toBe('previous lock');
  });
  it('serializes competing installs with the real per-home runtime lock', async () => {
    let release!: () => void;
    let running = 0;
    let maximum = 0;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const install = vi.fn(async () => {
      running++;
      maximum = Math.max(maximum, running);
      await wait;
      running--;
    });
    const fixture = setup({ install });
    const first = await fixture.start();
    const second = await fixture.start();
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([fixture.done(first.body.id), fixture.done(second.body.id)]);
    expect(maximum).toBe(1);
  });
  it('waits for an uncancellable install to settle, then rolls back without committing', async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = setup({ install: async () => wait });
    const { body } = await fixture.start();
    await vi.waitFor(async () => expect((await fixture.status(body.id)).state).toBe('installing'));
    await fixture.request('DELETE', `/installs/${body.id}`);
    release();
    expect(await fixture.done(body.id)).toMatchObject({ state: 'cancelled', membershipCommitted: false });
    expect(fixture.commit).not.toHaveBeenCalled();
    expect(fixture.rollback).toHaveBeenCalledOnce();
  });
  it.each(['failed extraction', 'invalid contributions'])(
    'restores the previous manifest and lock on %s',
    async (reason) => {
      const fixture = setup(
        reason === 'failed extraction'
          ? {
              install: async () => {
                throw new Error(reason);
              },
            }
          : {
              verify: async () => {
                throw new Error(reason);
              },
            },
      );
      const { body } = await fixture.start();
      expect(await fixture.done(body.id)).toMatchObject({ state: 'failed', error: reason, membershipCommitted: false });
      expect(fs.readFileSync(path.join(fixture.runtime, 'package.json'), 'utf8')).toContain('before');
      expect(fs.readFileSync(path.join(fixture.runtime, 'upm.lock'), 'utf8')).toBe('previous lock');
      expect(fixture.commit).not.toHaveBeenCalled();
    },
  );
  it('a config conflict after install never enables the plugin', async () => {
    const fixture = setup();
    fixture.commit.mockImplementation(async () => Response.json({ error: 'stale hash' }, { status: 409 }));
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      error: 'stale hash',
      conflict: true,
      membershipCommitted: false,
    });
    expect(fixture.rollback).toHaveBeenCalledOnce();
    expect(fixture.reconcile).not.toHaveBeenCalled();
  });
  it('reports failed rollback plainly', async () => {
    const fixture = setup({
      verify: async () => {
        throw new Error('invalid contributions');
      },
      rollback: async () => {
        throw new Error('disk failure');
      },
    });
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      error: 'invalid contributions',
      rollbackError: 'Runtime rollback failed: disk failure',
    });
  });
  it('does not roll back committed membership when composition reconciliation fails', async () => {
    const fixture = setup();
    fixture.reconcile.mockRejectedValue(new Error('composition failed'));
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      membershipCommitted: true,
      error: 'composition failed',
    });
    expect(fixture.rollback).not.toHaveBeenCalled();
  });
});

describe('marketplace real contribution and config readers', () => {
  function packageFiles(fixture: ReturnType<typeof setup>, manifest: Record<string, unknown>) {
    const directory = path.join(fixture.runtime, 'node_modules', name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version, ...manifest }));
    return directory;
  }
  it('reads effective presets and imports a valid server contribution before membership', async () => {
    const fixture = setup({ configs: undefined, verify: undefined });
    fs.writeFileSync(
      path.join(fixture.root, '.po/presets.yaml'),
      'defaultPreset: everyday\npreset:\n  everyday:\n    description: Everyday\n    layers: []\n',
    );
    const directory = packageFiles(fixture, {
      poServer: { entry: './server.ts', dist: './server.mjs', scopes: ['host'] },
      poWeb: { client: './web.mjs', brain: { version: 1, slots: [], fills: [], diagnostics: [] } },
    });
    fs.writeFileSync(
      path.join(directory, 'server.mjs'),
      'export default { _tag: "po/effect-server-plugin", abi: 1, name: "calendar", injects: {}, publishes: {} };',
    );
    fs.writeFileSync(path.join(directory, 'web.mjs'), 'export default {};');
    const { body } = await fixture.start();
    const result = await fixture.done(body.id);
    expect(result).toMatchObject({ state: 'succeeded', membershipCommitted: true });
  });
  it.each([
    { version: '0.0.1' },
    { poServer: 'invalid' },
    { poServer: { entry: './server.ts', dist: './missing.mjs' } },
    { poWeb: 'invalid' },
    { poWeb: { client: './web.mjs', brain: {} } },
    { poWeb: { client: './missing.mjs' } },
  ])('refuses malformed or unresolved contributions: %j', async (manifest) => {
    const fixture = setup({ verify: undefined });
    packageFiles(fixture, manifest);
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({ state: 'failed', membershipCommitted: false });
    expect(fixture.commit).not.toHaveBeenCalled();
  });
  it('refuses packages that do not resolve', async () => {
    const fixture = setup({ verify: undefined });
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('does not resolve'),
    });
  });
  it('finds a clash for an unversioned preset reference using its resolved manifest', async () => {
    const fixture = setup({
      configs: async () => [
        {
          scope: 'host',
          config: {
            defaultPreset: 'everyday',
            preset: { everyday: { description: '', layers: ['old'] } },
            layers: { old: { baseDirectory: '/', packages: [{ name }] } },
          },
        },
      ],
    });
    packageFiles(fixture, { version: '0.0.1' });
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining(`${name}@0.0.1`),
    });
  });
  it('reports a failed manifest restore separately from the install error', async () => {
    const fixture = setup({
      stage: async () => async () => {
        throw new Error('restore denied');
      },
      install: async () => {
        throw new Error('install failed');
      },
    });
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({
      state: 'failed',
      error: 'install failed',
      rollbackError: 'Runtime rollback failed: restore denied',
    });
  });
  it('does not stage anything when lock acquisition fails', async () => {
    const stage = vi.fn(async () => async () => undefined);
    const fixture = setup({
      lock: async () => {
        throw new Error('lock timeout');
      },
      stage,
    });
    const { body } = await fixture.start();
    expect(await fixture.done(body.id)).toMatchObject({ state: 'failed', error: 'lock timeout' });
    expect(stage).not.toHaveBeenCalled();
  });
  it('supports status and cancellation errors, and refuses cancellation after commit', async () => {
    const fixture = setup();
    expect((await fixture.request('GET', '/installs/unknown')).status).toBe(404);
    const { body } = await fixture.start();
    await fixture.done(body.id);
    expect((await fixture.request('DELETE', `/installs/${body.id}`)).status).toBe(409);
    expect((await fixture.request('PUT', `/installs/${body.id}`)).status).toBe(405);
    fixture.handler.close();
  });
  it('refuses invalid JSON and duplicate or empty curated layers', async () => {
    const fixture = setup();
    expect(
      (await fixture.handler.fetch(new Request('http://po.local/installs', { method: 'POST', headers, body: '{' })))
        .status,
    ).toBe(400);
    for (const data of [
      null,
      {},
      { pluginCatalog: { packageTiers: {}, layers: [] } },
      {
        pluginCatalog: {
          ...catalog().pluginCatalog,
          layers: [catalog().pluginCatalog.layers[0], catalog().pluginCatalog.layers[0]],
        },
      },
      {
        pluginCatalog: { ...catalog().pluginCatalog, layers: [{ ...catalog().pluginCatalog.layers[0], packages: [] }] },
      },
    ]) {
      const other = setup({ catalog: async () => data });
      expect((await other.start()).response.status).toBe(422);
    }
  });
});

it('lists owner-visible catalog names without pins or integrity, with no step-up required', async () => {
  const data = catalog();
  Object.assign(data.pluginCatalog.layers[0]!, { baseCatalog: true });
  data.pluginCatalog.packageTiers = { '@agimon-ai/po-notification': 'foundation', '@agimon-ai/po-voice': 'mode' };
  data.pluginCatalog.layers.push({
    ...data.pluginCatalog.layers[0]!,
    id: 'unreleased',
    packages: [{ name: '@agimon-ai/po-unreleased', version: '1.0.0', integrity: 'invalid' }],
  });
  const fixture = setup({ catalog: async () => data });
  const read = () =>
    fixture.request('GET', '/catalog', undefined, { ...headers, 'x-po-api-caller-step-up': 'not-required' });
  const before = await read();
  expect(before.status).toBe(200);
  const body = (await before.json()) as PluginMarketplaceCatalog;
  expect(Value.Check(PluginMarketplaceCatalogSchema, body)).toBe(true);
  expect(body.packageTiers).toEqual(data.pluginCatalog.packageTiers);
  expect(body.layers[0]).toEqual({
    id: 'calendar',
    name: 'Schedule',
    description: '',
    category: 'other',
    icon: 'calendar',
    publisher: 'Po',
    tier: 'plugin',
    packages: [name],
    installable: true,
    installed: false,
    version,
  });
  expect(body.layers[1]).toMatchObject({ installable: false, installed: false });
  expect(JSON.stringify(body)).not.toContain('integrity');
  expect(JSON.stringify(body)).not.toContain('sha512');
  expect(JSON.stringify(body)).not.toContain('https://');
  const directory = path.join(fixture.runtime, 'node_modules', name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version }));
  const after = (await (await read()).json()) as PluginMarketplaceCatalog;
  expect(after.layers[0]!.installed).toBe(true);
  expect(fixture.install).not.toHaveBeenCalled();
  expect(fixture.commit).not.toHaveBeenCalled();
  expect((await fixture.request('GET', '/catalog', undefined, {} as typeof headers)).status).toBe(401);
});

it('counts a package `po --environment <name>` pins to the checkout as installed, though it is not in the runtime folder', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-checkout-'));
  roots.push(checkout);
  fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name, version }));
  const fixture = setup({}, { PO_ENVIRONMENT: 'test', PO_CHECKOUT_PACKAGES: JSON.stringify({ [name]: checkout }) });
  const body = (await (await fixture.request('GET', '/catalog')).json()) as PluginMarketplaceCatalog;
  expect(body.layers[0]).toMatchObject({ id: 'calendar', installed: true });
});

describe('catalog through the headless server', () => {
  it('serves the loopback proxy, which sends the server token and no caller stamps, as the local owner', async () => {
    const { createHeadlessHub } = await import('@agimon-ai/po-core/server');
    const { serveHeadlessServer } = await import('../../src/builders/server/headlessServer');
    const fixture = setup();
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    vi.spyOn(hub, 'requestApi').mockImplementation(async (_mount, basePath, request) =>
      basePath === 'marketplace' ? fixture.handler.fetch(request) : new Response(null, { status: 404 }),
    );
    await hub.serveScope({ scope: 'host', cwd: os.tmpdir(), onNotice: vi.fn() });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    try {
      // What po-web's proxy forwards: caller stamps stripped, the server token added.
      const response = await fetch(`${server.url}/api/plugins/marketplace/catalog`, {
        headers: { 'x-po-token': 'secret' },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as PluginMarketplaceCatalog;
      expect(body.layers.map((layer) => layer.id)).toEqual(['calendar']);
    } finally {
      await server.close();
      await hub.close();
    }
  });
});

it('reads the release catalog first, then the one a checkout build writes, and fails with neither', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-catalog-'));
  roots.push(root);
  const platform = createNodePlatform().env(root);
  await expect(readCuratedCatalog(platform, root)).rejects.toThrow('no curated release catalog');
  fs.writeFileSync(path.join(root, 'catalog.json'), '{"from":"checkout"}');
  expect(await readCuratedCatalog(platform, root)).toEqual({ from: 'checkout' });
  fs.mkdirSync(path.join(root, 'dist/catalog'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist/catalog/index.json'), '{"from":"release"}');
  expect(await readCuratedCatalog(platform, root)).toEqual({ from: 'release' });
});

it('loads the plugin after releasing the sync lock, so the web build it asks for can take it', async () => {
  let locked = false;
  const fixture = setup({
    lock: async (_signal, action) => {
      locked = true;
      try {
        return await action();
      } finally {
        locked = false;
      }
    },
  });
  fixture.reconcile.mockImplementation(async () => {
    expect(locked).toBe(false);
  });
  expect(await fixture.done((await fixture.start()).body.id)).toMatchObject({ state: 'succeeded' });
  expect(fixture.reconcile).toHaveBeenCalledOnce();
});

it('marks only complete base cards from the CLI release, even when a lookalike claims provenance', async () => {
  let read: () => Promise<unknown>;
  const fixture = setup({ catalog: () => read() });
  const platform = createNodePlatform().env(fixture.root);
  const release = path.join(fixture.root, 'dist/catalog');
  fs.mkdirSync(release, { recursive: true });
  const first = catalog().pluginCatalog.layers[0]!;
  const incomplete = { ...first, id: 'incomplete', packages: [...first.packages, {}] };
  fs.writeFileSync(
    path.join(release, 'index.json'),
    JSON.stringify({ pluginCatalog: { packageTiers: {}, layers: [first, incomplete] } }),
  );
  const remote = {
    ...first,
    id: 'lookalike',
    baseCatalog: true,
    packages: [{ name: '@submitter/plugin', version, integrity }],
  };
  read = createMarketplaceCatalogReader({
    fs: platform,
    homeDirectory: fixture.root,
    environment: {},
    signal: new AbortController().signal,
    bundled: () => readCuratedCatalog(platform, fixture.root),
    fetch: async () =>
      Response.json({
        version: 1,
        pluginCatalog: { packageTiers: {}, layers: [remote] },
        marketplace: { name: 'po', plugins: [] },
      }),
  });
  const result = (await (await fixture.request('GET', '/catalog')).json()) as PluginMarketplaceCatalog;
  expect(Value.Check(PluginMarketplaceCatalogSchema, result)).toBe(true);
  expect(result.layers.map(({ id, baseCatalog }) => [id, baseCatalog])).toEqual([
    ['calendar', true],
    ['incomplete', undefined],
    ['lookalike', undefined],
  ]);
  expect(fixture.install).not.toHaveBeenCalled();
});

it('installs third-party pins only from the host-admitted catalog provenance', async () => {
  let read: () => Promise<unknown>;
  const fixture = setup({ catalog: () => read() });
  const remote = catalog();
  remote.pluginCatalog.layers[0]!.id = 'third-party';
  remote.pluginCatalog.layers[0]!.packages[0]!.name = '@submitter/plugin';
  read = createMarketplaceCatalogReader({
    fs: createNodePlatform().env(fixture.root),
    homeDirectory: fixture.root,
    environment: {},
    signal: new AbortController().signal,
    bundled: async () => catalog(),
    fetch: async () => Response.json({ version: 1, ...remote, marketplace: { name: 'po', plugins: [] } }),
  });
  const { body } = await fixture.start({ ...input, layer: 'third-party' });
  expect(await fixture.done(body.id)).toMatchObject({ state: 'succeeded' });
  expect(fixture.install).toHaveBeenCalledWith(
    [{ name: '@submitter/plugin', version, integrity, registry: 'https://app.bampo.dev/registry' }],
    expect.any(AbortSignal),
  );
  const copied = JSON.parse(JSON.stringify(await read()));
  const untrusted = setup({ catalog: async () => copied });
  expect((await untrusted.start({ ...input, layer: 'third-party' })).response.status).toBe(422);
  expect(untrusted.install).not.toHaveBeenCalled();
});

it('serves the last catalog at once after it expires and refreshes behind it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-stale-'));
  roots.push(root);
  const remote = catalog();
  remote.pluginCatalog.layers[0]!.id = 'third-party';
  remote.pluginCatalog.layers[0]!.packages[0]!.name = '@submitter/plugin';
  const answer = () => Response.json({ version: 1, ...remote, marketplace: { name: 'po', plugins: [] } });
  const fetchCatalog = vi.fn(async () => answer());
  const read = createMarketplaceCatalogReader({
    fs: createNodePlatform().env(root),
    homeDirectory: root,
    environment: {},
    signal: new AbortController().signal,
    bundled: async () => catalog(),
    fetch: fetchCatalog,
  });
  const first = await read();
  expect(fetchCatalog).toHaveBeenCalledOnce();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    fetchCatalog.mockImplementationOnce(async () => {
      await held;
      return answer();
    });
    // The expired read answers with the last catalog without waiting on the slow refresh.
    expect(await read()).toBe(first);
    await vi.waitFor(() => expect(fetchCatalog).toHaveBeenCalledTimes(2));
    // A second read while the refresh is in flight shares it.
    expect(await read()).toBe(first);
    expect(fetchCatalog).toHaveBeenCalledTimes(2);
    release();
    await vi.waitFor(async () => expect(await read()).not.toBe(first));
  } finally {
    now.mockRestore();
  }
});

it('reads PO_PACKAGE_CATALOG first and fails closed on missing or malformed configured catalogs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-env-catalog-'));
  roots.push(root);
  const platform = createNodePlatform().env(root);
  fs.mkdirSync(path.join(root, 'dist/catalog'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist/catalog/index.json'), '{"from":"release"}');
  const configured = path.join(root, 'desktop-catalog.json');
  fs.writeFileSync(configured, '{"from":"configured"}');
  expect(await readCuratedCatalog(platform, root, { PO_PACKAGE_CATALOG: configured })).toEqual({ from: 'configured' });
  expect(await readCuratedCatalog(platform, root, { PO_PACKAGE_CATALOG: '   ' })).toEqual({ from: 'release' });
  await expect(
    readCuratedCatalog(platform, root, { PO_PACKAGE_CATALOG: path.join(root, 'missing.json') }),
  ).rejects.toThrow('Configured curated release catalog is missing');
  const malformed = path.join(root, 'malformed.json');
  fs.writeFileSync(malformed, '{broken');
  await expect(readCuratedCatalog(platform, root, { PO_PACKAGE_CATALOG: malformed })).rejects.toThrow();
});

function packTarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [relative, content] of Object.entries(files)) {
    const body = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512);
    header.write(`package/${relative}`, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'utf8');
    header.write('0000000\0', 108, 8, 'utf8');
    header.write('0000000\0', 116, 8, 'utf8');
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
    header.write('00000000000\0', 136, 12, 'utf8');
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.write('ustar\0', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const sha512Of = (bytes: Buffer) => `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;

it('installs an uninstalled archive-backed curated package from PO_PACKAGE_CATALOG with sibling deps and zero registry fetches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-local-install-'));
  roots.push(root);
  const catalogDir = path.join(root, 'catalog');
  fs.mkdirSync(catalogDir, { recursive: true });
  const siblingName = '@agimon-ai/po-sibling';
  const siblingBytes = packTarGz({
    'package.json': JSON.stringify({ name: siblingName, version }),
    'index.js': 'export const sibling = true;\n',
  });
  const mainBytes = packTarGz({
    'package.json': JSON.stringify({
      name,
      version,
      dependencies: { [siblingName]: '^1.0.0' },
    }),
    'index.js': 'export const ok = true;\n',
  });
  fs.writeFileSync(path.join(catalogDir, 'sibling.tgz'), siblingBytes);
  fs.writeFileSync(path.join(catalogDir, 'calendar.tgz'), mainBytes);
  const mainIntegrity = sha512Of(mainBytes);
  const catalogFile = path.join(catalogDir, 'index.json');
  fs.writeFileSync(
    catalogFile,
    JSON.stringify({
      version: 1,
      pluginCatalog: {
        packageTiers: { '@agimon-ai/po-plan': 'mode' },
        layers: [
          {
            id: 'calendar',
            name: 'Schedule',
            description: 'Schedules',
            category: 'productivity',
            icon: 'calendar',
            publisher: 'Po',
            tier: 'plugin',
            packages: [{ name, version, integrity: mainIntegrity }],
          },
        ],
      },
      packages: {
        [name]: { archive: 'calendar.tgz', version, dependencies: [siblingName] },
        [siblingName]: { archive: 'sibling.tgz', version, dependencies: [] },
      },
      install: [],
    }),
  );

  const environment = { PO_HOME: path.join(root, '.po'), PO_PACKAGE_CATALOG: catalogFile };
  const fetchSpy = vi.fn(async (url: string | URL | Request) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (new URL(href).hostname === 'registry.npmjs.org') throw new Error(`unexpected registry fetch: ${href}`);
    return new Response('offline', { status: 503 });
  });
  const commit = vi.fn(async () => Response.json({ ok: true }));
  const reconcile = vi.fn(async () => undefined);
  const handler = createPluginMarketplace(
    {
      fs: createNodePlatform().env(root),
      homeDirectory: root,
      environment,
      globalRoot: root,
      workspaces: () => [],
      commit,
      reconcile,
      signal: new AbortController().signal,
      fetch: fetchSpy as typeof fetch,
    },
    { configs: async () => [] },
  );

  const catalogResponse = await handler.fetch(new Request('http://po.local/catalog', { method: 'GET', headers }));
  expect(catalogResponse.status).toBe(200);
  const catalogBody = (await catalogResponse.json()) as PluginMarketplaceCatalog;
  expect(catalogBody.layers[0]).toMatchObject({ id: 'calendar', installed: false, baseCatalog: true });
  expect(catalogBody.packageTiers).toEqual({ '@agimon-ai/po-plan': 'mode' });
  // An install uses the same package entries as the curated pins, not a later file read.
  fs.writeFileSync(catalogFile, '{}');
  const startResponse = await handler.fetch(
    new Request('http://po.local/installs', { method: 'POST', headers, body: JSON.stringify(input) }),
  );
  expect(startResponse.status).toBe(202);
  const started = (await startResponse.json()) as { id: string };
  let operation: { state: string; error?: string } = { state: 'queued' };
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const poll = await handler.fetch(new Request(`http://po.local/installs/${started.id}`, { method: 'GET', headers }));
    operation = (await poll.json()) as { state: string; error?: string };
    if (
      operation.state !== 'queued' &&
      operation.state !== 'installing' &&
      operation.state !== 'verifying' &&
      operation.state !== 'committing'
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(operation).toMatchObject({ state: 'succeeded' });
  expect(commit).toHaveBeenCalledOnce();
  expect(
    fs.existsSync(
      path.join(environment.PO_HOME, 'runtime', 'node_modules', '@agimon-ai', 'po-calendar', 'package.json'),
    ),
  ).toBe(true);
  expect(
    fs.existsSync(
      path.join(environment.PO_HOME, 'runtime', 'node_modules', '@agimon-ai', 'po-sibling', 'package.json'),
    ),
  ).toBe(true);
  expect(
    fetchSpy.mock.calls.some(
      ([url]) =>
        new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).hostname ===
        'registry.npmjs.org',
    ),
  ).toBe(false);
});

it('rejects tampered, mismatched, missing, escaping, symlinked, and oversized local catalog archives without npm fallback', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-local-reject-'));
  roots.push(root);
  const catalogDir = path.join(root, 'catalog');
  fs.mkdirSync(catalogDir, { recursive: true });
  const catalogPath = path.join(catalogDir, 'index.json');
  const validBytes = packTarGz({ 'package.json': JSON.stringify({ name, version }) });
  const validIntegrity = sha512Of(validBytes);
  fs.writeFileSync(path.join(catalogDir, 'good.tgz'), validBytes);
  fs.writeFileSync(path.join(catalogDir, 'tampered.tgz'), Buffer.concat([validBytes, Buffer.from('x')]));
  const wrongVersionBytes = packTarGz({ 'package.json': JSON.stringify({ name, version: '9.9.9' }) });
  fs.writeFileSync(path.join(catalogDir, 'wrong-version.tgz'), wrongVersionBytes);
  fs.writeFileSync(path.join(root, 'outside.tgz'), validBytes);
  fs.symlinkSync(path.join(root, 'outside.tgz'), path.join(catalogDir, 'escape-link.tgz'));
  const bigArchive = path.join(catalogDir, 'oversized.tgz');
  fs.writeFileSync(bigArchive, Buffer.alloc(0));
  fs.truncateSync(bigArchive, 32 * 1024 * 1024 + 1);

  const download = vi.fn(async () => {
    throw new Error('must not download from npm');
  });
  const attempt = (pin: Parameters<typeof installCuratedPackages>[0]['packages'][number]) =>
    installCuratedPackages({
      fs: createNodePlatform().env(root),
      repoRoot: root,
      homeDirectory: root,
      environment: { PO_HOME: path.join(root, '.po') },
      packages: [pin],
      signal: new AbortController().signal,
      fetch: download,
    });

  await expect(
    attempt({
      name,
      version,
      integrity: validIntegrity,
      localArchive: { catalogPath, snapshot: {}, archive: 'tampered.tgz', catalogVersion: version },
    }),
  ).rejects.toThrow('integrity');
  await expect(
    attempt({
      name,
      version,
      integrity: sha512Of(wrongVersionBytes),
      localArchive: { catalogPath, snapshot: {}, archive: 'wrong-version.tgz', catalogVersion: version },
    }),
  ).rejects.toThrow('Catalog target mismatch');
  await expect(
    attempt({
      name,
      version,
      integrity: validIntegrity,
      localArchive: { catalogPath, snapshot: {}, archive: 'good.tgz', catalogVersion: '9.9.9' },
    }),
  ).rejects.toThrow('Catalog target mismatch');
  await expect(
    attempt({
      name,
      version,
      integrity: validIntegrity,
      localArchive: { catalogPath, snapshot: {}, archive: 'missing.tgz', catalogVersion: version },
    }),
  ).rejects.toThrow('Local catalog archive is missing');
  for (const archive of ['../outside.tgz', 'nested/../good.tgz']) {
    await expect(
      attempt({
        name,
        version,
        integrity: validIntegrity,
        localArchive: { catalogPath, snapshot: {}, archive, catalogVersion: version },
      }),
    ).rejects.toThrow('Unsafe local catalog archive path');
  }
  await expect(
    attempt({
      name,
      version,
      integrity: validIntegrity,
      localArchive: { catalogPath, snapshot: {}, archive: 'escape-link.tgz', catalogVersion: version },
    }),
  ).rejects.toThrow('regular file');
  await expect(
    attempt({
      name,
      version,
      integrity: validIntegrity,
      localArchive: { catalogPath, snapshot: {}, archive: 'oversized.tgz', catalogVersion: version },
    }),
  ).rejects.toThrow('size limit');
  expect(download).not.toHaveBeenCalled();
});

it('downloads nothing for a package `po --environment <name>` already provides from the checkout', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-pinned-'));
  roots.push(root);
  const download = vi.fn(async () => {
    throw new Error('must not download');
  });
  await installCuratedPackages({
    fs: createNodePlatform().env(root),
    repoRoot: root,
    homeDirectory: root,
    environment: { PO_ENVIRONMENT: 'test', PO_CHECKOUT_PACKAGES: JSON.stringify({ [name]: root }) },
    packages: [{ name, version, integrity: 'sha512-unused' }],
    signal: new AbortController().signal,
    fetch: download,
  });
  expect(download).not.toHaveBeenCalled();
});

describe('org-library routes and catalog/operation edge cases', () => {
  const localHeaders = {
    'content-type': 'application/json',
    'x-po-api-caller-locality': 'local',
    'x-po-api-caller-step-up': 'not-required',
  };

  it('returns 503 when orgLibrary is not configured', async () => {
    const { request } = setup();
    const res = await request('GET', '/org-library', undefined, localHeaders);
    expect(res.status).toBe(503);
  });

  it('dispatches disable, rejects unsupported methods, and maps orgLibrary errors', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-marketplace-org-'));
    roots.push(root);
    const disable = vi.fn(async () => ({ pins: [] }));
    const sync = vi.fn<() => Promise<unknown>>();
    const handler = createPluginMarketplace(
      {
        fs: createNodePlatform().env(root),
        homeDirectory: root,
        environment: {},
        globalRoot: path.join(root, '.po'),
        workspaces: () => [],
        commit: async () => Response.json({ ok: true }),
        reconcile: async () => undefined,
        signal: new AbortController().signal,
        orgLibrary: {
          sync,
          enable: async () => ({ pins: [] }),
          disable,
        } as unknown as Parameters<typeof createPluginMarketplace>[0]['orgLibrary'],
      },
      { catalog: async () => catalog() },
    );
    const call = (method: string, route: string, body?: unknown) =>
      handler.fetch(
        new Request(`http://po.local${route}`, {
          method,
          headers: localHeaders,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );

    expect((await call('POST', '/org-library/disable', { name })).status).toBe(200);
    expect(disable).toHaveBeenCalledOnce();
    expect((await call('DELETE', '/org-library')).status).toBe(405);

    sync.mockRejectedValueOnce(Object.assign(new Error('broker lost'), { status: 409 }));
    expect((await call('GET', '/org-library')).status).toBe(409);

    sync.mockRejectedValueOnce(Object.assign(new Error('offline now'), { offline: true }));
    const offlineRes = await call('GET', '/org-library');
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toMatchObject({ error: 'offline now', offline: true });

    sync.mockRejectedValueOnce(Object.assign(new Error('unavailable now'), { unavailable: true }));
    const unavailRes = await call('GET', '/org-library');
    expect(unavailRes.status).toBe(503);
    expect(await unavailRes.json()).toMatchObject({ error: 'unavailable now', unavailable: true });

    sync.mockRejectedValueOnce(new Error('bad pin'));
    expect((await call('GET', '/org-library')).status).toBe(422);

    sync.mockRejectedValueOnce('raw failure string');
    const rawRes = await call('GET', '/org-library');
    expect(rawRes.status).toBe(422);
    expect(await rawRes.json()).toEqual({ error: 'raw failure string' });
  });

  it('handles invalid catalog, multi-version logo layers, unknown routes, and 100-operation cap', async () => {
    const invalid = setup({ catalog: async () => ({}) });
    expect((await invalid.request('GET', '/catalog')).status).toBe(422);
    expect((await invalid.request('GET', '/unknown-route')).status).toBe(404);

    const multi = setup({
      catalog: async () => ({
        pluginCatalog: {
          packageTiers: {},
          layers: [
            {
              id: 'multi',
              name: 'Multi',
              description: '',
              category: 'other',
              icon: 'box',
              logo: 'data:image/png;base64,AA==',
              developer: 'Example',
              tools: [],
              requirements: ['Sign in'],
              packages: [
                { name: '@agimon-ai/po-alpha', version: '1.0.0', integrity },
                { name: '@agimon-ai/po-beta', version: '2.0.0', integrity },
              ],
              publisher: 'Po',
              tier: 'plugin',
            },
          ],
        },
      }),
    });
    const catRes = await multi.request('GET', '/catalog');
    expect(catRes.status).toBe(200);
    const body = (await catRes.json()) as PluginMarketplaceCatalog;
    expect(body.layers[0]?.logo).toBe('data:image/png;base64,AA==');
    expect(body.layers[0]).toMatchObject({ developer: 'Example', tools: [], requirements: ['Sign in'] });
    expect(body.layers[0]?.skills).toBeUndefined();
    expect(body.layers[0]?.version).toBeUndefined();

    let releaseLock!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const capped = setup({
      lock: async (_signal, action) => {
        await gate;
        return action();
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const r = await capped.request('POST', '/installs', input);
      expect(r.status).toBe(202);
      ids.push(((await r.json()) as { id: string }).id);
    }
    expect((await capped.request('POST', '/installs', input)).status).toBe(429);

    await capped.request('DELETE', `/installs/${ids[0]!}`);
    releaseLock();
    await vi.waitFor(async () => {
      const status = (await (await capped.request('GET', `/installs/${ids[0]!}`)).json()) as { state: string };
      expect(['cancelled', 'succeeded', 'failed']).toContain(status.state);
    });
    expect((await capped.request('POST', '/installs', input)).status).toBe(202);
    capped.handler.close();
  });
});
