import { DatabaseSync } from 'node:sqlite';

import {
  createAccountVault,
  VAULT_ACCOUNT_VERSION,
  VaultError,
  type Vault,
  type VaultValue,
} from '@agimon-ai/po-vault';
import { createMemoryVault } from '@agimon-ai/po-vault/testing';
import { describe, expect, it } from 'vitest';

import {
  createVaultTable,
  purgeVault,
  vaultDelete,
  vaultGet,
  vaultList,
  vaultPut,
  vaultRequest,
  type VaultStoreContext,
  type VaultStoreResult,
} from '../src/composition/vaultStore';

// base64 of 32 bytes, the shape of PO_VAULT_KEY.
const KEY = Buffer.from('vault-store-test-key-0123456789a').toString('base64');
const OTHER_KEY = Buffer.from('vault-store-other-key-0123456789').toString('base64');

/** Durable Object SQL over an in-memory SQLite; `RETURNING` rows come back like `exec(...).toArray()`. */
function memorySql(): SqlStorage {
  const db = new DatabaseSync(':memory:');
  return {
    exec: (query: string, ...bindings: (string | number)[]) => {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  } as unknown as SqlStorage;
}

function store(sql: SqlStorage, org = 'org-a', secret: string | undefined = KEY): VaultStoreContext {
  createVaultTable(sql);
  return { sql, secret, org, assertActive: () => undefined };
}

/** The store as a `Vault`, rebuilding `VaultError(code)` the way the session-side binding does. */
function asVault(context: VaultStoreContext): Omit<Vault, 'withLock' | 'status'> {
  const unwrap = <T>(result: VaultStoreResult<T>): T => {
    if (!result.ok) throw new VaultError({ code: result.code });
    return result;
  };
  return {
    get: async (namespace, key) => unwrap(await vaultGet(context, namespace, key)).record,
    put: async (namespace, key, value, options) =>
      unwrap(await vaultPut(context, namespace, key, value, options)).record,
    delete: async (namespace, key, options) => {
      unwrap(await vaultDelete(context, namespace, key, options));
    },
    list: async () => unwrap(await vaultList(context)).entries,
  };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'ok';
  } catch (error) {
    return error instanceof VaultError ? error.code : 'other';
  }
}

