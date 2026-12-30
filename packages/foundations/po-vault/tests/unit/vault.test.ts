import contributions from '../../generated/migrations';
const [migration] = contributions;
import { afterEach, describe, expect, it } from 'vitest';

import { VaultError } from '../../src/dataTypes/VaultError';
import { createMemoryVault } from '../../src/services/memoryVault';
import type { Vault } from '../../src/services/vault/type';
import { vaultAddress, vaultSource } from '../../src/services/vaultRules';
import { createHarness, type Harness } from '../support/vaultHarness';

const SECRET = 'sk-live-0123456789abcdef';
const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

it('maps legacy addresses in place and keeps overrides disjoint', () => {
  const key = '@work:secrets';
  expect(vaultAddress('default', 'secrets', key)).toEqual({ namespace: 'secrets', key });
  expect(vaultSource('secrets')).toEqual({ environmentId: 'default', namespace: 'secrets' });
  const work = vaultAddress('work', 'secrets', key);
  expect(work.namespace).not.toBe('secrets');
  expect(vaultSource(work.namespace)).toEqual({ environmentId: 'work', namespace: 'secrets' });
  expect(() => vaultAddress('default', work.namespace, key)).toThrow(VaultError);
  expect(() => vaultSource('@default:secrets')).toThrow(VaultError);
});
const implementations: [string, () => Promise<Vault>][] = [
  [
    'createVault on po-db',
    async () => {
      const harness = await createHarness();
      harnesses.push(harness);
      return harness.open();
    },
  ],
  ['createMemoryVault', async () => createMemoryVault()],
];

async function rejectsWith(promise: Promise<unknown>, code: VaultError['code']): Promise<VaultError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(VaultError);
  expect((error as VaultError).code).toBe(code);
  return error as VaultError;
}

