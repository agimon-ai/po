import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { IPoConfigService } from '@agimon-ai/po-config';
import type { PoHeadlessExecutionContext, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import {
  PO_FS_CONTRACT,
  PO_SQLITE_CONTRACT,
  PO_CONFIG_SERVICE,
  PO_HUMAN_IDENTITY_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_STATUS_CONTRACT, PO_DB_SCOPED_CONTRACT } from '@agimon-ai/po-db';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import contributions, { models } from '../../../generated/migrations';
const [profile] = contributions;
import agentSettled from '../../../src/extensions/workspaces/sessions/(backend)/hook/agentSettled.server';
import { PROFILE_CONFIG_CONTRACT } from '../../../src/services/externalContracts';
import { PERSON_PROFILE_CONTRACT } from '../../../src/services/personProfile';
import * as profileMemoryExtraction from '../../../src/services/profileMemoryExtraction';
import {
  PROFILE_MEMORY_POLICY_CONTRACT,
  PROFILE_MEMORY_STORE_CONTRACT,
} from '../../../src/services/profileMemoryStore';
import { PROFILE_SECRETS_CONTRACT } from '../../../src/services/profileSecrets';
import { PROFILE_SOURCES_CONTRACT } from '../../../src/services/profileSources';
import {
  buildSessionContribution,
  mountHostRoot,
  scopeService,
  sessionRootValue,
  testHost,
  TestScope,
} from '../../support/routeHarness';
import { fixture } from '../services/profileMemoryTestSupport';

const homes: string[] = [];
const scopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) await scope.dispose();
  for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Builds the host root over a real host scope with the real SQLite fixture. */
async function mount(homeDirectory: string | undefined, memoryEnabled = true) {
  const db = await createTestPoDb();
  const files = createNodePlatform().env(homeDirectory ?? os.tmpdir());
  const scope = await PoServerScope.open('host');
  scopes.push(scope);
  scope.own(() => db.close());
  await scope.bind(PO_FS_CONTRACT, files);
  await scope.bind(PO_SQLITE_CONTRACT, { abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) });
  const namespace = db.namespace(profile.prefix, { ownerPackage: profile.ownerPackage });
  await namespace.migrate(profile.migrations, models);
  await scope.bind(PO_DB_STATUS_CONTRACT, { status: 'ready' });
  const withdraw = await scope.bind(PO_DB_SCOPED_CONTRACT, Promise.resolve(scopedNamespace(namespace)));
  if (!memoryEnabled) await scope.bind(PROFILE_MEMORY_POLICY_CONTRACT, { enabled: false });
  let mounted: Awaited<ReturnType<typeof mountHostRoot>> | undefined;
  const notice = vi.fn<(message: string) => void>();
  return {
    db,
    withdraw,
    namespace,
    notice,
    scope,
    files,
    start: async () => {
      mounted = await mountHostRoot({
        scope,
        fs: files,
        host: testHost('host', { environment: {}, onNotice: notice, ...(homeDirectory ? { homeDirectory } : {}) }),
      });
      return mounted.value;
    },
    dispose: () => mounted!.dispose(),
    store: () => scope.resolve(PROFILE_MEMORY_STORE_CONTRACT),
  };
}

/** The agent_settled hook built over a session root reading `scope`. */
async function settledHook(scope: TestScope | ReturnType<typeof scopeService>) {
  return (await buildSessionContribution(
    agentSettled,
    sessionRootValue({ agent: {}, fs: {} as never, scope, runtime: {} }),
  )) as PoHeadlessHook<'agent_settled'>;
}

