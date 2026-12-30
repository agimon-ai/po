import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createSession,
  MemoryStorage,
  normalizeEntryMetadata,
  type ConversationId,
  type EntryId,
  type Storage,
  type StorageWrite,
} from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import type { SqliteDatabase, SqliteValue } from '@agimon-ai/po-contract/sqlite';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import {
  CHECKPOINT_DELTAS,
  createMetadataIndex,
  MAX_INDEX_BYTES,
  MAX_INDEX_ITEMS,
} from '../../../../../src/services/durableMetadataIndex';
import { createResumeSnapshots } from '../../../../../src/services/durableResumeSnapshots';

const encoder = new TextEncoder();
const tagged = (index: number, extra: Record<string, string> = {}) => ({
  tags: ['subagent:result', index % 2 === 0 ? 'mode:plan' : 'mode:help'],
  source: 'po-team',
  attrs: { runId: 'run-' + index, ...extra },
});

async function setup(backend: Storage = new MemoryStorage()) {
  const resume = createResumeSnapshots(backend);
  const indexed = createMetadataIndex(resume.storage);
  const session = createSession(indexed.storage);
  const lane = await session.commit((tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }), context);
  return { ...indexed, session, lane, backend };
}

/** Counts rows returned to SqliteStorage: one per \`get\` hit and one per \`all\` row. */
function counting(database: SqliteDatabase) {
  const counter = { rows: 0, statements: [] as string[] };
  const wrap = <T extends Omit<SqliteDatabase, 'transaction' | 'close'>>(target: T): T =>
    new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key, object) as unknown;
        if (typeof value !== 'function') return value;
        if (key === 'get')
          return async (sql: string, ...params: SqliteValue[]) => {
            const row = await (value as SqliteDatabase['get']).call(object, sql, ...params);
            if (row) counter.rows++;
            counter.statements.push(sql);
            return row;
          };
        if (key === 'all' || key === 'allRows')
          return async (sql: string, ...params: SqliteValue[]) => {
            const rows = (await (value as SqliteDatabase['all']).call(object, sql, ...params)) as unknown[];
            counter.rows += rows.length;
            counter.statements.push(sql);
            return rows;
          };
        if (key === 'transaction')
          return (callback: (tx: SqliteDatabase) => Promise<unknown>) =>
            (value as SqliteDatabase['transaction']).call(object, (tx) => callback(wrap(tx as SqliteDatabase)));
        return (value as (...args: unknown[]) => unknown).bind(object);
      },
    });
  return { database: wrap(database), counter };
}

async function tempFile(name: string) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-metadata-index-'));
  return { file: path.join(directory, name), cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
}

