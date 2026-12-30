import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { expect, it } from 'vitest';

import { advanceRange, readContextFrom } from '../src/services/harness/context';
import { isStale, type Boundary } from '../src/services/harness/inbox';
import type { SessionImpl } from '../src/services/session';
import type { ConversationId, EntryId, Storage } from '../src/services/session/types';

it('revalidates an oversized prepare at request cutoff without retaining it for idle reuse', async () => {
  const conversationId = 1 as ConversationId;
  const entry = (id: number, content: string) => ({
    id: id as EntryId,
    conversationId,
    kind: 'test',
    model: [{ role: 'user' as const, timestamp: id, content }],
  });
  const large = entry(1, 'x'.repeat(1100000));
  const extra = entry(2, 'extra');
  const reads: number[] = [];
  const storage = {
    entry: async (_: ConversationId, id: EntryId) => (id === extra.id ? { entry: extra } : undefined),
    scanEntries: async (query: { minEntryId?: number }) => {
      reads.push(query.minEntryId ?? 0);
      return { items: [query.minEntryId === 2 ? extra : large] };
    },
  } as unknown as Storage;
  const session = {
    readOnLine: (read: (storage: Storage) => unknown) => read(storage),
    latestEntryId: async () => large.id,
    latestHeadMarker: async () => undefined,
    knownLatestEntryId: () => large.id,
  } as unknown as SessionImpl;
  const args = [session, storage, conversationId, BACKGROUND_CONTEXT] as const;
  const prepared = await readContextFrom(...args, undefined, undefined, true);
  expect(prepared.range).toBeUndefined();
  expect(prepared.handoff).toBeDefined();
  const cancelled = withAbortSignal(AbortSignal.abort(new Error('cancelled')), BACKGROUND_CONTEXT);
  await expect(
    readContextFrom(session, storage, conversationId, cancelled, large.id, prepared.handoff),
  ).rejects.toThrow('cancelled');
  const same = await readContextFrom(...args, large.id, prepared.handoff);
  expect(same.range ?? same.handoff).toBeUndefined();
  const next = await readContextFrom(...args, extra.id, prepared.handoff);
  expect(next.range ?? next.handoff).toBeUndefined();
  expect(next.view.messages).toEqual([...large.model, ...extra.model]);
  expect(reads).toEqual([0, 2]);
  await expect(readContextFrom(...args, 3 as EntryId, prepared.handoff)).rejects.toThrow('not visible');
});

it('rebuilds from a new compaction head and never truncates a view over the handoff budget', async () => {
  const conversationId = 1 as ConversationId;
  const entry = (id: number, content: string) => ({
    id: id as EntryId,
    conversationId,
    kind: 'test',
    model: [{ role: 'user' as const, timestamp: id, content }],
  });
  const body = 'x'.repeat(1100000);
  const first = entry(1, body);
  const kept = entry(2, 'kept');
  const head = { ...entry(3, 'summary'), head: kept.id };
  const history = Array.from({ length: 80 }, (_, i) => entry(i + 4, body));
  let rows = [kept, first];
  let marker: typeof head | undefined;
  const storage = {
    entry: async () => ({ entry: head }),
    scanEntries: async (query: { minEntryId?: number }) => {
      expect(query.minEntryId).toBe(marker?.head);
      return { items: rows };
    },
  } as unknown as Storage;
  const session = {
    readOnLine: (read: (storage: Storage) => unknown) => read(storage),
    latestEntryId: async () => rows[0]!.id,
    latestHeadMarker: async () => marker,
    knownLatestEntryId: () => rows[0]!.id,
  } as unknown as SessionImpl;
  const args = [session, storage, conversationId, BACKGROUND_CONTEXT] as const;
  const prepared = await readContextFrom(...args, undefined, undefined, true);
  expect(prepared.handoff).toBeDefined();
  marker = head;
  rows = [head, kept];
  const result = await readContextFrom(...args, head.id, prepared.handoff);
  expect(result.view.messages).toEqual([...head.model, ...kept.model]);
  rows = [...history.slice().reverse(), head, kept];
  const oversized = await readContextFrom(...args, undefined, undefined, true);
  expect(oversized.range ?? oversized.handoff).toBeUndefined();
  expect(oversized.view.messages).toEqual([...head.model, ...kept.model, ...history.flatMap((item) => item.model)]);
});
it('shares identical display bodies on scan and append without merging distinct model projections', async () => {
  const conversationId = 1 as ConversationId;
  const entry = (id: number, content = 'display') => ({
    id: id as EntryId,
    conversationId,
    kind: 'po.entry',
    model: [{ role: 'user' as const, timestamp: id, content }],
    data: { type: 'message', message: { role: 'user', timestamp: id, content: 'display' } },
  });
  const storage = { scanEntries: async () => ({ items: [entry(1)] }) } as unknown as Storage;
  const session = {
    readOnLine: (read: (storage: Storage) => unknown) => read(storage),
    latestEntryId: async () => 1,
    latestHeadMarker: async () => undefined,
    knownLatestEntryId: () => 1,
  } as unknown as SessionImpl;
  const { range } = await readContextFrom(session, storage, conversationId, BACKGROUND_CONTEXT, undefined, undefined);
  const next = advanceRange(range!, [entry(2), entry(3, 'model')])!;
  for (const [i, raw] of next.entries.entries()) {
    const { message } = raw.data as { message: unknown };
    expect(message === next.view.messages[i]).toBe(i < 2);
    expect(message).toMatchObject({ content: 'display' });
  }
  expect(next.view.messages[2]).toMatchObject({ content: 'model' });
});

