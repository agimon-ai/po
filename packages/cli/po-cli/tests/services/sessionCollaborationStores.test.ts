import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import {
  POSTGRES_SESSIONS_SCHEMA,
  migratePostgresSessionSchema,
  acquireSessionLease,
  PostgresStorage,
  collaborationStoresFor,
  releaseSessionLease,
  createCollaborationStores,
} from '@agimon-ai/po-persist';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

it('round-trips PostgreSQL receipts through SQLite by all three keys and fences pruning by session lease', async () => {
  const db = await openPgliteConnection({ schema: POSTGRES_SESSIONS_SCHEMA });
  try {
    await migratePostgresSessionSchema(db);
    const open = async (sessionId: string) => {
      const lease = await acquireSessionLease(db, sessionId, { ownerId: 'writer', ttlMs: 60000 });
      return { lease, store: await PostgresStorage.open(db, { sessionId, lease }) };
    };
    const source = await open('source');
    const target = await open('target');
    const conversationId = await source.store.mintId<Parameters<PostgresStorage['conversation']>[0]>();
    const writes = Array.from({ length: 321 }, (_, i) => ({
      type: 'promptReceipt.upsert' as const,
      value: {
        orgId: `org-${Math.floor(i / 200)}`,
        actorId: `actor-${Math.floor(i / 100) % 2}`,
        opId: String(i % 100),
        conversationId,
        requestDigest: `digest-${i}`,
        kind: 'input',
        submissionId: null,
        heldId: 'held',
        state: 'held',
        outcomeJson: null,
        createdAtMs: 1,
        updatedAtMs: 2,
        expiresAtMs: 100,
      },
    }));
    await source.store.commit(
      [[{ type: 'conversation', value: { id: conversationId } }, ...writes]],
      () => undefined,
      BACKGROUND_CONTEXT,
    );
    const first = writes[0]!.value;
    expect(await target.store.promptReceipt(first, BACKGROUND_CONTEXT)).toBeUndefined();
    const collect = async (store: SqliteStorage | PostgresStorage) => {
      const snapshot = await store.exportSnapshot();
      const chunks = [];
      for await (const chunk of snapshot.chunks) chunks.push(chunk);
      return { ...snapshot, chunks };
    };
    const snapshot = await collect(source.store);
    expect(
      snapshot.chunks.filter((chunk) => chunk.table === 'promptOpReceipts').map((chunk) => chunk.rows.length),
    ).toEqual([256, 65]);
    const sqlite = await SqliteStorage.open(await openNodeSqliteDatabase(':memory:'));
    try {
      await sqlite.importSnapshot(await source.store.exportSnapshot());
      await target.store.importSnapshot(await sqlite.exportSnapshot());
      expect(await collect(sqlite)).toStrictEqual(snapshot);
      expect(await collect(target.store)).toStrictEqual(snapshot);
      await expect(target.store.importSnapshot(await sqlite.exportSnapshot())).rejects.toMatchObject({
        reason: 'not-empty',
      });
    } finally {
      await sqlite.close(BACKGROUND_CONTEXT);
    }
    expect(await source.store.prunePromptReceipts(100)).toBe(100);
    expect((await source.store.exportSnapshot()).nextSeq).toBe(snapshot.nextSeq + 1);
    expect(await source.store.promptReceipt(first, BACKGROUND_CONTEXT)).toBeUndefined();
    expect(await target.store.promptReceipt(first, BACKGROUND_CONTEXT)).toEqual(first);
    await releaseSessionLease(db, target.lease);
    await expect(target.store.prunePromptReceipts(100)).rejects.toThrow();
  } finally {
    await db.close();
  }
}, 30000);
it('isolates PostgreSQL collaboration by session and fences stale writers', async () => {
  const db = await openPgliteConnection({ schema: POSTGRES_SESSIONS_SCHEMA });
  try {
    await migratePostgresSessionSchema(db);
    const lease = await acquireSessionLease(db, 'room', { ownerId: 'writer', ttlMs: 60000 });
    const storage = await PostgresStorage.open(db, { sessionId: 'room', lease });
    const stores = collaborationStoresFor(storage, 'room')!;
    const run = Effect.runPromise;
    const access = { sessionId: 'room', actorId: 'author', accessEpoch: 0 };
    await run(stores.participation.compareAndSet(access, 0, 'pending-off', ['first']));
    await run(stores.participation.holdInternal(['second']));
    expect(await run(stores.participation.read(access))).toEqual({
      state: 'pending-off',
      revision: 2,
      heldIds: ['first', 'second'],
    });
    expect(await run(Effect.flip(stores.participation.compareAndSet(access, 1, 'on')))).toMatchObject({
      code: 'conflict',
    });
    const bytes = new Uint8Array([0, 255]);
    const { stagedId } = await run(
      stores.staging.stage(access, {
        fileName: 'private',
        mediaType: 'application/octet-stream',
        destination: 'people_only',
        bytes,
      }),
    );
    const message = {
      body: 'private',
      clientRequestId: 'req',
      payloadDigest: 'digest',
      stagedIds: [stagedId],
      expiresAt: Date.now() + 60000,
    };
    const event = await run(stores.journal.append(access, message));
    expect(await run(stores.journal.append(access, message))).toEqual(event);
    expect(await run(stores.journal.receipt(access, 'req'))).toEqual({
      eventId: event.eventId,
      expiresAt: message.expiresAt,
    });
    expect((await run(stores.attachments.read(access, event.attachmentIds[0]!))).bytes).toEqual(bytes);
    expect(await run(stores.epochs.advance('room', 'author'))).toBe(1);
    expect(await run(Effect.flip(stores.journal.get(access, event.eventId)))).toMatchObject({ code: 'access_revoked' });
    expect(collaborationStoresFor(storage, 'other')).toBeUndefined();
    await db.run("INSERT INTO sessions(session_id,next_id,next_seq,created_at,updated_at) VALUES ('other',2,1,1,1)");
    const other = createCollaborationStores(db, 'other');
    expect(await Effect.runPromise(other.participation.readInternal())).toEqual({
      state: 'on',
      revision: 0,
      heldIds: [],
    });
    expect(
      await Effect.runPromise(
        other.journal.page({ sessionId: 'other', actorId: 'author', accessEpoch: 0 }, { limit: 5 }),
      ),
    ).toEqual([]);
    await releaseSessionLease(db, lease);
    expect(await Effect.runPromise(Effect.flip(stores.participation.holdInternal(['x'])))).toMatchObject({
      code: 'unavailable',
    });
  } finally {
    await db.close();
  }
}, 30000);
