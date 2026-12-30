import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createHistoryOwnership, historyOwnershipLockPath } from '@agimon-ai/po-host-node';
import { DURABLE_BACKGROUND_CONTEXT as BACKGROUND_CONTEXT } from '@agimon-ai/po-host-node';
import { openReadOnlyDurableStorage, openSqliteSessionStorage, sqliteSessionFile } from '@agimon-ai/po-host-node';
import { NodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { CURRENT_SQLITE_SCHEMA_VERSION, SQLITE_MIGRATIONS, SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import { afterEach, expect, it, vi } from 'vitest';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

it('continues across oversized entries in both directions without loading a whole transcript page', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-sqlite-page-'));
  directories.push(sessionsRoot);
  const opened = await openSqliteSessionStorage(
    { sessionsRoot, sessionId: 'page', historyOwnership: createHistoryOwnership() },
    BACKGROUND_CONTEXT,
  );
  try {
    await opened.session.commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      for (const content of ['first', 'x'.repeat(9 * 1024 * 1024), 'last']) {
        await tx.appendEntry(conversation.id, { kind: 'user', model: [{ role: 'user', content, timestamp: 100 }] });
      }
    }, BACKGROUND_CONTEXT);
    const conversationId = (await opened.storage.scanConversations({}, 1, undefined, BACKGROUND_CONTEXT)).items[0]!.id;
    for (const order of ['ascending', 'descending'] as const) {
      const query = { conversationId, order };
      const first = await opened.storage.scanEntries(query, 100, undefined, BACKGROUND_CONTEXT);
      const middle = await opened.storage.scanEntries(query, 100, first.next, BACKGROUND_CONTEXT);
      const last = await opened.storage.scanEntries(query, 100, middle.next, BACKGROUND_CONTEXT);
      expect([first, middle, last].map((page) => page.items.length)).toEqual([1, 1, 1]);
      expect(first.items[0]?.model?.[0]?.content).toBe(order === 'ascending' ? 'first' : 'last');
      expect(middle.items[0]?.model?.[0]?.content).toHaveLength(9 * 1024 * 1024);
      expect(last.items[0]?.model?.[0]?.content).toBe(order === 'ascending' ? 'last' : 'first');
      expect(last.next).toBeUndefined();
    }
  } finally {
    await opened.session.close(BACKGROUND_CONTEXT);
    await opened.historyLease.release();
  }
});

it('persists server entries, rejects a second writer, and reopens by session id', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-sqlite-'));
  directories.push(sessionsRoot);
  const options = {
    sessionsRoot,
    sessionId: 'test',
    historyOwnership: createHistoryOwnership(),
  };
  const first = await openSqliteSessionStorage(options, BACKGROUND_CONTEXT);
  try {
    await first.session.commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await tx.appendEntry(conversation.id, {
        kind: 'user',
        model: [{ role: 'user', content: 'durable', timestamp: 100 }],
      });
    }, BACKGROUND_CONTEXT);
    await expect(openSqliteSessionStorage(options, BACKGROUND_CONTEXT)).rejects.toThrow('lock');
  } finally {
    await first.session.close(BACKGROUND_CONTEXT);
    await first.historyLease.release();
  }
  const second = await openSqliteSessionStorage(options, BACKGROUND_CONTEXT);
  try {
    const conversations = await second.storage.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT);
    const entries = (
      await second.storage.scanEntries(
        { conversationId: conversations.items[0]!.id },
        10,
        undefined,
        BACKGROUND_CONTEXT,
      )
    ).items;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', model: [{ content: 'durable' }] });
    const header = await fs.readFile(sqliteSessionFile(sessionsRoot, 'test'));
    expect(header.subarray(0, 16).toString()).toBe('SQLite format 3\u0000');
  } finally {
    await second.session.close(BACKGROUND_CONTEXT);
    await second.historyLease.release();
  }
});

