import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  NewerSchemaError,
  UnsupportedSchemaError,
  createSession,
  type ConversationId,
  type DocumentCreate,
  type DocumentId,
  type SubmissionId,
} from '@agimon-ai/po-agent';
import { registerStorageConformance } from '@agimon-ai/po-agent/testing';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import { describe, expect, it, vi } from 'vitest';

import { openNodeSqliteDatabase } from '../src/services/sqliteNode';

registerStorageConformance({ describe, expect, it }, 'SqliteStorage', async (use) => {
  const storage = await SqliteStorage.open(await openNodeSqliteDatabase(':memory:'));
  try {
    await use(storage);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
});

it('omits large display payloads from context without changing paged history', async () => {
  const storage = await SqliteStorage.open(await openNodeSqliteDatabase(':memory:'));
  const ctx = BACKGROUND_CONTEXT;
  try {
    const data = { payload: 'x'.repeat(8_000_000) };
    const conversationId = await createSession(storage).commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await tx.appendEntry(id, { kind: 'display', data });
      return id;
    }, ctx);
    for (const order of ['ascending', 'descending'] as const) {
      const page = await storage.scanEntries({ conversationId, order, projection: 'context' }, 1, undefined, ctx);
      expect(page.items[0]).not.toHaveProperty('data');
      expect(page.strippedEntryIds).toEqual([page.items[0]?.id]);
    }
    const full = await storage.scanEntries({ conversationId }, 1, undefined, ctx);
    expect(full.items[0]?.data).toEqual(data);
  } finally {
    await storage.close(ctx);
  }
});

it('pages only system-order inputs without changing normal history or losing mixed messages and edits', async () => {
  const storage = await SqliteStorage.open(await openNodeSqliteDatabase(':memory:'));
  const ctx = BACKGROUND_CONTEXT;
  try {
    const user = { role: 'user', content: 'large'.repeat(10000), timestamp: 1 } as const;
    const system = { role: 'system', content: '', timestamp: 2, sections: { first: 'text' } } as const;
    const conversationId = await createSession(storage).commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      const first = await tx.appendEntry(id, { kind: 'text', model: [user], data: { payload: user.content } });
      await tx.appendEntry(id, { kind: 'mixed', model: [user, system] });
      await tx.appendEntry(id, { kind: 'system', model: [system] });
      await tx.appendEntry(id, { kind: 'edit', edits: [{ target: first.id, action: 'replace', messages: [system] }] });
      return id;
    }, ctx);
    const query = { conversationId, projection: 'context', systemOrderOnly: true } as const;
    const first = await storage.scanEntries(query, 2, undefined, ctx);
    expect(first.items.map((item) => item.kind)).toEqual(['edit', 'system']);
    expect(first.items[0]?.edits?.[0]?.messages).toEqual([system]);
    expect(first.items[1]?.model).toEqual([system]);
    const second = await storage.scanEntries(query, 2, first.next, ctx);
    expect(second.items[0]?.model).toEqual([user, system]);
    expect(second.items[1]).toEqual({ kind: 'text', conversationId, id: expect.any(Number) });
    const ascending = await storage.scanEntries({ ...query, order: 'ascending' }, 4, undefined, ctx);
    expect(ascending.items).toEqual([...first.items, ...second.items].reverse());
    const full = await storage.scanEntries({ conversationId, order: 'ascending' }, 1, undefined, ctx);
    expect(full.items[0]).toMatchObject({ model: [user], data: { payload: user.content } });
  } finally {
    await storage.close(ctx);
  }
});