describe('profile memory root', () => {
  it('denies a hosted flag without authority', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-root-'));
    homes.push(home);
    const t = await mount(home);
    await t.scope.bind(PROFILE_MEMORY_POLICY_CONTRACT, { enabled: true });
    await t.start();
    expect(t.store()).toBeUndefined();
    expect(t.scope.resolve(PERSON_PROFILE_CONTRACT)).toBeDefined();
    await t.dispose();
  });

  it('fences an existing hosted store when the authority withdraws', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-root-'));
    homes.push(home);
    const t = await mount(home);
    const controller = new AbortController();
    const release = await t.scope.bind(PROFILE_MEMORY_POLICY_CONTRACT, {
      enabled: true,
      authority: {
        orgId: 'org',
        personKey: 'person',
        incarnation: 1,
        owner: () => true,
        grant: () => controller.signal,
        async revoke() {
          controller.abort();
        },
      },
    });
    await t.start();
    const store = t.store()!;
    await store.write('Work', { title: 'Note', body: 'private' });
    await release();
    await expect(store.list('Work')).rejects.toThrow('unavailable');
    await expect(store.hosted!.exportPage('Work')).rejects.toThrow('unavailable');
    await t.dispose();
  });

  it.each(['workspace', 'session'] as const)('borrows host services when a %s rebuilds the root', async (level) => {
    const t = await mount(undefined);

    const host = await t.start();
    const scope = await PoServerScope.open(level, t.scope);
    scopes.push(scope);
    const open = vi.spyOn(t.db, 'namespace');
    const child = await mountHostRoot({
      scope,
      fs: t.files,
      host: testHost(level, { homeDirectory: os.tmpdir() }),
    });
    expect(child.value.secrets).toBe(host.secrets);
    expect(child.value.sources).toBe(host.sources);
    expect(child.value.activity).toBe(host.activity);
    expect(open).not.toHaveBeenCalled();
    await child.dispose();
    expect(child.value.signal.aborted).toBe(true);
    expect(host.signal.aborted).toBe(false);
    expect(t.scope.resolve(PROFILE_SECRETS_CONTRACT)).toBe(host.secrets);
    await t.dispose();
  });

  it('keeps human identities without memory or extraction', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-person-'));
    homes.push(home);
    const directory = path.join(home, '.po', 'profile-memory');
    await fs.mkdir(directory, { recursive: true });
    const legacy = new DatabaseSync(path.join(directory, 'memory.sqlite'));
    legacy.exec(`CREATE TABLE person_profiles (bucket TEXT PRIMARY KEY,id TEXT UNIQUE,name TEXT,avatar TEXT,role TEXT,objective TEXT,about_me TEXT,revision INTEGER);
      INSERT INTO person_profiles VALUES ('owner','u-original','Ada',NULL,'','','',4);`);
    legacy.close();
    const t = await mount(home, false);
    await t.start();
    expect(t.store()).toBeUndefined();
    expect(await t.scope.resolve(PERSON_PROFILE_CONTRACT)!.read()).toMatchObject({ id: 'u-4c1029697ee3', revision: 1 });
    const identity = t.scope.resolve(PO_HUMAN_IDENTITY_CONTRACT)!;
    const ada = { kind: 'member' as const, issuer: 'https://po.test', subject: 'ada' };
    const bob = { ...ada, subject: 'bob' };
    const first = await identity.resolve(ada);
    expect((await identity.resolve(bob)).profileId).not.toBe(first.profileId);
    expect(await identity.resolve(ada)).toEqual(first);
    // With memory disabled the hook never builds an extraction.
    const create = vi.spyOn(profileMemoryExtraction, 'createProfileMemoryExtraction');
    const session = await PoServerScope.open('session', t.scope);
    scopes.push(session);
    const hook = await settledHook(scopeService(session));
    hook.handle({}, {} as PoHeadlessExecutionContext);
    expect(create).not.toHaveBeenCalled();
  });

  it('binds no stores without an explicit home directory, but keeps secrets and sources', async () => {
    const t = await mount(undefined);

    await t.start();
    expect(t.store()).toBeUndefined();
    expect(t.scope.resolve(PROFILE_SECRETS_CONTRACT)).toBeDefined();
    expect(t.notice).toHaveBeenCalledWith(expect.stringContaining('No host home directory'));
  });

  it('publishes local services without touching a corrupt retired database', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-invalid-'));
    homes.push(home);
    const directory = path.join(home, '.po', 'profile-memory');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'memory.sqlite'), 'invalid');
    const t = await mount(home);
    await t.start();
    expect(t.notice).not.toHaveBeenCalled();
    expect(t.store()).toBeDefined();
    expect(await t.scope.resolve(PERSON_PROFILE_CONTRACT)!.read()).toMatchObject({ revision: 1 });
    expect(await fs.readFile(path.join(directory, 'memory.sqlite'), 'utf8')).toBe('invalid');
    await t.dispose();
  });

  it('does not create the retired memory directory and binds the store', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-root-'));
    homes.push(home);
    const t = await mount(home);

    await t.start();

    const directory = path.join(home, '.po', 'profile-memory');
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(t.store()).toBeDefined();
  });

  it('makes the initialized store visible below the host scope, including agent_settled', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-root-'));
    homes.push(home);
    const t = await mount(home);
    // An existing descendant must receive the binding too, not only scopes opened later.
    const workspace = await PoServerScope.open('workspace', t.scope);
    scopes.push(workspace);
    const session = await PoServerScope.open('session', workspace);
    scopes.push(session);

    await t.start();
    expect(t.store()).toBeDefined();
    expect(session.resolve(PROFILE_MEMORY_STORE_CONTRACT)).toBe(t.store());
    const hook = await settledHook(scopeService(session));
    expect(() => hook.handle({}, {} as PoHeadlessExecutionContext)).not.toThrow();
    const later = await PoServerScope.open('session', workspace);
    scopes.push(later);
    expect(later.resolve(PROFILE_MEMORY_STORE_CONTRACT)).toBe(t.store());

    await t.dispose();
    expect(session.resolve(PROFILE_MEMORY_STORE_CONTRACT)).toBeUndefined();
    expect(await t.db.connection.get('SELECT 1 AS n')).toEqual({ n: 1 });
  });

  it('makes profile secrets and sources visible in existing and later sessions', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-root-'));
    homes.push(home);
    const t = await mount(home);
    const workspace = await PoServerScope.open('workspace', t.scope);
    scopes.push(workspace);
    const session = await PoServerScope.open('session', workspace);
    scopes.push(session);

    await t.start();
    const later = await PoServerScope.open('session', workspace);
    scopes.push(later);

    const visible = (scope: PoServerScope) => [
      { name: 'secrets', visible: scope.resolve(PROFILE_SECRETS_CONTRACT) !== undefined },
      { name: 'sources', visible: scope.resolve(PROFILE_SOURCES_CONTRACT) !== undefined },
    ];
    const all = (value: boolean) => [
      { name: 'secrets', visible: value },
      { name: 'sources', visible: value },
    ];
    expect(visible(t.scope)).toEqual(all(true));
    expect(visible(session)).toEqual(all(true));
    expect(visible(later)).toEqual(all(true));
    await t.dispose();
    expect(visible(session)).toEqual(all(false));
  });

  it('reads host secret bindings with the injected filesystem and explicit request home, fresh on each call', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-secret-home-'));
    homes.push(home);
    const t = await mount(home, false);
    await t.start();
    const requestedHome = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-secret-request-'));
    homes.push(requestedHome);
    const directory = path.join(requestedHome, '.po');
    await fs.mkdir(path.join(directory, 'agents', 'worker'), { recursive: true });
    await fs.writeFile(path.join(directory, 'agents', 'worker', 'SOUL.md'), 'Worker');
    const configFile = path.join(directory, 'profiles.yaml');
    const config = (mailboxId: string) =>
      JSON.stringify({
        profiles: {
          entries: {
            worker: {
              persona: 'agents/worker',
              integration: {
                provider: 'test',
                organizationId: 'org',
                mailboxId,
                credentialRef: 'local',
                secrets: { TOKEN: { credentialId: 'token', field: 'value', purposes: ['env'], allowedOrigins: [] } },
              },
            },
          },
        },
      });
    await fs.writeFile(configFile, config('first'));
    const read = vi.spyOn(t.files, 'readTextFile');
    const secrets = t.scope.resolve(PROFILE_SECRETS_CONTRACT)!;
    const factory = vi.fn(async () => ({
      resolveSecret: async () => 'synthetic-host-secret',
      dispose: async () => {},
    }));
    secrets.registerProvider('test', factory);
    const request = { cwd: home, homeDirectory: requestedHome, profile: 'worker', names: ['TOKEN'] };
    await expect(secrets.resolveEnv(request)).resolves.toHaveProperty('TOKEN');
    expect(read.mock.calls.some(([file]) => file === configFile)).toBe(true);
    expect(factory).toHaveBeenLastCalledWith(expect.objectContaining({ mailboxId: 'first' }), expect.anything());
    await fs.writeFile(configFile, config('second'));
    await expect(secrets.resolveEnv(request)).resolves.toHaveProperty('TOKEN');
    expect(factory).toHaveBeenLastCalledWith(expect.objectContaining({ mailboxId: 'second' }), expect.anything());
    // Closing the root aborts its reads.
    await t.dispose();
    await expect(secrets.resolveEnv(request)).rejects.toThrow('Profile secrets are unavailable');
    expect(factory).toHaveBeenCalledTimes(2);
    expect(t.store()).toBeUndefined();
  });

  it('withdraws config and disposes extraction when its provider unloads, then uses the replacement', async () => {
    const { store } = await fixture();
    const scope = new TestScope('session');
    scope.provide(PROFILE_MEMORY_STORE_CONTRACT, store);
    const automatic: boolean[] = [];
    const disposed = vi.fn();
    vi.spyOn(profileMemoryExtraction, 'createProfileMemoryExtraction').mockImplementation((options) => ({
      settle: () => automatic.push(options.automatic()),
      dispose: disposed,
    }));
    const snapshot = () => ({ settings: { profileMemory: { automatic: true } } });
    const firstReads = vi.fn(snapshot);
    expect(PROFILE_CONFIG_CONTRACT.name).toBe(PO_CONFIG_SERVICE);
    scope.provide(PROFILE_CONFIG_CONTRACT, { getSnapshot: firstReads } as unknown as IPoConfigService);
    const hook = await settledHook(scope);
    const settle = () => hook.handle({}, {} as PoHeadlessExecutionContext);
    settle();
    expect(automatic).toEqual([true]);

    scope.provide(PROFILE_CONFIG_CONTRACT);
    expect(disposed).toHaveBeenCalledTimes(1);
    settle();
    expect(automatic).toEqual([true, false]);
    expect(firstReads).toHaveBeenCalledTimes(1);

    const replacementReads = vi.fn(snapshot);
    scope.provide(PROFILE_CONFIG_CONTRACT, { getSnapshot: replacementReads } as unknown as IPoConfigService);
    settle();
    expect(automatic).toEqual([true, false, true]);
    expect(replacementReads).toHaveBeenCalledTimes(1);
    expect(firstReads).toHaveBeenCalledTimes(1);
    await store.close();
  });

  it('keeps the hosted person service authoritative even without a local database', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-root-'));
    homes.push(home);
    const t = await mount(home, false);
    await t.withdraw();
    const hosted = { read: async () => ({ id: 'hosted', name: 'Ada' }) };
    await t.scope.bind(PERSON_PROFILE_CONTRACT, hosted as never);
    await t.start();
    expect(t.scope.resolve(PERSON_PROFILE_CONTRACT)).toBe(hosted);
    expect(
      await t.scope.resolve(PO_HUMAN_IDENTITY_CONTRACT)!.resolve({ kind: 'member', issuer: 'issuer', subject: 'ada' }),
    ).toEqual({ profileId: 'hosted', name: 'Ada' });
    await t.dispose();
    expect(t.scope.resolve(PERSON_PROFILE_CONTRACT)).toBe(hosted);
  });

  it('withdraws and rebinds without closing the shared database', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-root-'));
    homes.push(home);
    const t = await mount(home);
    await t.start();
    const first = t.store();
    await t.withdraw();
    await vi.waitFor(() => expect(t.store()).toBeUndefined());
    await t.scope.bind(PO_DB_SCOPED_CONTRACT, Promise.resolve(scopedNamespace(t.namespace)));
    await vi.waitFor(() => expect(t.store()).toBeDefined());
    expect(t.store()).not.toBe(first);
    await t.dispose();

    expect(t.store()).toBeUndefined();
    expect(await t.db.connection.get('SELECT 1 AS n')).toEqual({ n: 1 });
  });
});