it('reopens durable SQLite history after its previous process left a valid dead-owner sidecar', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-sqlite-recovery-'));
  directories.push(sessionsRoot);
  const options = {
    sessionsRoot,
    sessionId: 'recovery',
    historyOwnership: createHistoryOwnership(),
  };
  const first = await openSqliteSessionStorage(options, BACKGROUND_CONTEXT);
  await first.session.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    await tx.appendEntry(conversation.id, {
      kind: 'user',
      model: [{ role: 'user', content: 'keep this', timestamp: 100 }],
    });
  }, BACKGROUND_CONTEXT);
  await first.session.close(BACKGROUND_CONTEXT);
  await first.historyLease.release();

  const lockPath = `${sqliteSessionFile(sessionsRoot, 'recovery')}.po-v4.lock`;
  await fs.writeFile(
    lockPath,
    JSON.stringify({
      version: 1,
      format: 'po-v4-history-ownership',
      pid: 99999999,
      sourcePath: await fs.realpath(sqliteSessionFile(sessionsRoot, 'recovery')),
      token: '0cc2f679-c8a9-4b5f-8137-d50372c0b623',
    }),
  );
  const realKill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === 99999999) throw Object.assign(new Error('owner exited'), { code: 'ESRCH' });
    return realKill(pid, signal);
  });
  const second = await openSqliteSessionStorage(options, BACKGROUND_CONTEXT);
  try {
    const conversations = await second.storage.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT);
    const entries = (
      await second.storage.scanEntries(
        { conversationId: conversations.items[0]!.id },
        10,
        undefined,
        BACKGROUND_CONTEXT,
      )
    ).items;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', model: [{ content: 'keep this' }] });
  } finally {
    await second.session.close(BACKGROUND_CONTEXT);
    await second.historyLease.release();
  }
  await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reopens the Phase 0 baseline store written before the Effect refactor', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-baseline-'));
  directories.push(sessionsRoot);
  await fs.cp(new URL('../../../../fixtures/durable-baseline', import.meta.url), sessionsRoot, { recursive: true });
  const reopened = await openSqliteSessionStorage(
    {
      sessionsRoot,
      sessionId: 'baseline',
      existing: true,
      historyOwnership: createHistoryOwnership(),
    },
    BACKGROUND_CONTEXT,
  );
  try {
    const conversations = await reopened.storage.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT);
    const entries = (
      await reopened.storage.scanEntries(
        { conversationId: conversations.items[0]!.id },
        10,
        undefined,
        BACKGROUND_CONTEXT,
      )
    ).items;
    expect(entries).toMatchObject([
      { kind: 'assistant', model: [{ content: [{ text: 'baseline answer' }] }] },
      { kind: 'user', model: [{ content: 'baseline question' }] },
    ]);
  } finally {
    await reopened.session.close(BACKGROUND_CONTEXT);
    await reopened.historyLease.release();
  }
});

it('rejects a file that is not durable storage without modifying it', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-legacy-'));
  directories.push(root);
  const options = {
    sessionsRoot: root,
    sessionId: 'old',
    historyOwnership: createHistoryOwnership(),
  };
  await fs.mkdir(path.join(root, 'durable-v1'));
  const freshPath = path.join(root, 'durable-v1', 'old.sqlite');
  await fs.writeFile(freshPath, 'not durable');
  await expect(openSqliteSessionStorage(options, BACKGROUND_CONTEXT)).rejects.toThrow();
  expect(await fs.readFile(freshPath, 'utf8')).toBe('not durable');
  await expect(fs.access(`${freshPath}.po-v4.lock`)).rejects.toThrow();
});

it('rejects a real legacy SQLite schema before opening a writable connection', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-legacy-sqlite-'));
  directories.push(root);
  await fs.mkdir(path.join(root, 'durable-v1'));
  const file = path.join(root, 'durable-v1', 'old.sqlite');
  const database = new DatabaseSync(file);
  database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('old')");
  database.close();
  const before = await fs.readFile(file);
  await expect(
    openSqliteSessionStorage(
      { sessionsRoot: root, sessionId: 'old', historyOwnership: createHistoryOwnership() },
      BACKGROUND_CONTEXT,
    ),
  ).rejects.toThrow('legacy');
  expect(await fs.readFile(file)).toEqual(before);
  expect(await fs.readdir(path.dirname(file))).toEqual(['old.sqlite']);
});

it('closes an active WAL reader without checkpointing the writer', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-reader-'));
  directories.push(sessionsRoot);
  const writer = await openSqliteSessionStorage(
    { sessionsRoot, sessionId: 'reader', historyOwnership: createHistoryOwnership() },
    BACKGROUND_CONTEXT,
  );
  try {
    const reader = await openReadOnlyDurableStorage(sqliteSessionFile(sessionsRoot, 'reader'));
    await reader.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT);
    await expect(reader.close(BACKGROUND_CONTEXT)).resolves.toBeUndefined();
    await expect(reader.close(BACKGROUND_CONTEXT)).resolves.toBeUndefined();
  } finally {
    await writer.session.close(BACKGROUND_CONTEXT);
    await writer.historyLease.release();
  }
});