describe('SqliteStorage schema guard', () => {
  it.each([
    [1, UnsupportedSchemaError],
    [2, UnsupportedSchemaError],
    [6, NewerSchemaError],
  ])('refuses stored schema v%i without writing', async (version, error) => {
    const file = join(mkdtempSync(join(tmpdir(), 'po-persist-guard-')), 'session.sqlite');
    const db = await openNodeSqliteDatabase(file);
    await db.exec('CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL)');
    await db.run('INSERT INTO durable_schema (singleton, version) VALUES (1, ?)', version);
    await expect(SqliteStorage.open(db)).rejects.toBeInstanceOf(error);
    const reopened = await openNodeSqliteDatabase(file);
    expect(await reopened.all('SELECT name FROM sqlite_master')).toEqual([{ name: 'durable_schema' }]);
    expect(await reopened.get('SELECT version FROM durable_schema')).toEqual({ version });
    await reopened.close();
  });
});

it('reads many submissions in one query, in order, with duplicates and misses', async () => {
  const db = await openNodeSqliteDatabase(':memory:');
  const storage = await SqliteStorage.open(db);
  try {
    const [a, b] = await createSession(storage).commit(async (tx) => {
      const { id: conversationId } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      const create = async (requestId: string) =>
        (await tx.createSubmission({ conversationId, requestId, type: 'input', status: 'queued' } as never)).id;
      return [await create('a'), await create('b')];
    }, BACKGROUND_CONTEXT);
    const all = vi.spyOn(db, 'all');
    const missing = 999_999 as SubmissionId;
    const records = await storage.submissions([b!, missing, a!, b!], BACKGROUND_CONTEXT);
    expect(records.map((record) => record?.requestId)).toEqual(['b', undefined, 'a', 'b']);
    expect(all).toHaveBeenCalledTimes(1);
    expect(await storage.submissions([], BACKGROUND_CONTEXT)).toEqual([]);
    expect(all).toHaveBeenCalledTimes(1);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
});

it.each(['missing source', 'missing base', 'driver error'] as const)(
  'handles a copy with %s after flushing the prefix',
  async (failure) => {
    const db = await openNodeSqliteDatabase(':memory:');
    const storage = await SqliteStorage.open(db);
    const context = BACKGROUND_CONTEXT;
    try {
      const rootId = await storage.mintId<ConversationId>();
      const prefixId = await storage.mintId<ConversationId>();
      const sourceId = await storage.mintId<DocumentId>();
      const copyId = await storage.mintId<DocumentId>();
      const source: DocumentCreate = {
        id: sourceId,
        kind: 'batch.copy',
        scope: { kind: 'conversation', conversationId: rootId },
        history: 'rewindable',
        fork: 'asOf',
      };
      if (failure !== 'missing source') {
        await storage.commit(
          [
            [
              { type: 'conversation', value: { id: rootId } },
              {
                type: 'document.create',
                record: source,
                content: { kind: 'base', version: 1, value: {} },
              },
            ],
          ],
          () => {},
          context,
        );
        await db.exec(failure === 'missing base' ? 'DELETE FROM document_revisions' : 'DROP TABLE document_revisions');
      }
      const receive = vi.fn();
      const committed = storage.commit(
        [
          [{ type: 'conversation', value: { id: prefixId } }],
          [
            {
              type: 'document.copy',
              record: { ...source, id: copyId, scope: { kind: 'conversation', conversationId: prefixId } },
              source: { id: sourceId, at: 'current' },
            },
          ],
        ],
        receive,
        context,
      );
      const message = `Document copy ${copyId} was rejected`;
      if (failure === 'missing source') {
        await expect(committed).resolves.toMatchObject({
          kind: 'refused',
          stored: 1,
          refused: {
            message,
            cause: { message: `Fork source document ${sourceId} cannot be read` },
          },
        });
        expect(receive).toHaveBeenCalledTimes(1);
        expect(await storage.conversation(prefixId, context)).toBeDefined();
      } else {
        await expect(committed).rejects.toMatchObject({
          message,
          cause: {
            message:
              failure === 'missing base'
                ? `Document ${sourceId} is missing a required base`
                : 'no such table: document_revisions',
          },
        });
        expect(receive).not.toHaveBeenCalled();
        expect(await storage.conversation(prefixId, context)).toBeUndefined();
      }
    } finally {
      await storage.close(context);
    }
  },
);
