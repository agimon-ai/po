import { describe, expect, it, vi } from 'vitest';

import {
  MAX_COMPACT_IDS,
  MAX_COMPACT_PROMPT_LENGTH,
  RUNTIME_STATE_MESSAGE_TYPE,
  STATE_CUSTOM_TYPE,
} from '../../../src/constants/autocompact';
import {
  collectDurableEdits,
  parseCanonicalEntryId,
  resolveCuratedContext,
  validateCompactOptions,
} from '../../../src/services/nativeAutocompact/curation';

function userEntry(id: string, text: string) {
  return { type: 'message', id, durableKind: 'pi.user', message: { role: 'user', content: text } };
}

function assistantEntry(id: string, text: string) {
  return { type: 'message', id, durableKind: 'pi.assistant', message: { role: 'assistant', content: text } };
}

function compactionEntry(id: string, summary: string) {
  return { type: 'compaction', id, summary, timestamp: 1000, tokensBefore: 500, retainedTail: [] };
}

function editEntry(id: string, edits: Array<Record<string, unknown>>) {
  return { type: 'edit', id, durableKind: 'po.entry', edits };
}

describe('curation validation', () => {
  it('accepts valid canonical entry IDs and rejects malformed ones', () => {
    expect(parseCanonicalEntryId('1')).toEqual({ id: '1', seq: 1 });
    expect(parseCanonicalEntryId('423')).toEqual({ id: '423', seq: 423 });
    expect(parseCanonicalEntryId('423:1')).toEqual({ id: '423:1', seq: 423, position: 1 });
    for (const bad of ['', '0', '01', '42:0', '42:01', ' 42', '42 ', '../42', 42, null, undefined, '42:a']) {
      expect(() => parseCanonicalEntryId(bad)).toThrow(TypeError);
    }
  });

  it('validates compact options strictly before any runtime or model call', () => {
    expect(validateCompactOptions([])).toEqual({});
    expect(validateCompactOptions([undefined])).toEqual({});
    expect(validateCompactOptions([{ prompt: 'Keep API details' }])).toEqual({ prompt: 'Keep API details' });
    expect(validateCompactOptions([{ context: { dropIds: ['10', '12:1'] } }])).toEqual({
      context: { dropIds: ['10', '12:1'] },
    });
    expect(validateCompactOptions([{ context: { selectIds: ['5'] } }])).toEqual({
      context: { selectIds: ['5'] },
    });

    // Reject extra arguments, non-plain objects, unknown keys, symbols
    expect(() => validateCompactOptions([{}, {}])).toThrow(TypeError);
    expect(() => validateCompactOptions([null])).toThrow(TypeError);
    expect(() => validateCompactOptions([[]])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ cut: 3 }])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ [Symbol('x')]: 1 }])).toThrow(TypeError);

    // Reject invalid prompts
    expect(() => validateCompactOptions([{ prompt: '' }])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ prompt: '   ' }])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ prompt: 'a'.repeat(MAX_COMPACT_PROMPT_LENGTH + 1) }])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ prompt: 123 }])).toThrow(TypeError);

    // Reject invalid context shapes
    expect(() => validateCompactOptions([{ context: {} }])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ context: { dropIds: ['1'], selectIds: ['2'] } }])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ context: { dropIds: ['1'], selectIds: undefined } }])).toThrow(TypeError);
    expect(() => validateCompactOptions([{ context: { dropIds: [] } }])).toThrow(TypeError);
    expect(() =>
      validateCompactOptions([
        { context: { selectIds: Array.from({ length: MAX_COMPACT_IDS + 1 }, (_, i) => String(i + 1)) } },
      ]),
    ).toThrow(TypeError);

    // Reject sparse array
    const sparse: string[] = [];
    sparse[0] = '1';
    sparse[2] = '3';
    expect(() => validateCompactOptions([{ context: { selectIds: sparse } }])).toThrow(TypeError);
  });
});

