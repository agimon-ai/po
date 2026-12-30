import type { EntryMetadata, EntryMetadataFilter } from '@agimon-ai/po-agent';
import { matchesEntryMetadata } from '@agimon-ai/po-agent';

import type { HistorySource } from '../../../src/exports/historyQuery';

export type FakeRecord = {
  seq: number;
  kind: string;
  entries: Record<string, unknown>[];
  metadata?: EntryMetadata;
};

/** In-memory HistorySource that counts every read, so tests can assert row budgets. */
export function fakeSource(records: FakeRecord[], options: { boundary?: number; conversationId?: string } = {}) {
  const calls = { index: 0, ids: [] as string[][], scans: [] as { limit: number }[], boundary: 0 };
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  const project = (record: FakeRecord) =>
    record.entries.map((entry, position) => ({
      id: position === 0 ? String(record.seq) : record.seq + ':' + position,
      seq: record.seq,
      durableKind: record.kind,
      ...(record.metadata ? { metadata: record.metadata } : {}),
      ...entry,
    }));
  const source: HistorySource = {
    conversationId: options.conversationId ?? '1',
    async readMetadataIndex(filter?: EntryMetadataFilter) {
      calls.index++;
      return {
        items: sorted
          .filter((record) => record.metadata !== undefined)
          .map((record) => ({ id: String(record.seq), seq: record.seq, kind: record.kind, metadata: record.metadata! }))
          .filter((item) => filter === undefined || matchesEntryMetadata(item, filter)),
        truncated: false,
      };
    },
    async readEntriesById(ids) {
      calls.ids.push([...ids]);
      return ids.flatMap((id) => {
        const [seq, position] = id.split(':').map(Number);
        const record = sorted.find((item) => item.seq === seq);
        if (!record) return [];
        const projected = project(record);
        return position === undefined ? projected : projected.filter((entry) => entry.id === id);
      });
    },
    async findLatestCompactionBoundary() {
      calls.boundary++;
      return options.boundary === undefined ? undefined : String(options.boundary);
    },
    async scanHistory({ order = 'newest', minEntryId, maxEntryId, limit }) {
      calls.scans.push({ limit });
      const min = minEntryId === undefined ? -Infinity : Number(minEntryId);
      const max = maxEntryId === undefined ? Infinity : Number(maxEntryId);
      let range = sorted.filter((record) => record.seq >= min && record.seq <= max);
      if (order === 'newest') range = range.reverse();
      const page = range.slice(0, limit);
      return {
        entries: page.flatMap(project),
        ...(page.length ? { lastEntryId: String(page.at(-1)!.seq) } : {}),
        done: range.length <= limit,
      };
    },
  };
  return { source, calls };
}

export const user = (text: string) => ({ type: 'message', message: { role: 'user', content: text, timestamp: 1 } });
export const assistant = (text: string) => ({
  type: 'message',
  message: {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'secret reasoning' },
      { type: 'text', text },
      { type: 'toolCall', name: 'exec', arguments: { code: 'x'.repeat(300) } },
    ],
  },
});
export const custom = (customType: string, data: unknown) => ({ type: 'custom', customType, data });
