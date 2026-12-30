import { matchesEntryMetadata, type EntryMetadataFilter } from '@agimon-ai/po-agent';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import {
  buildSubagentEntryMetadata,
  type listSubagentResults,
  type readSessionHistoryAround,
  type readSessionHistoryEntry,
  type searchSessionHistory,
  type summarizeHistoryTags,
} from '@agimon-ai/po-session/historyQuery';
import { describe, expect, it, vi } from 'vitest';

import { createHistoryNamespace } from '../../../src/services/historyNamespace';
import type { HistorySessionReads } from '../../../src/services/historyNamespace/type';

function session(): Required<Omit<HistorySessionReads, 'conversationId'>> & { conversationId: string } {
  const records = Array.from({ length: 30 }, (_, index) => {
    const seq = index + 1;
    const tagged = seq % 3 === 0;
    return {
      seq,
      kind: tagged ? 'subagent-notify' : 'pi.user',
      text: tagged ? 'finding ' + seq + '\nline 2\nline 3' : 'user ' + seq,
      metadata: tagged
        ? buildSubagentEntryMetadata({
            source: 'po-team',
            deliveryKind: 'background',
            primaryResult: true,
            agent: 'po-scout',
            runId: 'run-' + seq,
            modes: seq < 15 ? ['plan'] : [],
          })
        : undefined,
    };
  });
  const project = (record: (typeof records)[number]) => ({
    id: String(record.seq),
    seq: record.seq,
    durableKind: record.kind,
    type: 'custom',
    customType: record.kind,
    data: { content: record.text },
    ...(record.metadata ? { metadata: record.metadata } : {}),
  });
  return {
    conversationId: '1',
    readMetadataIndex: vi.fn(async (filter: EntryMetadataFilter = {}) => ({
      items: records
        .filter((record) => record.metadata && matchesEntryMetadata(record, filter))
        .map((record) => ({ id: String(record.seq), seq: record.seq, kind: record.kind, metadata: record.metadata! })),
      truncated: false,
    })),
    readEntriesById: vi.fn(async (ids: readonly string[]) =>
      ids.flatMap((id) => records.filter((record) => String(record.seq) === id.split(':')[0]).map(project)),
    ),
    findLatestCompactionBoundary: vi.fn(async () => '15'),
    scanHistory: vi.fn(async ({ order = 'newest', maxEntryId, minEntryId, limit }) => {
      let range = records.filter(
        (record) =>
          (maxEntryId === undefined || record.seq <= Number(maxEntryId)) &&
          (minEntryId === undefined || record.seq >= Number(minEntryId)),
      );
      if (order === 'newest') range = range.reverse();
      const page = range.slice(0, limit);
      return {
        entries: page.map(project),
        ...(page.length ? { lastEntryId: String(page.at(-1)!.seq) } : {}),
        done: range.length <= limit,
      };
    }),
  };
}

function setup(overrides: Partial<PoCodemodeRun> = {}) {
  const reads = session();
  let active = true;
  const cleanups: Array<() => unknown> = [];
  const notes: string[] = [];
  const namespace = createHistoryNamespace({ sessionId: 'local', session: () => reads, available: () => active });
  const api = namespace.bind({
    sessionId: 'local',
    caller: 'main',
    signal: new AbortController().signal,
    note(message: string) {
      notes.push(message);
    },
    onDispose(fn) {
      cleanups.push(fn);
    },
    ...overrides,
  }) as {
    tags: (...args: unknown[]) => ReturnType<typeof summarizeHistoryTags>;
    subagents: (...args: unknown[]) => ReturnType<typeof listSubagentResults>;
    search: (...args: unknown[]) => ReturnType<typeof searchSessionHistory>;
    read: (...args: unknown[]) => ReturnType<typeof readSessionHistoryEntry>;
    around: (...args: unknown[]) => ReturnType<typeof readSessionHistoryAround>;
  };
  return {
    api,
    namespace,
    reads,
    notes,
    dispose: () => cleanups.forEach((fn) => fn()),
    withdraw: () => {
      active = false;
    },
  };
}