describe('resolveCuratedContext', () => {
  it('promotes the latest prior summary without duplicating it in messages for default mode', async () => {
    const result = await resolveCuratedContext({
      activeAssistantEntryId: '20',
      windowEntries: [
        { type: 'message', id: '1', durableKind: 'pi.system', message: { role: 'system', content: 'sys' } },
        compactionEntry('5', 'Prior checkpoint summary'),
        {
          type: 'message',
          id: '6',
          durableKind: 'po.entry',
          message: { role: 'custom', customType: RUNTIME_STATE_MESSAGE_TYPE, content: 'internal' },
        },
        userEntry('10', 'First user request'),
        assistantEntry('11', 'First reply'),
        assistantEntry('20', 'Active assistant'),
        userEntry('21', 'Future message'),
      ],
    });
    expect(result.previousSummary).toBe('Prior checkpoint summary');
    expect(result.entryIds).toEqual(['5', '10', '11']);
    expect(result.summarized).toBe(3);
    // Must not duplicate prior summary inside messages when promoted to previousSummary
    expect(result.messages).toHaveLength(2);
    expect(result.messages.map((m) => ('content' in m ? m.content : ''))).toEqual([
      'First user request',
      'First reply',
    ]);
  });

  it('supports dropIds with bare expansion, projected targeting, and atomic validation', async () => {
    const windowEntries = [
      compactionEntry('5', 'Earlier summary'),
      userEntry('10', 'First part'),
      assistantEntry('10:1', 'Second part'),
      userEntry('11', 'Keep me'),
      { type: 'custom', id: '12', customType: STATE_CUSTOM_TYPE, data: {} },
      assistantEntry('20', 'Active assistant'),
    ];
    const droppedAll = await resolveCuratedContext({
      activeAssistantEntryId: '20',
      windowEntries,
      context: { dropIds: ['5', '10'] },
    });
    expect(droppedAll.previousSummary).toBeUndefined();
    expect(droppedAll.entryIds).toEqual(['11']);
    expect(droppedAll.summarized).toBe(1);

    const droppedProj = await resolveCuratedContext({
      activeAssistantEntryId: '20',
      windowEntries,
      context: { dropIds: ['10:1'] },
    });
    expect(droppedProj.entryIds).toEqual(['5', '10', '11']);

    // Atomic rejections
    await expect(
      resolveCuratedContext({
        activeAssistantEntryId: '20',
        windowEntries,
        context: { dropIds: ['11', '9'] },
      }),
    ).rejects.toThrow(/unavailable/i);
    await expect(
      resolveCuratedContext({
        activeAssistantEntryId: '20',
        windowEntries,
        context: { dropIds: ['20'] },
      }),
    ).rejects.toThrow(/live tail/i);
    await expect(
      resolveCuratedContext({
        activeAssistantEntryId: '20',
        windowEntries,
        context: { dropIds: ['12'] },
      }),
    ).rejects.toThrow(/non-summarizable/i);
    await expect(
      resolveCuratedContext({
        activeAssistantEntryId: '20',
        windowEntries,
        context: { dropIds: ['5', '10', '11'] },
      }),
    ).rejects.toThrow(/empty/i);
  });

  it('fails closed for selectIds when branch-wide edit coverage is unavailable', async () => {
    await expect(
      resolveCuratedContext({
        activeAssistantEntryId: '20',
        windowEntries: [userEntry('10', 'Hello'), assistantEntry('20', 'Active')],
        context: { selectIds: ['10'] },
      }),
    ).rejects.toThrow(/edit coverage/i);
  });

  it('resolves distant selectIds across compaction epochs with branch edits, historical summary evidence, deduplication, ordering, and batching', async () => {
    const distant = new Map<string, Record<string, unknown>>([
      ['2', userEntry('2', 'Epoch 1 original')],
      ['3', userEntry('3', 'Epoch 1 multi-part 0')],
      ['3:1', assistantEntry('3:1', 'Epoch 1 multi-part 1')],
      ['4', compactionEntry('4', 'Epoch 1 summary')],
      ['7', userEntry('7', 'Will be omitted')],
      ['8', userEntry('8', 'Will be replaced')],
      ['8:1', assistantEntry('8:1', 'Invalid after replace')],
    ]);
    // Add 105 more distant entries to exercise 100-ID batching
    for (let id = 100; id < 205; id++) {
      distant.set(String(id), userEntry(String(id), `Batch entry ${id}`));
    }
    const readEntriesById = vi.fn(async (ids: readonly string[]) => {
      expect(ids.length).toBeLessThanOrEqual(100);
      return ids.flatMap((id) => {
        if (id === '3') return [distant.get('3')!, distant.get('3:1')!];
        const hit = distant.get(id);
        return hit ? [hit] : [];
      });
    });
    const branchEdits = collectDurableEdits([
      editEntry('50', [
        { target: 7, action: 'omit' },
        { target: 8, action: 'replace', messages: [{ role: 'user', content: 'Replaced text' }] },
      ]),
    ]);

    const result = await resolveCuratedContext({
      activeAssistantEntryId: '500',
      windowEntries: [
        compactionEntry('300', 'Epoch 3 summary'),
        userEntry('310', 'Recent'),
        assistantEntry('500', 'Active'),
      ],
      context: { selectIds: ['8', '4', '3', '3:1', '2', '3:1'] },
      branchEdits,
      readEntriesById,
    });
    // Explicitly selected prior summary stays in messages as historical evidence, not previousSummary
    expect(result.previousSummary).toBeUndefined();
    expect(result.entryIds).toEqual(['2', '3', '3:1', '4', '8']);
    expect(result.summarized).toBe(5);
    expect(String((result.messages[3] as { content: Array<{ text: string }> }).content[0]!.text)).toContain(
      'Historical compaction summary 4',
    );
    expect((result.messages[4] as { content: string }).content).toBe('Replaced text');

    // Reject omitted and invalid post-replace projections
    await expect(
      resolveCuratedContext({
        activeAssistantEntryId: '500',
        windowEntries: [assistantEntry('500', 'Active')],
        context: { selectIds: ['7'] },
        branchEdits,
        readEntriesById,
      }),
    ).rejects.toThrow(/omitted/i);
    await expect(
      resolveCuratedContext({
        activeAssistantEntryId: '500',
        windowEntries: [assistantEntry('500', 'Active')],
        context: { selectIds: ['8:1'] },
        branchEdits,
        readEntriesById,
      }),
    ).rejects.toThrow(/invalid projection/i);

    // 105 distinct IDs batch into <= 100 per call (2 calls)
    readEntriesById.mockClear();
    const many = Array.from({ length: 105 }, (_, i) => String(100 + i));
    const batched = await resolveCuratedContext({
      activeAssistantEntryId: '500',
      windowEntries: [assistantEntry('500', 'Active')],
      context: { selectIds: many },
      branchEdits,
      readEntriesById,
    });
    expect(readEntriesById).toHaveBeenCalledTimes(2);
    expect(readEntriesById.mock.calls[0]![0]).toHaveLength(100);
    expect(readEntriesById.mock.calls[1]![0]).toHaveLength(5);
    expect(batched.summarized).toBe(105);
  });
});
