import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';

import { PoHeadlessHost, type PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import {
  createPoServerHost,
  loadServerPackages,
  PO_VAULT_KEY_FILES_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import { PO_DB_SCOPED_PROVIDER, PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { serverPlugin as poDbPlugin } from '@agimon-ai/po-db/extensions/server';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import contributions, { models } from '../../generated/migrations';
import { serverPlugin } from '../../generated/server';
import { PO_VAULT_SERVICE } from '../../src/constants/vault';
import {
  PO_PLUGIN_VAULT_CONTRACT,
  PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT,
  PO_VAULT_ENVIRONMENTS_CONTRACT,
  PO_VAULT_ACCOUNT_CONTRACT,
  PO_VAULT_BROKER_CONTRACT,
  PO_VAULT_CONTRACT,
} from '../../src/schemas/contracts';
import { createMemoryVault } from '../../src/services/memoryVault';
import type { Vault } from '../../src/services/vault/type';
import type {
  createPluginVaultProvider,
  createPluginEnvironmentVaultProvider,
} from '../../src/services/vaultBroker/pluginVault';
import { nodeProcess } from '../support/hostProcess';

const { path } = createNodePlatform();

// The root must never reach the developer's real OS keyring from a test.
vi.mock('../../src/services/vaultKeyring', () => ({ loadKeyring: async () => null }));

const dbMigrationSources = [{ ownerPackage: serverPlugin.name, required: true, contributions, models: models.sqlite }];
let home: string;
const cleanup: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-vault-root-'));
});

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  rmSync(home, { recursive: true, force: true });
});

async function served(
  level: PoApiScope,
  parent?: PoServerScope,
  options: { withHome?: boolean; withKeyFiles?: boolean; onNotice?: (message: string) => void } = {},
) {
  const host = createPoServerHost({
    scope: level,
    context: {
      scope: level,
      cwd: home,
      workspaceId: 'ws',
      sessionId: 'session-1',
      onNotice: options.onNotice ?? vi.fn(),
      environment: { PO_HOME: path.join(home, '.po') },
      ...(options.withHome === false ? {} : { homeDirectory: home }),
    },
  });
  const scope = await PoServerScope.open(level, parent);
  const { vaultKeyFiles, ...nodePlatform } = createNodePlatform({ homeDirectory: home });
  await scope.serve({
    host,
    platform: {
      ...nodePlatform,
      ...(options.withKeyFiles === false ? {} : { vaultKeyFiles }),
      hostProcess: nodeProcess(),
      dbMigrationSources,
    },
  });
  cleanup.push(() => host.dispose());
  if (parent === undefined) cleanup.push(() => scope.dispose());
  return scope;
}

/** po/vault binds once po/db has migrated the vault namespace, after install returns. */
async function vaultBound(scope: PoServerScope, previous?: unknown) {
  await vi.waitFor(() => {
    const bound = scope.resolve(PO_VAULT_CONTRACT);
    expect(bound).toBeDefined();
    expect(bound).not.toBe(previous);
    expect(scope.resolve(PO_VAULT_BROKER_CONTRACT)).toBeDefined();
  });
  return scope.resolve(PO_VAULT_CONTRACT)!;
}

