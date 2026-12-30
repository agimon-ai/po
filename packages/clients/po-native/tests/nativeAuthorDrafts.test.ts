import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ openDatabaseAsync: vi.fn() }));
vi.mock('expo-sqlite', () => ({ openDatabaseAsync: native.openDatabaseAsync }));

// Exercise the real shared identity parser without loading the dashboard's UI modules.
vi.mock(
  '@agimon-ai/po-web-dashboard/core',
  async () => import('../../../core/po-web-dashboard/src/web/lib/hostIdentity'),
);

import {
  createNativeAuthorDraftStore,
  loadNativeAuthorDraft,
  saveNativeAuthorDraft,
  type NativeAuthorDraftDatabase,
} from '../src/services/nativeAuthorDrafts';

const HOST = '11111111-1111-4111-8111-111111111111';
const OTHER_HOST = '22222222-2222-4222-8222-222222222222';
const SESSION = `${HOST}/session`;
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  databases.push(sqlite);
  let failWrite = false;
  let transactions = 0;
  const adapter: NativeAuthorDraftDatabase = {
    async execAsync(sql) {
      sqlite.exec(sql);
    },
    async getFirstAsync<T>(sql: string, ...params: string[]): Promise<T | null> {
      return (sqlite.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    async runAsync(sql, ...params) {
      const result = sqlite.prepare(sql).run(...params);
      if (failWrite) throw new Error('injected write failure');
      return result;
    },
    async withExclusiveTransactionAsync(run) {
      transactions += 1;
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        await run(adapter);
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const open = vi.fn(async () => adapter);
  return {
    store: createNativeAuthorDraftStore(open),
    sqlite,
    adapter,
    open,
    failWrites: (fail: boolean) => {
      failWrite = fail;
    },
    transactions: () => transactions,
  };
}

describe('native Author draft storage', () => {
  it('opens only the fixed app database through the exported Promise APIs', async () => {
    const { adapter } = setup();
    native.openDatabaseAsync.mockResolvedValue(adapter);
    const saving = saveNativeAuthorDraft(HOST, SESSION, '/arbitrary/path', { notes: 'unsent' });
    expect(saving).toBeInstanceOf(Promise);
    await expect(saving).resolves.toBeUndefined();
    const loading = loadNativeAuthorDraft(HOST, SESSION, '/arbitrary/path');
    expect(loading).toBeInstanceOf(Promise);
    await expect(loading).resolves.toEqual({ notes: 'unsent' });
    expect(native.openDatabaseAsync).toHaveBeenCalledExactlyOnceWith('po-author-drafts-v1.db');
  });

  it('restores detached JSON across service instances without opening any filesystem paths', async () => {
    const { store, adapter, open } = setup();
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, '/missing')).toBeNull();
    const value = { notes: [{ text: 'unsent', position: null }], flags: [true, 2] };
    const saving = store.saveNativeAuthorDraft(HOST, SESSION, '../../opaque.sql', value);
    value.notes[0].text = 'mutated';
    await saving;
    const restored = await store.loadNativeAuthorDraft(HOST, SESSION, '../../opaque.sql');
    expect(restored).toEqual({ notes: [{ text: 'unsent', position: null }], flags: [true, 2] });
    (restored as { notes: { text: string }[] }).notes[0].text = 'changed again';
    const reopened = createNativeAuthorDraftStore(async () => adapter);
    expect(await reopened.loadNativeAuthorDraft(HOST, SESSION, '../../opaque.sql')).not.toEqual(restored);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('quarantines legacy drafts and separates route partitions', async () => {
    const { store, sqlite } = setup();
    await store.saveNativeAuthorDraft(HOST, SESSION, 'path', 'secret', 'relay:1');
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'path', 'relay:2')).toBeNull();
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'path')).toBeNull();
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'path', 'relay:1')).toBe('secret');
    sqlite
      .prepare('UPDATE native_author_drafts_v1 SET scope=?')
      .run(JSON.stringify(['po.author.drafts.v1', HOST, SESSION]));
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'path')).toBeNull();
  });
  it('isolates host, session and exact opaque path keys, including deletion', async () => {
    const { store } = setup();
    const keys = [
      [HOST, SESSION, 'a'],
      [HOST, `${HOST}/other`, 'a'],
      [OTHER_HOST, `${OTHER_HOST}/session`, 'a'],
      [HOST, SESSION, 'a/b'],
      [HOST, `${HOST}/session/a`, 'b'],
      [HOST, SESSION, "a' OR 1=1 --"],
      [HOST, SESSION, '📝/notes'],
    ] as const;
    for (const [index, key] of keys.entries()) await store.saveNativeAuthorDraft(key[0], key[1], key[2], { index });
    await store.saveNativeAuthorDraft(...keys[0], null);
    await store.saveNativeAuthorDraft(HOST, SESSION, 'absent', null);
    expect(await store.loadNativeAuthorDraft(...keys[0])).toBeNull();
    for (const [index, key] of keys.entries()) {
      if (index) expect(await store.loadNativeAuthorDraft(key[0], key[1], key[2])).toEqual({ index });
    }
  });

  it('enforces the 64 KiB UTF-8 JSON byte limit, preserving previous data on rejection', async () => {
    const { store } = setup();
    const exact = 'x'.repeat(64 * 1024 - 2); // JSON quotes count toward the limit.
    await store.saveNativeAuthorDraft(HOST, SESSION, 'doc', exact);
    await expect(store.saveNativeAuthorDraft(HOST, SESSION, 'doc', `${exact}x`)).rejects.toThrow('64 KiB');
    await expect(store.saveNativeAuthorDraft(HOST, SESSION, 'doc', 'é'.repeat(32768))).rejects.toThrow('64 KiB');
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'doc')).toBe(exact);
  });

  it('retains all 64 documents at 4 MiB, allows replacement and exact deletion, and never evicts', async () => {
    const { store, sqlite } = setup();
    const full = 'x'.repeat(64 * 1024 - 2);
    await Promise.all(
      Array.from({ length: 64 }, (_, index) => store.saveNativeAuthorDraft(HOST, SESSION, String(index), full)),
    );
    expect(
      sqlite.prepare('SELECT SUM(length(CAST(value AS BLOB))) AS bytes FROM native_author_drafts_v1').get()?.bytes,
    ).toBe(4 * 1024 * 1024);
    await expect(store.saveNativeAuthorDraft(HOST, SESSION, '65', 'new')).rejects.toThrow('limit reached');
    for (let index = 0; index < 64; index += 1)
      expect(await store.loadNativeAuthorDraft(HOST, SESSION, String(index))).toBe(full);
    await store.saveNativeAuthorDraft(HOST, SESSION, '0', { replaced: true });
    await store.saveNativeAuthorDraft(HOST, `${HOST}/other`, '65', 'other session');
    await store.saveNativeAuthorDraft(OTHER_HOST, `${OTHER_HOST}/session`, '65', 'other host');
    await store.saveNativeAuthorDraft(HOST, SESSION, '1', null);
    await store.saveNativeAuthorDraft(HOST, SESSION, '65', 'new');
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, '0')).toEqual({ replaced: true });
  });

  it('checks aggregate bytes inside the transaction, including oversized existing evidence', async () => {
    const { store, sqlite } = setup();
    await store.saveNativeAuthorDraft(HOST, SESSION, 'evidence', 'original');
    sqlite.prepare('UPDATE native_author_drafts_v1 SET value = ?').run('x'.repeat(4 * 1024 * 1024));
    await expect(store.saveNativeAuthorDraft(HOST, SESSION, 'new', 'x')).rejects.toThrow('limit reached');
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM native_author_drafts_v1').get()?.count).toBe(1);
    expect(sqlite.prepare('SELECT length(value) AS size FROM native_author_drafts_v1').get()?.size).toBe(
      4 * 1024 * 1024,
    );
  });

  it('serializes competing writes at the document boundary without losing accepted drafts', async () => {
    const { store } = setup();
    await Promise.all(
      Array.from({ length: 63 }, (_, index) => store.saveNativeAuthorDraft(HOST, SESSION, String(index), index)),
    );
    const results = await Promise.allSettled(
      ['a', 'b'].map((path) => store.saveNativeAuthorDraft(HOST, SESSION, path, path)),
    );
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'a')).toBe('a');
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'b')).toBeNull();
  });

  it('rolls back failed replacements/deletes and surfaces failures without poisoning the queue', async () => {
    const { store, failWrites, transactions } = setup();
    await store.saveNativeAuthorDraft(HOST, SESSION, 'doc', 'unsent');
    failWrites(true);
    await expect(store.saveNativeAuthorDraft(HOST, SESSION, 'doc', 'replacement')).rejects.toThrow('injected');
    await expect(store.saveNativeAuthorDraft(HOST, SESSION, 'doc', null)).rejects.toThrow('injected');
    expect(await store.loadNativeAuthorDraft(HOST, SESSION, 'doc')).toBe('unsent');
    failWrites(false);
    await store.saveNativeAuthorDraft(HOST, SESSION, 'another', false);
    expect(transactions()).toBe(4);
  });

  it.each(['{bad json', 'null', '1e999', JSON.stringify('x'.repeat(65536))])(
    'reports invalid stored evidence without clearing it: %s',
    async (text) => {
      const { store, sqlite } = setup();
      await store.saveNativeAuthorDraft(HOST, SESSION, 'doc', 'valid');
      sqlite.prepare('UPDATE native_author_drafts_v1 SET value = ?').run(text);
      await expect(store.loadNativeAuthorDraft(HOST, SESSION, 'doc')).rejects.toThrow('Unable to restore');
      expect(sqlite.prepare('SELECT value FROM native_author_drafts_v1').get()?.value).toBe(text);
    },
  );

  it('rejects non-JSON inputs instead of dropping or executing them', async () => {
    const { store, open } = setup();
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const getter = vi.fn(() => 'no');
    const invalid = [
      undefined,
      () => {},
      Symbol('x'),
      1n,
      NaN,
      Infinity,
      { a: undefined },
      [undefined],
      cyclic,
      new Date(),
      new Map(),
      { toJSON: getter },
      Object.defineProperty({}, 'x', { enumerable: true, get: getter }),
      Object.assign([], { length: 3, 0: 1, 2: 3 }),
      { [Symbol('hidden')]: 1 },
      Object.defineProperty({}, 'hidden', { value: 1 }),
    ];
    for (const value of invalid)
      await expect(store.saveNativeAuthorDraft(HOST, SESSION, 'doc', value)).rejects.toThrow();
    expect(getter).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('refuses missing/foreign/unqualified identities and invalid bounded key strings before DB access', async () => {
    const { store, open } = setup();
    const keys = [
      ['', SESSION, 'doc'],
      [HOST, 'session', 'doc'],
      [HOST, `${OTHER_HOST}/session`, 'doc'],
      ['guess', 'guess/session', 'doc'],
      [HOST, `${HOST}/`, 'doc'],
      [HOST, SESSION, ''],
      [HOST, `${HOST}/s\n`, 'doc'],
      [HOST, SESSION, 'a\u0000b'],
      [HOST, SESSION, 'a\u0085b'],
      [HOST, SESSION, '\ud800'],
      [HOST, SESSION, '\udfff'],
      [HOST, SESSION, 'x'.repeat(4097)],
      [HOST, `${HOST}/${'s'.repeat(1024)}`, 'doc'],
    ];
    for (const [host, session, path] of keys) {
      await expect(store.loadNativeAuthorDraft(host, session, path)).rejects.toThrow();
      await expect(store.saveNativeAuthorDraft(host, session, path, null)).rejects.toThrow();
    }
    await expect(loadNativeAuthorDraft(HOST, 'unqualified', 'doc')).rejects.toThrow();
    await expect(saveNativeAuthorDraft(HOST, 'unqualified', 'doc', null)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });

  it('surfaces database initialization/read failures without fabricating a missing draft', async () => {
    const broken = createNativeAuthorDraftStore(async () => {
      throw new Error('unavailable');
    });
    await expect(broken.loadNativeAuthorDraft(HOST, SESSION, 'doc')).rejects.toThrow('unavailable');
    const { store, sqlite } = setup();
    await store.saveNativeAuthorDraft(HOST, SESSION, 'doc', 1);
    sqlite.exec('DROP TABLE native_author_drafts_v1');
    await expect(store.loadNativeAuthorDraft(HOST, SESSION, 'doc')).rejects.toThrow();
  });

  it('retries a failed database open on the next call instead of failing until restart', async () => {
    const { adapter } = setup();
    const open = vi
      .fn<() => Promise<typeof adapter>>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(adapter);
    const store = createNativeAuthorDraftStore(open);
    await expect(store.loadNativeAuthorDraft(HOST, SESSION, 'doc')).rejects.toThrow('unavailable');
    await expect(store.loadNativeAuthorDraft(HOST, SESSION, 'doc')).resolves.toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
  });
});
