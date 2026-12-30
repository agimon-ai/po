import { defineSessionStore } from '@agimon-ai/po-core/native';
import { expect, it, vi } from 'vitest';

import { createReceiptStore } from '../src/extensions/workspaces/sessions/(frontend)/_lib/receiptStore';
import type { VoiceReceipt } from '../src/types/voiceReceipt';

it('isolates sessions, fences clears and rotation, and forgets disconnected media', () => {
  const receipts = defineSessionStore<VoiceReceipt | undefined>(undefined);
  let connected = true;
  let changed = () => {};
  const unsubscribe = vi.fn();
  const { channel } = createReceiptStore(
    receipts,
    () => connected,
    (listener) => {
      changed = listener;
      return { unsubscribe };
    },
  );
  const waiting = { kind: 'waiting_for_tool', revision: 1, registrationGeneration: 1 } as const;
  const read = (id: string) => receipts.select(receipts.store.state, id)?.kind;
  expect(channel.parse({ ...waiting, kind: 'pending' })).toBeNull();
  expect(channel.parse({ ...waiting, token: 'private' })).toBeNull();
  expect(channel.parse({ ...waiting, revision: -1 })).toBeNull();
  channel.apply('a', waiting);
  expect(read('a')).toBe(waiting.kind);
  expect(read('b')).toBeUndefined();
  channel.apply('a', { ...waiting, kind: null, revision: 2 });
  channel.apply('a', waiting);
  expect(read('a')).toBeNull();
  const rotated = { ...waiting, kind: 'queued', registrationGeneration: 2 } as const;
  channel.apply('a', rotated);
  channel.apply('a', { ...waiting, revision: 5 });
  expect(read('a')).toBe('queued');
  connected = false;
  changed();
  connected = true;
  channel.apply('a', rotated);
  expect(read('a')).toBeNull();
  channel.drop('a');
  expect(read('a')).toBeUndefined();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('reveals only the latest undisplayed receipt on media readiness or replay', () => {
  const receipts = defineSessionStore<VoiceReceipt | undefined>(undefined);
  const ready = new Set<string>();
  let changed = () => {};
  const { channel } = createReceiptStore(
    receipts,
    (id) => ready.has(id),
    (listener) => {
      changed = listener;
      return { unsubscribe: vi.fn() };
    },
  );
  const queued = { kind: 'queued', revision: 3, registrationGeneration: 1 } as const;
  const replacement = { kind: 'approval', revision: 1, registrationGeneration: 2 } as const;
  const read = (id: string) => receipts.select(receipts.store.state, id)?.kind;
  for (const id of ['a', 'b', 'cleared', 'dropped']) channel.apply(id, queued);
  changed();
  expect(read('a')).toBeNull();
  channel.apply('cleared', { ...queued, revision: 4, kind: null });
  channel.drop('dropped');
  channel.apply('b', replacement);
  channel.apply('b', queued);
  ready.add('a');
  channel.apply('a', queued);
  expect(read('a')).toBe('queued');
  expect(read('b')).toBeNull();
  ready.delete('a');
  for (const id of ['b', 'cleared', 'dropped']) ready.add(id);
  changed();
  expect(read('a')).toBeNull();
  expect(read('b')).toBe('approval');
  expect(read('cleared')).toBeNull();
  expect(read('dropped')).toBeUndefined();
  ready.add('a');
  changed();
  channel.apply('a', queued);
  expect(read('a')).toBeNull();
});
