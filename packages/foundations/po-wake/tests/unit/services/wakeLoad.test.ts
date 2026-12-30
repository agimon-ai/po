import { expect, it } from 'vitest';

import type { WakeDeadline } from '../../../src/services/wakeDeadlines/type';
import { createWakeLoad } from '../../../src/services/wakeLoad';

const MINUTE = 60_000;
const row = (sessionId: string, at: number, slot: WakeDeadline['slot'] = 'reminder', requestId = sessionId) =>
  ({ workspaceId: 'workspace', sessionId, slot, at, requestId }) as WakeDeadline;

it('keeps the first due time across retries and counts the wait once handled', () => {
  let at = 0;
  const load = createWakeLoad(() => at);
  load.due([row('a', 0)]);
  at = 5 * MINUTE;
  load.due([row('a', 4 * MINUTE)]);
  expect(load.read()).toMatchObject({ waiting: 1, longestWaitingMs: 5 * MINUTE });
  load.handled(row('a', 4 * MINUTE));
  expect(load.read()).toEqual({
    dueToHandled: { count: 1, medianMs: 5 * MINUTE, longestMs: 5 * MINUTE },
    waiting: 0,
    running: 0,
    mostRunning: 0,
  });
});

it('reports hung work apart from waits and measures turns that finish', async () => {
  let at = 0;
  const load = createWakeLoad(() => at);
  let finish!: () => void;
  load.handled(row('hung', 0), new Promise(() => undefined));
  load.handled(row('done', 0), new Promise((resolve) => (finish = resolve)));
  at = 10 * MINUTE;
  finish();
  await Promise.resolve();
  await Promise.resolve();
  expect(load.read()).toMatchObject({
    dueToHandled: { count: 2, longestMs: 0 },
    deliveredToFinished: { count: 1, longestMs: 10 * MINUTE },
    running: 1,
    longestRunningMs: 10 * MINUTE,
    mostRunning: 2,
  });
});

it('starts due work ahead of a routine check-in, but never ahead of one that waited longer', () => {
  const load = createWakeLoad(() => 0);
  const routine = row('routine', 0);
  load.due([routine]);
  expect(load.rank([row('urgent', 10 * MINUTE, 'self')])).toBeLessThan(load.rank([routine]));
  expect(load.rank([row('urgent', 16 * MINUTE, 'self')])).toBeGreaterThan(load.rank([routine]));
  // A retry pushes the stored time back. The routine keeps its place.
  expect(load.rank([row('routine', 60 * MINUTE)])).toBe(load.rank([routine]));
});

it('forgets a cancelled or replaced wake', () => {
  const load = createWakeLoad(() => 0);
  load.due([row('gone', 0), row('replaced', 0), row('kept', 0)]);
  load.prune([row('replaced', 0, 'reminder', 'new'), row('kept', 0)]);
  expect(load.read().waiting).toBe(1);
});