describe.each(implementations)('%s', (_name, make) => {
  it('fences redemption, replacement and removal to one lifetime and revision', async () => {
    const vault = await make();
    const stale = await vault.withLease!('mcp.oauth', 'server', async (lease) => {
      expect(await lease.commit('first', null)).toMatchObject({ revision: 1 });
      await rejectsWith(lease.beginRedemption(2), 'conflict');
      await lease.beginRedemption(1);
      return lease;
    });
    await rejectsWith(stale.commit('late', 1), 'conflict');
    await rejectsWith(stale.remove(1), 'conflict');
    await vault.withLease!('mcp.oauth', 'server', async (lease) => {
      await rejectsWith(lease.beginRedemption(1), 'uncertain');
      await rejectsWith(lease.commit('stale', null), 'conflict');
      await rejectsWith(lease.remove(2), 'conflict');
      await lease.commit('new login', 1);
      await lease.beginRedemption(2);
      await lease.commit('rotated', 2);
      await lease.remove(3);
      const next = await lease.commit('recreated', null);
      expect(next.revision).toBeGreaterThan(3);
      await rejectsWith(lease.remove(1), 'conflict');
    });
    expect(await vault.get('mcp.oauth', 'server')).toMatchObject({ value: 'recreated' });
  });

  it('round-trips JSON values and reports absent entries', async () => {
    const vault = await make();
    expect(await vault.get('agiflow', 'global')).toBeUndefined();
    const value = { apiKey: SECRET, nested: [1, true, null, { a: 'b' }] };
    const written = await vault.put('agiflow', 'global', value);
    expect(written).toMatchObject({ value, revision: 1 });
    expect(typeof written.updatedAt).toBe('number');
    expect(await vault.get('agiflow', 'global')).toEqual(written);
    expect(await vault.get('agiflow', 'other')).toBeUndefined();
    expect(await vault.get('unsendbox', 'global')).toBeUndefined();
  });

  it('raises the revision by one on each put', async () => {
    const vault = await make();
    expect((await vault.put('mcp.oauth', 'user/a', 'one')).revision).toBe(1);
    expect((await vault.put('mcp.oauth', 'user/a', 'two')).revision).toBe(2);
    expect((await vault.put('mcp.oauth', 'user/a', 'three', { expectRevision: 2 })).revision).toBe(3);
    expect(await vault.get('mcp.oauth', 'user/a')).toMatchObject({ value: 'three', revision: 3 });
  });

  it('conflicts on expectRevision null when the entry exists, and creates it when it does not', async () => {
    const vault = await make();
    expect((await vault.put('agiflow', 'global', 1, { expectRevision: null })).revision).toBe(1);
    await rejectsWith(vault.put('agiflow', 'global', 2, { expectRevision: null }), 'conflict');
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: 1, revision: 1 });
  });

  it('conflicts on a stale expectRevision for put and delete', async () => {
    const vault = await make();
    await vault.put('agiflow', 'global', 'a');
    await vault.put('agiflow', 'global', 'b');
    await rejectsWith(vault.put('agiflow', 'global', 'c', { expectRevision: 1 }), 'conflict');
    await rejectsWith(vault.put('agiflow', 'missing', 'c', { expectRevision: 1 }), 'conflict');
    await rejectsWith(vault.delete('agiflow', 'global', { expectRevision: 1 }), 'conflict');
    expect(await vault.get('agiflow', 'global')).toMatchObject({ value: 'b', revision: 2 });
    await vault.delete('agiflow', 'global', { expectRevision: 2 });
    expect(await vault.get('agiflow', 'global')).toBeUndefined();
    await vault.delete('agiflow', 'global');
  });

  it.each([
    ['an uppercase namespace', 'Agiflow', 'k'],
    ['a namespace starting with a digit', '1agiflow', 'k'],
    ['a namespace over 64 characters', `a${'b'.repeat(64)}`, 'k'],
    ['an empty key', 'agiflow', ''],
    ['a key over 512 characters', 'agiflow', 'k'.repeat(513)],
    ['a key with a control character', 'agiflow', 'a\nb'],
    ['a key with a NUL', 'agiflow', 'a\0b'],
  ])('rejects %s', async (_case, namespace, key) => {
    const vault = await make();
    await rejectsWith(vault.get(namespace, key), 'invalid');
    await rejectsWith(vault.put(namespace, key, 'x'), 'invalid');
    await rejectsWith(vault.delete(namespace, key), 'invalid');
    await rejectsWith(
      vault.withLock(namespace, key, async () => 1),
      'invalid',
    );
  });

  it('accepts the longest valid names', async () => {
    const vault = await make();
    const namespace = `a${'b'.repeat(63)}`;
    const key = 'k'.repeat(512);
    await vault.put(namespace, key, 'v');
    expect(await vault.get(namespace, key)).toMatchObject({ value: 'v' });
  });

  it('rejects oversized and non-JSON values and bad revisions', async () => {
    const vault = await make();
    await rejectsWith(vault.put('agiflow', 'global', 'x'.repeat(64 * 1024)), 'invalid');
    await vault.put('agiflow', 'edge', 'x'.repeat(64 * 1024 - 2));
    await rejectsWith(vault.put('agiflow', 'global', Number.NaN), 'invalid');
    await rejectsWith(vault.put('agiflow', 'global', new Date() as never), 'invalid');
    await rejectsWith(vault.put('agiflow', 'global', undefined as never), 'invalid');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await rejectsWith(vault.put('agiflow', 'global', cyclic as never), 'invalid');
    await rejectsWith(vault.put('agiflow', 'global', 'x', { expectRevision: 0 }), 'invalid');
    await rejectsWith(vault.delete('agiflow', 'global', { expectRevision: 1.5 }), 'invalid');
  });

  it('never puts a key or a value in an error message', async () => {
    const vault = await make();
    await vault.put('agiflow', SECRET, SECRET);
    const errors = [
      await rejectsWith(vault.put('agiflow', SECRET, SECRET, { expectRevision: null }), 'conflict'),
      await rejectsWith(vault.put('agiflow', `${SECRET}\n`, SECRET), 'invalid'),
      await rejectsWith(vault.put('agiflow', SECRET, `${SECRET}${'x'.repeat(70_000)}`), 'invalid'),
    ];
    for (const error of errors) {
      expect(error.message).not.toContain(SECRET);
      expect(error.stack ?? '').not.toContain(SECRET);
      expect(error.cause).toBeUndefined();
    }
  });

  it('copies values in and out', async () => {
    const vault = await make();
    const value = { list: ['a'] };
    const written = await vault.put('agiflow', 'global', value);
    value.list.push('b');
    (written.value as { list: string[] }).list.push('c');
    expect((await vault.get('agiflow', 'global'))?.value).toEqual({ list: ['a'] });
  });

  it('runs withLock holders one at a time and returns the op result', async () => {
    const vault = await make();
    const order: string[] = [];
    const run = (label: string) =>
      vault.withLock('agiflow', 'global', async (signal) => {
        expect(signal.aborted).toBe(false);
        order.push(`start ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(`end ${label}`);
        return label;
      });
    expect(await Promise.all([run('a'), run('b')])).toEqual(['a', 'b']);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('releases the lock when the op throws, passing its error through', async () => {
    const vault = await make();
    const failure = new Error('op failed');
    await expect(
      vault.withLock('agiflow', 'global', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await vault.withLock('agiflow', 'global', async () => 'again')).toBe('again');
  });

  it('honours an already-aborted caller signal', async () => {
    const vault = await make();
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(vault.withLock('agiflow', 'global', async () => 1, controller.signal)).rejects.toThrow('stop');
  });
});

describe('createVault rows', () => {
  async function opened() {
    const harness = await createHarness();
    harnesses.push(harness);
    return { harness, vault: harness.open() };
  }

  it('rejects and preserves a row copied from another entry', async () => {
    const { harness, vault } = await opened();
    await vault.put('agiflow', 'a', 'secret a');
    await vault.put('agiflow', 'b', 'secret b');
    await harness.db.connection.run(
      `UPDATE ${migration.prefix}_entries SET (iv, tag, ciphertext) =
        (SELECT iv, tag, ciphertext FROM ${migration.prefix}_entries WHERE namespace = 'agiflow' AND key = 'a')
       WHERE namespace = 'agiflow' AND key = 'b'`,
    );
    await rejectsWith(vault.get('agiflow', 'b'), 'corrupt');
    await rejectsWith(vault.put('agiflow', 'b', 'overwrite'), 'corrupt');
    await rejectsWith(vault.delete('agiflow', 'b'), 'corrupt');
    expect(await harness.db.connection.get(`SELECT revision FROM ${migration.prefix}_entries WHERE key = 'b'`)).toEqual(
      {
        revision: 1,
      },
    );
    expect(await vault.get('agiflow', 'a')).toMatchObject({ value: 'secret a' });
  });

  it('stores no plaintext in the database', async () => {
    const { harness, vault } = await opened();
    await vault.put('agiflow', 'global', { apiKey: SECRET });
    const rows = await harness.db.connection.all<Record<string, unknown>>(`SELECT * FROM ${migration.prefix}_entries`);
    expect(JSON.stringify(rows.map((row) => Object.values(row).map(String)))).not.toContain(SECRET);
    for (const row of rows) expect(new TextDecoder().decode(row.ciphertext as Uint8Array)).not.toContain(SECRET);
  });

  it('maps a sqlite failure to unavailable with a generic message', async () => {
    const { harness, vault } = await opened();
    await vault.put('agiflow', 'global', 'v');
    await harness.db.connection.exec(`DROP TABLE ${migration.prefix}_entries`);
    const error = await rejectsWith(vault.get('agiflow', 'global'), 'unavailable');
    expect(error.message).toBe('The vault is unavailable.');
  });

  it('refuses withLock after close', async () => {
    const { vault } = await opened();
    vault.close();
    await rejectsWith(
      vault.withLock('agiflow', 'global', async () => 1),
      'unavailable',
    );
  });

  it('aborts the op signal when the lease is taken away, and times out a waiter', async () => {
    const { harness } = await opened();
    const vault = harness.open({ leaseTtlMs: 2_000, leaseRenewMs: 30, leaseWaitMs: 150 });
    let aborted: unknown;
    const holder = vault.withLock('agiflow', 'global', async (signal) => {
      await harness.db.connection.run(`UPDATE ${migration.prefix}_lease SET owner = 'someone else'`);
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      aborted = signal.reason;
    });
    await holder;
    expect(aborted).toBeInstanceOf(VaultError);
    // The stolen lease row is still live, so a new waiter gives up after leaseWaitMs.
    await rejectsWith(
      vault.withLock('agiflow', 'global', async () => 1),
      'unavailable',
    );
  });

  it('cannot renew an expired lease even if nobody took it over', async () => {
    const { harness } = await opened();
    let now = 1;
    const vault = harness.open({ now: () => now, leaseTtlMs: 100, leaseRenewMs: 10 });
    await vault.withLease!('mcp.oauth', 'a', async (lease) => {
      now += 100;
      await new Promise<void>((resolve) => lease.signal.addEventListener('abort', () => resolve(), { once: true }));
      await rejectsWith(lease.commit('late', null), 'conflict');
    });
    expect(await vault.get('mcp.oauth', 'a')).toBeUndefined();
  });

  it('checks expiry at mutation time and keeps the quarantine across handles', async () => {
    const { harness } = await opened();
    let now = 100;
    const options = { now: () => now, leaseTtlMs: 10 };
    const vault = harness.open(options);
    await vault.put('mcp.oauth', 'a', 'original');
    await vault.withLease!('mcp.oauth', 'a', async (lease) => {
      await lease.beginRedemption(1);
      now += 10;
      await rejectsWith(lease.commit('late', 1), 'conflict');
      await rejectsWith(lease.remove(1), 'conflict');
      await harness.open(options).withLease!('mcp.oauth', 'a', async (other) => {
        await rejectsWith(other.beginRedemption(1), 'uncertain');
        await rejectsWith(lease.commit('stolen', 1), 'conflict');
      });
    });
    expect(await vault.get('mcp.oauth', 'a')).toMatchObject({ revision: 1, value: 'original' });
  });

  it('takes over an expired lease', async () => {
    const { harness } = await opened();
    const vault = harness.open();
    await vault.get('agiflow', 'x');
    await harness.db.connection.run(
      `INSERT INTO ${migration.prefix}_lease (name, owner, expires_at) VALUES (?, 'dead', ?)`,
      'agiflow\0global',
      Date.now() - 1,
    );
    expect(await vault.withLock('agiflow', 'global', async () => 'taken')).toBe('taken');
    expect(await harness.db.connection.get(`SELECT * FROM ${migration.prefix}_lease`)).toBeUndefined();
  });
});
