import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { PO_DB_ADAPTER_CONTRACT } from '../../src/schemas/hostServiceContracts';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { loadServerPackages, type LiveServerPackageEntry } from '../../src/server/serverPackages';
import { PoServerScope, type PoServerPackageFailure } from '../../src/server/serverScope';
import { MigrationFeed, type InstalledPackage, unpack } from '../../src/server/serverScopeSupport';
import { createPoServerHost } from '../../src/services/serverHost';
import { scopePlugin } from '../support/effectPlugin';

const name = 'notes';
const prefix = sanitizePluginDbPrefix(name);
function inventory() {
  const verify = vi.fn(async () => {});
  const loadMigrations = vi.fn(async () => ({
    default: [{ ownerPackage: name, prefix, migrations: { sqlite: [], postgres: [] } }],
  }));
  const url = 'file:///snapshot/server.mjs';
  const entry: LiveServerPackageEntry = {
    packageName: name,
    entry: './server.ts',
    module: 'server.mjs',
    url,
    scopes: ['host'],
    owners: [{ preset: 'test', layer: 'default' }],
    required: true,
    migrations: { version: 1, dist: './migrations.mjs', namespaces: [{ prefix, dialects: ['sqlite', 'postgres'] }] },
    migrationSnapshot: {
      serverUrl: url,
      migrationUrl: 'file:///snapshot/migrations.mjs',
      snapshotRoot: '/snapshot',
      migrationSha256: 'a'.repeat(64),
      verify,
    },
    loadMigrations,
  };
  return { entry, verify, loadMigrations };
}
async function inspect(feed: MigrationFeed, entry: LiveServerPackageEntry, replacement = false, scope: object = feed) {
  const level = entry.scopes.includes('session') ? 'session' : 'host';
  const plugin = scopePlugin(name, undefined, { level });
  const { packages } = await loadServerPackages(level, {
    entries: [entry],
    preset: 'test',
    activeLayers: [],
    importer: async () => ({ default: plugin }),
  });
  const installed = new Map<string, InstalledPackage>();
  if (replacement) installed.set(name, { plugin, generation: undefined });
  return feed.prepare(
    scope,
    level,
    installed,
    packages.map((candidate) => ({ candidate, ...unpack(candidate) })),
    vi.fn(),
  );
}
function provider(feed: MigrationFeed) {
  const open = () => true;
  const grant = feed.grantFor(1, open);
  const apply = vi.fn(async () => {});
  const release = grant.follow(apply);
  const ready = vi.fn(async () => {});
  const binding = {
    ownerKind: 'package',
    packageName: '@agimon-ai/po-db',
    generationId: 1,
    open,
    bindingToken: Symbol(),
    value: { ready },
  };
  const pin = feed.capture(() => binding)!;
  return { grant, apply, ready, release, binding, pin };
}
it('rejects a migration module claiming a different owner even with the admitted prefix', async () => {
  const { entry } = inventory();
  await expect(
    inspect(new MigrationFeed(), {
      ...entry,
      loadMigrations: async () => ({
        default: [{ ownerPackage: 'other', prefix, migrations: { sqlite: [], postgres: [] } }],
      }),
    }),
  ).rejects.toThrow('Migration module does not match manifest');
});

it('loads a bundled migration once across concurrent and warm scopes, then repins on replacement', async () => {
  const { entry, verify, loadMigrations } = inventory();
  const bundledData = JSON.stringify([{ ownerPackage: name, prefix, migrations: { sqlite: [], postgres: [] } }]);
  const migrationSnapshot = Object.freeze({ ...entry.migrationSnapshot!, bundledData });
  const pinned: LiveServerPackageEntry = { ...entry, scopes: ['session'], migrationSnapshot };
  const feed = new MigrationFeed();
  const { pin } = provider(feed);
  const open = async () => {
    const batch = await inspect(feed, pinned, false, {});
    await batch.verify(name);
    await batch.stage(name, pin);
    return batch.sources.get(name)!;
  };
  const [first, sibling] = await Promise.all([open(), open()]);
  expect(first).toEqual(sibling);
  expect(first.contributions).not.toBe(sibling.contributions);
  expect(verify).toHaveBeenCalledTimes(2);
  verify.mockClear();
  Object.assign(first.contributions[0]!, { prefix: 'mutated' });
  expect(await open()).toEqual(sibling);
  expect(verify).not.toHaveBeenCalled();
  expect(loadMigrations).toHaveBeenCalledOnce();
  await inspect(feed, { ...pinned, migrationSnapshot: Object.freeze({ ...migrationSnapshot }) });
  expect(loadMigrations).toHaveBeenCalledTimes(2);
});

