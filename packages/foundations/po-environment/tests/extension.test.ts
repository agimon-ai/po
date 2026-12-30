import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoPlatform } from '@agimon-ai/po-core/platform';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { createPoPluginRegistry } from '@agimon-ai/po-core/pluginProtocol';
import {
  createHostServicesRegistry,
  createPoServerHost,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_SHELL_VARIABLES_CONTRACT } from '@agimon-ai/po-core/shell';
import { PO_DB_READINESS_CONTRACT, PO_DB_SCOPED_PROVIDER, PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_VAULT_ENVIRONMENTS_CONTRACT } from '@agimon-ai/po-vault';
import { Context, Effect, Logger, References, Tracer } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';
import {
  PO_ENVIRONMENT_CATALOG_CONTRACT,
  PO_ENVIRONMENT_CONTRACT,
  type SessionEnvironment,
} from '../src/exports/contract';
import { environmentNamespace, migrateEnvironment } from './support/database';

const SESSION_ID = 'session';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function mount(level: PoServerScope['level'], parent?: PoServerScope, telemetry?: PoPlatform['telemetry']) {
  const homeDirectory = await mkdtemp(join(tmpdir(), 'po-environment-mount-'));
  cleanups.push(() => rm(homeDirectory, { recursive: true, force: true }));
  const notices: string[] = [];
  const pluginRegistry = createPoPluginRegistry();
  const host = createPoServerHost({
    pluginRegistry,
    scope: level,
    mountChannel: () => ({ mounted: true, dispose() {} }),
    context: {
      scope: level,
      sessionId: SESSION_ID,
      workspaceRoot: homeDirectory,
      workspaceId: 'test-workspace',
      homeDirectory,
      onNotice: (message) => notices.push(message),
    },
  });
  const scope = await PoServerScope.open(level, parent);
  cleanups.push(async () => {
    await scope.dispose();
    host.dispose();
    pluginRegistry.dispose();
  });
  await scope.serve({ host, platform: { ...createNodePlatform({ homeDirectory }), telemetry } });
  return { scope, host, notices, pluginRegistry };
}

function codemode(events: string[], label: string): PoCodemodeService {
  const registered = new Map<string, PoCodemodeNamespace>();
  return {
    register(_source, namespace) {
      expect(registered.has(namespace.name)).toBe(false);
      registered.set(namespace.name, namespace);
      events.push(`${label}:register:${namespace.name}`);
      return {
        dispose() {
          expect(registered.delete(namespace.name)).toBe(true);
          events.push(`${label}:dispose:${namespace.name}`);
        },
      };
    },
    list: () => [...registered.values()],
    registerScripts: () => ({ dispose() {} }),
    listScripts: () => [],
    subscribe: () => () => undefined,
  };
}

it('mounts both environment methods on the exact session and withdraws them on disposal', async () => {
  const { scope, pluginRegistry } = await mount('session');
  await scope.install([serverPlugin]);
  const invoke = (method: string, input: unknown) =>
    pluginRegistry.invoke(
      { mount: { scope: 'session', sessionId: SESSION_ID }, service: 'environment', method, input },
      'client-to-server',
      { connectionId: 'page', hostOwner: true },
    );
  const ids = { sessionId: SESSION_ID, requestId: 'test' };
  // A server without the session runtime cannot guarantee an idle switch.
  expect(await invoke('switch', { ...ids, profileId: null, expectedGeneration: 1 })).toEqual({
    ...ids,
    ok: false,
    error: 'unavailable',
  });
  expect(await invoke('readSwitch', ids)).toEqual({ ...ids, ok: false, error: 'unavailable' });
  await scope.dispose();
  await expect(invoke('readSwitch', ids)).rejects.toThrow();
});

it('follows late Code Mode, unregisters on rebind, and cleans up once', async () => {
  const { scope } = await mount('session');
  expect(await scope.install([serverPlugin])).toContain(serverPlugin.name);
  const events: string[] = [];
  expect(events).toEqual([]);
  const first = codemode(events, 'first');
  const unbind = await scope.bind(PO_CODEMODE_CONTRACT, first);
  expect(first.list().map(({ name }) => name)).toEqual(['environment']);
  await unbind();
  await scope.bind(PO_CODEMODE_CONTRACT, codemode(events, 'second'));
  expect(events).toEqual(['first:register:environment', 'first:dispose:environment', 'second:register:environment']);
  await scope.dispose();
  await scope.dispose();
  expect(events.filter((event) => event === 'second:dispose:environment')).toHaveLength(1);
});

