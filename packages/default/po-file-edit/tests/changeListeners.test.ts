import { expect, it, vi } from 'vitest';

import { createChangeListeners } from '../src/services/fileEditSession';

it('isolates slow and mutating subscribers and drains them despite failed diagnostics', async () => {
  const feed = createChangeListeners(async () => {
    throw new Error('logger offline');
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const late = vi.fn(async () => {});
  feed.subscribe(async (paths) => {
    (paths as string[]).pop();
    feed.subscribe(late);
    await gate;
    throw new Error('private');
  });
  const healthy = vi.fn(async () => {});
  feed.subscribe(healthy);
  const done = vi.fn();
  const draining = feed.notify(['original']).then(done);
  await Promise.resolve();
  expect(healthy).toHaveBeenCalledExactlyOnceWith(['original']);
  expect(late).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  release();
  await draining;
  expect(done).toHaveBeenCalledOnce();
});

it('reports failure streaks without private data and recovers on fresh changes without replay', async () => {
  const record = vi.fn(async () => {});
  const feed = createChangeListeners(record);
  const listener = vi
    .fn<Parameters<typeof feed.subscribe>[0]>(async () => {})
    .mockRejectedValueOnce(new Error('private'))
    .mockRejectedValueOnce('private')
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce('private');
  const unsubscribe = feed.subscribe(listener);
  for (const path of ['a', 'b', 'c', 'd']) await feed.notify([path]);
  unsubscribe();
  await feed.notify(['e']);
  expect(listener.mock.calls).toEqual([[['a']], [['b']], [['c']], [['d']]]);
  expect(record.mock.calls).toEqual([
    ['po_file_edit.subscriber_failed', 'Warn', { outcome: 'listener_skipped', failureKind: 'exception' }],
    ['po_file_edit.subscriber_recovered', 'Info', { failures: 2 }],
    ['po_file_edit.subscriber_failed', 'Warn', { outcome: 'listener_skipped', failureKind: 'non_error_rejection' }],
  ]);
});
