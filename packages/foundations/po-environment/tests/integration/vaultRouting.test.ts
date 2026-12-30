import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  loadServerPackages,
  PO_SERVER_SCOPE_CONTRACT,
  createHostServicesRegistry,
  createPoServerHost,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import {
  type DialectModels,
  type MigrationSource,
  PO_DB_READINESS_CONTRACT,
  PO_DB_SCOPED_PROVIDER,
} from '@agimon-ai/po-db';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  type PluginEnvironmentVault,
  PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT,
  PO_VAULT_BROKER_CONTRACT,
  PO_VAULT_CONTRACT,
  PO_VAULT_MEMBER_CONTRACT,
  vaultAddress,
  vaultChain,
} from '@agimon-ai/po-vault';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { PO_ENVIRONMENT_CATALOG_CONTRACT } from '../../src/exports/contract';
import { createEnvironmentStore } from '../../src/services/environmentStore';
import { sessionVaultIdentity } from '../../src/services/sessionVaultIdentity';
import type { EnvironmentSettings } from '../../src/types/environmentSettings';
import { environmentNamespace, migrateEnvironment } from '../support/database';

// Use the real key file in the temporary home, never the developer's keychain.
vi.mock('../../../po-vault/src/services/vaultKeyring', () => ({ loadKeyring: async () => null }));
vi.mock('@napi-rs/keyring', () => ({}));

function createConsumer() {
  let publish!: (value: object) => Promise<unknown>;
  let resolve!: () => PluginEnvironmentVault | undefined;
  const root = defineRoot(
    Effect.gen(function* () {
      const view = yield* PO_SERVER_SCOPE_CONTRACT;
      publish = (value) => view.provide({ name: 'test/leak', scope: 'host' }, value);
      resolve = () => view.resolve(PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT);
    }),
  );
  const name = '@fixture/po-routing';
  const consumer = defineEffectServerPlugin({
    name,
    host: { roots: [root], contributions: {} },
    session: { roots: [root], contributions: {} },
  });
  const pin = { module: '/fixture/routing.mjs', url: 'file:///fixture/routing.mjs' };
  return async (scope: PoServerScope) => {
    const loaded = await loadServerPackages(scope.level, {
      preset: 'test',
      activeLayers: [],
      entries: [
        {
          packageName: name,
          ...pin,
          entry: './server',
          owners: [{ preset: 'test', layer: 'default' }],
          required: true,
          scopes: ['host', 'session'],
        },
      ],
      trustedStorageSources: new Map([[name, pin]]),
      importer: async () => ({ default: consumer }),
    });
    expect(await scope.install(loaded.packages)).toContain(name);
    const result = await vi.waitFor(() => {
      const storage = resolve();
      expect(storage).toBeDefined();
      return storage!;
    });
    if (scope.level === 'host') {
      const storage = await result.pluginStorage('default');
      for (const value of [storage, storage.get]) await expect(publish(value)).rejects.toThrow('alias');
    }
    return result;
  };
}
async function mounted(
  homeDirectory: string,
  run: (api: ReturnType<typeof routes> & { session: PoServerScope; hostScope: PoServerScope }) => Promise<void>,
  sessionContext: Record<string, unknown> = {},
) {
  const vault = await vi.importActual<typeof import('@agimon-ai/po-vault/extensions/server')>(
    '../../../po-vault/generated/server',
  );
  const db = await createTestPoDb(join(homeDirectory, 'host.sqlite'));
  const scope = await PoServerScope.open('host');
  const notices: string[] = [];
  const onNotice = (message: string) => notices.push(message);
  const host = createPoServerHost({
    scope: 'host',
    mountChannel: () => ({ mounted: true, dispose() {} }),
    context: { scope: 'host', homeDirectory, workspaceRoot: homeDirectory, environment: {}, onNotice },
  });
  const registry = createHostServicesRegistry({
    identify: (owner) => owner.scope,
    rank: () => 0,
    open: async (_name, metadata) => ({
      scope: scope.openActivationSite(metadata).scope,
      host,
      provide: (contract, value) => scope.bind(contract, value, metadata),
      async dispose() {},
    }),
    onNotice,
  });
  try {
    await scope.serve({ host, platform: createNodePlatform({ homeDirectory }) });
    await scope.bind(PO_HOST_SERVICES_CONTRACT, registry);
    const { default: contributions, models } = await vi.importActual<{
      default: MigrationSource['contributions'];
      models: DialectModels;
    }>('../../../po-vault/generated/migrations');
    await scope.bind(
      PO_DB_READINESS_CONTRACT,
      await migrateEnvironment(db, [
        { ownerPackage: '@agimon-ai/po-vault', required: true, contributions, models: models[db.dialect as 'sqlite'] },
      ]),
    );
    await scope.bind(PO_DB_SCOPED_PROVIDER, async (ownerPackage) =>
      ownerPackage === '@agimon-ai/po-vault'
        ? scopedNamespace(db.namespace(contributions[0]!.prefix, { ownerPackage }))
        : environmentNamespace(db),
    );
    const installed = await scope.install([vault.serverPlugin, serverPlugin]);
    expect(installed, notices.join(', ')).toEqual(expect.arrayContaining([vault.serverPlugin.name, serverPlugin.name]));
    await registry.reconcile();
    // The catalog and the vault bind once po/db has migrated their namespaces.
    await vi.waitFor(() => {
      expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeDefined();
      expect(scope.resolve(PO_VAULT_BROKER_CONTRACT)).toBeDefined();
    });
    const workspace = await PoServerScope.open('workspace', scope);
    const session = await PoServerScope.open('session', workspace);
    const sessionHost = createPoServerHost({
      scope: 'session',
      mountChannel: () => ({ mounted: true, dispose() {} }),
      context: {
        scope: 'session',
        sessionId: 'pinned',
        workspaceId: 'test',
        homeDirectory,
        workspaceRoot: homeDirectory,
        environment: {},
        onNotice,
        ...sessionContext,
      },
    });
    try {
      await session.serve({ host: sessionHost, platform: createNodePlatform({ homeDirectory }) });
      const installConsumer = createConsumer();
      const settings = await installConsumer(scope);
      const pinned = await installConsumer(session);
      await run({
        ...routes(host, scope, createEnvironmentStore({ db: () => environmentNamespace(db) }), settings, pinned),
        session,
        hostScope: scope,
      });
    } finally {
      await session.dispose();
      sessionHost.dispose();
      await workspace.dispose();
    }
  } finally {
    await registry.close();
    await scope.dispose();
    host.dispose();
    await db.close();
  }
}