it.each([
  [true, 'sqlite'],
  [false, 'sqlite'],
  [false, 'postgres'],
] as const)(
  'suspends and restores the elected host surface without overlapping owners (logger fails: %s, db: %s)',
  async (loggerFails, dialect) => {
    const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : ':memory:');
    cleanups.push(() => db.close());
    const canary = 'synthetic-private-database-path';
    const records: unknown[] = [];
    const logger = Logger.make<unknown, void>((record) => {
      records.push({
        message: record.message,
        annotations: Context.get(record.fiber.context, References.CurrentLogAnnotations),
      });
      if (loggerFails) throw new Error(canary);
    });
    const { scope, host, notices } = await mount('host', undefined, {
      tracer: Tracer.nativeTracer,
      logger,
      endpointSource: 'none',
      async flush() {},
    });
    const workspace = await mount('workspace', scope);
    const events: string[] = [];
    let refuseNextBind = true;
    const registry = createHostServicesRegistry({
      identify: (owner) => owner.scope,
      rank: (id) => (id === 'host' ? 0 : 1),
      open: async (_packageName, metadata) => ({
        scope: scope.openActivationSite(metadata).scope,
        host,
        async provide(contract, value) {
          expect(scope.resolve(contract)).toBeUndefined();
          if (refuseNextBind) {
            refuseNextBind = false;
            throw new Error(canary);
          }
          const withdraw = await scope.bind(contract, value, metadata);
          let withdrawn = false;
          return async () => {
            if (withdrawn) return;
            withdrawn = true;
            events.push(contract.description ?? 'unnamed');
            await withdraw();
          };
        },
        async dispose() {
          events.push('dispose');
        },
      }),
      onNotice: (message) => notices.push(message),
    });
    cleanups.push(() => registry.close());
    expect(await scope.install([serverPlugin])).toContain(serverPlugin.name);
    expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeUndefined();
    expect(host.mounted()).toEqual(['environment']);
    expect(host.mountedChannels()).toEqual(['environment_session']);
    await scope.bind(PO_HOST_SERVICES_CONTRACT, registry);
    await registry.reconcile();
    expect(registry.owner(serverPlugin.name)).toBe('host');
    expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeUndefined();
    await scope.bind(PO_DB_READINESS_CONTRACT, await migrateEnvironment(db));
    const failDb = await scope.bind(PO_DB_SCOPED_PROVIDER, async () => environmentNamespace(db));
    await vi.waitFor(() =>
      expect(records).toContainEqual({
        message: ['environment.database.binding_failed'],
        annotations: expect.objectContaining({ operation: 'bind' }),
      }),
    );
    expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeUndefined();
    await failDb();
    const unbindDb = await scope.bind(PO_DB_SCOPED_PROVIDER, async () => environmentNamespace(db));
    await vi.waitFor(() => expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeDefined());
    expect(await workspace.scope.install([serverPlugin])).toContain(serverPlugin.name);
    await registry.reconcile();
    expect(registry.owner(serverPlugin.name)).toBe('host');
    expect(host.mounted()).toEqual(['environment']);
    const first = scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT);
    expect(first).toBeDefined();
    const targets = scope.resolve(PO_VAULT_ENVIRONMENTS_CONTRACT);
    await expect(targets?.validate('default')).resolves.toBeUndefined();
    await expect(targets?.validate('unknown')).rejects.toThrow('Environment unavailable');
    expect(PO_ENVIRONMENT_CATALOG_CONTRACT.description).toMatch(/\S/);
    await expect(first?.snapshot()).resolves.toMatchObject({ default: { key: 'default' } });
    const snapshot = await first!.snapshot();
    const profiles = await targets!.listEnvironments();
    expect(profiles).toEqual(snapshot.profiles.map(({ id, key, label }) => ({ id, key, label })));
    expect((await targets!.listEnvironments())[0]).not.toBe(profiles[0]);
    await expect(targets!.listEnvironments(AbortSignal.abort())).rejects.toThrow();
    expect(await targets!.current()).toEqual({ profile: snapshot.default, generation: snapshot.revision });
    const { profile, generation } = await first!.resolve(SESSION_ID);
    expect(await targets!.current(SESSION_ID)).toEqual({ profile, generation });
    await expect(targets!.current(undefined, AbortSignal.abort())).rejects.toThrow();
    const changed = vi.fn();
    const stop = targets!.subscribe(changed);
    const settings = async () => {
      const response = await host.handlerFor('environment')!.fetch(new Request('http://localhost/'));
      await response.text();
      return response;
    };
    expect((await settings()).status).toBe(200);
    const session = await mount('session', workspace.scope);
    expect(await session.scope.install([serverPlugin])).toContain(serverPlugin.name);
    let environment!: SessionEnvironment;
    const root = defineRoot(
      Effect.gen(function* () {
        environment = yield* PO_ENVIRONMENT_CONTRACT;
      }),
      { inject: [PO_ENVIRONMENT_CONTRACT] },
    );
    const consumer = defineEffectServerPlugin({ name: 'consumer', session: { roots: [root], contributions: {} } });
    expect(await session.scope.install([consumer])).toContain(consumer.name);
    expect(environment).not.toHaveProperty('forCaller');
    await expect(environment.current()).resolves.toMatchObject({ profile: { key: 'default' } });
    const shell = session.scope.resolve(PO_SHELL_VARIABLES_CONTRACT)!;
    const read = environment.variables();
    expect(await Effect.runPromise(read)).toEqual({});
    expect(await Effect.runPromise(shell.variables())).toEqual({});
    await session.scope.uninstall([consumer.name]);
    await expect(Effect.runPromise(read)).rejects.toThrow('Environment variables unavailable');
    await expect(environment.current()).rejects.toThrow('Environment access expired');
    const stale = await host.handlerFor('environment')!.fetch(
      new Request('http://localhost/profiles', {
        method: 'POST',
        body: JSON.stringify({ key: 'qa', label: 'QA', expectedRevision: 0 }),
      }),
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: expect.stringMatching(/Reload/) });
    expect(changed).not.toHaveBeenCalled();
    const created = await host.handlerFor('environment')!.fetch(
      new Request('http://localhost/profiles', {
        method: 'POST',
        body: JSON.stringify({ key: 'qa', label: 'QA', expectedRevision: snapshot.revision }),
      }),
    );
    expect(created.ok).toBe(true);
    await created.text();
    expect(changed).toHaveBeenCalledOnce();
    stop();
    await unbindDb();
    await expect(targets!.listEnvironments()).rejects.toThrow();
    await expect(targets!.current()).rejects.toThrow();
    expect(() => targets!.subscribe(changed)).toThrow();
    await expect(targets?.validate('default')).rejects.toThrow();
    // A new DB can arrive while the previous provider's async withdrawal is still queued.
    await scope.bind(PO_DB_SCOPED_PROVIDER, async () => environmentNamespace(db));
    await vi.waitFor(() => expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeDefined());
    await expect(first?.snapshot()).rejects.toMatchObject({ name: 'EnvironmentError', kind: 'unavailable' });
    expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).not.toBe(first);
    const withdrawals = [PO_VAULT_ENVIRONMENTS_CONTRACT.description, PO_ENVIRONMENT_CATALOG_CONTRACT.description];
    expect(events.splice(0)).toEqual(withdrawals);
    await scope.uninstall([serverPlugin.name]);
    await registry.reconcile();
    // The workspace copy leases the exclusive host root, so it stays suspended until that owner returns.
    expect(registry.owner(serverPlugin.name)).toBeUndefined();
    expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeUndefined();
    expect(host.mounted()).toEqual([]);
    expect(await scope.install([serverPlugin])).toContain(serverPlugin.name);
    await registry.reconcile();
    expect(registry.owner(serverPlugin.name)).toBe('host');
    await vi.waitFor(() => expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeDefined());
    expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).not.toBe(first);
    expect(events).toEqual([...withdrawals, 'dispose']);
    expect(host.mounted()).toEqual(['environment']);
    expect(workspace.host.mounted()).toEqual([]);
    expect((await settings()).status).toBe(200);
    await registry.close();
    await registry.close();
    expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeUndefined();
    // The restored host copy keeps its own settings route until it is removed.
    expect(host.mounted()).toEqual(['environment']);
    await scope.uninstall([serverPlugin.name]);
    expect(host.mounted()).toEqual([]);
    const message = 'Environments could not be made available. Check the Po database and try again.';
    expect(notices).toEqual([loggerFails ? `${message} Po could not record the diagnostic.` : message]);
    expect(JSON.stringify({ notices, records })).not.toContain(canary);
    expect(events).toEqual([...withdrawals, 'dispose', ...withdrawals, 'dispose']);
  },
  30000,
);

it('reports an unavailable po/db instead of waiting for it', async () => {
  const { scope, host, notices } = await mount('host');
  const registry = createHostServicesRegistry({
    identify: (owner) => owner.scope,
    rank: () => 0,
    open: async (_name, metadata) => ({
      scope: scope.openActivationSite(metadata).scope,
      host,
      provide: (contract, value) => scope.bind(contract, value, metadata),
      async dispose() {},
    }),
    onNotice: (message) => notices.push(message),
  });
  cleanups.push(() => registry.close());
  await scope.bind(PO_HOST_SERVICES_CONTRACT, registry);
  await scope.bind(PO_DB_STATUS_CONTRACT, { status: 'unavailable', reason: 'no_home' });
  await scope.install([serverPlugin]);
  await registry.reconcile();
  await vi.waitFor(() =>
    expect(notices.some((notice) => notice.startsWith('Environments could not be made available.'))).toBe(true),
  );
  expect(scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT)).toBeUndefined();
});