it('rejects unsupported read-only schemas without rewriting the database', async () => {
  expect(CURRENT_SQLITE_SCHEMA_VERSION).toBe(5);
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-reader-schema-'));
  directories.push(sessionsRoot);
  const writer = await openSqliteSessionStorage(
    { sessionsRoot, sessionId: 'schema', historyOwnership: createHistoryOwnership() },
    BACKGROUND_CONTEXT,
  );
  await writer.session.close(BACKGROUND_CONTEXT);
  await writer.historyLease.release();
  const file = sqliteSessionFile(sessionsRoot, 'schema');
  const setVersion = (version: number) => {
    const database = new DatabaseSync(file);
    database.prepare('UPDATE durable_schema SET version = ? WHERE singleton = 1').run(version);
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    database.close();
  };
  setVersion(CURRENT_SQLITE_SCHEMA_VERSION + 1);
  await expect(openReadOnlyDurableStorage(file)).rejects.toThrow('newer Po');
  setVersion(2);
  const before = await fs.readFile(file);
  await expect(openReadOnlyDurableStorage(file)).rejects.toThrow('Unsupported');
  expect(await fs.readFile(file)).toEqual(before);
});
it('closes the native reader when storage initialization fails', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-reader-init-'));
  directories.push(sessionsRoot);
  const writer = await openSqliteSessionStorage(
    { sessionsRoot, sessionId: 'init', historyOwnership: createHistoryOwnership() },
    BACKGROUND_CONTEXT,
  );
  const failure = new Error('initialization failed');
  const close = vi.spyOn(DatabaseSync.prototype, 'close');
  vi.spyOn(SqliteStorage, 'open').mockRejectedValueOnce(failure);
  try {
    await expect(openReadOnlyDurableStorage(sqliteSessionFile(sessionsRoot, 'init'))).rejects.toBe(failure);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    await writer.session.close(BACKGROUND_CONTEXT);
    await writer.historyLease.release();
  }
});

it.each([false, true])(
  'cleans up failed writer initialization, retaining ownership if close fails (%s)',
  async (closeFails) => {
    const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-writer-init-'));
    directories.push(sessionsRoot);
    const sessionFile = path.join(sessionsRoot, 'durable-v1', 'failure.sqlite');
    const failure = new Error('writer initialization failed');
    const cleanupFailure = new Error('writer closure failed');
    let database: Parameters<typeof SqliteStorage.open>[0] | undefined;
    vi.spyOn(SqliteStorage, 'open').mockImplementationOnce(async (adapter) => {
      database = adapter;
      throw failure;
    });
    const close = vi.spyOn(NodeSqliteDatabase.prototype, 'close');
    if (closeFails) close.mockRejectedValueOnce(cleanupFailure);
    try {
      const opening = openSqliteSessionStorage(
        {
          sessionsRoot,
          sessionId: 'failure',
          historyOwnership: createHistoryOwnership(),
        },
        BACKGROUND_CONTEXT,
      );
      if (closeFails) await expect(opening).rejects.toMatchObject({ errors: [failure, cleanupFailure] });
      else await expect(opening).rejects.toBe(failure);
      expect(close).toHaveBeenCalledOnce();
      if (closeFails) await expect(fs.access(historyOwnershipLockPath(sessionFile))).resolves.toBeUndefined();
      else await expect(fs.access(historyOwnershipLockPath(sessionFile))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.restoreAllMocks();
      await database?.close();
    }
  },
);

it.each([3, 4])('keeps v%i history readable without writes and upgrades all stores on writer open', async (version) => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-upgrade-'));
  directories.push(sessionsRoot);
  const file = path.join(sessionsRoot, 'legacy.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec('CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER)');
  legacy.prepare('INSERT INTO durable_schema(singleton,version) VALUES (1,?)').run(version);
  for (const migration of SQLITE_MIGRATIONS.slice(0, version)) {
    for (const sql of migration.statements) legacy.exec(sql);
  }
  legacy.exec("INSERT INTO entries VALUES (1, 1, NULL, 1, '{}')");
  legacy.close();
  const before = await fs.readFile(file);
  const reader = await openReadOnlyDurableStorage(file);
  await reader.close(BACKGROUND_CONTEXT);
  expect(await fs.readFile(file)).toEqual(before);
  const native = new DatabaseSync(file);
  const writer = await SqliteStorage.open(new NodeSqliteDatabase(native));
  try {
    native.exec(`INSERT INTO people_journal VALUES ('event', 1, 'actor', 'private', 1, '{}');
      INSERT INTO human_attachments VALUES ('file', 'event', 'actor', 'key', '{}');
      INSERT INTO human_attachment_staging VALUES ('stage', 'actor', 'key', 123, '{}');
      INSERT INTO assistant_participation VALUES (1, 'off', 2, '{}');
      INSERT INTO access_epochs VALUES ('actor', 3)`);
    expect(() => native.exec("UPDATE assistant_participation SET state = 'unknown'")).toThrow();
    expect(() => native.exec('UPDATE access_epochs SET access_epoch = -1')).toThrow();
    expect(native.prepare('SELECT record FROM entries').all()).toEqual([{ record: '{}' }]);
    expect(native.prepare('SELECT version FROM durable_schema').get()).toEqual({ version: 5 });
  } finally {
    await writer.close(BACKGROUND_CONTEXT);
  }
});