it('rejects stale migration metadata and retries without sharing failed admission', async () => {
  const { entry, loadMigrations } = inventory();
  const bundledData = JSON.stringify([{ ownerPackage: name, prefix, migrations: { sqlite: [], postgres: [] } }]);
  const pinned = { ...entry, migrationSnapshot: Object.freeze({ ...entry.migrationSnapshot!, bundledData }) };
  loadMigrations.mockResolvedValueOnce({ default: [] });
  const feed = new MigrationFeed();
  await expect(inspect(feed, pinned)).rejects.toThrow('Bundled migration data');
  expect(feed.levels.size).toBe(0);
  expect((await inspect(feed, pinned)).sources.has(name)).toBe(true);
  expect(loadMigrations).toHaveBeenCalledTimes(2);
});

it('discards bundled data if the executable changes during admission', async () => {
  const { entry, verify, loadMigrations } = inventory();
  const bundledData = JSON.stringify([{ ownerPackage: name, prefix, migrations: { sqlite: [], postgres: [] } }]);
  const pinned = { ...entry, migrationSnapshot: Object.freeze({ ...entry.migrationSnapshot!, bundledData }) };
  verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('changed bytes'));
  const feed = new MigrationFeed();
  await expect(inspect(feed, pinned)).rejects.toThrow('changed bytes');
  expect(feed.levels.size).toBe(0);
  expect((await inspect(feed, pinned)).sources.has(name)).toBe(true);
  expect(loadMigrations).toHaveBeenCalledTimes(2);
  expect(verify).toHaveBeenCalledTimes(4);
});
it('inspects without staging, revalidates before SQL and verifies namespace ownership', async () => {
  const feed = new MigrationFeed();
  const { apply, ready, pin } = provider(feed);
  const { entry, verify } = inventory();
  const batch = await inspect(feed, entry, true);
  expect(batch.forward.has(name)).toBe(true);
  expect(feed.levels.size).toBe(0);
  expect(apply).not.toHaveBeenCalled();
  await batch.verify(name);
  expect(verify).toHaveBeenCalledTimes(2);
  await batch.stage(name, pin);
  expect(apply).toHaveBeenCalledWith([batch.sources.get(name)]);
  expect(ready).toHaveBeenCalledWith(prefix, name);
});
it('refuses an unpinned file before import and rejects changed bytes on revalidation', async () => {
  const feed = new MigrationFeed();
  const { entry, verify, loadMigrations } = inventory();
  await expect(inspect(feed, { ...entry, migrationSnapshot: undefined })).rejects.toThrow('Missing migration snapshot');
  expect(loadMigrations).not.toHaveBeenCalled();
  const batch = await inspect(feed, entry);
  verify.mockRejectedValueOnce(new Error('changed bytes'));
  await expect(batch.verify(name)).rejects.toThrow('changed bytes');
  await expect(batch.stage(name, undefined)).rejects.toThrow('not revalidated');
  expect(feed.levels.size).toBe(0);
});
it('leaves initial sources for a later DB, but refuses forward replacement without a provider', async () => {
  const feed = new MigrationFeed();
  const { entry } = inventory();
  expect((await inspect(feed, entry, true)).failures.get(name)).toMatchObject({
    message: expect.stringContaining('no database provider'),
  });
  const batch = await inspect(feed, entry);
  await batch.verify(name);
  await batch.stage(name, undefined);
  const { grant, apply } = provider(feed);
  await grant.refresh();
  expect(apply).toHaveBeenCalledWith([batch.sources.get(name)]);
});
it('rolls back the failed initial source and refreshes the surviving set', async () => {
  const feed = new MigrationFeed();
  const { ready, apply, pin } = provider(feed);
  ready.mockRejectedValue(new Error('not ready'));
  const batch = await inspect(feed, inventory().entry);
  await batch.verify(name);
  await expect(batch.stage(name, pin)).rejects.toThrow('not ready');
  await batch.rollback(name);
  expect(feed.levels.size).toBe(0);
  expect(apply).toHaveBeenLastCalledWith([]);
});
it('rejects follower replacement during refresh even if it reuses the callback', async () => {
  const feed = new MigrationFeed();
  const { grant, apply, pin, release, ready } = provider(feed);
  apply.mockImplementationOnce(async () => {
    grant.follow(apply);
    release();
  });
  await expect(pin.refresh(undefined)).rejects.toThrow('follower changed');
  expect(ready).not.toHaveBeenCalled();
  await grant.refresh();
  expect(apply).toHaveBeenCalledTimes(2);
});
it('rechecks the direct host binding token after ready resolves', async () => {
  const feed = new MigrationFeed();
  const { ready, binding, pin } = provider(feed);
  ready.mockImplementationOnce(async () => {
    binding.bindingToken = Symbol();
  });
  const batch = await inspect(feed, inventory().entry);
  await batch.verify(name);
  await expect(batch.stage(name, pin)).rejects.toThrow('binding changed');
});
it('orders the DB and its structural prerequisites before legacy consumers', async () => {
  const feed = new MigrationFeed();
  const admitted = [
    scopePlugin('legacy', undefined, { level: 'host' }),
    scopePlugin('@agimon-ai/po-db', undefined, { level: 'host', inject: [PO_DB_ADAPTER_CONTRACT] }),
    scopePlugin('adapter', undefined, { level: 'host', provides: { host: [PO_DB_ADAPTER_CONTRACT] } }),
  ].map((candidate) => ({ candidate, ...unpack(candidate) }));
  await feed.prepare(feed, 'host', new Map(), admitted, vi.fn());
  expect(admitted.map((entry) => entry.name)).toEqual(['adapter', '@agimon-ai/po-db', 'legacy']);
});

