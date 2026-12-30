import { describe, expect, it } from 'vitest';

import {
  buildCompactedTaggedDigest,
  buildSubagentEntryMetadata,
  extractEntryText,
  HISTORY_RESPONSE_CHARS,
  listSubagentResults,
  parseProjectedEntryId,
  readSessionHistoryAround,
  readSessionHistoryEntry,
  searchSessionHistory,
  sliceLines,
  summarizeHistoryTags,
} from '../../../src/exports/historyQuery';
import { assistant, custom, fakeSource, type FakeRecord, user } from './historyFixture';

function history(count: number, taggedEvery = 0): FakeRecord[] {
  return Array.from({ length: count }, (_, index) => {
    const seq = index + 1;
    const tagged = taggedEvery > 0 && seq % taggedEvery === 0;
    return {
      seq,
      kind: tagged ? 'subagent-notify' : 'pi.user',
      entries: [
        tagged
          ? custom('subagent-notify', { content: 'result ' + seq + '\nline two\nneedle here' })
          : user('message ' + seq),
      ],
      ...(tagged
        ? {
            metadata: buildSubagentEntryMetadata({
              source: 'po-team',
              deliveryKind: 'background',
              primaryResult: true,
              agent: seq % 2 ? 'po-scout' : 'po-planner',
              status: 'completed',
              runId: 'run-' + seq,
              modes: seq > 50 ? ['plan'] : [],
              planFlavor: seq > 50 ? 'standard' : undefined,
            }),
          }
        : {}),
    };
  });
}

describe('entry ids, text and line slicing', () => {
  it('parses single and multi-message ids', () => {
    expect(parseProjectedEntryId('42')).toEqual({ seq: 42 });
    expect(parseProjectedEntryId('42:1')).toEqual({ seq: 42, position: 1 });
    expect(() => parseProjectedEntryId('x')).toThrow(TypeError);
    expect(() => parseProjectedEntryId('0')).toThrow(TypeError);
  });

  it('extracts readable text without thinking and with compact tool calls', () => {
    const text = extractEntryText(assistant('answer'));
    expect(text).toContain('answer');
    expect(text).not.toContain('secret reasoning');
    expect(text).toMatch(/\[tool_call exec\(.{1,200}\)\]/u);
    expect(extractEntryText(custom('x', { output: 'out' }))).toBe('out');
    expect(extractEntryText({ type: 'compaction', summary: 'sum' })).toBe('sum');
    expect(extractEntryText({ type: 'message', message: { role: 'user', content: [{ type: 'image' }] } })).toBe(
      '[image]',
    );
  });

  it('windows lines with truncation and a continuation offset', () => {
    const text = Array.from({ length: 10 }, (_, index) => 'line ' + index + ' ' + 'y'.repeat(index * 10)).join('\n');
    const first = sliceLines(text, { lineLimit: 3, maxLineChars: 30 });
    expect(first.returnedLines).toBe(3);
    expect(first.nextLineOffset).toBe(3);
    expect(first.totalLines).toBe(10);
    const next = sliceLines(text, { lineOffset: first.nextLineOffset, lineLimit: 3, maxLineChars: 30 });
    expect(next.text.split('\n')[0]).toMatch(/^line 3/u);
    expect(next.truncatedLines).toBeGreaterThan(0);
    expect(next.text.split('\n').every((line) => line.length <= 30)).toBe(true);
    const last = sliceLines(text, { lineOffset: 9 });
    expect(last.nextLineOffset).toBeUndefined();
    expect(() => sliceLines(text, { lineLimit: 0 })).toThrow(RangeError);
  });
});

