import type { ConversationId, Cursor, EntryId, EntryQuery, EntryRecord } from '@agimon-ai/po-agent';
import { DURABLE_BACKGROUND_CONTEXT as context } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { PO_NOTIFICATION_ENTRY_TYPE } from '../../../../../src/schemas/notification';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE } from '../../../../../src/schemas/profileIdentity';
import { memoryDiagnosticAttributes } from '../../../../../src/services/platformFiles';
import {
  durableTranscriptLane,
  readActivityRun,
  readGroupedTranscriptPage,
  readTranscriptItems,
  readTranscriptPage,
  transcriptCursor,
  type TranscriptEntryQuery,
} from '../../../../../src/services/transcriptPages';
import type { AgentMessage, Entry } from '../../../../../src/types/server/directHarnessRuntime';

it('bounds protocol pages and supports bidirectional, lane-relative cursors', async () => {
  const entries: Entry[] = Array.from({ length: 200 }, (_, index) => ({
    id: String(index + 1),
    parentId: index ? String(index) : null,
    seq: index + 1,
    timestamp: index,
    type: 'message',
    message: { role: 'user', content: `message ${index}`, timestamp: index },
  }));
  const findEntries = vi.fn(async (query: TranscriptEntryQuery) => {
    let rows = entries;
    if (query.cursor)
      rows = rows.filter((entry) =>
        query.order === 'oldestFirst' ? entry.seq > query.cursor!.seq : entry.seq < query.cursor!.seq,
      );
    if (query.order !== 'oldestFirst') rows = [...rows].reverse();
    return rows.slice(0, query.limit);
  });
  const reader = {
    sessionId: 'session',
    laneName: '2',
    lane: { findEntries, readIdentities: async () => undefined },
    onPageBytes: vi.fn(),
  };
  const before = memoryDiagnosticAttributes().largest_transcript_entry_projected_bytes!;
  const newest = await readTranscriptPage(reader, { limit: 20 }, 0, context);
  expect(memoryDiagnosticAttributes().largest_transcript_entry_projected_bytes).toBe(
    Math.max(before, ...newest.entries.map((entry) => Buffer.byteLength(JSON.stringify(entry)))),
  );
  expect(newest.entries).toHaveLength(20);
  // Telemetry gets the summed projected entry bytes, without a second page serialization.
  expect(reader.onPageBytes).toHaveBeenLastCalledWith(
    newest.entries.reduce((sum: number, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0),
  );
  expect(newest.entries[0]).toMatchObject({ id: '181' });
  expect(findEntries.mock.calls[0]![0].limit).toBe(21);
  const older = await readTranscriptPage(reader, { limit: 20, cursor: newest.olderCursor! }, 0, context);
  expect(older.entries[0]).toMatchObject({ id: '161' });
  const newer = await readTranscriptPage(
    reader,
    { limit: 20, cursor: older.newerCursor!, direction: 'newer' },
    0,
    context,
  );
  expect(newer.entries).toEqual(newest.entries);
  const legacy = await readTranscriptPage(
    reader,
    { limit: 20, cursor: transcriptCursor('session', '2', 0, 181) },
    0,
    context,
  );
  expect(legacy.entries).toEqual(older.entries);
  await expect(
    readTranscriptPage(reader, { cursor: transcriptCursor('session', '2', 0, 181, -1) }, 0, context),
  ).rejects.toThrow('Invalid transcript cursor');
  await expect(readTranscriptPage(reader, { cursor: newest.olderCursor! }, 1, context)).rejects.toThrow(
    'STALE_TRANSCRIPT_CURSOR',
  );
  await expect(
    readTranscriptPage({ ...reader, laneName: '3' }, { cursor: newest.olderCursor! }, 0, context),
  ).rejects.toThrow('Invalid transcript cursor');
  await expect(readTranscriptPage(reader, { limit: 101 }, 0, context)).rejects.toThrow('between 1 and 100');
});

it('reads one page of a 10k-entry lane without scanning the rest, with or without an identity', async () => {
  const records: EntryRecord[] = Array.from({ length: 10_000 }, (_, index) => ({
    id: (index + 1) as EntryId,
    conversationId: 1 as ConversationId,
    kind: 'pi.message',
    model: [{ role: 'user', content: `message ${index}`, timestamp: index }],
  }));
  let read = 0;
  const scan = async (query: Omit<EntryQuery, 'conversationId'>, limit: number, cursor: Cursor | undefined) => {
    const ascending = query.order === 'ascending';
    const inRange = records.filter(
      (record) =>
        (query.minEntryId === undefined || record.id >= query.minEntryId) &&
        (query.maxEntryId === undefined || record.id <= query.maxEntryId),
    );
    const ordered = ascending ? inRange : inRange.toReversed();
    const offset = typeof cursor?.offset === 'number' ? cursor.offset : 0;
    const items = ordered.slice(offset, offset + limit);
    read += items.length;
    return { items, ...(offset + limit < ordered.length ? { next: { offset: offset + limit } } : {}) };
  };
  const page = async (identities: { seq: number; data: { profile: string } }[] | undefined, cursor?: string) => {
    read = 0;
    const lane = durableTranscriptLane(scan, async () => identities && { items: identities });
    const result = await readTranscriptPage(
      { sessionId: 'session', laneName: 'main', lane },
      { limit: 50, ...(cursor ? { cursor } : {}) },
      0,
      context,
    );
    return { result, read };
  };

  const plain = await page(undefined);
  expect(plain.result.entries).toHaveLength(50);
  expect(plain.result.entries[0]).toMatchObject({ seq: 9951 });
  expect(plain.result.context).toEqual([]);
  expect(plain.read).toBeLessThanOrEqual(51);

  const identities = [
    { seq: 3, data: { profile: 'early' } },
    { seq: 9990, data: { profile: 'inside-the-page' } },
  ];
  const named = await page(identities);
  expect(named.read).toBeLessThanOrEqual(51);
  expect(named.result.context).toEqual([
    expect.objectContaining({
      seq: 3,
      type: 'custom',
      customType: PO_PROFILE_IDENTITY_ENTRY_TYPE,
      data: identities[0]!.data,
    }),
  ]);

  const older = await page(identities, named.result.olderCursor!);
  expect(older.result.entries[0]).toMatchObject({ seq: 9901 });
  // Composite cursors replay one boundary record so sibling messages cannot be skipped.
  expect(older.read).toBeLessThanOrEqual(52);
});

function transcriptReader(records: EntryRecord[], identities?: { seq: number; data: { profile: string } }[]) {
  return {
    sessionId: 'session',
    laneName: 'main',
    lane: durableTranscriptLane(
      async (query, limit, cursor) => {
        const filtered = records.filter(
          (record) =>
            (query.minEntryId === undefined || record.id >= query.minEntryId) &&
            (query.maxEntryId === undefined || record.id <= query.maxEntryId),
        );
        const ordered = query.order === 'ascending' ? filtered : filtered.toReversed();
        const offset = typeof cursor?.offset === 'number' ? cursor.offset : 0;
        return {
          items: ordered.slice(offset, offset + limit),
          ...(offset + limit < ordered.length ? { next: { offset: offset + limit } } : {}),
        };
      },
      async () => identities && { items: identities },
    ),
  };
}

it('caps complete UTF-8 pages, omits oversized content and preserves stored records', async () => {
  const records: EntryRecord[] = Array.from({ length: 8 }, (_, index) => ({
    id: (index + 2) as EntryId,
    conversationId: 1 as ConversationId,
    kind: 'pi.message',
    model: [{ role: 'user', content: '界'.repeat(700_000), timestamp: index }],
  }));
  records.push({
    id: 10 as EntryId,
    conversationId: 1 as ConversationId,
    kind: 'po.entry',
    data: {
      type: 'custom',
      customType: 'po-autocompact-state',
      data: { nativeSnapshot: 'x'.repeat(9 * 1024 * 1024) },
    },
  });
  records.push({
    id: 11 as EntryId,
    conversationId: 1 as ConversationId,
    kind: 'pi.message',
    model: [{ role: 'user', content: 'x'.repeat(9 * 1024 * 1024), timestamp: 0 }],
  });
  const reader = transcriptReader(records, [{ seq: 1, data: { profile: '界'.repeat(3_000_000) } }]);
  let page = await readTranscriptPage(reader, {}, 0, context);
  expect(page.entries.at(-1)).toMatchObject({ id: '11', type: 'message', contentOmitted: true });
  expect(page.entries.at(-2)).toMatchObject({ id: '10', customType: 'po-autocompact-state', contentOmitted: true });
  expect(page.context[0]).toMatchObject({ contentOmitted: true });
  const descending: string[] = [];
  while (true) {
    expect(Buffer.byteLength(JSON.stringify({ ...page, revision: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(
      8 * 1024 * 1024,
    );
    descending.push(...page.entries.toReversed().map((entry) => (entry as { id: string }).id));
    if (!page.olderCursor) break;
    page = await readTranscriptPage(reader, { cursor: page.olderCursor }, 0, context);
  }
  expect(descending).toEqual(records.toReversed().map((record) => String(record.id)));
  expect(records.at(-1)!.model![0]!.content).toHaveLength(9 * 1024 * 1024);
  const ascending: string[] = page.entries.map((entry) => (entry as { id: string }).id);
  while (page.newerCursor) {
    page = await readTranscriptPage(reader, { cursor: page.newerCursor, direction: 'newer' }, 0, context);
    expect(Buffer.byteLength(JSON.stringify({ ...page, revision: 0 }))).toBeLessThanOrEqual(8 * 1024 * 1024);
    ascending.push(...page.entries.map((entry) => (entry as { id: string }).id));
  }
  expect(ascending).toEqual(records.map((record) => String(record.id)));
});

it('does not skip messages sharing a durable sequence at count or byte boundaries', async () => {
  for (const content of ['small', '界'.repeat(700_000)]) {
    const count = content === 'small' ? 205 : 9;
    const reader = transcriptReader([
      {
        id: 1 as EntryId,
        conversationId: 1 as ConversationId,
        kind: 'pi.message',
        model: Array.from({ length: count }, (_, index) => ({ role: 'user', content, timestamp: index })),
      },
    ]);
    let page = await readTranscriptPage(reader, {}, 0, context);
    const descending: string[] = [];
    while (true) {
      expect(page.entries.length).toBeLessThanOrEqual(100);
      descending.push(...page.entries.toReversed().map((entry) => (entry as { id: string }).id));
      if (!page.olderCursor) break;
      page = await readTranscriptPage(reader, { cursor: page.olderCursor }, 0, context);
    }
    const expected = Array.from({ length: count }, (_, index) => (index ? `1:${index}` : '1'));
    expect(descending).toEqual(expected.toReversed());
    const ascending = page.entries.map((entry) => (entry as { id: string }).id);
    while (page.newerCursor) {
      page = await readTranscriptPage(reader, { cursor: page.newerCursor, direction: 'newer' }, 0, context);
      ascending.push(...page.entries.map((entry) => (entry as { id: string }).id));
    }
    expect(ascending).toEqual(expected);
  }
});

it('stops oversized and deep projections before cloning or visiting the remaining content', async () => {
  let deep: NonNullable<EntryRecord['data']> = 'leaf';
  for (let index = 0; index < 1_000; index++) deep = { nested: deep };
  for (const content of [
    'x'.repeat(9 * 1024 * 1024),
    '界'.repeat(3 * 1024 * 1024),
    '\u0000'.repeat(2 * 1024 * 1024),
    Array(10).fill('x'.repeat(1024 * 1024)),
    Array(400_000).fill(1.2345678901234567e100),
    Array(2_000_000).fill(false),
    deep,
  ]) {
    const toJSON = vi.fn(() => {
      throw new Error('must not clone oversized content');
    });
    const tail = vi.fn(() => {
      throw new Error('must stop walking after exceeding the budget');
    });
    const data = {
      content,
      get tail() {
        return tail();
      },
    };
    Object.defineProperty(data, 'toJSON', { value: toJSON });
    const reader = transcriptReader([
      {
        id: 1 as EntryId,
        conversationId: 1 as ConversationId,
        kind: 'po.entry',
        data: { type: 'custom', customType: 'test', data },
      },
    ]);
    const page = await readTranscriptPage(reader, {}, 0, context);
    expect(page.entries[0]).toMatchObject({ id: '1', contentOmitted: true });
    expect(toJSON).not.toHaveBeenCalled();
    expect(tail).not.toHaveBeenCalled();
    expect(data.content).toBe(content);
  }
});

it('does not turn an omitted successful tool result into a failure', async () => {
  const reader = transcriptReader([
    {
      id: 1 as EntryId,
      conversationId: 1 as ConversationId,
      kind: 'pi.message',
      model: [
        {
          role: 'toolResult',
          toolCallId: 'call',
          toolName: 'read',
          isError: false,
          content: [{ type: 'text', text: 'x'.repeat(9 * 1024 * 1024) }],
          timestamp: 0,
        },
      ],
    },
  ]);
  const page = await readTranscriptPage(reader, {}, 0, context);
  expect(page.entries[0]).toMatchObject({
    contentOmitted: true,
    message: { role: 'toolResult', toolCallId: 'call', isError: false },
  });
});

// Clients get each image by reference; the saved entry, which the model reads, keeps its data.
it('sends images by reference and reads one entry back in full', async () => {
  const data = 'A'.repeat(4 * 1024 * 1024);
  const toolResult = {
    role: 'toolResult' as const,
    toolCallId: 'call',
    toolName: 'read',
    isError: false,
    content: [
      { type: 'text' as const, text: 'the picture' },
      { type: 'image' as const, data, mimeType: 'image/png' },
    ],
    // exec mirrors each call's result into its details, so the same picture can sit there too.
    details: {
      calls: [{ name: 'imagegen.generate', result: { content: [{ type: 'image', data, mimeType: 'image/png' }] } }],
    },
    timestamp: 0,
  };
  const entries: Entry[] = [
    {
      id: '1',
      parentId: null,
      seq: 1,
      timestamp: 0,
      type: 'message',
      message: { role: 'user', content: 'hi', timestamp: 0 },
    },
    { id: '2', parentId: '1', seq: 2, timestamp: 0, type: 'message', message: toolResult },
  ];
  const lane = {
    findEntries: async (query: TranscriptEntryQuery) =>
      (query.order === 'oldestFirst'
        ? entries.filter((entry) => query.cursor === undefined || entry.seq > query.cursor.seq)
        : [...entries].reverse()
      ).slice(0, query.limit),
    readIdentities: async () => undefined,
  };
  const reader = { sessionId: 'session', laneName: 'main', lane, onPageBytes: vi.fn() };

  const page = await readTranscriptPage(reader, {}, 0, context);
  const sent = page.entries.find((entry) => (entry as { id: string }).id === '2') as {
    message: { content: unknown[]; details: unknown };
  };
  expect(sent.message.content).toEqual([
    { type: 'text', text: 'the picture' },
    { type: 'image', mimeType: 'image/png', ref: { entryId: '2', part: 1 } },
  ]);
  expect(sent.message.details).toEqual({
    calls: [
      {
        name: 'imagegen.generate',
        result: {
          content: [
            {
              type: 'image',
              mimeType: 'image/png',
              ref: { entryId: '2', path: ['details', 'calls', 0, 'result', 'content', 0] },
            },
          ],
        },
      },
    ],
  });
  expect(JSON.stringify(page).length).toBeLessThan(2048);
  // The saved message is untouched, so what the model reads, and its prompt cache, stay the same.
  expect(toolResult.content[1]).toEqual({ type: 'image', data, mimeType: 'image/png' });
  expect(toolResult.details.calls[0]!.result.content[0]).toEqual({ type: 'image', data, mimeType: 'image/png' });

  const full = await readTranscriptPage(reader, { entryId: '2' }, 0, context);
  expect(full.entries).toHaveLength(1);
  expect(reader.onPageBytes).toHaveBeenLastCalledWith(Buffer.byteLength(JSON.stringify(full.entries[0])));
  expect((full.entries[0] as { message: { content: unknown[] } }).message.content[1]).toEqual({
    type: 'image',
    data,
    mimeType: 'image/png',
  });
  expect((await readTranscriptPage(reader, { entryId: '9' }, 0, context)).entries).toEqual([]);
  await expect(readTranscriptPage(reader, { entryId: '../2' }, 0, context)).rejects.toThrow('Invalid transcript entry');
});

it('accounts exact UTF-8 bytes across changing profile identities and latest/older/newer round trips', async () => {
  const utf8Chunk = '🚀漢字é'.repeat(200_000); // ~2.2 MiB UTF-8 per entry
  const entries: Entry[] = Array.from({ length: 8 }, (_, index) => ({
    id: String(index + 1),
    parentId: index ? String(index) : null,
    seq: index + 1,
    timestamp: index,
    type: 'message',
    message: { role: 'user', content: `${index}:${utf8Chunk}`, timestamp: index },
  }));
  const identities = [
    { seq: 1, data: { profile: 'alpha-🚀' } },
    { seq: 4, data: { profile: 'beta-漢字' } },
    { seq: 7, data: { profile: 'gamma-é' } },
  ];
  const findEntries = async (query: TranscriptEntryQuery) => {
    let rows = entries;
    if (query.cursor)
      rows = rows.filter((entry) =>
        query.order === 'oldestFirst' ? entry.seq > query.cursor!.seq : entry.seq < query.cursor!.seq,
      );
    if (query.order !== 'oldestFirst') rows = [...rows].reverse();
    return rows.slice(0, query.limit);
  };
  const reader = {
    sessionId: 'session',
    laneName: 'main',
    lane: { findEntries, readIdentities: async () => ({ items: identities }) },
  };
  const latest = await readTranscriptPage(reader, { limit: 10 }, 0, context);
  expect(latest.entries.length).toBeGreaterThan(0);
  expect(latest.entries.length).toBeLessThan(8);
  expect(Buffer.byteLength(JSON.stringify({ ...latest, revision: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(
    8 * 1024 * 1024,
  );
  expect(latest.context).toEqual([
    expect.objectContaining({
      type: 'custom',
      customType: PO_PROFILE_IDENTITY_ENTRY_TYPE,
      data: { profile: 'beta-漢字' },
    }),
  ]);

  const older = await readTranscriptPage(reader, { limit: 10, cursor: latest.olderCursor! }, 0, context);
  expect(older.entries.length).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify({ ...older, revision: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(
    8 * 1024 * 1024,
  );

  const newer = await readTranscriptPage(
    reader,
    { limit: 10, cursor: older.newerCursor!, direction: 'newer' },
    0,
    context,
  );
  expect(newer.entries).toEqual(latest.entries);
  expect(newer.context).toEqual(latest.context);
});

function flattenGroupedIds(pages: readonly Awaited<ReturnType<typeof readGroupedTranscriptPage>>[]): string[] {
  return pages.flatMap((page) =>
    page.items.flatMap((item) =>
      item.kind === 'entry'
        ? [(item.entry as { id: string }).id]
        : item.records.map((record) => (record as { id: string }).id),
    ),
  );
}

it('keeps hidden durable records and visible separators between grouped-v1 activity spans', async () => {
  type Message = NonNullable<EntryRecord['model']>[number];
  type Assistant = Extract<Message, { role: 'assistant' }>;
  const assistant = (content: Assistant['content'], stopReason: Assistant['stopReason']): Assistant => ({
    role: 'assistant',
    content,
    stopReason,
    api: 'openai-completions',
    provider: 'openai',
    model: 'test-model',
    timestamp: 1,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const toolCall = (id: string) => assistant([{ type: 'toolCall', id, name: 'read', arguments: {} }], 'toolUse');
  const toolResult = (toolCallId: string) => ({
    role: 'toolResult' as const,
    toolCallId,
    toolName: 'read',
    content: [{ type: 'text' as const, text: toolCallId }],
    isError: false,
    timestamp: 1,
  });
  const message = (model: Message, kind = 'pi.message') => ({ kind, model: [model] });
  const custom = (kind: string, data: EntryRecord['data']) => ({ kind, data });
  const records: EntryRecord[] = [
    message({ role: 'user', content: 'Inspect', timestamp: 1 }),
    message(toolCall('a')),
    message(toolResult('a')),
    message({ role: 'system', content: 'Refreshed instructions', timestamp: 1 }, 'pi.system'),
    message(toolCall('b')),
    message(toolResult('b')),
    custom('po-vibe-lint/state', { status: 'ready' }),
    message(toolCall('c')),
    message(toolResult('c')),
    message(assistant([{ type: 'text', text: 'Found it.' }], 'stop')),
    custom(PO_NOTIFICATION_ENTRY_TYPE, {
      version: 1,
      level: 'error',
      title: 'Check',
      subtitle: '',
      body: 'Check failed',
    }),
    custom('po.agent-settled', { runId: 'run-1', entryIds: ['1', '2', '3', '5', '6', '8', '9', '10'] }),
    message({ role: 'user', content: 'Check again', timestamp: 1 }),
    message(toolCall('d')),
    message(toolResult('d')),
    custom('po.agent-settled', { runId: 'run-2', entryIds: ['13', '14', '15'] }),
  ].map((record, index) => ({ ...record, id: (index + 1) as EntryId, conversationId: 1 as ConversationId }));
  const reader = transcriptReader(records);
  const latest = await readGroupedTranscriptPage(reader, { limit: 20 }, 0, context);
  expect(flattenGroupedIds([latest])).toEqual(records.map(({ id }) => String(id)));
  expect(latest.items).toMatchObject([
    { kind: 'entry', entry: { id: '1', message: { role: 'user' } } },
    { kind: 'activity', id: '2', calls: [{ toolCallId: 'a', callEntryId: '2', resultEntryId: '3' }] },
    { kind: 'entry', entry: { id: '4', message: { role: 'system' } } },
    { kind: 'activity', id: '5', calls: [{ toolCallId: 'b', callEntryId: '5', resultEntryId: '6' }] },
    { kind: 'entry', entry: { id: '7', customType: 'po-vibe-lint/state' } },
    { kind: 'activity', id: '8', calls: [{ toolCallId: 'c', callEntryId: '8', resultEntryId: '9' }] },
    { kind: 'entry', entry: { id: '10', message: { role: 'assistant', content: [{ text: 'Found it.' }] } } },
    { kind: 'entry', entry: { id: '11', customType: PO_NOTIFICATION_ENTRY_TYPE, data: { level: 'error' } } },
    {
      kind: 'entry',
      entry: { id: '12', data: { runId: 'run-1', entryIds: ['1', '2', '3', '5', '6', '8', '9', '10'] } },
    },
    { kind: 'entry', entry: { id: '13', message: { role: 'user' } } },
    { kind: 'activity', id: '14', calls: [{ toolCallId: 'd', callEntryId: '14', resultEntryId: '15' }] },
    { kind: 'entry', entry: { id: '16', data: { runId: 'run-2', entryIds: ['13', '14', '15'] } } },
  ]);
});

it('projects settings switch receipts with their saved timestamp as standalone entries in seq order', async () => {
  const user = (content: string, timestamp: number) => ({
    kind: 'pi.message',
    model: [{ role: 'user' as const, content, timestamp }],
  });
  const records: EntryRecord[] = [
    user('before', 10),
    {
      kind: 'po.settings-switch.v1',
      data: { id: 's1', phase: 'complete', from: {}, to: { mode: ['plan'] }, timestamp: 20 },
    },
    user('after', 30),
  ].map((record, index) => ({ ...record, id: (index + 1) as EntryId, conversationId: 1 as ConversationId }));
  const reader = transcriptReader(records);
  const flat = await readTranscriptPage(reader, { limit: 10 }, 0, context);
  expect(flat.entries).toMatchObject([
    { id: '1', timestamp: 10 },
    { id: '2', timestamp: 20, type: 'custom', customType: 'po.settings-switch.v1', data: { id: 's1' } },
    { id: '3', timestamp: 30 },
  ]);
  const grouped = await readGroupedTranscriptPage(reader, { limit: 10 }, 0, context);
  expect(grouped.items).toMatchObject([
    { kind: 'entry', entry: { id: '1' } },
    { kind: 'entry', entry: { id: '2', customType: 'po.settings-switch.v1', timestamp: 20 } },
    { kind: 'entry', entry: { id: '3' } },
  ]);
});

it('groups tool runs, pairs out-of-order results, keeps 6-tool runs intact across seams, and matches flat IDs bidirectionally', async () => {
  const entries: Entry[] = [
    {
      id: '1',
      parentId: null,
      seq: 1,
      timestamp: 1,
      type: 'message',
      message: { role: 'user', content: 'run tools', timestamp: 1 },
    },
    {
      id: '2',
      parentId: '1',
      seq: 2,
      timestamp: 2,
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking files now.' },
          { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
          { type: 'toolCall', id: 'c2', name: 'read', arguments: {} },
          { type: 'toolCall', id: 'c3', name: 'read', arguments: {} },
        ],
        timestamp: 2,
      } as AgentMessage,
    },
    // Out-of-order parallel results (c3 before c1 before c2) plus an info notice
    {
      id: '3',
      parentId: '2',
      seq: 3,
      timestamp: 3,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c3',
        toolName: 'read',
        content: [{ type: 'text', text: 'r3' }],
        isError: false,
        timestamp: 3,
      } as AgentMessage,
    },
    {
      id: '4',
      parentId: '3',
      seq: 4,
      timestamp: 4,
      type: 'custom',
      customType: PO_NOTIFICATION_ENTRY_TYPE,
      data: { version: 1, level: 'info', body: 'Still checking' },
    },
    {
      id: '5',
      parentId: '4',
      seq: 5,
      timestamp: 5,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        content: [{ type: 'text', text: 'r1' }],
        isError: false,
        timestamp: 5,
      } as AgentMessage,
    },
    {
      id: '6',
      parentId: '5',
      seq: 6,
      timestamp: 6,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c2',
        toolName: 'read',
        content: [{ type: 'text', text: 'r2' }],
        isError: false,
        timestamp: 6,
      } as AgentMessage,
    },
    // Quiet tool-only assistant continues the same activity run with 3 more calls (6 total)
    {
      id: '7',
      parentId: '6',
      seq: 7,
      timestamp: 7,
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c4', name: 'grep', arguments: {} },
          { type: 'toolCall', id: 'c5', name: 'grep', arguments: {} },
          { type: 'toolCall', id: 'c6', name: 'grep', arguments: {} },
        ],
        timestamp: 7,
      } as AgentMessage,
    },
    {
      id: '8',
      parentId: '7',
      seq: 8,
      timestamp: 8,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c4',
        toolName: 'grep',
        content: [{ type: 'text', text: 'r4' }],
        isError: false,
        timestamp: 8,
      } as AgentMessage,
    },
    {
      id: '9',
      parentId: '8',
      seq: 9,
      timestamp: 9,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c5',
        toolName: 'grep',
        content: [{ type: 'text', text: 'r5' }],
        isError: false,
        timestamp: 9,
      } as AgentMessage,
    },
    {
      id: '10',
      parentId: '9',
      seq: 10,
      timestamp: 10,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c6',
        toolName: 'grep',
        content: [{ type: 'text', text: 'r6' }],
        isError: false,
        timestamp: 10,
      } as AgentMessage,
    },
    // Warning notice is standalone
    {
      id: '11',
      parentId: '10',
      seq: 11,
      timestamp: 11,
      type: 'custom',
      customType: PO_NOTIFICATION_ENTRY_TYPE,
      data: { version: 1, level: 'warning', body: 'Heads up' },
    },
    {
      id: '12',
      parentId: '11',
      seq: 12,
      timestamp: 12,
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], timestamp: 12 } as AgentMessage,
    },
  ];
  const findEntries = vi.fn(async (query: TranscriptEntryQuery) => {
    let rows = entries;
    if (query.cursor) {
      rows = rows.filter((entry) =>
        query.order === 'oldestFirst' ? entry.seq > query.cursor!.seq : entry.seq < query.cursor!.seq,
      );
    }
    if (query.order !== 'oldestFirst') rows = [...rows].reverse();
    return rows.slice(0, query.limit);
  });
  const reader = {
    sessionId: 'session',
    laneName: 'main',
    lane: { findEntries, readIdentities: async () => undefined },
  };

  // Limit 5 cuts right inside the 6-tool run (entries 8, 9, 10, 11, 12 with lookahead 7).
  // The incomplete edge activity [8, 9, 10] is trimmed so only [11, 12] return on page 1.
  const page1 = await readGroupedTranscriptPage(reader, { limit: 5 }, 0, context);
  expect(findEntries).toHaveBeenCalledTimes(1);
  expect(page1.items.map((item) => item.kind)).toEqual(['entry', 'entry']);
  expect(flattenGroupedIds([page1])).toEqual(['11', '12']);

  // Next older page with limit 10 loads the entire 6-tool run [2..10] intact plus user [1].
  const page2 = await readGroupedTranscriptPage(reader, { limit: 10, cursor: page1.olderCursor! }, 0, context);
  expect(page2.items).toHaveLength(2);
  expect(page2.items[0]).toMatchObject({ kind: 'entry', entry: { id: '1' } });
  const activity = page2.items[1]!;
  expect(activity.kind).toBe('activity');
  if (activity.kind === 'activity') {
    expect(activity.id).toBe('2');
    expect(activity.continuesOlder).toBe(false);
    expect(activity.continuesNewer).toBe(false);
    expect(activity.records.map((record) => (record as { id: string }).id)).toEqual([
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
    ]);
    expect(activity.calls).toEqual([
      { toolCallId: 'c1', callEntryId: '2', resultEntryId: '5' },
      { toolCallId: 'c2', callEntryId: '2', resultEntryId: '6' },
      { toolCallId: 'c3', callEntryId: '2', resultEntryId: '3' },
      { toolCallId: 'c4', callEntryId: '7', resultEntryId: '8' },
      { toolCallId: 'c5', callEntryId: '7', resultEntryId: '9' },
      { toolCallId: 'c6', callEntryId: '7', resultEntryId: '10' },
    ]);
  }
  expect(page2.olderCursor).toBeNull();
  expect(flattenGroupedIds([page2, page1])).toEqual(entries.map((entry) => entry.id));

  // Bidirectional symmetry: walk newer from page2.newerCursor back to the latest entry.
  const newerPage = await readGroupedTranscriptPage(
    reader,
    { limit: 10, cursor: page2.newerCursor!, direction: 'newer' },
    0,
    context,
  );
  expect(flattenGroupedIds([page2, newerPage])).toEqual(entries.map((entry) => entry.id));
  expect(newerPage.newerCursor).toBeNull();
});

it('fragments a 10k-record mega-run with bounded scans, orphan trimming, and exact flat-read symmetry', async () => {
  // 5000 tool call + result pairs = 10,000 records inside one continuous activity run.
  const records: EntryRecord[] = [];
  for (let index = 0; index < 5_000; index++) {
    const callSeq = index * 2 + 1;
    const resultSeq = index * 2 + 2;
    records.push({
      id: callSeq as EntryId,
      conversationId: 1 as ConversationId,
      kind: 'pi.message',
      model: [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: `t${index}`, name: 'read', arguments: {} }],
          timestamp: callSeq,
        } as NonNullable<EntryRecord['model']>[number],
      ],
    });
    records.push({
      id: resultSeq as EntryId,
      conversationId: 1 as ConversationId,
      kind: 'pi.message',
      model: [
        {
          role: 'toolResult',
          toolCallId: `t${index}`,
          toolName: 'read',
          content: [{ type: 'text', text: `ok ${index}` }],
          isError: false,
          timestamp: resultSeq,
        } as NonNullable<EntryRecord['model']>[number],
      ],
    });
  }
  let scannedRaw = 0;
  const scan = async (query: Omit<EntryQuery, 'conversationId'>, limit: number, cursor: Cursor | undefined) => {
    const ascending = query.order === 'ascending';
    const inRange = records.filter(
      (record) =>
        (query.minEntryId === undefined || record.id >= query.minEntryId) &&
        (query.maxEntryId === undefined || record.id <= query.maxEntryId),
    );
    const ordered = ascending ? inRange : inRange.toReversed();
    const offset = typeof cursor?.offset === 'number' ? cursor.offset : 0;
    const items = ordered.slice(offset, offset + limit);
    scannedRaw += items.length;
    return { items, ...(offset + limit < ordered.length ? { next: { offset: offset + limit } } : {}) };
  };
  const lane = durableTranscriptLane(scan, async () => undefined);
  const reader = { sessionId: 'session', laneName: 'main', lane };

  // Limit 99 lands with a leading orphan toolResult (seq 9902); it trims that leading orphan so 98 records remain.
  const latest = await readGroupedTranscriptPage(reader, { limit: 99 }, 0, context);
  expect(scannedRaw).toBeLessThanOrEqual(100);
  expect(latest.items).toHaveLength(1);
  const fragment = latest.items[0]!;
  expect(fragment.kind).toBe('activity');
  if (fragment.kind === 'activity') {
    expect(fragment.continuesOlder).toBe(true);
    expect(fragment.continuesNewer).toBe(false);
    expect(fragment.records).toHaveLength(98);
    expect((fragment.records[0] as { id: string }).id).toBe('9903');
    expect(fragment.calls.every((call) => call.callEntryId !== undefined && call.resultEntryId !== undefined)).toBe(
      true,
    );
  }

  scannedRaw = 0;
  const older = await readGroupedTranscriptPage(reader, { limit: 100, cursor: latest.olderCursor! }, 0, context);
  // 1 composite-cursor boundary replay + 100 page records + 1 lookahead.
  expect(scannedRaw).toBeLessThanOrEqual(102);
  expect(older.items).toHaveLength(1);
  expect(flattenGroupedIds([older, latest])[0]).toBe('9803');
  expect(flattenGroupedIds([older, latest]).at(-1)).toBe('10000');
  expect(new Set(flattenGroupedIds([older, latest])).size).toBe(198);
});