it('pages oversized history at the visible fork cutoff without retaining the replay or a cancelled page', async () => {
  const conversationId = 2 as ConversationId;
  const entry = (id: number, content: string) => ({
    id: id as EntryId,
    conversationId: (id < 3 ? 1 : 2) as ConversationId,
    kind: 'test',
    model: [{ role: 'user' as const, timestamp: id, content }],
  });
  const inherited = entry(1, 'parent');
  const large = entry(3, '界'.repeat(1100000));
  const later = entry(4, 'later');
  const controller = new AbortController();
  let cancel = false;
  let scans = 0;
  const storage = {
    entry: async (_id: ConversationId, at: EntryId) => (at === large.id ? { entry: large } : undefined),
    scanEntries: async (
      query: { conversationId: ConversationId; maxEntryId: EntryId; projection: string },
      limit: number,
      cursor?: string,
    ) => {
      scans++;
      expect(query).toMatchObject({ conversationId, projection: 'context' });
      expect(limit).toBe(256);
      if (cancel) controller.abort(new Error('cancelled'));
      if (cursor || query.maxEntryId === inherited.id) return { items: [inherited] };
      expect(query.maxEntryId).toBe(large.id);
      return { items: [large], next: 'parent' };
    },
  } as unknown as Storage;
  let tail = inherited.id;
  const session = {
    readOnLine: (read: (storage: Storage) => unknown) => read(storage),
    latestEntryId: async () => tail,
    latestHeadMarker: async () => undefined,
    knownLatestEntryId: () => tail,
  } as unknown as SessionImpl;
  const { range } = await readContextFrom(session, storage, conversationId, BACKGROUND_CONTEXT, undefined, undefined);
  const hot = advanceRange(range!, [entry(3, 'a'.repeat(550000))])!;
  expect(hot.view.contributions[0]).toBe(range!.view.contributions[0]);
  expect(advanceRange(hot, [entry(4, 'b'.repeat(550000))])).toBeUndefined();
  expect(advanceRange(range!, [large])).toBeUndefined();
  tail = later.id;
  const replay = (at: EntryId) =>
    readContextFrom(
      session,
      storage,
      conversationId,
      withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
      at,
      undefined,
    );
  await expect(replay(2 as EntryId)).rejects.toThrow('not visible');
  const read = await replay(large.id);
  expect(read.range).toBeUndefined();
  expect(read.view.messages).toEqual([...inherited.model, ...large.model]);
  expect(scans).toBe(3);
  cancel = true;
  await expect(replay(large.id)).rejects.toThrow('cancelled');
  expect(scans).toBe(4);
});

it('rejects a background checkpoint superseded by recovery at the same cut', () => {
  const boundary = { head: 2 as EntryId, marker: 8 as EntryId } as Boundary;
  const checkpoint = (sourceTail: number) => ({
    kind: 'pi.compaction',
    head: 2 as EntryId,
    data: { reason: 'threshold', sourceTail },
  });
  expect(isStale(boundary, checkpoint(7))).toBe(true);
  expect(isStale(boundary, checkpoint(8))).toBe(false);
});
