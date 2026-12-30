import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { applyImmutable } from '@agimon-ai/po-contract/delta';
import { expect, it } from 'vitest';

import { ConversationViews, type ConversationView } from '../src/services/harness/view';
import type { SessionImpl } from '../src/services/session';
import type { ConversationId, EntryId, Seq, Storage } from '../src/services/session/types';

it('bounds the retained transcript on attach and flood without losing append operations', async () => {
  const id = 1 as ConversationId;
  const entry = (index: number) => ({
    id: index as EntryId,
    conversationId: id,
    kind: 'test',
    data: '界'.repeat(32768),
  });
  let commit!: Parameters<SessionImpl['followCommits']>[0];
  const storage = {
    conversation: async () => ({ id }),
    scanEntries: async (_query: unknown, limit: number, cursor = 0) => {
      const count = Math.min(limit, 50 - cursor);
      const items = Array.from({ length: count }, (_, index) => entry(50 - cursor - index));
      return { items, next: cursor + count < 50 ? cursor + count : undefined };
    },
  };
  const views = new ConversationViews({
    followCommits(listener: typeof commit) {
      commit = listener;
    },
    subscribeClose() {},
    readOnLine: (read: (storage: Storage) => unknown) => read(storage as unknown as Storage),
    conversationDocumentOnLine: async () => undefined,
  } as unknown as SessionImpl);
  let latest: ConversationView;
  let appended = 0;
  const attached = await views.attach(
    id,
    undefined,
    () => ({
      advance(call) {
        if (call.kind !== 'value') return;
        for (const op of call.ops) if (op[0] === 'p') appended += op[4].length;
        latest = applyImmutable(latest, call.ops);
      },
      end() {},
    }),
    BACKGROUND_CONTEXT,
  );
  latest = attached.value;
  const initial = Buffer.byteLength(JSON.stringify(latest.entries));
  for (let index = 51; index <= 100; index++) {
    commit(
      { kind: 'stored', seq: index as Seq, changes: [{ type: 'entry', value: entry(index) }] },
      BACKGROUND_CONTEXT,
    );
  }
  const retained = Buffer.byteLength(JSON.stringify(latest.entries));
  expect(appended).toBe(50);
  expect(Math.max(initial, retained)).toBeLessThanOrEqual(512 * 1024);
  expect(latest.before).toBe(95);
  const large = { ...entry(101), data: '界'.repeat(200000) };
  commit({ kind: 'stored', seq: 101 as Seq, changes: [{ type: 'entry', value: large }] }, BACKGROUND_CONTEXT);
  expect(latest.entries).toEqual([]);
  expect(latest.before).toBe(101);
  expect(appended).toBe(51);
  attached.detach();
});