function routes(
  host: ReturnType<typeof createPoServerHost>,
  scope: PoServerScope,
  store: ReturnType<typeof createEnvironmentStore>,
  settings: PluginEnvironmentVault,
  pinned: PluginEnvironmentVault,
) {
  // Mounted handlers are downstream of host owner authentication.
  const request = (name: string, path: string, method = 'GET', body?: unknown) =>
    host
      .handlerFor(name)!
      .fetch(
        new Request('http://host' + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      );
  const address = { namespace: 'fixture', key: 'sample' };
  const catalog = scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)!;
  const broker = scope.resolve(PO_VAULT_BROKER_CONTRACT)!;
  return {
    store,
    settings,
    pinned,
    async environment(path = '/', method = 'GET', body?: unknown) {
      const response = await request('environment', path, method, body);
      expect(response.status).toBe(200);
      return (await response.json()) as EnvironmentSettings;
    },
    put: (environmentId: string, text: string) =>
      request('vault', '/entries', 'PUT', {
        ...address,
        environmentId,
        text,
        shared: false,
        expectRevision: null,
      }),
    async check(targetId: string, sourceId: string, expected: string, sessionId = 'follower') {
      const current = await catalog.resolve(sessionId);
      expect(current.profile.id).toBe(targetId);
      const credential = await broker.credential({ ...address, targetId: current.profile.id });
      const authorize = vi.fn(async () => {
        expect(credential).toMatchObject({ holder: 'device', sourceId });
        expect(await catalog.resolve(sessionId)).toEqual(current);
      });
      expect(await credential?.use(authorize, (value) => value)).toBe(expected);
      expect(authorize).toHaveBeenCalledOnce();
      const response = await request('vault', '/entries?environmentId=' + targetId);
      expect(response.status).toBe(200);
      const snapshot = await response.json();
      expect(snapshot).toMatchObject({
        protection: 'file',
        environmentId: targetId,
        entries: expect.arrayContaining([
          expect.objectContaining({ ...address, sourceId }),
          expect.objectContaining({ key: 'account', sourceId }),
        ]),
      });
      expect(JSON.stringify(snapshot)).not.toContain(expected);
    },
  };
}