describe('org vault store', () => {
  it('round-trips a value and keeps only ciphertext in SQL', async () => {
    const sql = memorySql();
    const vault = asVault(store(sql));
    const value: VaultValue = { token: 'secret-token-value', scopes: ['a', 'b'] };
    const written = await vault.put('mcp.secret', 'server/Authorization', value);
    expect(written).toMatchObject({ value, revision: 1 });
    expect(await vault.get('mcp.secret', 'server/Authorization')).toEqual(written);
    expect(await vault.get('mcp.secret', 'missing')).toBeUndefined();
    expect(JSON.stringify(sql.exec('SELECT * FROM vault_entries').toArray())).not.toContain('secret-token-value');
  });

  it('distinguishes corrupt ciphertext from a missing key, and keeps the row', async () => {
    const sql = memorySql();
    await asVault(store(sql)).put('ns', 'k', 'value');
    expect(await vaultGet(store(sql, 'org-a', OTHER_KEY), 'ns', 'k')).toEqual({ ok: false, code: 'corrupt' });
    expect(await vaultGet({ ...store(sql), secret: undefined }, 'ns', 'k')).toEqual({ ok: false, code: 'unavailable' });
    expect(await vaultPut(store(sql, 'org-a', 'short'), 'ns', 'k', 'v')).toEqual({ ok: false, code: 'unavailable' });
    // The AAD names the org, so a row copied into another org's object won't open there.
    expect(await vaultGet(store(sql, 'org-b'), 'ns', 'k')).toEqual({ ok: false, code: 'corrupt' });
    // Tampering with the stored bytes fails the open too.
    const other = memorySql();
    await asVault(store(other)).put('ns', 'k', 'value');
    const [row] = other.exec<{ wrapped: string }>('SELECT wrapped FROM vault_entries').toArray();
    sql.exec('UPDATE vault_entries SET wrapped = ?', row!.wrapped);
    expect(await vaultGet(store(sql), 'ns', 'k')).toEqual({ ok: false, code: 'corrupt' });
    expect(sql.exec('SELECT key FROM vault_entries').toArray()).toHaveLength(1);
  });

  it('validates before any I/O', async () => {
    const sql = memorySql();
    const context = { ...store(sql), secret: undefined };
    expect(await vaultGet(context, 'Bad Namespace', 'k')).toEqual({ ok: false, code: 'invalid' });
    expect(await vaultPut(context, 'ns', 'k', 'v', { expectRevision: 0 })).toEqual({ ok: false, code: 'invalid' });
    expect(await vaultPut(context, 'ns', 'k', Number.NaN)).toEqual({ ok: false, code: 'invalid' });
    expect(await vaultDelete(context, 'ns', '', {})).toEqual({ ok: false, code: 'invalid' });
  });

  it('matches createMemoryVault on revisions and conflicts', async () => {
    const memory = createMemoryVault();
    const sealed = asVault(store(memorySql()));
    const steps: ((vault: Omit<Vault, 'withLock' | 'status'>) => Promise<unknown>)[] = [
      (v) => v.put('ns', 'k', 'one', { expectRevision: null }),
      (v) => v.put('ns', 'k', 'again', { expectRevision: null }),
      (v) => v.put('ns', 'k', 'two'),
      (v) => v.put('ns', 'k', 'stale', { expectRevision: 1 }),
      (v) => v.put('ns', 'k', 'three', { expectRevision: 2 }),
      (v) => v.get('ns', 'k'),
      (v) => v.delete('ns', 'k', { expectRevision: 2 }),
      (v) => v.delete('ns', 'k', { expectRevision: 3 }),
      (v) => v.get('ns', 'k'),
      (v) => v.delete('ns', 'k', { expectRevision: 1 }),
      (v) => v.put('ns', 'k', 'fresh', { expectRevision: 1 }),
      (v) => v.put('ns', 'k', 'fresh'),
      (v) => v.delete('ns', 'k'),
      (v) => v.delete('ns', 'k'),
    ];
    const shape = async (vault: Omit<Vault, 'withLock' | 'status'>, step: (typeof steps)[number]) => {
      try {
        const result = (await step(vault)) as { value: unknown; revision: number } | undefined;
        return result === undefined ? 'none' : { value: result.value, revision: result.revision };
      } catch (error) {
        return error instanceof VaultError ? error.code : 'other';
      }
    };
    for (const step of steps) expect(await shape(sealed, step)).toEqual(await shape(memory, step));
  });

  it('writes nothing when the org is purged while sealing', async () => {
    const sql = memorySql();
    const context = {
      ...store(sql),
      assertActive: () => {
        throw new Error('Organization deleted');
      },
    };
    expect(await codeOf(asVault(context).put('ns', 'k', 'v'))).toBe('unavailable');
    expect(sql.exec('SELECT key FROM vault_entries').toArray()).toHaveLength(0);
  });

  it('purge removes every entry', async () => {
    const sql = memorySql();
    const vault = asVault(store(sql));
    await vault.put('ns', 'a', 1);
    await vault.put('other', 'b', 2);
    purgeVault(sql);
    expect(sql.exec('SELECT key FROM vault_entries').toArray()).toHaveLength(0);
    expect(await vault.get('ns', 'a')).toBeUndefined();
  });

  it('lists names and revisions in createMemoryVault order, never a value, and needs the key', async () => {
    const sql = memorySql();
    const vault = asVault(store(sql));
    const memory = createMemoryVault();
    for (const target of [vault, memory]) {
      await target.put('zeta', 'a', 'secret-zeta');
      await target.put('alpha', 'b', 'secret-alpha');
      await target.put('alpha', 'a', 'secret-alpha-a');
      await target.put('alpha', 'a', 'secret-alpha-a2');
    }
    const names = (entries: { namespace: string; key: string; revision: number }[]) =>
      entries.map(({ namespace, key, revision }) => ({ namespace, key, revision }));
    const listed = await vault.list();
    expect(names(listed)).toEqual([
      { namespace: 'alpha', key: 'a', revision: 2 },
      { namespace: 'alpha', key: 'b', revision: 1 },
      { namespace: 'zeta', key: 'a', revision: 1 },
    ]);
    expect(names(listed)).toEqual(names(await memory.list()));
    expect(JSON.stringify(listed)).not.toContain('secret');
    expect(await vaultList({ ...store(sql), secret: undefined })).toEqual({ ok: false, code: 'unavailable' });
  });
});