describe('indexed search', () => {
  it('fetches at most limit ids and pages by cursor or offset', async () => {
    const { source, calls } = fakeSource(history(100, 5));
    const first = await searchSessionHistory(source, { tags: ['subagent:result'], limit: 3 });
    expect(first.indexed).toBe(true);
    expect(first.items.map((item) => item.entryId)).toEqual(['100', '95', '90']);
    expect(calls.ids).toEqual([['100', '95', '90']]);
    expect(first.nextCursor).toBeDefined();
    const second = await searchSessionHistory(source, {
      tags: ['subagent:result'],
      limit: 3,
      cursor: first.nextCursor,
    });
    expect(second.items.map((item) => item.entryId)).toEqual(['85', '80', '75']);
    const offset = await searchSessionHistory(source, { tags: ['subagent:result'], limit: 3, offset: 3 });
    expect(offset.items.map((item) => item.entryId)).toEqual(['85', '80', '75']);
    await expect(
      searchSessionHistory(source, { tags: ['subagent:result'], offset: 1, cursor: first.nextCursor }),
    ).rejects.toThrow('not both');
    await expect(searchSessionHistory(source, { tags: ['mode:plan'], cursor: first.nextCursor })).rejects.toThrow(
      'cursor',
    );
    const other = fakeSource(history(100, 5), { conversationId: '9' });
    await expect(
      searchSessionHistory(other.source, { tags: ['subagent:result'], cursor: first.nextCursor }),
    ).rejects.toThrow('cursor');
    await expect(searchSessionHistory(source, { tags: ['subagent:result'], cursor: 'garbage' })).rejects.toThrow(
      'cursor',
    );
  });

  it('applies text post-filters within the indexed fetch cap and reports matched lines', async () => {
    const { source } = fakeSource(history(100, 5));
    const result = await searchSessionHistory(source, { tags: ['subagent:result'], query: 'NEEDLE', limit: 2 });
    expect(result.items).toHaveLength(2);
    expect(result.items[0]!.matchedLines).toEqual([{ line: 2, text: 'needle here' }]);
  });

  it('splits by the compaction boundary', async () => {
    const { source } = fakeSource(history(100, 5), { boundary: 51 });
    const compacted = await listSubagentResults(source, { scope: 'compacted', limit: 50 });
    expect(compacted.items.every((item) => item.seq < 51)).toBe(true);
    expect(compacted.items).toHaveLength(10);
    const active = await listSubagentResults(source, { scope: 'active', mode: 'plan', limit: 50 });
    expect(active.items.every((item) => item.seq >= 51)).toBe(true);
    const scout = await listSubagentResults(source, { agent: 'po-scout', limit: 50 });
    expect(scout.items.every((item) => item.metadata?.attrs?.['agent'] === 'po-scout')).toBe(true);
    const none = fakeSource(history(10, 5));
    expect((await listSubagentResults(none.source, { scope: 'compacted' })).items).toEqual([]);
  });

  it('keeps every response under the response budget', async () => {
    const big = Array.from({ length: 50 }, (_, index) => ({
      seq: index + 1,
      kind: 'note',
      entries: [custom('note', { content: Array.from({ length: 80 }, () => 'z'.repeat(1990)).join('\n') })],
      metadata: { tags: ['big'] },
    }));
    const { source } = fakeSource(big);
    const result = await searchSessionHistory(source, {
      tags: ['big'],
      limit: 50,
      previewLines: 80,
      maxLineChars: 2000,
      previewChars: 8000,
    });
    expect(JSON.stringify(result.items).length).toBeLessThanOrEqual(HISTORY_RESPONSE_CHARS);
    expect(result.responseTruncated).toBe(true);
    expect(result.nextCursor).toBeDefined();
  });
});

describe('untagged search', () => {
  it('stops at maxRawScan with a cursor instead of scanning everything', async () => {
    const { source, calls } = fakeSource(history(5000));
    const result = await searchSessionHistory(source, { query: 'no such text' });
    expect(result.indexed).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.totalScanned).toBe(200);
    expect(calls.scans.reduce((total, scan) => total + scan.limit, 0)).toBe(200);
    expect(result.nextCursor).toBeDefined();
    const next = await searchSessionHistory(source, {
      query: 'no such text',
      cursor: result.nextCursor,
      maxRawScan: 500,
    });
    expect(next.totalScanned).toBe(500);
    await expect(searchSessionHistory(source, { maxRawScan: 501 })).rejects.toThrow(RangeError);
  });

  it('finds text matches newest first with roles', async () => {
    const { source } = fakeSource(history(300));
    const result = await searchSessionHistory(source, { query: 'message 29', roles: ['user'], limit: 3 });
    expect(result.items.map((item) => item.entryId)).toEqual(['299', '298', '297']);
    expect(result.complete).toBe(true);
  });
});