it('routes a follower through Default fallback, an isolated override, restart and switch-back', async () => {
  const home = await mkdtemp(join(tmpdir(), 'po-vault-routing-'));
  try {
    let qa = '';
    const ids = { sessionId: 'pinned', requestId: 'pin-qa' };
    let generation = -1;
    await mounted(home, async ({ environment, put, check, store, settings, pinned }) => {
      await settings.put('account', 'base');
      expect((await pinned.get('account'))?.value).toBe('base');
      const initial = await environment();
      const added = await environment('/profiles', 'POST', {
        key: 'qa',
        label: 'QA',
        expectedRevision: initial.revision,
      });
      qa = added.profiles.find((profile) => profile.key === 'qa')!.id;
      const before = await pinned.current();
      expect(await settings.listEnvironments()).toEqual(added.profiles);
      await expect(pinned.pluginStorage('qa')).rejects.toThrow();
      const explicit = await pinned.pluginStorage(qa);
      await explicit.put('probe', 'qa-only');
      expect(await settings.get('probe')).toBeUndefined();
      expect(await pinned.current()).toEqual(before);
      expect((await settings.current()).profile.id).toBe('default');
      expect((await put('unknown', 'invalid-fixture')).status).toBe(403);
      expect((await put('default', 'base-fixture')).ok).toBe(true);
      await check('default', 'default', 'base-fixture');
      await environment('/default', 'PUT', { profileId: qa, expectedRevision: added.revision });
      await check(qa, 'default', 'base-fixture');
      expect((await settings.current()).profile.id).toBe(qa);
      expect((await settings.get('probe'))?.value).toBe('qa-only');
      expect((await pinned.get('account'))?.value).toBe('base');
      const { generation: expectedGeneration } = await store.resolve(ids.sessionId);
      // Drop the response, then reconcile from a new connection after both host roots close.
      await store.switchSession({ ...ids, expectedGeneration, profileId: qa });
      generation = (await store.resolve(ids.sessionId)).generation;
      expect(generation).toBeGreaterThan(expectedGeneration);
      await pinned.put('account', 'override');
      expect((await explicit.get('account'))?.value).toBe('override');
      expect((await settings.get('account'))?.value).toBe('override');
      expect((await put(qa, 'qa-fixture')).ok).toBe(true);
      await check(qa, qa, 'qa-fixture');
    });
    await mounted(home, async ({ environment, check, store, settings: hostVault, pinned }) => {
      expect(await store.readSwitch(ids)).toEqual({ ...ids, ok: true, profileId: qa, generation });
      await check(qa, qa, 'qa-fixture');
      expect((await hostVault.get('account'))?.value).toBe('override');
      const changed = vi.fn();
      const stop = hostVault.subscribe(changed);
      const explicit = await hostVault.pluginStorage(qa);
      const settings = await environment();
      await environment('/default', 'PUT', { profileId: 'default', expectedRevision: settings.revision });
      await check('default', 'default', 'base-fixture');
      await check(qa, qa, 'qa-fixture', ids.sessionId);
      expect(changed).toHaveBeenCalled();
      stop();
      expect((await explicit.get('account'))?.value).toBe('override');
      expect((await hostVault.get('account'))?.value).toBe('base');
      expect((await pinned.get('account'))?.value).toBe('override');
      expect(await pinned.current()).toMatchObject({ profile: { id: qa }, generation });
      expect(await store.resolve(ids.sessionId)).toMatchObject({ source: 'session', generation });
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it('reads session secrets through profile, workspace and host layers and fails closed on profile changes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'po-vault-chain-'));
  try {
    const starter = { issuer: 'https://id.example', subject: 'alice' };
    await mounted(
      home,
      async ({ hostScope, environment }) => {
        const vault = hostScope.resolve(PO_VAULT_CONTRACT)!;
        let applied: { key: string; verified: boolean } | undefined = { key: 'owner:reviewer', verified: true };
        const catalog = hostScope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)!;
        const broker = hostScope.resolve(PO_VAULT_BROKER_CONTRACT)!;
        const profile = { current: () => applied, subscribe: () => () => {} };
        const identity = sessionVaultIdentity({
          current: (signal) => catalog.resolve('chain', signal),
          agentProfile: () => profile,
          context: { workspaceId: 'test', startedBy: starter },
        });
        const reader = broker.session(
          () => identity(new AbortController().signal),
          () => undefined,
        ).profile;
        const settings = await environment();
        const layers = await vaultChain({
          environment: { id: 'default', key: settings.profiles.find((p) => p.id === 'default')?.key ?? 'default' },
          profile: 'owner:reviewer',
          workspace: 'test',
        });
        const at = (owner: string) => layers.find((layer) => layer.owner === owner)!;
        const write = (owner: string, value: string) =>
          vault.put(vaultAddress(at(owner).segment, 'secrets', 'TOKEN').namespace, 'TOKEN', { value, purposes: [] });
        await write('host', 'host');
        expect((await reader.get('secrets', 'TOKEN'))?.value).toMatchObject({ value: 'host' });
        await write('workspace', 'workspace');
        expect((await reader.get('secrets', 'TOKEN'))?.value).toMatchObject({ value: 'workspace' });
        // The person who started the session: their cloud partition sits between profile and workspace.
        const partition = new Map<string, { value: unknown; revision: number; updatedAt: number }>();
        await hostScope.bind(PO_VAULT_MEMBER_CONTRACT, {
          self: () => starter,
          connected: () => true,
          grantFor: () => undefined,
          call: async (operation, input) => {
            const id = input.namespace + '\0' + input.key;
            if (operation === 'vault.member.get') {
              const record = partition.get(id);
              return { ok: true, version: 2, ...(record ? { record } : { missing: true }) };
            }
            return { ok: false, code: 'unsupported' };
          },
        });
        partition.set('@default:secrets\0TOKEN', {
          value: { value: 'user-env', purposes: [] },
          revision: 1,
          updatedAt: 1,
        });
        partition.set('secrets\0TOKEN', { value: { value: 'user-default', purposes: [] }, revision: 1, updatedAt: 1 });
        // Default is selected, so the user Default layer answers.
        expect((await reader.get('secrets', 'TOKEN'))?.value).toMatchObject({ value: 'user-default' });
        await write('profile', 'profile');
        expect((await reader.get('secrets', 'TOKEN'))?.value).toMatchObject({ value: 'profile' });
        // A profile still being applied fails closed instead of falling through to workspace or host.
        applied = { key: 'owner:reviewer', verified: false };
        await expect(reader.get('secrets', 'TOKEN')).rejects.toMatchObject({ code: 'unavailable' });
        // A switch during a read is a conflict: the profile changes after the read starts.
        let reads = 0;
        applied = undefined;
        const switching = {
          get key() {
            return ++reads > 2 ? 'owner:other' : 'owner:reviewer';
          },
          verified: true,
        };
        profile.current = () => switching as { key: string; verified: boolean };
        await expect(reader.get('secrets', 'TOKEN')).rejects.toMatchObject({ code: 'conflict' });
        profile.current = () => applied;
        // No profile applied: the profile layers drop out and the person's own value shows over the workspace.
        applied = undefined;
        expect((await reader.get('secrets', 'TOKEN'))?.value).toMatchObject({ value: 'user-default' });
      },
      { startedBy: starter },
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