it('fences the old build after forward SQL fails and does not retry it through a later install', async () => {
  const host = createPoServerHost({ scope: 'host', context: { scope: 'host', cwd: '/repo', onNotice: vi.fn() } });
  const scope = await PoServerScope.open('host');
  try {
    await scope.serve({ host, platform: createNodePlatform() });
    const events: string[] = [];
    const old = scopePlugin(
      name,
      () => {
        events.push('old');
        return () => {
          events.push('retire');
        };
      },
      { level: 'host' },
    );
    await scope.install([old]);
    const db = provider(scope['migrations']);
    vi.spyOn(scope as unknown as { migrationReadiness(): typeof db.binding }, 'migrationReadiness').mockReturnValue(
      db.binding,
    );
    db.apply.mockImplementationOnce(async () => {
      events.push('sql');
      throw new Error('partial refresh');
    });
    const { entry } = inventory();
    const { packages } = await loadServerPackages('host', {
      entries: [{ ...entry, required: false }],
      preset: 'test',
      activeLayers: [],
      importer: async () => ({
        default: scopePlugin(
          name,
          () => {
            events.push('new');
          },
          { level: 'host' },
        ),
      }),
    });
    const failed: PoServerPackageFailure[] = [];
    const options = { onPackageFailed: (failure: PoServerPackageFailure) => failed.push(failure) };
    await scope.install(packages, options);
    expect(events).toEqual(['old', 'retire', 'sql']);
    expect(scope.outcomes([name], failed)).toMatchObject([
      { status: 'failed_lost', reason: 'forward_migration_barrier' },
    ]);
    await scope.install([old], options);
    expect(events).toEqual(['old', 'retire', 'sql']);
    expect(failed).toHaveLength(2);
    await scope.install(packages, options);
    expect(events.at(-1)).toBe('new');
  } finally {
    await scope.dispose();
    host.dispose();
  }
});