describe('read, around, tags and digest', () => {
  it('reads one record or one message with line slicing', async () => {
    const records: FakeRecord[] = [
      { seq: 42, kind: 'note', entries: [user('a\nb\nc'), user('second')], metadata: { tags: ['multi'] } },
    ];
    const { source } = fakeSource(records);
    const whole = await readSessionHistoryEntry(source, { entryId: '42', lineLimit: 2 });
    expect(whole).toMatchObject({ found: true, entryId: '42', metadata: { tags: ['multi'] } });
    expect(whole.body?.text).toBe('a\nb');
    expect(whole.body?.nextLineOffset).toBe(2);
    const one = await readSessionHistoryEntry(source, { entryId: '42:1' });
    expect(one.body?.text).toBe('second');
    expect(await readSessionHistoryEntry(source, { entryId: '7' })).toEqual({ found: false, entryId: '7' });
  });

  it('reads neighbors with two narrow scans', async () => {
    const { source, calls } = fakeSource(history(20));
    const around = await readSessionHistoryAround(source, { entryId: '10:0', before: 2, after: 2 });
    expect(around.center?.entryId).toBe('10');
    expect(around.before.map((item) => item.entryId)).toEqual(['8', '9']);
    expect(around.after.map((item) => item.entryId)).toEqual(['11', '12']);
    expect(calls.scans).toEqual([{ limit: 2 }, { limit: 2 }]);
  });

  it('summarizes tags without reading entries', async () => {
    const { source, calls } = fakeSource(history(100, 5), { boundary: 51 });
    const summary = await summarizeHistoryTags(source, { prefix: 'mode:' });
    expect(calls.ids).toEqual([]);
    expect(summary.totalTaggedEntries).toBe(20);
    expect(summary.tags).toEqual([{ tag: 'mode:plan', count: 10, compacted: 0, active: 10 }]);
    expect(summary.boundaryEntryId).toBe('51');
    expect(summary.agents.map((agent) => agent.agent).sort()).toEqual(['po-planner', 'po-scout']);
  });

  it('builds a bounded digest of results before the cut', async () => {
    const records = history(100, 5);
    records.push({
      seq: 101,
      kind: 'po.entry',
      entries: [custom('plan', { content: 'plan doc' })],
      metadata: { tags: ['plan', 'plan:document'] },
    });
    const { source, calls } = fakeSource(records);
    const digest = await buildCompactedTaggedDigest(source, { beforeEntryId: '60' });
    expect(digest.startsWith('<recoverable-tagged-history>')).toBe(true);
    expect(digest.endsWith('</recoverable-tagged-history>')).toBe(true);
    expect(digest.length).toBeLessThanOrEqual(2000);
    expect(digest).toContain('[entryId 60]');
    expect(digest).not.toContain('[entryId 65]');
    expect(digest).not.toContain('[entryId 101]');
    expect(calls.ids.flat().length).toBeLessThanOrEqual(12);
    expect(await buildCompactedTaggedDigest(fakeSource(history(10)).source)).toBe('');
  });
});

describe('subagent metadata', () => {
  it('tags primary, secondary and intercom deliveries', () => {
    const primary = buildSubagentEntryMetadata({
      source: 'po-team',
      deliveryKind: 'background',
      primaryResult: true,
      agent: 'Po Scout',
      status: 'completed',
      runId: 'r1',
      modes: ['plan'],
      planFlavor: 'standard',
    });
    expect(primary.tags).toEqual(
      expect.arrayContaining([
        'subagent',
        'subagent:result',
        'subagent:background',
        'agent:po-scout',
        'mode:plan',
        'plan:standard',
      ]),
    );
    expect(primary.attrs).toMatchObject({ runId: 'r1', agent: 'Po Scout', deliveryKind: 'background' });
    const journal = buildSubagentEntryMetadata({ source: 'po-task', deliveryKind: 'task', primaryResult: false });
    expect(journal.tags).toContain('subagent:journal');
    expect(journal.tags).not.toContain('subagent:result');
    expect(journal.tags).not.toContain('status');
    expect(journal.tags).not.toContain('agent');
    const fallback = buildSubagentEntryMetadata({
      source: 'po-team',
      deliveryKind: 'background',
      primaryResult: true,
      runIds: Array.from({ length: 40 }, (_, index) => 'run-' + index),
    });
    expect(fallback.tags!.length).toBeLessThanOrEqual(24);
    expect(fallback.tags).toContain('run:run-0');
    const intercom = buildSubagentEntryMetadata({
      source: 'po-team',
      deliveryKind: 'intercom',
      primaryResult: false,
      intercomKind: 'ask',
      from: 'worker',
      subject: 'x'.repeat(400) + '\0',
    });
    expect(intercom.tags).toEqual(expect.arrayContaining(['subagent:intercom', 'intercom:ask', 'agent:worker']));
    expect(String(intercom.attrs?.['subject']).length).toBeLessThanOrEqual(256);
  });
});