describe('po-vault root', () => {
  it('discovers Vault guidance only while Help is open', async () => {
    const global = await served('host');
    await global.install([poDbPlugin, serverPlugin]);
    await vaultBound(global);
    const scope = await served('session', await served('workspace', global));
    const declaration = {
      packageName: serverPlugin.name,
      entry: './generated/server.ts',
      module: path.join(home, 'dist/extensions/server.mjs'),
      url: 'file:///fixture/dist/extensions/server.mjs',
      scopes: ['session'] as const,
      required: true,
      owners: [{ preset: 'default', layer: 'default' }],
    };
    const host = new HeadlessHost(scope, {
      candidates: [declaration],
      selection: { preset: 'default', activeLayers: [], domains: [], state: {} },
      context: (selection) => ({ cwd: home, environment: {}, selection }) as PoHeadlessExecutionContext,
      applyTools: () => {},
      applyResources: () => {},
    });
    await scope.bind(PoHeadlessHost, host);
    const loaded = await loadServerPackages('session', {
      entries: [declaration],
      preset: 'default',
      activeLayers: [],
      trustedStorageSources: new Map([[declaration.packageName, { module: declaration.module, url: declaration.url }]]),
      importer: async () => ({ default: serverPlugin }),
    });
    await scope.install(loaded.packages);
    host.setAvailableSources([declaration.packageName]);
    const name = 'help-how-to-vault';
    const names = () => host.listSkills().map((skill) => skill.name);
    await host.select({});
    expect(names()).not.toContain(name);
    expect(host.readSkill(name)).toBeUndefined();
    await host.select({ state: { mode: ['help'] } });
    expect(names()).toContain(name);
    expect(host.readSkill(name)).toContain('Never replay an uncertain redemption');
    await host.select({ state: { mode: [] } });
    expect(names()).not.toContain(name);
    expect(host.readSkill(name)).toBeUndefined();
  });

  it('binds po/vault on po/db for sessions and keeps key.bin under <po home>/vault', async () => {
    const global = await served('host');
    await global.install([poDbPlugin, serverPlugin]);
    await vaultBound(global);
    const session = await served('session', await served('workspace', global));

    const vault = session.resolve(PO_VAULT_CONTRACT) as Vault;
    expect(vault).toBeDefined();
    expect(session.lookup(PO_VAULT_SERVICE)).toBeUndefined();
    expect(global.resolve(PO_VAULT_CONTRACT)).toBe(vault);
    expect(global.resolve(PO_VAULT_BROKER_CONTRACT)).toBeDefined();
    await vault.put('agiflow', 'global', { apiKey: 'k' });
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: { apiKey: 'k' }, revision: 1 });
    expect(vault.status()).toEqual({ backend: 'file' });
    const directory = path.join(home, '.po', 'vault');
    expect(statSync(path.join(directory, 'key.bin')).isFile()).toBe(true);
    if (process.platform !== 'win32') expect(statSync(directory).mode & 0o777).toBe(0o700);

    await global.uninstall([serverPlugin.name]);
    expect(session.resolve(PO_VAULT_CONTRACT)).toBeUndefined();
    expect(global.resolve(PO_VAULT_BROKER_CONTRACT)).toBeUndefined();
  });

  it('retires a live lease when unmounted and allows a fresh generation to acquire it', async () => {
    const global = await served('host');
    await global.install([poDbPlugin, serverPlugin]);
    await vaultBound(global);
    const vault = global.resolve(PO_VAULT_CONTRACT)!;
    await vault.withLock('agiflow', 'global', async (signal) => {
      expect(signal.aborted).toBe(false);
      await global.uninstall([serverPlugin.name]);
      // The lease holder started the removal, so uninstall returns first and the lease ends at the drain limit.
      await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 8000 });
    });
    // Wait for the background retirement started by uninstall to finish before reinstalling.
    await vi.waitFor(() => expect(global.lifecycleCounts().unresolvedRetirements).toBe(0), { timeout: 8000 });
    await global.install([serverPlugin]);
    const next = await vaultBound(global, vault);
    expect(next).not.toBe(vault);
    await expect(next.withLock('agiflow', 'global', async (signal) => signal.aborted)).resolves.toBe(false);
  }, 20000);

  it('waits for po/db when the vault installs first', async () => {
    const global = await served('host');
    await global.install([serverPlugin]);
    expect(global.resolve(PO_VAULT_CONTRACT)).toBeUndefined();
    await global.install([poDbPlugin]);
    await vi.waitFor(() => expect(global.resolve(PO_VAULT_CONTRACT)).toBeDefined());
    const vault = global.resolve(PO_VAULT_CONTRACT) as Vault;
    await vault.put('unsendbox', 'session', 's');
    expect(await vault.get('unsendbox', 'session')).toMatchObject({ value: 's' });
  });

  it('reads through to the account vault only while one is bound', async () => {
    const global = await served('host');
    await global.install([poDbPlugin, serverPlugin]);
    await vaultBound(global);
    const vault = global.resolve(PO_VAULT_CONTRACT) as Vault;
    const account = createMemoryVault();
    await account.put('secrets', 'LOGIN', { value: 'shared' });
    expect(await vault.get('secrets', 'LOGIN')).toBeUndefined();
    const withdraw = await global.bind(PO_VAULT_ACCOUNT_CONTRACT, account);
    expect(await vault.get('secrets', 'LOGIN')).toMatchObject({ value: { value: 'shared' } });
    await withdraw();
    expect(await vault.get('secrets', 'LOGIN')).toBeUndefined();
  });
  it.each(['sqlite', 'postgres'])(
    'checks retirement inside the %s catalog transaction without loading key material or querying shared storage',
    async (dialect) => {
      const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : ':memory:');
      cleanup.push(() => db.close());
      const global = await served('host');
      const [migration] = contributions;
      const namespace = db.namespace(migration.prefix, { ownerPackage: migration.ownerPackage });
      await namespace.migrate(migration.migrations, models);
      const provider = async (owner: string) => {
        expect(owner).toBe(migration.ownerPackage);
        return scopedNamespace(namespace);
      };
      const catalog = scopedNamespace(
        db.namespace('agimon_ai_po_environ_a7fc5b51', { ownerPackage: '@agimon-ai/po-environment' }),
      );
      await global.install([serverPlugin]);
      const withdrawDb = await global.bind(PO_DB_SCOPED_PROVIDER, provider);
      const vault = await vaultBound(global);
      let broker = global.resolve(PO_VAULT_BROKER_CONTRACT)!;
      const unused = (id: string) => catalog.transaction((tx) => broker.verifyUnused(tx, id));
      expect(await unused('default')).toBe(false);
      expect(await unused('work')).toBe(true);
      const expired = await catalog.transaction(async (tx) => {
        expect(await broker.verifyUnused({ ...tx }, 'work')).toBe(false);
        return tx;
      });
      expect(await broker.verifyUnused(expired, 'work')).toBe(false);
      expect(await scopedNamespace(namespace).transaction((tx) => broker.verifyUnused(tx, 'work'))).toBe(false);
      expect(existsSync(path.join(home, '.po', 'vault', 'key.bin'))).toBe(false);
      const agnostic = global.resolve(PO_PLUGIN_VAULT_CONTRACT);
      expect(agnostic).toBeDefined();
      const scoped = () => global.resolve(PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT);
      expect(scoped()).toBeUndefined();
      // The host sees factories. Only verified package scopes normally perform this projection.
      const agnosticStorage = (agnostic as unknown as ReturnType<typeof createPluginVaultProvider>).forCaller(
        '@test/plugin',
        () => true,
        vi.fn(),
      );
      await agnosticStorage.put('login', 'agnosticStorage');
      expect((await agnosticStorage.get('login'))?.value).toBe('agnosticStorage');
      expect(await unused('work')).toBe(true);
      const environments = {
        validate: async () => {},
        listEnvironments: async () => [],
        current: async () => ({ profile: { id: 'work', key: 'work', label: 'Work' }, generation: 1 }),
        subscribe: () => () => {},
      };
      const bindCatalog = () =>
        global.bind(PO_VAULT_ENVIRONMENTS_CONTRACT, environments, {
          owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
          contracts: [PO_VAULT_ENVIRONMENTS_CONTRACT],
        });
      const unbind = await bindCatalog();
      await vi.waitFor(() => expect(scoped()).toBeDefined());
      const local = (scoped() as unknown as ReturnType<typeof createPluginEnvironmentVaultProvider>).forCaller(
        '@test/plugin',
        () => true,
        vi.fn(),
        { level: 'host' },
      )!;
      await local.put('login', 'work');
      expect(await unused('work')).toBe(false);
      await local.delete('login');
      expect(await unused('work')).toBe(true);
      await unbind();
      await expect(local.current()).rejects.toMatchObject({ code: 'revoked' });
      await vi.waitFor(() => expect(scoped()).toBeUndefined());
      expect(global.resolve(PO_PLUGIN_VAULT_CONTRACT)).toBe(agnostic);
      await bindCatalog();
      await vi.waitFor(() => expect(scoped()).toBeDefined());
      const session = broker.session(
        async () => ({ profile: { id: 'work' }, generation: 1 }),
        () => undefined,
      );
      const login = await session.mcp.stageLogin('example');
      expect(await unused('work')).toBe(false);
      login.cancel();
      expect(await unused('work')).toBe(true);
      const published = await (await session.mcp.stageLogin('example')).publish('sample');
      expect(await unused('work')).toBe(false);
      const holder = (await session.mcp.resolve('example'))!;
      const refreshed = await holder.withLease((lease) => lease.commit('replacement', published.revision));
      await (await session.mcp.resolve('example'))!.remove(refreshed.revision);
      expect(await unused('work')).toBe(true);
      await session.mcp.secrets.put('example', 'sample');
      expect(await unused('work')).toBe(false);
      expect(await unused('Work')).toBe(true);
      await vault.put('agiflow', 'global', 'secret');
      await db.notifySessionRemoved('session-1');
      expect(await unused('work')).toBe(false);
      await withdrawDb();
      await vi.waitFor(() => expect(global.resolve(PO_VAULT_CONTRACT)).toBeUndefined());
      expect(scoped()).toBeUndefined();
      expect(global.resolve(PO_PLUGIN_VAULT_CONTRACT)).toBeUndefined();
      await global.bind(PO_DB_SCOPED_PROVIDER, provider);
      const rebound = await vaultBound(global, vault);
      broker = global.resolve(PO_VAULT_BROKER_CONTRACT)!;
      await expect(rebound.put('agiflow', 'global', 'stale', { expectRevision: 2 })).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(await rebound.get('agiflow', 'global')).toMatchObject({ value: 'secret', revision: 1 });
      const shared = createMemoryVault();
      const list = vi.spyOn(shared, 'list');
      const withdraw = await global.bind(PO_VAULT_ACCOUNT_CONTRACT, shared);
      expect(await unused('other')).toBe(false);
      await withdraw();
      expect(await unused('other')).toBe(false);
      expect(list).not.toHaveBeenCalled();
      await global.uninstall([serverPlugin.name]);
      await global.install([serverPlugin]);
      await vaultBound(global);
      const reopened = global.resolve(PO_VAULT_BROKER_CONTRACT)!;
      expect(await catalog.transaction((tx) => reopened.verifyUnused(tx, 'other'))).toBe(false);
    },
    30000,
  );

  it('prefixes its notices with "Vault:"', async () => {
    const notices: string[] = [];
    const global = await served('host', undefined, { onNotice: (message) => notices.push(message) });
    await global.install([poDbPlugin, serverPlugin]);
    await vaultBound(global);
    const vault = global.resolve(PO_VAULT_CONTRACT) as Vault;
    await vault.put('agiflow', 'global', 'v');
    rmSync(path.join(home, '.po', 'vault', 'key.bin'));
    await global.uninstall([serverPlugin.name]);
    await global.install([serverPlugin]);
    const reopened = (await vaultBound(global, vault)) as Vault;
    const account = createMemoryVault();
    await account.put('agiflow', 'global', 'other');
    const withdraw = await global.bind(PO_VAULT_ACCOUNT_CONTRACT, account);
    await expect(reopened.get('agiflow', 'global')).rejects.toMatchObject({ code: 'locked' });
    expect(notices).toContain(
      'Vault: The vault key is unavailable. Saved sign-ins were preserved. Restore the original key to unlock them.',
    );
    await withdraw();
  });

  it('reports an unavailable po/db instead of waiting for it', async () => {
    const notices: string[] = [];
    const global = await served('host', undefined, { onNotice: (message) => notices.push(message) });
    await global.bind(PO_DB_STATUS_CONTRACT, { status: 'unavailable', reason: 'no_home' });
    await global.install([serverPlugin]);
    await vi.waitFor(() => expect(notices).toContain('Vault: po/db unavailable (no_home)'));
    expect(global.resolve(PO_VAULT_CONTRACT)).toBeUndefined();
  });

  it('provides nothing on a host without a home directory', async () => {
    const global = await served('host', undefined, { withHome: false });
    await global.install([serverPlugin]);
    expect(global.resolve(PO_VAULT_CONTRACT)).toBeUndefined();
    expect(existsSync(path.join(home, '.po'))).toBe(false);
  });

  it('provides nothing when only a session runs it', async () => {
    const global = await served('host');
    await global.install([poDbPlugin]);
    const session = await served('session', global);
    await session.install([serverPlugin]);
    expect(session.lookup(PO_VAULT_SERVICE)).toBeUndefined();
  });

  it('declares PO_VAULT_KEY_FILES_CONTRACT as an optional host capability rather than a required injection', () => {
    expect(serverPlugin.injects.host).not.toContain(PO_VAULT_KEY_FILES_CONTRACT);
    expect(serverPlugin.optionalHostCapabilities?.host).toEqual([PO_VAULT_KEY_FILES_CONTRACT]);
  });

  it('mounts cleanly without waiting when PO_VAULT_KEY_FILES_CONTRACT and homeDirectory are absent', async () => {
    const global = await served('host', undefined, { withHome: false, withKeyFiles: false });
    await global.install([serverPlugin]);
    expect(global.resolve(PO_VAULT_CONTRACT)).toBeUndefined();
    expect(existsSync(path.join(home, '.po'))).toBe(false);
  });

  it('strictly fails file-backed vault operations when PO_VAULT_KEY_FILES_CONTRACT is absent', async () => {
    const global = await served('host', undefined, { withKeyFiles: false });
    await global.install([poDbPlugin, serverPlugin]);
    const vault = (await vaultBound(global)) as Vault;
    await expect(vault.put('agiflow', 'global', { apiKey: 'k' })).rejects.toMatchObject({ code: 'unavailable' });
    expect(existsSync(path.join(home, '.po', 'vault', 'key.bin'))).toBe(false);
    await global.uninstall([serverPlugin.name, poDbPlugin.name]);

    const seeded = await served('host');
    await seeded.install([poDbPlugin, serverPlugin]);
    const seededVault = (await vaultBound(seeded)) as Vault;
    await seededVault.put('agiflow', 'global', { apiKey: 'k' });
    await seeded.uninstall([serverPlugin.name, poDbPlugin.name]);

    const reopened = await served('host', undefined, { withKeyFiles: false });
    await reopened.install([poDbPlugin, serverPlugin]);
    const lockedVault = (await vaultBound(reopened)) as Vault;
    await expect(lockedVault.get('agiflow', 'global')).rejects.toMatchObject({ code: 'locked' });
    await expect(lockedVault.put('agiflow', 'global', { apiKey: 'v2' })).rejects.toMatchObject({ code: 'locked' });
  });
});