it('shares a verified feed across owners, rejects a divergent source and refreshes survivors', async () => {
  const feed = new MigrationFeed();
  const { pin, apply } = provider(feed);
  const first = {},
    second = {};
  const batch = await inspect(feed, inventory().entry, false, first);
  await batch.verify(name);
  await batch.stage(name, pin);
  const sibling = await inspect(feed, inventory().entry, false, second);
  await sibling.verify(name);
  await sibling.stage(name, pin);
  expect(apply).toHaveBeenLastCalledWith([batch.sources.get(name)]);
  const { entry } = inventory();
  const conflict = await inspect(
    feed,
    {
      ...entry,
      loadMigrations: async () => ({
        default: [{ ownerPackage: name, prefix, migrations: { postgres: [], sqlite: [{ sql: 'changed' }] } }],
      }),
    },
    true,
    second,
  );
  expect(() => conflict.reserve(name)).toThrow('Conflicting shared migration source');
  expect(apply).toHaveBeenCalledTimes(2);
  await feed.release(first);
  expect(apply).toHaveBeenLastCalledWith([sibling.sources.get(name)]);
  await feed.release(second);
  expect(apply).toHaveBeenLastCalledWith([]);
});

it('does not write when authorization is lost at the serialized apply boundary', async () => {
  const feed = new MigrationFeed();
  const { pin, apply } = provider(feed);
  const batch = await inspect(feed, inventory().entry, true);
  await batch.verify(name);
  await expect(
    batch.stage(name, pin, () => {
      throw new Error('pre_sql_dependency_lost');
    }),
  ).rejects.toThrow('pre_sql_dependency_lost');
  await batch.rollback(name);
  expect(apply).not.toHaveBeenCalled();
  expect(feed.levels.size).toBe(0);
});

it.each(['missing', 'denied', 'deeper'] as const)(
  'keeps the incumbent and never executes SQL for a %s dependency',
  async (kind) => {
    const scope = await PoServerScope.open('host');
    const retired = vi.fn();
    try {
      await scope.install([scopePlugin(name, () => retired, { level: 'host' })]);
      const db = provider(scope['migrations']);
      vi.spyOn(scope as unknown as { migrationReadiness(): typeof db.binding }, 'migrationReadiness').mockReturnValue(
        db.binding,
      );
      const { entry } = inventory();
      const dependency = defineServiceContract(kind === 'denied' ? 'po/vault' : 'test/missing', {
        scope: kind === 'deeper' ? 'session' : 'host',
      });
      const { packages } = await loadServerPackages('host', {
        entries: [entry],
        preset: 'test',
        activeLayers: [],
        importer: async () => ({ default: scopePlugin(name, undefined, { level: 'host', inject: [dependency] }) }),
      });
      const failed = vi.fn();
      const install = scope.install(packages, { factoryTimeoutMs: 30, onPackageFailed: failed });
      if (kind === 'missing') await expect(install).rejects.toThrow('still waits');
      else await install;
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ previous: 'restored' }));
      expect(retired).not.toHaveBeenCalled();
      expect(db.apply).not.toHaveBeenCalled();
    } finally {
      await scope.dispose();
    }
  },
);