describe('write-maintained entry metadata index', () => {
  it('indexes only tagged entries, atomically with their writes, and filters in memory', async () => {
    const { metadataIndex, session, lane } = await setup();
    try {
      const ids = await session.commit(async (tx) => {
        const a = await tx.appendEntry(lane.id, { kind: 'po.entry', metadata: tagged(0) });
        await tx.appendEntry(lane.id, { kind: 'pi.user', model: [{ role: 'user', content: 'plain', timestamp: 1 }] });
        const b = await tx.appendEntry(lane.id, { kind: 'subagent-notify', data: {}, metadata: tagged(1) });
        return [a.id, b.id];
      }, context);
      const read = await metadataIndex.read(lane.id, context);
      expect(read.truncated).toBe(false);
      expect(read.items.map((item) => item.seq)).toEqual(ids);
      expect(read.items[0]).toEqual({
        id: String(ids[0]),
        seq: ids[0],
        kind: 'po.entry',
        metadata: normalizeEntryMetadata(tagged(0)),
      });
      expect((await metadataIndex.read(lane.id, context, { tags: ['mode:plan'] })).items.map((i) => i.seq)).toEqual([
        ids[0],
      ]);
      expect((await metadataIndex.read(lane.id, context, { kinds: ['subagent-notify'] })).items).toHaveLength(1);
      expect(metadataIndex.hasCachedEntry(lane.id, ids[1]!)).toBe(true);
      expect(metadataIndex.hasCachedEntry(lane.id, ids[1]! + 1)).toBe(false);
      // A legacy or untagged conversation has an empty index without reading entries.
      const other = await session.commit((tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }), context);
      expect(await metadataIndex.read(other.id, context)).toEqual({ items: [], truncated: false });
    } finally {
      await session.close(context);
    }
  });

  it('serves warm reads without storage and keeps the cache unchanged when a commit is refused', async () => {
    const { metadataIndex, session, lane, backend } = await setup();
    try {
      await session.commit((tx) => tx.appendEntry(lane.id, { kind: 'note', metadata: tagged(0) }), context);
      await metadataIndex.read(lane.id, context);
      const find = vi.spyOn(backend, 'findDocument');
      const doc = vi.spyOn(backend, 'document');
      await metadataIndex.read(lane.id, context);
      await session.commit((tx) => tx.appendEntry(lane.id, { kind: 'note', metadata: tagged(1) }), context);
      expect((await metadataIndex.read(lane.id, context)).items).toHaveLength(2);
      // The resume snapshots below the index read their own documents; the index reads none.
      expect(find.mock.calls.filter(([address]) => address.kind === 'po.entry.metadata.index')).toEqual([]);
      expect(doc.mock.calls.length).toBe(find.mock.calls.length);
      find.mockRestore();
      doc.mockRestore();
      const id = await backend.mintId<EntryId>();
      const refused = await createMetadataIndex(backend).storage.commit(
        [
          [
            { type: 'entry', value: { id, conversationId: lane.id, kind: 'note', metadata: tagged(9) } },
            // The lane already exists, so the batch is refused as a whole.
            { type: 'conversation', value: { id: lane.id } },
          ] satisfies StorageWrite[],
        ],
        () => {},
        context,
      );
      expect(refused.stored).toBe(0);
      expect((await metadataIndex.read(lane.id, context)).items).toHaveLength(2);
    } finally {
      await session.close(context);
    }
  });

  it('copies a fork view trimmed to the fork point, including at an ancestor entry', async () => {
    const { metadataIndex, session, lane } = await setup();
    try {
      const [first, second] = await session.commit(async (tx) => {
        const a = await tx.appendEntry(lane.id, { kind: 'note', metadata: tagged(0) });
        const b = await tx.appendEntry(lane.id, { kind: 'note', metadata: tagged(1) });
        await tx.appendEntry(lane.id, { kind: 'note', metadata: tagged(2) });
        return [a.id, b.id];
      }, context);
      const child = await session.commit(
        (tx) => tx.forkConversation(lane.id, second!, { ownership: { kind: 'ownerless' } }),
        context,
      );
      expect((await metadataIndex.read(child.id, context)).items.map((item) => item.seq)).toEqual([first, second]);
      const own = await session.commit(
        (tx) => tx.appendEntry(child.id, { kind: 'note', metadata: tagged(3) }),
        context,
      );
      // Forking the child at an entry that lives in the root keeps only what the fork can see.
      const grandchild = await session.commit(
        (tx) => tx.forkConversation(child.id, first!, { ownership: { kind: 'ownerless' } }),
        context,
      );
      expect((await metadataIndex.read(grandchild.id, context)).items.map((item) => item.seq)).toEqual([first]);
      expect((await metadataIndex.read(child.id, context)).items.map((item) => item.seq)).toEqual([
        first,
        second,
        own.id,
      ]);
      expect((await metadataIndex.read(lane.id, context)).items).toHaveLength(3);
    } finally {
      await session.close(context);
    }
  });

  it('evicts to 75% of the byte cap with one base, never rewriting the base on every later write', async () => {
    const { metadataIndex, session, lane, backend } = await setup();
    const commit = vi.spyOn(backend, 'commit');
    try {
      const filler = 'x'.repeat(240);
      const big = (index: number) => ({
        tags: ['subagent:result'],
        source: 'po-team',
        attrs: Object.fromEntries(Array.from({ length: 7 }, (_, key) => ['k' + key, filler])),
        ...(index < 0 ? {} : {}),
      });
      const perItem = encoder.encode(JSON.stringify({ id: 100_000, kind: 'note', metadata: big(0) })).byteLength + 1;
      const toOverflow = Math.ceil(MAX_INDEX_BYTES / perItem) + 1;
      // Batch the prefill, but commit separately across eviction and the subsequent writes.
      const prefill = toOverflow - 20;
      await session.commit(async (tx) => {
        for (let index = 0; index < prefill; index++)
          await tx.appendEntry(lane.id, { kind: 'note', metadata: big(index) });
      }, context);
      for (let index = prefill; index < toOverflow + 20; index++)
        await session.commit((tx) => tx.appendEntry(lane.id, { kind: 'note', metadata: big(index) }), context);
      const read = await metadataIndex.read(lane.id, context);
      expect(read.truncated).toBe(true);
      const bytes = encoder.encode(
        JSON.stringify({
          items: read.items.map(({ seq, kind, metadata }) => ({ id: seq, kind, metadata })),
          truncated: true,
        }),
      ).byteLength;
      expect(bytes).toBeLessThan(MAX_INDEX_BYTES);
      const bases = commit.mock.calls
        .flatMap(([batches]) => batches.flat())
        .filter(
          (write) =>
            (write.type === 'document.change' || write.type === 'document.create') &&
            write.content.kind === 'base' &&
            'value' in write.content &&
            Array.isArray((write.content.value as { items?: unknown }).items),
        );
      // One create, one base per CHECKPOINT_DELTAS deltas, and a single eviction base: no thrash.
      expect(bases.length).toBeLessThanOrEqual(2 + Math.ceil((toOverflow + 20 - prefill) / (CHECKPOINT_DELTAS + 1)));
    } finally {
      commit.mockRestore();
      await session.close(context);
    }
  });

  it('caps the item count with the same hysteresis', async () => {
    const { metadataIndex, session, lane } = await setup();
    try {
      for (let start = 0; start < MAX_INDEX_ITEMS + 1; start += 512)
        await session.commit(async (tx) => {
          for (let index = start; index < Math.min(start + 512, MAX_INDEX_ITEMS + 1); index++)
            await tx.appendEntry(lane.id, { kind: 'n', metadata: { tags: ['t'] } });
        }, context);
      const read = await metadataIndex.read(lane.id, context);
      expect(read.truncated).toBe(true);
      expect(read.items.length).toBeLessThanOrEqual(Math.floor(MAX_INDEX_ITEMS * 0.75));
    } finally {
      await session.close(context);
    }
  });
});