describe('member vault store', () => {
  const member = (sql: SqlStorage, key: string) => ({ ...store(sql), member: key });

  it('keeps each member apart from the org and from each other, and a moved row never opens', async () => {
    const sql = memorySql();
    const org = asVault(store(sql));
    const ada = asVault(member(sql, 'ada-key'));
    const bob = asVault(member(sql, 'bob-key'));
    await org.put('ns', 'k', 'org-value');
    await ada.put('ns', 'k', 'ada-value');
    expect((await org.get('ns', 'k'))?.value).toBe('org-value');
    expect((await ada.get('ns', 'k'))?.value).toBe('ada-value');
    expect(await bob.get('ns', 'k')).toBeUndefined();
    expect(await bob.list()).toEqual([]);
    expect((await ada.list()).map(({ namespace, key }) => `${namespace}/${key}`)).toEqual(['ns/k']);
    expect((await org.list()).map(({ namespace, key }) => `${namespace}/${key}`)).toEqual(['ns/k']);
    // Ada's sealed row copied to Bob, or into the org's table, does not open there.
    sql.exec("UPDATE member_vault_entries SET member = 'bob-key' WHERE member = 'ada-key'");
    expect(await vaultGet(member(sql, 'bob-key'), 'ns', 'k')).toEqual({ ok: false, code: 'corrupt' });
    const [row] = sql.exec('SELECT wrapped, sealed FROM member_vault_entries').toArray() as {
      wrapped: string;
      sealed: string;
    }[];
    sql.exec('UPDATE vault_entries SET wrapped = ?, sealed = ?', row!.wrapped, row!.sealed);
    expect(await vaultGet(store(sql), 'ns', 'k')).toEqual({ ok: false, code: 'corrupt' });
    expect(JSON.stringify(sql.exec('SELECT * FROM member_vault_entries').toArray())).not.toContain('ada-value');
  });

  it('applies revisions and deletes within the member only, and an org purge drops members too', async () => {
    const sql = memorySql();
    const ada = asVault(member(sql, 'ada-key'));
    const bob = asVault(member(sql, 'bob-key'));
    const first = await ada.put('ns', 'k', 'one', { expectRevision: null });
    await bob.put('ns', 'k', 'bob', { expectRevision: null });
    expect(await codeOf(ada.put('ns', 'k', 'again', { expectRevision: null }))).toBe('conflict');
    expect((await ada.put('ns', 'k', 'two', { expectRevision: first.revision })).revision).toBe(2);
    expect(await codeOf(ada.delete('ns', 'k', { expectRevision: 1 }))).toBe('conflict');
    await ada.delete('ns', 'k', { expectRevision: 2 });
    expect(await ada.get('ns', 'k')).toBeUndefined();
    expect((await bob.get('ns', 'k'))?.value).toBe('bob');
    purgeVault(sql);
    expect(await bob.list()).toEqual([]);
  });
});