describe('history namespace', () => {
  it('declares exactly the members it binds', () => {
    const { api, namespace } = setup();
    expect(namespace).toMatchObject({ name: 'history', portable: true, guide: 'codemode-how-to-history' });
    expect(namespace.declarations.length).toBeLessThan(24_000);
    for (const member of Object.keys(api)) expect(namespace.declarations).toContain('  ' + member + '(');
    expect(Object.keys(api).sort()).toEqual(['around', 'read', 'search', 'subagents', 'tags']);
    expect(Object.getPrototypeOf(api)).toBeNull();
  });

  it.each([
    ['tags', 'limit', 1, 500],
    ['subagents', 'limit', 1, 50],
    ['search', 'limit', 1, 50],
    ['search', 'offset', 0, 1000],
    ['search', 'maxRawScan', 1, 500],
    ['search', 'previewLines', 1, 80],
    ['search', 'maxLineChars', 20, 2000],
    ['search', 'previewChars', 100, 8000],
    ['read', 'lineOffset', 0, 10000000],
    ['read', 'lineLimit', 1, 500],
    ['read', 'maxLineChars', 20, 4000],
    ['read', 'maxChars', 100, 32000],
    ['around', 'before', 0, 20],
    ['around', 'after', 0, 20],
    ['around', 'maxLineChars', 20, 2000],
  ] as const)('publishes and enforces %s.%s bounds', async (member, field, min, max) => {
    const { api, namespace } = setup();
    const comment = namespace.declarations
      .split('\n  ' + member + '(')[0]
      ?.split('\n')
      .at(-1);
    expect(comment).toContain(field + ' ' + min + ' to ' + max);
    const target = member === 'read' || member === 'around' ? { entryId: 12 } : {};
    const call = (value: number) => api[member]({ ...target, [field]: value });
    await call(min);
    await call(max);
    if (
      (member === 'read' && (field === 'maxLineChars' || field === 'maxChars')) ||
      (member === 'around' && (field === 'before' || field === 'after'))
    ) {
      await call(min - 1);
      await call(max + 1);
      await expect(call(min + 0.5)).rejects.toThrow('must be an integer');
      return;
    }
    await expect(call(min - 1)).rejects.toThrow(RangeError);
    await expect(call(max + 1)).rejects.toThrow(RangeError);
    await expect(call(min + 0.5)).rejects.toThrow('must be an integer');
  });

  it('warns about both oversized character budgets without losing the read', async () => {
    const { api, notes } = setup();
    const result = await api.read({ entryId: 12, maxLineChars: 10000, maxChars: 50000 });
    expect(result.body?.text).toContain('line 3');
    expect(notes.join(' ')).toContain('maxLineChars from 10000 to 4000');
    expect(notes.join(' ')).toContain('maxChars from 50000 to 32000');
  });

  it('continues a bounded read at the advertised next line offset', async () => {
    const { api, namespace } = setup();
    expect(namespace.declarations).toContain('lineOffset: body.nextLineOffset');
    const first = await api.read({ entryId: 12, lineLimit: 2 });
    expect(first.body?.nextLineOffset).toBe(2);
    const last = await api.read({ entryId: 12, lineOffset: first.body?.nextLineOffset, lineLimit: 2 });
    expect(last.body?.text).toBe('line 3');
    expect(last.body?.nextLineOffset).toBeUndefined();
  });

  it('serves the main agent and subagents with indexed queries, slicing and paging with zero warnings on valid calls', async () => {
    const { api, reads, notes } = setup({ caller: 'child' });
    const tags = await api.tags({ prefix: 'mode:' });
    expect(tags.tags).toEqual([{ tag: 'mode:plan', count: 4, compacted: 4, active: 0 }]);
    const compacted = await api.subagents({ scope: 'compacted', mode: 'plan', limit: 2 });
    expect(compacted.items.map((item: { entryId: string }) => item.entryId)).toEqual(['12', '9']);
    const next = await api.subagents({ scope: 'compacted', mode: 'plan', limit: 2, cursor: compacted.nextCursor });
    expect(next.items.map((item: { entryId: string }) => item.entryId)).toEqual(['6', '3']);
    const read = await api.read({ entryId: '12', lineOffset: 1, lineLimit: 1 });
    expect(read.body).toMatchObject({ text: 'line 2', nextLineOffset: 2 });
    const readNumeric = await api.read({ entryId: 12, lineOffset: 1, lineLimit: 1 });
    expect(readNumeric).toMatchObject({ found: true, entryId: '12', body: { text: 'line 2', nextLineOffset: 2 } });
    const around = await api.around({ entryId: 12, before: 1, after: 1 });
    expect(around.before.map((item: { entryId: string }) => item.entryId)).toEqual(['11']);
    const bounded = await api.search({ afterEntryId: 28, beforeEntryId: 30, limit: 5 });
    expect(bounded.items.map((item: { entryId: string }) => item.entryId)).toEqual(['29']);
    const search = await api.search({ query: 'user 2', limit: 2, offset: 1 });
    expect(search.indexed).toBe(false);
    expect(vi.mocked(reads.readEntriesById).mock.calls.every(([ids]) => ids.length <= 50)).toBe(true);
    // Results are detached copies.
    (compacted.items[0]?.metadata?.tags as string[] | undefined)?.push('mutated');
    expect((await api.subagents({ limit: 1 })).items[0]?.metadata?.tags).not.toContain('mutated');
    expect(notes).toEqual([]);
  });

  it('recovers unambiguous order, tag, line-limit, trailing undefined, and harmless extra query fields with deduplicated warnings', async () => {
    const { api, notes } = setup();

    // Reproducer 1: history.search({ order: 'asc' }) and batched Promise.all deduplication
    const [asc1, asc2] = await Promise.all([
      api.search({ tags: ['mode:plan'], order: 'asc', limit: 2 }),
      api.search({ tags: ['mode:plan'], order: 'ASC', limit: 2 }),
    ]);
    expect(asc1.items.map((item: { entryId: string }) => item.entryId)).toEqual(['3', '6']);
    expect(asc2.items.map((item: { entryId: string }) => item.entryId)).toEqual(['3', '6']);

    const desc = await api.search({ tags: ['mode:plan'], order: 'descending', limit: 2 });
    expect(desc.items.map((item: { entryId: string }) => item.entryId)).toEqual(['12', '9']);

    const fallbackOrder = await api.search({ tags: ['mode:plan'], order: 'chronological', limit: 2 });
    expect(fallbackOrder.items.map((item: { entryId: string }) => item.entryId)).toEqual(['12', '9']);

    const [unknownOrder, normalizedOrder] = await Promise.all([
      api.search({ tags: ['mode:plan'], order: 'constructor', limit: 1 }),
      api.search({ tags: ['mode:plan'], order: ' OLDEST ', limit: 1 }),
    ]);
    expect(unknownOrder.items[0]?.entryId).toBe('12');
    expect(normalizedOrder.items[0]?.entryId).toBe('3');

    // Reproducer 2: history.search({ tag: 'mode:plan' }) and redundant matching tag + tags
    const singleTag = await api.search({ tag: 'mode:plan', limit: 2 });
    expect(singleTag.items.map((item: { entryId: string }) => item.entryId)).toEqual(['12', '9']);
    const matchingBoth = await api.subagents({ tag: ['mode:plan'], tags: ['mode:plan'], limit: 1 });
    expect(matchingBoth.items.map((item: { entryId: string }) => item.entryId)).toEqual(['12']);

    // Reproducer 3: history.read({ entryId, limit }) and maxLines
    const readLimit = await api.read({ entryId: '12', lineOffset: 1, limit: 1 });
    expect(readLimit.body).toMatchObject({ text: 'line 2', nextLineOffset: 2 });
    const readMaxLines = await api.read({ entryId: '12', lineOffset: 1, maxLines: 1 });
    expect(readMaxLines.body).toMatchObject({ text: 'line 2', nextLineOffset: 2 });

    // Harmless unrecognized extra fields on read-only queries and trailing undefined args
    const extraFields = await api.search({ tags: ['mode:plan'], maxPreviewChars: 100, limit: 1 }, undefined);
    expect(extraFields.items.map((item: { entryId: string }) => item.entryId)).toEqual(['12']);

    // Deduplicated: two 'asc'/'ASC' calls produce one warning, and raw unrecognized order value is not echoed.
    const ascWarnings = notes.filter((n) => n.includes('not "asc"'));
    expect(ascWarnings).toHaveLength(1);
    expect(notes.some((n) => n.includes('chronological'))).toBe(false);
    expect(notes.some((n) => n.includes('uses "tags", not "tag"'))).toBe(true);
    expect(notes.some((n) => n.includes('uses "lineLimit", not "limit"'))).toBe(true);
    expect(notes.some((n) => n.includes('uses "lineLimit", not "maxLines"'))).toBe(true);
    expect(notes.some((n) => n.includes('ignored unrecognized field (maxPreviewChars)'))).toBe(true);
    expect(notes.some((n) => n.includes('trailing undefined'))).toBe(true);
  });

  it('clamps around windows and reports the applied counts', async () => {
    const { api, notes } = setup();
    const result = await api.around({ entryId: 2, before: -1, after: 40 });
    expect(result.before).toHaveLength(0);
    expect(result.after).toHaveLength(20);
    expect(notes.join(' ')).toContain('applied before: 0');
    expect(notes.join(' ')).toContain('applied after: 20');
  });

  it('rejects conflicting aliases and bad input before any storage read', async () => {
    const { api, reads, notes } = setup();
    await expect(api.search({ tag: 'mode:plan', tags: ['subagent:result'] })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
      message: expect.stringContaining('conflicting "tags" and "tag"'),
    });
    await expect(api.read({ entryId: '12', lineLimit: 10, limit: 20 })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
      message: expect.stringContaining('conflicting "lineLimit" and "limit"'),
    });
    await expect(api.read({ entryId: '12', limit: 10, maxLines: 20 })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
    });
    await expect(api.search({ tag: 42 })).rejects.toMatchObject({ code: 'member/invalid_args', ran: false });
    await expect(api.search({ order: 123 })).rejects.toMatchObject({ code: 'member/invalid_args', ran: false });
    await expect(api.search({ tags: 'x' })).rejects.toThrow('array of strings');
    await expect(api.search({ limit: 1.5 })).rejects.toThrow('integer');
    await expect(api.search({}, 'extra')).rejects.toMatchObject({ code: 'member/invalid_args', ran: false });
    await expect(api.read({})).rejects.toThrow('entryId');
    await expect(api.read({ entryId: 0 })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
      message: 'entryId must be a non-empty string or positive integer.',
    });
    await expect(api.read({ entryId: 1.5 })).rejects.toMatchObject({
      code: 'member/invalid_args',
      ran: false,
    });
    await expect(api.around('12')).rejects.toThrow('options object');
    await expect(api.subagents({ scope: 'everything' })).rejects.toThrow('scope');
    expect(reads.readMetadataIndex).not.toHaveBeenCalled();
    expect(reads.scanHistory).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it('refuses foreign sessions, aborted runs and disposed registrations', async () => {
    await expect(setup({ sessionId: 'other' }).api.tags()).rejects.toThrow('Wrong history session');
    const controller = new AbortController();
    controller.abort();
    await expect(setup({ signal: controller.signal }).api.tags()).rejects.toThrow();
    const disposed = setup();
    disposed.dispose();
    await expect(disposed.api.tags()).rejects.toThrow('no longer available');
    const withdrawn = setup();
    withdrawn.withdraw();
    await expect(withdrawn.api.subagents()).rejects.toThrow('no longer available');
  });

  it('explains a host without indexed history', async () => {
    const namespace = createHistoryNamespace({ sessionId: 'local', session: () => ({}), available: () => true });
    const api = namespace.bind({
      sessionId: 'local',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
    }) as Record<'tags', () => Promise<unknown>>;
    await expect(api.tags()).rejects.toThrow('does not offer indexed history');
  });
});