it('enforces the exact 8 MiB UTF-8 JSON budget by splitting oversized activity runs and omitting oversized records', async () => {
  const utf8Chunk = '🚀漢字é"\\'.repeat(250_000); // ~3.2 MiB UTF-8 escaped JSON per record
  const entries: Entry[] = [
    {
      id: '1',
      parentId: null,
      seq: 1,
      timestamp: 1,
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} },
          { type: 'toolCall', id: 'c2', name: 'bash', arguments: {} },
          { type: 'toolCall', id: 'c3', name: 'bash', arguments: {} },
        ],
        timestamp: 1,
      } as AgentMessage,
    },
    {
      id: '2',
      parentId: '1',
      seq: 2,
      timestamp: 2,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'bash',
        content: [{ type: 'text', text: utf8Chunk }],
        isError: false,
        timestamp: 2,
      } as AgentMessage,
    },
    {
      id: '3',
      parentId: '2',
      seq: 3,
      timestamp: 3,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c2',
        toolName: 'bash',
        content: [{ type: 'text', text: utf8Chunk }],
        isError: false,
        timestamp: 3,
      } as AgentMessage,
    },
    {
      id: '4',
      parentId: '3',
      seq: 4,
      timestamp: 4,
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'c3',
        toolName: 'bash',
        content: [{ type: 'text', text: utf8Chunk }],
        isError: false,
        timestamp: 4,
      } as AgentMessage,
    },
  ];
  const findEntries = async (query: TranscriptEntryQuery) => {
    let rows = entries;
    if (query.cursor) {
      rows = rows.filter((entry) =>
        query.order === 'oldestFirst' ? entry.seq > query.cursor!.seq : entry.seq < query.cursor!.seq,
      );
    }
    if (query.order !== 'oldestFirst') rows = [...rows].reverse();
    return rows.slice(0, query.limit);
  };
  const reader = {
    sessionId: 'session',
    laneName: 'main',
    lane: { findEntries, readIdentities: async () => undefined },
  };

  // Single 4-record activity exceeds 8 MiB: splits record-by-record into a valid fragment <= 8 MiB.
  const latest = await readGroupedTranscriptPage(reader, { limit: 10 }, 0, context);
  expect(Buffer.byteLength(JSON.stringify({ ...latest, revision: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(
    8 * 1024 * 1024,
  );
  expect(latest.items).toHaveLength(1);
  expect(latest.items[0]).toMatchObject({
    kind: 'activity',
    id: '3',
    continuesOlder: true,
    continuesNewer: false,
    calls: [
      { toolCallId: 'c2', resultEntryId: '3' },
      { toolCallId: 'c3', resultEntryId: '4' },
    ],
  });
  expect(latest.olderCursor).not.toBeNull();

  const older = await readGroupedTranscriptPage(reader, { limit: 10, cursor: latest.olderCursor! }, 0, context);
  expect(Buffer.byteLength(JSON.stringify({ ...older, revision: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(
    8 * 1024 * 1024,
  );
  expect(older.items).toMatchObject([
    {
      kind: 'activity',
      id: '1',
      continuesOlder: false,
      continuesNewer: true,
      calls: [
        { toolCallId: 'c1', callEntryId: '1', resultEntryId: '2' },
        { toolCallId: 'c2', callEntryId: '1' },
        { toolCallId: 'c3', callEntryId: '1' },
      ],
    },
  ]);
  expect(flattenGroupedIds([older, latest])).toEqual(['1', '2', '3', '4']);

  // Single record > 8 MiB falls back to omitted placeholder.
  const hugeEntries: Entry[] = [
    {
      id: '1',
      parentId: null,
      seq: 1,
      timestamp: 1,
      type: 'message',
      message: { role: 'user', content: 'x'.repeat(9 * 1024 * 1024), timestamp: 1 },
    },
  ];
  const hugeReader = {
    sessionId: 'session',
    laneName: 'main',
    lane: { findEntries: async () => hugeEntries, readIdentities: async () => undefined },
  };
  const hugePage = await readGroupedTranscriptPage(hugeReader, { limit: 10 }, 0, context);
  expect(Buffer.byteLength(JSON.stringify({ ...hugePage, revision: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(
    8 * 1024 * 1024,
  );
  expect(hugePage.items[0]).toMatchObject({ kind: 'entry', entry: { contentOmitted: true } });
});

it('preserves composite multi-message cursors and image references in grouped pages with unchanged entryId hydration', async () => {
  const imageData = Buffer.from('grouped-image').toString('base64');
  const records: EntryRecord[] = [
    {
      id: 1 as EntryId,
      conversationId: 1 as ConversationId,
      kind: 'pi.message',
      model: [
        { role: 'user', content: 'start', timestamp: 1 },
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'img1', name: 'snap', arguments: {} }],
          timestamp: 2,
        } as NonNullable<EntryRecord['model']>[number],
        {
          role: 'toolResult',
          toolCallId: 'img1',
          toolName: 'snap',
          content: [
            { type: 'text', text: 'pic' },
            { type: 'image', data: imageData, mimeType: 'image/png' },
          ],
          isError: false,
          timestamp: 3,
        } as NonNullable<EntryRecord['model']>[number],
      ],
    },
    {
      id: 2 as EntryId,
      conversationId: 1 as ConversationId,
      kind: 'pi.message',
      model: [
        { role: 'assistant', content: [{ type: 'text', text: 'final' }], timestamp: 4 } as NonNullable<
          EntryRecord['model']
        >[number],
      ],
    },
  ];
  const scan = async (query: Omit<EntryQuery, 'conversationId'>, limit: number, cursor: Cursor | undefined) => {
    const ascending = query.order === 'ascending';
    const inRange = records.filter(
      (record) =>
        (query.minEntryId === undefined || record.id >= query.minEntryId) &&
        (query.maxEntryId === undefined || record.id <= query.maxEntryId),
    );
    const ordered = ascending ? inRange : inRange.toReversed();
    const offset = typeof cursor?.offset === 'number' ? cursor.offset : 0;
    const items = ordered.slice(offset, offset + limit);
    return { items, ...(offset + limit < ordered.length ? { next: { offset: offset + limit } } : {}) };
  };
  const lane = durableTranscriptLane(scan, async () => undefined);
  const reader = { sessionId: 'session', laneName: 'main', lane };

  const p1 = await readGroupedTranscriptPage(reader, { limit: 2 }, 0, context);
  const p2 = await readGroupedTranscriptPage(reader, { limit: 2, cursor: p1.olderCursor! }, 0, context);
  const p3 = p2.olderCursor
    ? await readGroupedTranscriptPage(reader, { limit: 2, cursor: p2.olderCursor }, 0, context)
    : undefined;
  const pages = p3 ? [p3, p2, p1] : [p2, p1];
  expect(flattenGroupedIds(pages)).toEqual(['1', '1:1', '1:2', '2']);

  // Image in grouped activity record is referenced, and entryId read returns the full bytes.
  const all = await readGroupedTranscriptPage(reader, { limit: 10 }, 0, context);
  const activity = all.items.find((item) => item.kind === 'activity');
  expect(activity?.kind).toBe('activity');
  if (activity?.kind === 'activity') {
    expect(activity.calls).toEqual([{ toolCallId: 'img1', callEntryId: '1:1', resultEntryId: '1:2' }]);
    const resultRecord = activity.records[1] as { message: { content: unknown[] } };
    expect(resultRecord.message.content[1]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      ref: { entryId: '1:2', part: 1 },
    });
  }
  const hydrated = await readTranscriptPage(reader, { entryId: '1:2' }, 0, context);
  expect((hydrated.entries[0] as { message: { content: unknown[] } }).message.content[1]).toEqual({
    type: 'image',
    data: imageData,
    mimeType: 'image/png',
  });
});

it('enforces the durableTranscriptLane raw-record scan ceiling on sparse/filtered scans', async () => {
  let scannedRaw = 0;
  const scan = async (_query: Omit<EntryQuery, 'conversationId'>, limit: number, cursor: Cursor | undefined) => {
    const offset = typeof cursor?.offset === 'number' ? cursor.offset : 0;
    const items: EntryRecord[] = Array.from({ length: limit }, (_, index) => ({
      id: (1000 - offset - index) as EntryId,
      conversationId: 1 as ConversationId,
      kind: 'pi.message',
      model: [],
    }));
    scannedRaw += items.length;
    return { items, next: { offset: offset + items.length } };
  };
  const lane = durableTranscriptLane(scan, async () => undefined);
  // Requesting limit 10 with a cursor that filters out boundary records still stops at maxRawRecords = 200.
  await lane.findEntries({ order: 'newestFirst', limit: 10 }, context);
  expect(scannedRaw).toBeLessThanOrEqual(200);
});

function itemsReader(entries: Entry[]) {
  const findEntries = vi.fn(async (query: TranscriptEntryQuery) => {
    let rows = entries;
    if (query.cursor)
      rows = rows.filter((entry) =>
        query.order === 'oldestFirst' ? entry.seq > query.cursor!.seq : entry.seq < query.cursor!.seq,
      );
    if (query.order !== 'oldestFirst') rows = [...rows].reverse();
    return rows.slice(0, query.limit);
  });
  return { sessionId: 's', laneName: 'main', lane: { findEntries, readIdentities: async () => undefined } };
}

function historyFixture() {
  const entries: Entry[] = [];
  const push = (message: unknown) => {
    const seq = entries.length + 1;
    entries.push({ id: String(seq), parentId: null, seq, timestamp: seq, type: 'message', message } as Entry);
    return String(seq);
  };
  const user = (text: string) => push({ role: 'user', content: text, timestamp: 1 });
  const say = (text: string | undefined, calls: string[] = []) =>
    push({
      role: 'assistant',
      content: [
        ...(text === undefined ? [] : [{ type: 'text', text }]),
        ...calls.map((id) => ({ type: 'toolCall', id, name: id.startsWith('bad') ? 'bash' : 'read', arguments: {} })),
      ],
      stopReason: calls.length ? 'toolUse' : 'stop',
      timestamp: 1,
    });
  const result = (toolCallId: string, text = toolCallId) =>
    push({
      role: 'toolResult',
      toolCallId,
      toolName: 'read',
      content: [{ type: 'text', text }],
      isError: toolCallId.startsWith('bad'),
      timestamp: 1,
    });
  return { entries, user, say, result };
}

const itemIds = (items: readonly { kind: string; entry?: unknown; records?: unknown[] }[]) =>
  items.map((item) =>
    item.kind === 'entry' ? (item.entry as { id: string }).id : (item.records![0] as { id: string } | undefined)?.id,
  );

it('returns a full turn-aligned page 1 for a prompt, prose and a 39-tool run above earlier turns', async () => {
  const fixture = historyFixture();
  for (let turn = 0; turn < 30; turn++) {
    fixture.user(`earlier ${turn}`);
    fixture.say(`answer ${turn}`);
  }
  const prompt = fixture.user('Run the verification');
  const prose = fixture.say('I will verify each step.');
  const start = fixture.say('Running Step 1 verification', ['t0']);
  fixture.result('t0');
  for (let call = 1; call < 39; call++) {
    fixture.say(undefined, [`t${call}`]);
    fixture.result(`t${call}`);
  }
  const reader = itemsReader(fixture.entries);
  const page = await readTranscriptItems(reader, {}, 0, context);
  expect(page.turnAligned).toBe(true);
  expect(page.items.length).toBeGreaterThanOrEqual(20);
  expect(page.items[0]).toMatchObject({ kind: 'entry', entry: { message: { role: 'user' } } });
  const run = page.items.at(-1)!;
  expect(run).toMatchObject({ kind: 'activity', id: start, ordinalBase: 'start' });
  if (run.kind !== 'activity') throw new Error('expected activity');
  expect(run.head).toBeUndefined();
  expect(run.records).toHaveLength(78);
  expect(run.calls).toHaveLength(39);
  expect(run.calls[38]).toMatchObject({ toolCallId: 't38', ordinal: 38 });
  expect(run.totals).toEqual({ calls: 39, failed: 0, names: ['read'], complete: true });
  expect(itemIds(page.items).slice(-3)).toEqual([prompt, prose, start]);
  // Scans in 200-record batches, never one record at a time.
  expect(reader.lane.findEntries.mock.calls.every(([query]) => (query.limit ?? 0) <= 200)).toBe(true);
  expect(page.olderCursor).toBe(page.startCursor);

  const older = await readTranscriptItems(reader, { cursor: page.olderCursor!, items: 50 }, 0, context);
  expect(older.olderCursor).toBeNull();
  expect(older.turnAligned).toBe(true);
  const seen = [...itemIds(older.items), ...itemIds(page.items)];
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen).toHaveLength(63);
});

it('cuts a run over 2 MiB to head, gap and tail, keeps the prompt and reads the middle on demand', async () => {
  const fixture = historyFixture();
  fixture.user('earlier');
  fixture.say('earlier answer');
  const prompt = fixture.user('Verify the build');
  const start = fixture.say('Running Step 1 verification', ['bad0']);
  fixture.result('bad0', 'x'.repeat(400_000));
  for (let call = 1; call < 12; call++) {
    fixture.say(undefined, [`t${call}`]);
    fixture.result(`t${call}`, 'x'.repeat(400_000));
  }
  const reader = itemsReader(fixture.entries);
  const page = await readTranscriptItems(reader, { items: 1 }, 0, context);
  expect(page.turnAligned).toBe(true);
  expect(itemIds(page.items)[0]).toBe(prompt);
  const run = page.items[1]!;
  if (run.kind !== 'activity') throw new Error('expected activity');
  expect(run.head).toMatchObject([
    { id: start, message: { content: [{ text: 'Running Step 1 verification' }, { id: 'bad0' }] } },
  ]);
  expect(run.gap?.groupCursor).toEqual(expect.any(String));
  expect(run.totals).toEqual({ calls: 12, failed: 1, names: ['bash', 'read'], complete: true });
  expect(JSON.stringify(run).length).toBeLessThan(2.1 * 1024 * 1024);
  expect(run.records.at(-1)).toMatchObject({ id: String(fixture.entries.length) });
  // The page continues strictly before the head: the omitted middle never comes back through scroll-back.
  expect(page.olderCursor).toBe(transcriptCursor('s', 'main', 0, Number(prompt), 0));

  const headId = Number(start);
  const tailFirst = Number((run.records[0] as { id: string }).id);
  const middle: string[] = [];
  let cursor: string | null = run.gap!.groupCursor;
  while (cursor) {
    const part = await readActivityRun(reader, { groupCursor: cursor, limit: 3 }, 0, context);
    middle.unshift(...part.records.map((record) => (record as { id: string }).id));
    cursor = part.olderCursor;
  }
  expect(middle).toEqual(Array.from({ length: tailFirst - headId - 1 }, (_, index) => String(headId + 1 + index)));
  expect(run.gap!.omittedCalls).toBe(Math.floor(middle.length / 2));
  await expect(readActivityRun(reader, { groupCursor: run.gap!.groupCursor }, 1, context)).rejects.toThrow(
    'STALE_TRANSCRIPT_CURSOR',
  );
  await expect(readActivityRun(reader, { groupCursor: page.olderCursor! }, 0, context)).rejects.toThrow(
    'Invalid activity run cursor',
  );
});

it('returns a separate turn head or turnHeadMissing for a run past the 2,000-record scan cap', async () => {
  const build = (pairs: number) => {
    const fixture = historyFixture();
    fixture.user('earlier');
    const prompt = fixture.user('Long task');
    const start = fixture.say('Starting the long run', ['c0']);
    fixture.result('c0');
    for (let call = 1; call < pairs; call++) {
      fixture.say(undefined, [`c${call}`]);
      fixture.result(`c${call}`);
    }
    return { reader: itemsReader(fixture.entries), prompt, start };
  };
  const found = build(1200);
  const page = await readTranscriptItems(found.reader, {}, 0, context);
  expect(page.items).toHaveLength(1);
  const run = page.items[0]!;
  if (run.kind !== 'activity') throw new Error('expected activity');
  expect(run.ordinalBase).toBe('unknown');
  expect(run.calls.every((call) => call.ordinal === undefined)).toBe(true);
  expect(run.totals?.complete).toBe(false);
  expect(page.turnAligned).toBe(false);
  expect(page.turnHeadMissing).toBeUndefined();
  expect(page.turnHead).toMatchObject([
    { kind: 'entry', entry: { id: found.prompt } },
    { kind: 'activity', id: found.start, head: [{ id: found.start }] },
  ]);
  const scanned = found.reader.lane.findEntries.mock.calls.map(([query]) => query.limit ?? 0);
  expect(scanned.slice(0, -1).reduce((sum, limit) => sum + limit, 0)).toBe(2000);
  expect(scanned.at(-1)).toBe(500);

  const missing = build(1300);
  const missingPage = await readTranscriptItems(missing.reader, {}, 0, context);
  expect(missingPage.turnHead).toBeUndefined();
  expect(missingPage.turnHeadMissing).toBe(true);
  expect(missingPage.items[0]).toMatchObject({ kind: 'activity', ordinalBase: 'unknown' });
});

it('keeps legacy grouped-v1 pages unchanged next to items-v1', async () => {
  const fixture = historyFixture();
  fixture.user('Inspect');
  fixture.say('Looking', ['a']);
  fixture.result('a');
  const reader = itemsReader(fixture.entries);
  const legacy = await readGroupedTranscriptPage(reader, { limit: 10 }, 0, context);
  expect(legacy.items).toEqual([
    { kind: 'entry', entry: expect.objectContaining({ id: '1' }) },
    {
      kind: 'activity',
      id: '2',
      records: [expect.objectContaining({ id: '2' }), expect.objectContaining({ id: '3' })],
      calls: [{ toolCallId: 'a', callEntryId: '2', resultEntryId: '3' }],
      continuesOlder: false,
      continuesNewer: false,
    },
  ]);
  expect(legacy).not.toHaveProperty('turnAligned');
});
