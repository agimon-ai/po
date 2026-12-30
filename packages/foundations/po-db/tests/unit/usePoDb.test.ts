import { describe, expect, it, vi } from 'vitest';

import { PO_DB_SCOPED_CONTRACT, PO_DB_STATUS_CONTRACT } from '../../src/schemas/contracts';
import { createTestPoDb } from '../../src/services/testPoDb';
import { usePoDb } from '../../src/services/usePoDb';
import { namespaceFactory, scopedNamespace } from '../../src/services/usePoDb/scoped';

/** A scope stub that lets a test drive what `follow` sees. */
function fakeScope() {
  const bindings = new Map<unknown, unknown>();
  const followers = new Map<unknown, (value: unknown) => (() => void) | void>();
  const cleanups = new Map<unknown, (() => void) | void>();
  const owned: (() => unknown)[] = [];
  return {
    scope: {
      owner: { packageName: 'retry' },
      resolve: (contract: unknown) => bindings.get(contract),
      follow: (contract: unknown, attach: (value: unknown) => (() => void) | void) => {
        followers.set(contract, attach);
        return () => cleanups.get(contract)?.();
      },
      own: (cleanup: () => unknown) => owned.push(cleanup),
    } as never,
    emit(contract: unknown, value: unknown) {
      cleanups.get(contract)?.();
      bindings.set(contract, value);
      cleanups.set(contract, followers.get(contract)?.(value));
    },
    withdraw(contract: unknown) {
      cleanups.get(contract)?.();
      cleanups.delete(contract);
      bindings.delete(contract);
    },
    settle: () => Promise.all(owned.map((cleanup) => cleanup())),
  };
}

describe('createTestPoDb', () => {
  it('wraps an open SQLite facade or connection', async () => {
    const base = await createTestPoDb();
    const overFacade = await createTestPoDb(base.database);
    const overConnection = await createTestPoDb(base.connection);
    expect(await overFacade.database.get('SELECT 1 AS one')).toEqual({ one: 1 });
    expect(overConnection.dialect).toBe('sqlite');
    await base.close();
  });
});

describe('usePoDb', () => {
  it('reports denied scope access instead of waiting for a grant after ready', () => {
    const harness = fakeScope();
    const onUnavailable = vi.fn();
    const onBind = vi.fn();
    usePoDb(harness.scope, { onBind, onUnavailable });
    harness.emit(PO_DB_STATUS_CONTRACT, { status: 'ready' });
    expect(onUnavailable).toHaveBeenCalledWith('po/db access denied for retry', undefined);
    expect(onBind).not.toHaveBeenCalled();
  });
  it('reports a failed migration and retries it on the next binding', async () => {
    const db = await createTestPoDb();
    const harness = fakeScope();
    const onUnavailable = vi.fn();
    const onBind = vi.fn();
    usePoDb(harness.scope, { onBind, onUnavailable });
    harness.emit(PO_DB_SCOPED_CONTRACT, Promise.reject(new Error('migration failed')));
    await vi.waitFor(() =>
      expect(onUnavailable).toHaveBeenCalledWith('po/db migration for retry failed', expect.anything()),
    );
    expect(onBind).not.toHaveBeenCalled();
    harness.emit(PO_DB_SCOPED_CONTRACT, namespaceFactory(db, async () => {})('retry'));
    await vi.waitFor(() => expect(onBind).toHaveBeenCalledOnce());
    harness.emit(PO_DB_STATUS_CONTRACT, { status: 'ready' });
    harness.withdraw(PO_DB_SCOPED_CONTRACT);
    await harness.settle();
    await db.close();
  });

  it('skips a binding withdrawn before it finished, and reports a failing teardown', async () => {
    const db = await createTestPoDb();
    const harness = fakeScope();
    const onUnavailable = vi.fn();
    const teardown = vi.fn(() => {
      throw new Error('teardown broke');
    });
    const onBind = vi.fn(() => teardown);
    usePoDb(harness.scope, { onBind, onUnavailable });
    harness.emit(PO_DB_SCOPED_CONTRACT, namespaceFactory(db, async () => {})('retry'));
    harness.withdraw(PO_DB_SCOPED_CONTRACT);
    await harness.settle();
    expect(onBind).not.toHaveBeenCalled();
    harness.emit(PO_DB_SCOPED_CONTRACT, namespaceFactory(db, async () => {})('retry'));
    await vi.waitFor(() => expect(onBind).toHaveBeenCalledOnce());
    harness.withdraw(PO_DB_SCOPED_CONTRACT);
    await harness.settle();
    expect(onUnavailable).toHaveBeenCalledWith('po/db teardown for retry failed', expect.any(Error));
    await db.close();
  });
});

it('shares state across mounts but isolates keys, admitted prefixes and database instances', async () => {
  const db = await createTestPoDb();
  const other = await createTestPoDb();
  try {
    const mount = namespaceFactory(db, async () => {});
    const first = await mount('workflow');
    const init = vi.fn(() => new Map());
    const state = first.sharedState('activations', init);
    const raw = db.namespace(first.prefix, { ownerPackage: 'workflow' });
    expect(scopedNamespace(raw, db).sharedState('activations', init)).toBe(state);
    expect(scopedNamespace(raw).sharedState('activations', init)).toBe(state);
    expect((await mount('workflow')).sharedState('activations', init)).toBe(state);
    expect(init).toHaveBeenCalledOnce();
    expect(first.sharedState('other', init)).not.toBe(state);
    expect((await mount('calendar')).sharedState('activations', init)).not.toBe(state);
    expect((await namespaceFactory(other, async () => {})('workflow')).sharedState('activations', init)).not.toBe(
      state,
    );
  } finally {
    await db.close();
    await other.close();
  }
});

it('accepts only active environment transactions for vault retirement', async () => {
  const db = await createTestPoDb();
  try {
    const mount = namespaceFactory(db, async () => {});
    const catalog = await mount('@agimon-ai/po-environment');
    const vault = await mount('@agimon-ai/po-vault');
    const check = vault.verifyVaultRetirement!;
    await db.connection.exec(
      'CREATE TABLE ' + vault.prefix + '_meta(name TEXT); CREATE TABLE ' + vault.prefix + '_entries(namespace TEXT)',
    );
    expect(await check(catalog, 'env')).toBe(false);
    const expired = await catalog.transaction(async (tx) => {
      expect(await check(tx, 'env')).toBe(true);
      return tx;
    });
    expect(await check(expired, 'env')).toBe(false);
    await db.connection.run('INSERT INTO ' + vault.prefix + '_entries VALUES (?)', '@env:key');
    expect(await catalog.transaction((tx) => check(tx, 'env'))).toBe(false);
    expect(await vault.transaction((tx) => check(tx, 'other'))).toBe(false);
  } finally {
    await db.close();
  }
});

it('shares the final scoped transaction between withdrawal and database shutdown', async () => {
  const db = await createTestPoDb();
  try {
    const mount = namespaceFactory(db, async () => {});
    const namespace = await mount('workflow');
    const writes: string[] = [];
    const finish = namespace.onClose!(async (tx) => {
      writes.push(tx.prefix);
    });
    await mount.close();
    expect(writes).toEqual([namespace.prefix]);
    await finish();
    expect(writes).toEqual([namespace.prefix]);
  } finally {
    await db.close();
  }
});
