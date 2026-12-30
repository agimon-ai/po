import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { fromSqliteService, sanitizePluginDbPrefix as prefix } from '@agimon-ai/po-contract/db';
import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import type { PoPlatform } from '@agimon-ai/po-core/platform';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { createPoServerHost, loadServerPackages, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { PO_DB_SERVICE } from '../../src/constants/db';
import { PO_DB_CONTRACT, PO_DB_STATUS_CONTRACT } from '../../src/schemas/contracts';
import { openPoDbWithAdapter } from '../../src/services/poDb/open';
import type { PoDb } from '../../src/services/poDb/type';
import { usePoDb } from '../../src/services/usePoDb';
import { bundle, source } from '../support/migrations';

let home: string;
const cleanup: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-db-root-'));
});

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  rmSync(home, { recursive: true, force: true });
});

/** A scope served the way a Po owner serves it: a host for its level and the Node platform. */
async function served(
  level: PoApiScope,
  parent?: PoServerScope,
  options: {
    withHome?: boolean;
    telemetry?: PoHostTelemetryService;
    dbMigrationSources?: PoPlatform['dbMigrationSources'];
  } = {},
) {
  const host = createPoServerHost({
    scope: level,
    context: {
      scope: level,
      cwd: home,
      workspaceId: 'ws',
      sessionId: 'session-1',
      onNotice: vi.fn(),
      environment: { PO_HOME: path.join(home, '.po') },
      ...(options.withHome === false ? {} : { homeDirectory: home }),
    },
  });
  const scope = await PoServerScope.open(level, parent);
  await scope.serve({
    host,
    platform: {
      ...createNodePlatform({ homeDirectory: home }),
      ...(options.telemetry && { telemetry: options.telemetry }),
      ...(options.dbMigrationSources && { dbMigrationSources: options.dbMigrationSources }),
    },
  });
  cleanup.push(() => host.dispose());
  if (parent === undefined) cleanup.push(() => scope.dispose());
  return scope;
}

async function trusted(plugin: ReturnType<typeof defineEffectServerPlugin>, level: 'host' | 'session') {
  const name = plugin.name;
  const entry = {
    packageName: name,
    module: name,
    url: name,
    entry: 'server',
    required: true,
    scopes: [level],
    owners: [{ preset: 'code', layer: 'default' }],
  };
  const { packages } = await loadServerPackages(level, {
    entries: [entry],
    trustedStorageSources: new Map([[name, entry]]),
    preset: 'code',
    activeLayers: [],
    importer: async () => ({ default: plugin }),
  });
  return packages;
}