it.each(['po/db', 'po/db-scoped', 'po/db-status', 'po/db-readiness'])(
  'rejects a shadow of dynamically admitted %s before any SQL',
  async (id) => {
    const host = await PoServerScope.open('host');
    const child = await PoServerScope.open('session', host);
    const dbName = '@agimon-ai/po-db';
    const module = './db.mjs';
    const url = 'file:///verified/db.mjs';
    const dbPlugin = scopePlugin(
      dbName,
      async (view) => {
        for (const key of ['po/db', 'po/db-scoped', 'po/db-status', 'po/db-readiness'])
          await view.provide(defineServiceContract(key, { scope: 'host' }), { ready: async () => true });
      },
      { level: 'host' },
    );
    try {
      const { packages } = await loadServerPackages('host', {
        entries: [
          {
            packageName: dbName,
            module,
            url,
            entry: 'db.ts',
            required: true,
            scopes: ['host'],
            owners: [{ preset: 'test', layer: 'default' }],
          },
        ],
        trustedStorageSources: new Map([[dbName, { module, url }]]),
        preset: 'test',
        activeLayers: [],
        importer: async () => ({ default: dbPlugin }),
      });
      await host.install(packages);
      const db = provider(host['migrations']);
      const capture = () => host['migrations'].capture(() => child['migrationReadiness']());
      const pin = capture()!;
      pin.check();
      if (id === 'po/db-scoped') {
        await expect(child.bind(defineServiceContract(id, { scope: 'session' }), {})).rejects.toThrow(
          'Unauthorized provider',
        );
        expect(db.apply).not.toHaveBeenCalled();
        return;
      }
      await child.bind(defineServiceContract(id, { scope: 'session' }), {});
      expect(child.lookup(id)).toBeUndefined();
      expect(capture).toThrow('Shadowed database binding');
      await expect(pin.refresh(undefined)).rejects.toThrow('Shadowed database binding');
      expect(db.apply).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  },
);

it('inspects retained migration evidence for an ineligible replacement, but not an unused initial candidate', async () => {
  const feed = new MigrationFeed();
  provider(feed);
  const { entry, loadMigrations } = inventory();
  const next = scopePlugin(name);
  const { packages } = await loadServerPackages('session', {
    entries: [{ ...entry, scopes: ['session'] }],
    preset: 'other',
    activeLayers: [],
    retainCandidates: true,
    importer: async () => ({ default: next }),
  });
  const retained = packages[0]!;
  expect(retained.initiallyEligible).toBe(false);
  expect(retained.declaration.migrations).toBeUndefined();
  const admitted = [{ candidate: retained, ...unpack(retained) }];
  await feed.prepare(feed, 'session', new Map(), admitted, vi.fn());
  expect(loadMigrations).not.toHaveBeenCalled();
  const installed = new Map([[name, { plugin: scopePlugin(name), generation: undefined }]]);
  const batch = await feed.prepare(feed, 'session', installed, admitted, vi.fn());
  expect(loadMigrations).toHaveBeenCalledOnce();
  expect(batch.forward.has(name)).toBe(true);
});

it('revalidates after retirement and restores the previous build without SQL on dependency loss', async () => {
  const scope = await PoServerScope.open('host');
  const tag = defineServiceContract<number>('test/lost', { scope: 'host' });
  const started = vi.fn();
  try {
    const withdraw = await scope.bind(tag, 1);
    await scope.install([
      scopePlugin(
        name,
        () => {
          started();
          return withdraw;
        },
        { level: 'host' },
      ),
    ]);
    const db = provider(scope['migrations']);
    vi.spyOn(scope as unknown as { migrationReadiness(): typeof db.binding }, 'migrationReadiness').mockReturnValue(
      db.binding,
    );
    const { entry } = inventory();
    const { packages } = await loadServerPackages('host', {
      entries: [entry],
      preset: 'test',
      activeLayers: [],
      importer: async () => ({ default: scopePlugin(name, undefined, { level: 'host', inject: [tag] }) }),
    });
    const onPackageFailed = vi.fn();
    await scope.install(packages, { onPackageFailed });
    expect(onPackageFailed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'pre_sql_dependency_lost', previous: 'restored' }),
    );
    expect(started).toHaveBeenCalledTimes(2);
    expect(db.apply).not.toHaveBeenCalled();
  } finally {
    await scope.dispose();
  }
});