describe('account leases', () => {
  const base = { version: VAULT_ACCOUNT_VERSION, namespace: 'mcp.oauth', key: 'service', holderId: 'test-holder' };
  it('rechecks the membership fence before deleting a private secret', async () => {
    const context = { ...store(memorySql()), member: 'team:v2.ada.1' };
    await vaultPut(context, base.namespace, base.key, 'original');
    const result = await vaultDelete({ ...context, canCommit: async () => false }, base.namespace, base.key);
    expect(result).toEqual({ ok: false, code: 'denied' });
    expect(await vaultGet(context, base.namespace, base.key)).toMatchObject({ record: { value: 'original' } });
  });

  it.each(['vault.put', 'vault.lease'] as const)(
    'refuses %s when membership is revoked while sealing',
    async (operation) => {
      const sql = memorySql();
      const context = { ...store(sql), caller: 'host-a' };
      const { version, namespace, key } = base;
      await vaultPut(context, namespace, key, 'original');
      const write = { version, namespace, key, value: 'replacement', expectRevision: 1 };
      let member = true;
      const host = { ...context, canCommit: async () => member };
      let pending;
      if (operation === 'vault.put') {
        pending = vaultRequest(host, operation, write);
      } else {
        const acquired = await vaultRequest(host, operation, { ...base, action: 'acquire' });
        if (!acquired.ok || !acquired.lease) throw new Error('lease refused');
        pending = vaultRequest(host, operation, { ...base, ...write, action: 'commit', fence: acquired.lease.fence });
      }
      member = false;
      expect(await pending).toEqual({ ok: false, code: 'denied' });
      expect(await vaultGet(context, namespace, key)).toMatchObject({ record: { revision: 1, value: 'original' } });
    },
  );

  it('rejects old versions, unknown operations, wrong callers and expired fences without mutating secrets', async () => {
    const sql = memorySql();
    const a = { ...store(sql), caller: 'host-a' };
    const b = { ...a, caller: 'host-b' };
    await vaultPut(a, base.namespace, base.key, 'original');
    const legacy = { namespace: base.namespace, key: base.key };
    expect(await vaultRequest(a, 'vault.get', legacy)).toMatchObject({ code: 'unsupported' });
    expect(await vaultRequest(a, 'vault.get', { ...legacy, key: 'missing' })).toMatchObject({ code: 'unsupported' });
    expect(await vaultRequest(a, 'vault.get', { ...legacy, namespace: '@work:mcp.oauth' })).toMatchObject({
      code: 'unsupported',
    });
    expect(await vaultRequest(a, 'vault.put', { ...legacy, value: 'bypass' })).toMatchObject({ code: 'unsupported' });
    expect(await vaultRequest(a, 'vault.delete', { ...base, version: 1 })).toMatchObject({ code: 'unsupported' });
    expect(await vaultRequest(a, 'vault.unknown' as never, base)).toMatchObject({ code: 'unsupported' });
    const acquired = await vaultRequest(a, 'vault.lease', { ...base, action: 'acquire' });
    if (!acquired.ok || !acquired.lease) throw new Error('lease refused');
    const bound = { ...base, fence: acquired.lease.fence };
    for (const action of ['renew', 'release', 'commit', 'remove', 'redeem'] as const) {
      expect(await vaultRequest(b, 'vault.lease', { ...bound, action, value: 'x', expectRevision: 1 })).toMatchObject({
        code: 'denied',
      });
    }
    expect(await vaultRequest(a, 'vault.lease', { ...bound, holderId: 'wrong', action: 'renew' })).toMatchObject({
      code: 'denied',
    });
    expect(await vaultRequest(a, 'vault.lease', { ...bound, action: 'renew' })).toMatchObject({
      ok: true,
      lease: { fence: bound.fence },
    });
    expect(await vaultDelete(a, base.namespace, base.key)).toMatchObject({ code: 'locked' });
    expect(await vaultRequest(b, 'vault.lease', { ...base, action: 'acquire' })).toMatchObject({ code: 'locked' });
    expect(
      await vaultRequest({ ...b, member: 'private' }, 'vault.lease', { ...base, action: 'acquire' }),
    ).toMatchObject({ ok: true });
    expect(await vaultRequest(a, 'vault.lease', { ...bound, action: 'redeem', expectRevision: 1 })).toMatchObject({
      ok: true,
    });
    sql.exec('UPDATE vault_leases SET expires=0');
    const commit = { ...bound, action: 'commit' as const, expectRevision: 1, value: 'late' };
    expect(await vaultRequest(a, 'vault.lease', commit)).toMatchObject({ code: 'expired' });
    const next = await vaultRequest(b, 'vault.lease', { ...base, action: 'acquire' });
    if (!next.ok || !next.lease) throw new Error('lease refused');
    expect(await vaultRequest(a, 'vault.lease', commit)).toMatchObject({ code: 'denied' });
    expect(
      await vaultRequest(b, 'vault.lease', { ...base, action: 'redeem', expectRevision: 1, fence: next.lease.fence }),
    ).toMatchObject({ code: 'uncertain' });
    expect(await vaultGet(a, base.namespace, base.key)).toMatchObject({ record: { value: 'original' } });
    purgeVault(sql);
    expect(sql.exec('SELECT * FROM vault_leases').toArray()).toEqual([]);
  });
  it('retains quarantine across release and restart until explicit replacement; fences CAS and removal', async () => {
    const sql = memorySql();
    const client = (caller: string) =>
      createAccountVault((operation, input) => vaultRequest({ ...store(sql), caller }, operation, input));
    const a = client('a');
    const { namespace, key } = base;
    await a.put(namespace, key, 'first');
    await expect(
      a.withLease!(namespace, key, async (lease) => {
        await lease.beginRedemption(1);
        throw new Error('lost response');
      }),
    ).rejects.toThrow('lost response');
    const b = client('b');
    await expect(b.withLease!(namespace, key, (lease) => lease.beginRedemption(1))).rejects.toMatchObject({
      code: 'uncertain',
    });
    await b.withLease!(namespace, key, (lease) => lease.commit('new login', 1));
    await a.withLease!(namespace, key, async (lease) => {
      await expect(lease.beginRedemption(1)).rejects.toMatchObject({ code: 'conflict' });
      await lease.beginRedemption(2);
      await expect(lease.commit('stale', 1)).rejects.toMatchObject({ code: 'conflict' });
      await lease.commit('rotated', 2);
    });
    await b.withLease!(namespace, key, (lease) => lease.remove(3));
    expect(await a.get(namespace, key)).toBeUndefined();
  });

  it('isolates member partitions from each other and from the org vault, and refuses rows copied across partitions', async () => {
    const sql = memorySql();
    const orgCtx = { ...store(sql), caller: 'host-a' };
    const memberA = { ...store(sql), member: 'member-a-key', caller: 'host-a' };
    const memberB = { ...store(sql), member: 'member-b-key', caller: 'host-b' };

    expect(await vaultPut(orgCtx, 'secrets', 'SHARED', 'org-secret')).toMatchObject({ ok: true });
    expect(await vaultPut(memberA, 'secrets', 'PERSONAL', 'alice-secret')).toMatchObject({ ok: true });
    expect(await vaultPut(memberB, 'secrets', 'PERSONAL', 'bob-secret')).toMatchObject({ ok: true });

    // Member A cannot read Member B, and org vault ops stay unchanged and isolated.
    expect(await vaultGet(memberA, 'secrets', 'PERSONAL')).toMatchObject({
      ok: true,
      record: { value: 'alice-secret' },
    });
    expect(await vaultGet(memberB, 'secrets', 'PERSONAL')).toMatchObject({ ok: true, record: { value: 'bob-secret' } });
    expect(await vaultGet(memberA, 'secrets', 'SHARED')).toEqual({ ok: true, record: undefined });
    expect(await vaultGet(orgCtx, 'secrets', 'SHARED')).toMatchObject({ ok: true, record: { value: 'org-secret' } });
    expect(await vaultGet(orgCtx, 'secrets', 'PERSONAL')).toEqual({ ok: true, record: undefined });
    expect(await vaultList(memberA)).toMatchObject({ ok: true, entries: [{ namespace: 'secrets', key: 'PERSONAL' }] });
    expect(await vaultList(orgCtx)).toMatchObject({ ok: true, entries: [{ namespace: 'secrets', key: 'SHARED' }] });

    // Copying member B's ciphertext row into member A's partition fails AAD verification.
    const bobRow = sql
      .exec<{ revision: number; updated_at: number; wrapped: string; sealed: string }>(
        'SELECT revision, updated_at, wrapped, sealed FROM member_vault_entries WHERE member = ? AND namespace = ? AND key = ?',
        'member-b-key',
        'secrets',
        'PERSONAL',
      )
      .toArray()[0]!;
    sql.exec(
      'INSERT INTO member_vault_entries (member, namespace, key, revision, updated_at, wrapped, sealed) VALUES (?, ?, ?, ?, ?, ?, ?)',
      'member-a-key',
      'secrets',
      'STOLEN',
      bobRow.revision,
      bobRow.updated_at,
      bobRow.wrapped,
      bobRow.sealed,
    );
    expect(await vaultGet(memberA, 'secrets', 'STOLEN')).toEqual({ ok: false, code: 'corrupt' });

    // Copying a member ciphertext row into the org table also fails AAD verification.
    sql.exec(
      'INSERT INTO vault_entries (namespace, key, revision, updated_at, wrapped, sealed) VALUES (?, ?, ?, ?, ?, ?)',
      'secrets',
      'STOLEN',
      bobRow.revision,
      bobRow.updated_at,
      bobRow.wrapped,
      bobRow.sealed,
    );
    expect(await vaultGet(orgCtx, 'secrets', 'STOLEN')).toEqual({ ok: false, code: 'corrupt' });
  });
});
