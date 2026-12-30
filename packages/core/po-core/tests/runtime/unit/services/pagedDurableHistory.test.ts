import type { EntryRecord } from '@agimon-ai/po-agent';
import { projectDurableEntries, type PoSessionEntry as Entry } from '@agimon-ai/po-agent/sessionFormat';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { describe, expect, it } from 'vitest';

import { durableEntriesNewestFirst, type DurableEntryScan } from '../../../../src/services/transcriptPages';
import { createSessionServices } from '../../../../src/systems/main/adapters/headlessSessionServices';
const CREATED_AT = 1_700_000_000_000;

describe('paged durable history', () => {
  const records = Array.from({ length: 305 }, (_, index) => ({
    id: index * 2 + 1,
    conversationId: index < 150 ? 1 : 2,
    kind: 'pi.user',
    model: [
      { role: 'user', content: `message-${index}`, timestamp: CREATED_AT },
      ...(index === 205 ? [{ role: 'user', content: 'composite', timestamp: CREATED_AT }] : []),
    ],
  })) as unknown as EntryRecord[];
  function scanner() {
    let calls = 0;
    const scan: DurableEntryScan = async (query, limit, cursor) => {
      calls++;
      const matching = records
        .filter((record) => query.maxEntryId === undefined || record.id <= query.maxEntryId)
        .toReversed();
      const offset = cursor === undefined ? 0 : Number(cursor.offset);
      const items = matching.slice(offset, offset + limit);
      return { items, ...(offset + limit < matching.length ? { next: { offset: offset + limit } } : {}) };
    };
    return { scan, calls: () => calls };
  }
  it('starts headless message reads small without truncating the branch or changing ancestry', async () => {
    const { scan } = scanner();
    const limits: number[] = [];
    const scanEntries: DurableEntryScan = (query, limit, cursor, context) => {
      if (query.order === 'descending') limits.push(limit);
      return scan(query, limit, cursor, context);
    };
    const services = createSessionServices({ runtime: { scanEntries } } as unknown as Parameters<
      typeof createSessionServices
    >[0]);
    const entries = [];
    for await (const entry of services.headlessEntriesNewestFirst({ type: 'message' })) {
      if (!entries.length) expect(limits).toEqual([16]);
      entries.push([entry.id, entry.parentId]);
    }
    expect(limits).toEqual([16, 100, 100, 100]);
    expect(entries).toEqual(
      projectDurableEntries(records, null)
        .reverse()
        .map(({ id, parentId }) => [id, parentId]),
    );
  });
  it('matches full projection across pages, fork ids and composite records', async () => {
    const { scan } = scanner();
    const entries: Entry[] = [];
    for await (const entry of durableEntriesNewestFirst(scan, BACKGROUND_CONTEXT)) entries.push(entry);
    expect(entries.toReversed()).toEqual(projectDurableEntries(records));
  });
  it('stops storage reads when the consumer stops', async () => {
    const source = scanner();
    for await (const entry of durableEntriesNewestFirst(source.scan, BACKGROUND_CONTEXT)) {
      expect(entry.id).toBe('609');
      break;
    }
    // One page and its raw predecessor, never the rest of the branch.
    expect(source.calls()).toBe(2);
  });
  it('returns an empty branch without further reads', async () => {
    const entries: Entry[] = [];
    for await (const entry of durableEntriesNewestFirst(async () => ({ items: [] }), BACKGROUND_CONTEXT))
      entries.push(entry);
    expect(entries).toEqual([]);
  });
});

it('reserves native origin and replacement bodies for headless history', async () => {
  const humanAuthor = { name: 'Pat' };
  const edits = [
    {
      target: 1,
      action: 'replace',
      messages: [{ role: 'user', content: 'private replacement', timestamp: CREATED_AT }],
    },
  ];
  const items = [
    { id: 3, kind: 'native.edit', edits },
    {
      id: 2,
      kind: 'pi.user',
      model: [
        { role: 'user', content: 'one' },
        { role: 'user', content: 'two' },
      ],
    },
    {
      id: 1,
      kind: 'po.entry',
      data: {
        type: 'message',
        humanAuthor,
        operationActor: { token: 'secret' },
        operationModelPrompt: 'hidden',
        message: { role: 'user', content: 'hello' },
      },
    },
  ] as unknown as EntryRecord[];
  const scanEntries = async () => ({ items });
  const services = createSessionServices({ runtime: { scanEntries } } as unknown as Parameters<
    typeof createSessionServices
  >[0]);
  const history: Record<string, unknown>[] = [];
  for await (const entry of services.headlessEntriesNewestFirst()) history.push(entry);
  expect(history).toMatchObject([
    { durableKind: 'native.edit', edits },
    { id: '2:1', durableKind: 'pi.user' },
    { id: '2', durableKind: 'pi.user' },
    { durableKind: 'po.entry', humanAuthor },
  ]);
  expect(JSON.stringify(history)).not.toMatch(/secret|hidden/);
  expect(history[1]).not.toHaveProperty('edits');
  const ordinary: Record<string, unknown>[] = [];
  for await (const entry of services.entriesNewestFirst()) ordinary.push(entry);
  expect(ordinary).toEqual(projectDurableEntries(items.toReversed()).reverse());
  expect(JSON.stringify(ordinary)).not.toMatch(/private replacement|durableKind|edits/);
});