describe('metadata index on SQLite', () => {
  it('keeps at most 17 revision rows after 100 tagged writes and reloads the same index cold', async () => {
    const { file, cleanup } = await tempFile('revisions.sqlite');
    try {
      const raw = await openNodeSqliteDatabase(file);
      const first = await setup(await SqliteStorage.open(raw));
      for (let index = 0; index < 100; index++)
        await first.session.commit(
          (tx) => tx.appendEntry(first.lane.id, { kind: 'note', metadata: tagged(index) }),
          context,
        );
      const warm = await first.metadataIndex.read(first.lane.id, context);
      const rows = await raw.all<{ count: number }>(
        "SELECT count(*) AS count FROM document_revisions WHERE kind = 'po.entry.metadata.index'",
      );
      expect(rows[0]!.count).toBeLessThanOrEqual(CHECKPOINT_DELTAS + 1);
      await first.session.close(context);
      const reopened = createMetadataIndex(await SqliteStorage.open(await openNodeSqliteDatabase(file)));
      const cold = await reopened.metadataIndex.read(first.lane.id, context);
      expect(cold).toEqual(warm);
      expect(cold.items).toHaveLength(100);
    } finally {
      await cleanup();
    }
  });

  it('reads the index and tagged entries of a 5,000-entry session within the row budget', async () => {
    const { file, cleanup } = await tempFile('rows.sqlite');
    try {
      const writer = await setup(await SqliteStorage.open(await openNodeSqliteDatabase(file)));
      const conversationId: ConversationId = writer.lane.id;
      const taggedIds: EntryId[] = [];
      for (let start = 0; start < 5_000; start += 500)
        await writer.session.commit(async (tx) => {
          for (let index = start; index < start + 500; index++) {
            const metadata = index % 250 === 0 ? { metadata: tagged(index) } : {};
            const entry = await tx.appendEntry(conversationId, {
              kind: 'pi.user',
              model: [{ role: 'user', content: 'message ' + index, timestamp: index }],
              ...metadata,
            });
            if (index % 250 === 0) taggedIds.push(entry.id);
          }
        }, context);
      await writer.session.close(context);
      expect(taggedIds).toHaveLength(20);

      const { database, counter } = counting(await openNodeSqliteDatabase(file));
      const storage = await SqliteStorage.open(database);
      const { metadataIndex } = createMetadataIndex(storage);
      counter.rows = 0;
      counter.statements.length = 0;
      const cold = await metadataIndex.read(conversationId, context, { tags: ['subagent:result'] });
      expect(cold.items).toHaveLength(20);
      expect(counter.rows).toBeLessThanOrEqual(19);
      expect(counter.statements.some((sql) => /FROM\s+\S*entries\b/i.test(sql))).toBe(false);
      counter.rows = 0;
      await metadataIndex.read(conversationId, context);
      expect(counter.rows).toBe(0);
      // Index-verified IDs are one primary-key row each.
      counter.rows = 0;
      for (const id of taggedIds.slice(0, 10)) expect((await storage.entry(id, context))?.entry.metadata).toBeDefined();
      expect(counter.rows).toBeLessThanOrEqual(10);
      // An ancestry-checked read of an untagged entry on a root conversation is at most two rows.
      counter.rows = 0;
      expect(await storage.entry(conversationId, (taggedIds[3]! + 1) as EntryId, context)).toBeDefined();
      expect(counter.rows).toBeLessThanOrEqual(2);
      // The head-marker lookup uses its partial index: no markers, at most two rows.
      counter.rows = 0;
      expect(await storage.findLatestHeadMarker(conversationId, undefined, context)).toBeUndefined();
      expect(counter.rows).toBeLessThanOrEqual(2);
      await storage.close(context);
    } finally {
      await cleanup();
    }
  });
});