describe('one dialect of a split package', () => {
  const step = (checksum: string) => ({ version: 1, name: 'baseline', statements: ['SELECT 1'], checksum });
  const sha = { sqlite: 'a'.repeat(64), postgres: 'b'.repeat(64) };
  const model = (dialect: string) => ({ dialect, tables: () => ({}) });
  function split(dialect: 'sqlite' | 'postgres', changes: { migrations?: object; models?: object } = {}) {
    const { entry } = inventory();
    const artifacts = (name: 'sqlite' | 'postgres') => ({
      models: `./dist/models.${name}.mjs`,
      migrations: `./dist/migrations.${name}.mjs`,
      checksums: [sha[name]],
    });
    const loadModels = vi.fn(async () => ({ default: changes.models ?? { notes: model(dialect) } }));
    const pinned: LiveServerPackageEntry = {
      ...entry,
      migrations: {
        version: 2,
        namespaces: [{ prefix, dialects: ['sqlite', 'postgres'] }],
        models: [{ name: 'notes', contract: 'c'.repeat(64) }],
        dialects: { sqlite: artifacts('sqlite'), postgres: artifacts('postgres') },
      },
      loadMigrations: async () => ({
        default: [
          { ownerPackage: name, prefix, migrations: changes.migrations ?? { [dialect]: [step(sha[dialect])] } },
        ],
      }),
      loadModels,
    };
    return { pinned, loadModels };
  }

  it('merges sibling requirements and readmits model replacements without changing surviving owners', async () => {
    const feed = new MigrationFeed();
    const { pin, apply } = provider(feed);
    const first = {},
      second = {};
    const { pinned } = split('sqlite');
    const optional = await inspect(feed, { ...pinned, required: false }, false, first);
    await optional.verify(name);
    await optional.stage(name, pin);
    const original = optional.sources.get(name)!;
    expect(apply).toHaveBeenLastCalledWith([original]);
    const sibling = await inspect(feed, pinned, false, second);
    await sibling.verify(name);
    await sibling.stage(name, pin);
    expect(apply).toHaveBeenLastCalledWith([{ ...original, required: true }]);
    expect(original.required).toBe(false);
    const replacement = await inspect(feed, { ...split('sqlite').pinned, required: false }, true, first);
    await replacement.verify(name);
    await replacement.stage(name, pin);
    expect(apply).toHaveBeenLastCalledWith([{ ...replacement.sources.get(name), required: true }]);
    await feed.release(second);
    expect(apply).toHaveBeenLastCalledWith([replacement.sources.get(name)]);
    await feed.release(first);
    expect(apply).toHaveBeenLastCalledWith([]);
  });
  it.each(['sqlite', 'postgres'] as const)('admits only the %s history and models the host loaded', async (dialect) => {
    const { pinned, loadModels } = split(dialect);
    const { sources } = await inspect(new MigrationFeed(), pinned);
    const source = sources.get(name)!;
    expect(Object.keys(source.contributions[0]!.migrations)).toEqual([dialect]);
    expect(source.models).toMatchObject({ notes: { dialect } });
    expect(loadModels).toHaveBeenCalledOnce();
  });

  it.each<[string, Parameters<typeof split>[1], RegExp]>([
    [
      'another dialect beside the active one',
      { migrations: { sqlite: [step(sha.sqlite)], postgres: [step(sha.postgres)] } },
      /Migration module/,
    ],
    ['a checksum the manifest does not declare', { migrations: { sqlite: [step(sha.postgres)] } }, /Migration module/],
    ['a missing revision', { migrations: { sqlite: [] } }, /Migration module/],
    ['a missing model', { models: {} }, /Model module/],
    ['an undeclared model', { models: { notes: model('sqlite'), extra: model('sqlite') } }, /Model module/],
    ['a model for another dialect', { models: { notes: model('postgres') } }, /Model module/],
  ])('refuses %s', async (_, changes, message) => {
    await expect(inspect(new MigrationFeed(), split('sqlite', changes).pinned)).rejects.toThrow(message);
  });
});

it('shares one immutable applied composition across 100 sibling admissions and releases', async () => {
  const feed = new MigrationFeed();
  const { pin, apply, ready } = provider(feed);
  const { entry } = inventory();
  const scopes = Array.from({ length: 100 }, () => ({}));
  for (const scope of scopes) {
    const batch = await inspect(feed, entry, false, scope);
    await batch.verify(name);
    await batch.stage(name, pin);
  }
  expect(ready).toHaveBeenCalledTimes(100);
  for (const scope of scopes.slice(1)) await feed.release(scope);
  expect(new Set(apply.mock.calls.map((args) => args.at(0))).size).toBe(1);
  await feed.release(scopes[0]!);
  expect(apply).toHaveBeenLastCalledWith([]);
});