describe('po-db root', () => {
  it('preserves the driver rejection without retrying an unsuccessful open', async () => {
    const platform = createNodePlatform({ homeDirectory: home });
    const rejection = new Error('driver unavailable');
    const open = vi.fn().mockRejectedValue(rejection);
    const directory = path.join(home, 'db');
    const sqlite = { ...platform.sqlite, open };
    const failure = await Effect.runPromise(
      Effect.flip(
        openPoDbWithAdapter(
          fromSqliteService(sqlite),
          { kind: 'sqlite-file', directory, file: 'po.sqlite' },
          platform.env(home),
        ),
      ),
    );
    expect(failure).toMatchObject({ _tag: 'DbOpenError', operation: 'open' });
    expect(failure.rejection).toBe(rejection);
    expect(open).toHaveBeenCalledOnce();
  });

  it('reopens the same file on reinstall without replaying committed migrations', async () => {
    const scope = await served('host');
    const migrations = bundle(['CREATE TABLE ' + prefix('reload') + '_items (id TEXT) STRICT']);
    await scope.install([serverPlugin]);
    const first = scope.resolve(PO_DB_CONTRACT)!;
    await first.migrate(prefix('reload'), migrations, { ownerPackage: 'reload' });
    await scope.uninstall([serverPlugin.name]);
    await scope.install([serverPlugin]);
    const second = scope.resolve(PO_DB_CONTRACT)!;
    expect(second).not.toBe(first);
    await expect(first.database.get('SELECT 1')).rejects.toThrow();
    await second.migrate(prefix('reload'), migrations, { ownerPackage: 'reload' });
    expect(await second.database.get('SELECT version FROM ' + prefix('reload') + '_migrations')).toEqual({
      version: 1,
    });
  });

  it('opens <po home>/db/po.sqlite in an owner-only folder and binds po/db for sessions', async () => {
    const global = await served('host');
    await global.install([serverPlugin]);
    const session = await served('session', await served('workspace', global));

    const db = session.resolve(PO_DB_CONTRACT) as PoDb;
    expect(db).toBeDefined();
    // Only the typed contract exposes the database, never the public string lookup.
    expect(session.lookup(PO_DB_SERVICE)).toBeUndefined();
    await db.migrate(prefix('rootcheck'), bundle(['CREATE TABLE ' + prefix('rootcheck') + '_items (id TEXT) STRICT']), {
      ownerPackage: 'rootcheck',
    });
    const directory = path.join(home, '.po', 'db');
    expect(statSync(path.join(directory, 'po.sqlite')).isFile()).toBe(true);
    if (process.platform !== 'win32') expect(statSync(directory).mode & 0o777).toBe(0o700);

    await global.uninstall([serverPlugin.name]);
    expect(session.resolve(PO_DB_CONTRACT)).toBeUndefined();
    await expect(db.database.get('SELECT 1')).rejects.toThrow();
  });

  it('rolls back a rejected mounted migration and traces only host acquisition metadata', async () => {
    const spans: Tracer.Span[] = [];
    const native = Effect.runSync(Effect.tracer);
    const flush = vi.fn(async () => undefined);
    const scope = await served('host', undefined, {
      telemetry: {
        tracer: Tracer.make({
          span: (options) => {
            const span = native.span(options);
            spans.push(span);
            return span;
          },
        }),
        logger: Logger.make(() => undefined),
        endpointSource: 'none',
        flush,
      },
    });
    await scope.install([serverPlugin]);
    const db = scope.resolve(PO_DB_CONTRACT)!;
    const sentinel = 'sentinel_unowned_table';
    await expect(
      db.migrate(
        prefix('owned'),
        bundle(['CREATE TABLE ' + prefix('owned') + '_items (id TEXT)', 'CREATE TABLE ' + sentinel + ' (id TEXT)']),
        { ownerPackage: 'owned' },
      ),
    ).rejects.toThrow('outside its prefix');
    expect(await db.database.all('SELECT name FROM sqlite_master')).toEqual([]);
    await scope.uninstall([serverPlugin.name]);
    const openSpans = spans.filter((span) => span.name === 'po_db.open');
    expect(openSpans).toHaveLength(1);
    expect([...openSpans[0]!.attributes]).toEqual([['db.outcome', 'opened']]);
    expect(openSpans[0]!.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
    expect(flush).not.toHaveBeenCalled();
  });

  it('provides nothing on a host without a home directory', async () => {
    const global = await served('host', undefined, { withHome: false });
    await global.install([serverPlugin]);
    const session = await served('session', global);
    expect(session.resolve(PO_DB_CONTRACT)).toBeUndefined();
    expect(session.lookup(PO_DB_SERVICE)).toBeUndefined();
  });

  it('provides nothing when only a session runs it', async () => {
    const session = await served('session');
    await session.install([serverPlugin]);
    expect(session.lookup(PO_DB_SERVICE)).toBeUndefined();
    expect(() => statSync(path.join(home, '.po', 'db'))).toThrow();
  });

  it.each(['host', 'session'] as const)(
    'binds an admitted %s consumer whichever installs first, without exposing the raw connection',
    async (level) => {
      const name = 'db-consumer-' + level;
      for (const consumerFirst of [true, false]) {
        const global = await served('host', undefined, { dbMigrationSources: [source(name)] });
        const target = level === 'host' ? global : await served('session', global);
        const seen: string[] = [];
        const root = defineRoot(
          Effect.gen(function* () {
            const scope = yield* PO_SERVER_SCOPE_CONTRACT;
            usePoDb(scope, {
              onBind: (namespace) => {
                seen.push(namespace.prefix);
                expect(namespace).not.toHaveProperty('connection');
              },
            });
            return {};
          }),
          { id: name + '/root', inject: [PO_SERVER_SCOPE_CONTRACT] },
        );
        const packages = await trusted(
          defineEffectServerPlugin({ name, [level]: { roots: [root], contributions: {} } }),
          level,
        );
        if (consumerFirst) await target.install(packages);
        expect(seen).toEqual([]);
        await global.install([serverPlugin]);
        if (!consumerFirst) await target.install(packages);
        await vi.waitFor(() => expect(seen).toEqual([prefix(name)]));
        await global.dispose();
      }
    },
  );

  it('publishes no_home status on a SQLite host without a home directory', async () => {
    const global = await served('host', undefined, { withHome: false });
    await global.install([serverPlugin]);
    expect(global.resolve(PO_DB_STATUS_CONTRACT)).toEqual({ status: 'unavailable', reason: 'no_home' });
  });

  it('publishes open_failed status instead of dying when the database cannot open', async () => {
    const rejection = new Error('disk gone');
    const host = createPoServerHost({
      scope: 'host',
      context: {
        scope: 'host',
        cwd: home,
        onNotice: vi.fn(),
        homeDirectory: home,
        environment: { PO_HOME: path.join(home, '.po') },
      },
    });
    const scope = await PoServerScope.open('host');
    const platform = createNodePlatform({ homeDirectory: home });
    await scope.serve({
      host,
      platform: { ...platform, sqlite: { ...platform.sqlite, open: vi.fn().mockRejectedValue(rejection) } },
    });
    cleanup.push(
      () => host.dispose(),
      () => scope.dispose(),
    );
    await scope.install([serverPlugin]);
    expect(scope.resolve(PO_DB_STATUS_CONTRACT)).toEqual({
      status: 'unavailable',
      reason: 'open_failed',
      error: rejection,
    });
    expect(scope.resolve(PO_DB_CONTRACT)).toBeUndefined();
  });

  it('reports unavailability to usePoDb consumers within bounded time', async () => {
    const global = await served('host', undefined, { withHome: false });
    const reports: string[] = [];
    const consumerRoot = defineRoot(
      Effect.gen(function* () {
        const scope = yield* PO_SERVER_SCOPE_CONTRACT;
        usePoDb(scope, {
          onBind: () => undefined,
          onUnavailable: (message) => reports.push(message),
        });
        return {};
      }),
      { id: 'use-po-db-consumer/root', inject: [PO_SERVER_SCOPE_CONTRACT] },
    );
    await global.install(
      await trusted(
        defineEffectServerPlugin({ name: 'use-po-db-consumer', host: { roots: [consumerRoot], contributions: {} } }),
        'host',
      ),
    );
    await global.install([serverPlugin]);
    await vi.waitFor(() => expect(reports).toEqual(['po/db unavailable (no_home)']), { timeout: 1_000 });
  });

  it('binds a usePoDb consumer, tears it down on withdrawal and rebinds on reinstall', async () => {
    const global = await served('host', undefined, { dbMigrationSources: [source('bound-consumer')] });
    const events: string[] = [];
    const consumerRoot = defineRoot(
      Effect.gen(function* () {
        const scope = yield* PO_SERVER_SCOPE_CONTRACT;
        usePoDb(scope, {
          onSessionRemoved: async (sessionId) => {
            events.push(`removed ${sessionId}`);
          },
          onBind: (namespace) => {
            events.push(`bind ${namespace.prefix}`);
            return () => {
              events.push('teardown');
            };
          },
        });
        return {};
      }),
      { id: 'bound-consumer/root', inject: [PO_SERVER_SCOPE_CONTRACT] },
    );
    await global.install(
      await trusted(
        defineEffectServerPlugin({ name: 'bound-consumer', host: { roots: [consumerRoot], contributions: {} } }),
        'host',
      ),
    );
    await global.install([serverPlugin]);
    await vi.waitFor(() => expect(events).toEqual(['bind ' + prefix('bound-consumer')]));
    await global.resolve(PO_DB_CONTRACT)!.notifySessionRemoved('s1');
    expect(events).toEqual(['bind ' + prefix('bound-consumer'), 'removed s1']);
    await global.uninstall([serverPlugin.name]);
    await vi.waitFor(() => expect(events.at(-1)).toBe('teardown'));
    await global.install([serverPlugin]);
    await vi.waitFor(() => expect(events.at(-1)).toBe('bind ' + prefix('bound-consumer')));
  });
});

it('loads selected dynamic namespaces before reconciliation, purge replay and binding', async () => {
  const host = await served('host');
  await host.install([serverPlugin]);
  const db = host.resolve(PO_DB_CONTRACT)!;
  await db.notifySessionRemoved('purged');
  const events: string[] = [];
  const root = defineRoot(
    Effect.gen(function* () {
      const scope = yield* PO_SERVER_SCOPE_CONTRACT;
      usePoDb(scope, {
        onSessionRemoved: async (id) => {
          events.push(id);
        },
        onBind: () => {
          events.push('bound');
          return () => {
            events.push('stop');
          };
        },
      });
      return {};
    }),
    { id: 'notes/root', inject: [PO_SERVER_SCOPE_CONTRACT] },
  );
  const plugin = defineEffectServerPlugin({ name: 'notes', session: { roots: [root], contributions: {} } });
  const loadMigrations = vi.fn(async () => ({
    default: source('notes').contributions,
  }));
  const ignored = vi.fn();
  const entry = {
    packageName: 'notes',
    module: 'notes',
    entry: 'server',
    url: 'file:///snapshot/server.mjs',
    migrationSnapshot: {
      serverUrl: 'file:///snapshot/server.mjs',
      migrationUrl: 'file:///snapshot/migrations.mjs',
      snapshotRoot: '/snapshot',
      migrationSha256: 'a'.repeat(64),
      verify: async () => {},
    },
    required: true,
    scopes: ['session'],
    owners: [{ preset: 'code', layer: 'default' }],
    migrations: {
      version: 1,
      dist: './dist/extensions/migrations.mjs',
      namespaces: [{ prefix: prefix('notes'), dialects: ['sqlite', 'postgres'] }],
    },
    loadMigrations,
  } as const;
  const loaded = await loadServerPackages('session', {
    entries: [
      entry,
      {
        ...entry,
        packageName: 'other',
        module: 'other',
        url: 'other',
        owners: [{ preset: 'other', layer: 'default' }],
        loadMigrations: ignored,
      },
    ],
    trustedStorageSources: new Map([['notes', entry]]),
    preset: 'code',
    activeLayers: [],
    importer: async () => ({ default: plugin }),
  });
  const session = await served('session', host);
  await session.install(loaded.packages);
  expect(ignored).not.toHaveBeenCalled();
  expect(loadMigrations).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(events).toEqual(['purged', 'bound']));
  await session.uninstall(['notes']);
  expect(events.at(-1)).toBe('stop');
  expect(await db.connection.all('SELECT * FROM ' + prefix('notes') + '_items')).toEqual([]);
});

it('applies host-owned namespaces before publishing the shared connection', async () => {
  const scope = await served('host', undefined, {
    dbMigrationSources: [source('@agimon-ai/po-registry')],
  });
  await scope.install([serverPlugin]);
  const db = scope.resolve(PO_DB_CONTRACT)!;
  expect(scope.resolve(PO_DB_STATUS_CONTRACT)).toEqual({ status: 'ready' });
  expect(
    await db.connection.get(
      'SELECT owner_package FROM po_db_namespaces WHERE prefix = ?',
      prefix('@agimon-ai/po-registry'),
    ),
  ).toEqual({ owner_package: '@agimon-ai/po-registry' });
});