const model: Model<Api> = {
  id: 'test',
  name: 'Test',
  api: 'test',
  provider: 'fixture',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
  maxTokens: 256,
};

async function runtimeFixture() {
  const models = {
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    streamSimple: vi.fn(() => {
      throw new Error('Unexpected model request');
    }),
    complete: vi.fn(),
    getAuth: vi.fn(),
  } as unknown as Models;
  const storage = new MemoryStorage();
  const runtime = await createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/tmp',
    durableStorage: storage,
    models,
    model,
    compaction: { enabled: false },
  });
  return { runtime, storage };
}

describe('runtime history reads and metadata writes', () => {
  it('writes metadata through every custom and message write and reads it back by ID', async () => {
    const { runtime } = await runtimeFixture();
    try {
      const metadata = { tags: ['subagent:result'], source: 'po-team', attrs: { runId: 'r1' } };
      const custom = await runtime.appendCustomEntry('subagent-notify', { content: 'done' }, { metadata });
      const once = await runtime.appendCustomEntryOnce(
        'po-team-run-result',
        { output: 'x' },
        'team-run:r1:i1',
        undefined,
        {
          metadata,
        },
      );
      expect(
        await runtime.appendCustomEntryOnce('po-team-run-result', { output: 'x' }, 'team-run:r1:i1', undefined, {
          metadata,
        }),
      ).toBe(once);
      await expect(
        runtime.appendCustomEntryOnce('po-team-run-result', { output: 'x' }, 'team-run:r1:i1', undefined, {
          metadata: { tags: ['other'] },
        }),
      ).rejects.toThrow('conflict');
      const message = await runtime.appendMessage(
        { role: 'custom', customType: 'note', content: 'informational', display: true, timestamp: 1 },
        undefined,
        { metadata: { tags: ['plan:document'] } },
      );
      const index = await runtime.readMetadataIndex();
      expect(index.items.map((item) => item.id)).toEqual([custom, once, message]);
      expect((await runtime.readMetadataIndex({ tags: ['plan:document'] })).items.map((item) => item.id)).toEqual([
        message,
      ]);
      const read = await runtime.readEntriesById([custom, message, '999999']);
      expect(read.map((entry) => [entry['id'], entry['durableKind'], entry['metadata']])).toEqual([
        [custom, 'subagent-notify', metadata],
        [message, 'po.entry', { tags: ['plan:document'] }],
      ]);
      // Metadata never enters the model-facing message.
      expect(JSON.stringify(await runtime.getContextMessages())).not.toContain('plan:document');
      await expect(runtime.readEntriesById(['abc'])).rejects.toThrow('Entry IDs');
      await expect(runtime.readEntriesById(Array.from({ length: 101 }, () => '1'))).rejects.toThrow('100');
      await expect(runtime.appendCustomEntry('x', {}, { metadata: { tags: ['Bad Tag'] } })).rejects.toThrow(TypeError);
    } finally {
      await runtime.dispose();
    }
  });

  it('selects one message of a multi-message record and never reads entries of another branch', async () => {
    const { runtime } = await runtimeFixture();
    try {
      const lane = runtime.lane;
      const [multi, forkPoint] = await runtime.harness.commit(async (tx) => {
        const a = await tx.appendEntry(lane.id, {
          kind: 'note',
          model: [
            { role: 'user', content: 'first', timestamp: 1 },
            { role: 'user', content: 'second', timestamp: 2 },
          ],
          metadata: { tags: ['multi'] },
        });
        const b = await tx.appendEntry(lane.id, { kind: 'mark', data: 1 });
        return [a.id, b.id];
      }, context);
      const one = await runtime.readEntriesById([multi + ':1']);
      expect(one).toHaveLength(1);
      expect(one[0]).toMatchObject({ id: multi + ':1', message: { content: 'second' }, metadata: { tags: ['multi'] } });
      expect(await runtime.readEntriesById([String(multi)])).toHaveLength(2);
      const fork = await runtime.harness.commit(
        (tx) => tx.forkConversation(lane.id, forkPoint, { ownership: { kind: 'ownerless' } }),
        context,
      );
      const foreign = await runtime.harness.commit(
        (tx) => tx.appendEntry(fork.id, { kind: 'secret', data: 'fork only', metadata: { tags: ['subagent:result'] } }),
        context,
      );
      // Tagged in the fork's own index, invisible from the active conversation.
      expect(await runtime.readEntriesById([String(foreign.id)])).toEqual([]);
      expect((await runtime.readMetadataIndex()).items.map((item) => item.seq)).toEqual([multi]);
    } finally {
      await runtime.dispose();
    }
  });

  it('finds the newest compaction or checkpoint boundary and skips resets', async () => {
    const { runtime } = await runtimeFixture();
    try {
      const lane = runtime.lane;
      expect(await runtime.findLatestCompactionBoundary()).toBeUndefined();
      const ids = await runtime.harness.commit(async (tx) => {
        const kept = await tx.appendEntry(lane.id, {
          kind: 'pi.user',
          model: [{ role: 'user', content: 'a', timestamp: 1 }],
        });
        const compaction = await tx.appendEntry(lane.id, {
          kind: 'pi.compaction',
          head: kept.id,
          model: [{ role: 'user', content: 'summary', timestamp: 2 }],
        });
        const checkpoint = await tx.appendEntry(lane.id, {
          kind: 'po.entry',
          head: 'self',
          data: { type: 'message' },
          model: [{ role: 'user', content: 'checkpoint', timestamp: 3 }],
        });
        const reset = await tx.appendEntry(lane.id, { kind: 'pi.reset', head: 'self' });
        return { kept: kept.id, compaction: compaction.id, checkpoint: checkpoint.id, reset: reset.id };
      }, context);
      expect(await runtime.findLatestCompactionBoundary()).toBe(String(ids.checkpoint));
      expect(await runtime.findLatestCompactionBoundary(String(ids.checkpoint - 1))).toBe(String(ids.kept));
      expect(await runtime.findLatestCompactionBoundary(String(ids.kept))).toBeUndefined();
      const page = await runtime.scanHistory({ order: 'oldest', minEntryId: String(ids.kept), limit: 2 });
      expect(page.entries.map((entry) => entry['durableKind'])).toEqual(['pi.user', 'pi.compaction']);
      expect(page.done).toBe(false);
      await expect(runtime.scanHistory({ limit: 101 })).rejects.toThrow('1 to 100');
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps metadata on locked-agent internal input', async () => {
    const { runtime } = await runtimeFixture();
    try {
      await runtime.setAgentLock(true);
      await runtime.submitInternalMessage('result text', 'followUp', 'req-1', undefined, {
        metadata: { tags: ['subagent:result'] },
      });
      const index = await runtime.readMetadataIndex({ tags: ['subagent:result'] });
      expect(index.items).toHaveLength(1);
      expect(index.items[0]!.kind).toBe('po.entry');
    } finally {
      await runtime.dispose();
    }
  });
});
