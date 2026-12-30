import { randomUUID } from 'node:crypto';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import type { PoDbAdapterService } from '@agimon-ai/po-contract/db';
import { makePlatform } from '@agimon-ai/po-core/platform';
import { openPostgresSessionStores } from '@agimon-ai/po-host-node';
import { acquireSessionLease, PostgresStorage, releaseSessionLease } from '@agimon-ai/po-persist';
import { createRequestReceipts } from '@agimon-ai/po-session/history';
import { makeHostRuntime } from 'virtual:po-host-entry';
import { expect, it } from 'vitest';

import { selectHostDbAdapter } from '../../src/builders/server/databaseAdapter';

async function collect<T>(stream: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const value of stream) values.push(value);
  return values;
}

const url = process.env.PO_TEST_POSTGRES_URL;

it.skipIf(!url)('persists session and independent receipt histories across host restarts', async () => {
  const schema = 'test_sessions_' + randomUUID().replaceAll('-', '');
  async function adapter(): Promise<PoDbAdapterService> {
    const selected = await selectHostDbAdapter(
      { adapter: 'postgres' },
      {
        environment: { PO_DATABASE_URL: url },
        poDbDirectory: '/unused',
        readSecretFile: async () => {
          throw new Error('Unexpected file read');
        },
      },
    );
    if (!selected) throw new Error('Expected Postgres');
    return {
      ...selected,
      open(target, ctx) {
        expect(target).toEqual({ kind: 'remote', schema: 'po_sessions' });
        return selected.open({ kind: 'remote', schema }, ctx);
      },
    };
  }
  const request = {
    namespace: 'voice.admission',
    activationId: 'activation',
    requestId: 'request',
    fingerprint: 'a'.repeat(64),
    destination: 'host/session',
    transactionId: 'route',
  };
  const sessionId = 'request_receipts';
  const target = { kind: 'remote', schema: 'po_sessions' } as const;
  try {
    {
      await using host = await openPostgresSessionStores(await adapter());
      const runtime = makeHostRuntime({ sessions: host.sessions });
      try {
        const platform = await runtime.runPromise(makePlatform);
        expect(platform.sessions).toBe(host.sessions);
        const writer = await platform.sessions.open({ sessionId }, context);
        await writer.assertWritable();
      } finally {
        await runtime.dispose();
      }
      await using competitor = await openPostgresSessionStores(await adapter());
      await expect(competitor.sessions.openExclusiveExisting!(sessionId, context)).rejects.toThrow(/another writer/u);
      expect(await competitor.sessions.remove!(sessionId, context)).toBe('busy');
      const receipts = createRequestReceipts({ storage: host.receipts });
      expect((await receipts.receipts.reserve(request)).kind).toBe('reserved');
      await receipts.close();
      expect((await host.sessions.list(context)).map((row) => row.sessionId)).toEqual([sessionId]);
      // Host shutdown also drains unreleased writers.
    }
    const next = await adapter();
    await using restarted = await openPostgresSessionStores(next);
    const receipts = createRequestReceipts({ storage: restarted.receipts });
    expect((await receipts.receipts.reserve(request)).kind).toBe('existing');
    await receipts.close();
    const resumed = await restarted.sessions.open({ sessionId, existing: true }, context);
    await resumed.release(context);
    const reader = await restarted.sessions.openReadOnly(sessionId, context);
    const db = await next.open(target, context);
    try {
      const lease = await acquireSessionLease(db, 'copy', { ownerId: randomUUID(), ttlMs: 30000 });
      const copy = await PostgresStorage.open(db, { sessionId: 'copy', lease });
      const source = reader as PostgresStorage;
      await copy.importSnapshot(await source.exportSnapshot());
      const original = await source.exportSnapshot();
      const roundTrip = await copy.exportSnapshot();
      expect(roundTrip.nextId).toBe(original.nextId);
      expect(roundTrip.nextSeq).toBe(original.nextSeq);
      expect(await collect(roundTrip.chunks)).toEqual(await collect(original.chunks));
      await expect(copy.importSnapshot(await source.exportSnapshot())).rejects.toThrow(/empty store/u);
      const sequences: number[] = [];
      const result = await copy.commit(
        [[{ type: 'conversation', value: { id: await copy.mintId() } }]],
        (_, seq) => sequences.push(seq),
        context,
      );
      expect(result).toEqual({ kind: 'stored', stored: 1 });
      expect(sequences).toEqual([original.nextSeq]);
      expect(await copy.exportSnapshot()).toMatchObject({ nextSeq: original.nextSeq + 1, nextId: original.nextId + 1 });
      await copy.close(context);
      await releaseSessionLease(db, lease);
    } finally {
      await reader.close(context);
      await db.close();
    }
    expect(await restarted.sessions.remove!('copy', context)).toBe('removed');
    expect(await restarted.sessions.remove!(sessionId, context)).toBe('removed');
    await expect(restarted.sessions.openExclusiveExisting!(sessionId, context)).rejects.toThrow(/not found/u);
    expect(await restarted.sessions.list(context)).toEqual([]);
    expect((await restarted.receipts.list(context)).map((row) => row.sessionId)).toEqual([sessionId]);
    expect(await restarted.receipts.remove!(sessionId, context)).toBe('removed');
    expect(await restarted.receipts.list(context)).toEqual([]);
  } finally {
    const db = await (await adapter()).open(target, context);
    try {
      await db.exec('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await db.close();
    }
  }
});
