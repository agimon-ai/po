import type { PoPosition, PoPositionInboxSource } from '@agimon-ai/po-core/hubChannel';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
import { FEEDBACK_DB_OWNER } from '../../src/constants/feedback';
const [feedback] = bundles;
import { createBlockerDuty } from '../../src/services/blockerDuty';
import type { BlockerChart } from '../../src/services/blockerDuty/type';
import { createBlockerStore } from '../../src/services/blockerStore';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const seat = (id: string, tenure = 1, patch: Partial<PoPosition> = {}) =>
  ({ id, tenure, tenureOpen: true, holderSessionId: id + '-session', ...patch }) as PoPosition;

/** `line` lists the supervisors above `member`, nearest first. */
function createChart(line: PoPosition[]) {
  let current = line;
  let source: PoPositionInboxSource | undefined;
  const listeners = new Set<() => void>();
  const chart: BlockerChart = {
    list: () => [seat('member'), ...current],
    route: () => ({
      steps: current.map(({ id, tenure }) => ({ positionId: id, tenure, workspaceId: id })) as never,
      skipped: [],
      endedBy: 'top',
    }),
    registerInboxSource(registered) {
      source = registered;
      return { changed: () => undefined, dispose: () => (source = undefined) };
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    chart,
    listeners,
    inbox: (position: PoPosition) => source!.openFor(position),
    set(next: PoPosition[]) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

async function setup() {
  const db = await createTestPoDb(':memory:');
  onTestFinished(() => db.close());
  const raw = db.namespace(feedback.prefix, { ownerPackage: FEEDBACK_DB_OWNER });
  await raw.migrate(feedback.migrations, models);
  const connection = scopedNamespace(raw);
  const store = createBlockerStore({ database: connection });
  const onError = vi.fn();
  const start = () => {
    const duty = createBlockerDuty({ store, onError });
    onTestFinished(() => duty.dispose());
    return duty;
  };
  const raise = (
    evidence?: string,
    author: { positionId: string; tenure: number } | null = { positionId: 'member', tenure: 1 },
  ) =>
    store.raise({
      sessionId: 'member-session',
      requestId: 'publish',
      ...(author ? { author } : {}),
      blocker: { action: 'Publish the page', decision: 'May I?', ...(evidence ? { evidence } : {}) },
      questions: [
        {
          question: 'May I?',
          header: 'Publish',
          options: [
            { label: 'Yes', description: 'Go' },
            { label: 'No', description: 'Wait' },
          ],
        },
      ],
    });
  const lastSend = async () => (await store.open())[0]?.lastSend;
  return { store, start, raise, lastSend, onError };
}

beforeEach(() => vi.useFakeTimers({ now: 1_797_926_400_000, toFake: ['Date', 'setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

it('retains dormant ownership until the decision expires', async () => {
  const { start, raise, store } = await setup();
  const row = await raise();
  const escalation = {
    action: row.blocker.action,
    impact: 'Public',
    taskId: 12,
    dispatchKey: 'member:12',
    dormantSeatWorkspaceId: 'lead',
    evidenceRefs: ['report:1'],
    expiresAt: Date.now() + DAY * 2,
  };
  await store.raise({ ...row, blocker: { ...row.blocker, impact: 'Public' }, escalation });
  const duty = start();
  duty.follow(createChart([seat('lead'), seat('director')]).chart);
  await duty.idle();
  vi.setSystemTime(Date.now() + DAY);
  duty.request();
  await duty.idle();
  expect((await store.get(row.id))?.lastSend).toMatchObject({ number: 1, asked: { positionId: 'lead' } });
  await vi.advanceTimersByTimeAsync(DAY);
  await duty.idle();
  expect(await store.get(row.id)).toMatchObject({ state: 'expired', lastSend: { number: 1 } });
});

it('asks the nearest supervisor, moves up after a day of silence and ends at the owner', async () => {
  const { start, raise, lastSend } = await setup();
  await raise();
  const { chart, inbox } = createChart([seat('lead'), seat('director')]);
  const duty = start();
  duty.follow(chart);
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 1, asked: { positionId: 'lead' } });
  expect(await inbox(seat('lead'))).toMatchObject([{ kind: 'blocker', title: 'Publish the page' }]);
  expect(await inbox(seat('director'))).toEqual([]);

  vi.setSystemTime(Date.now() + DAY - 1);
  duty.request();
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 1 });
  vi.setSystemTime(Date.now() + 1);
  duty.request();
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 2, asked: { positionId: 'director' } });
  expect(await inbox(seat('lead'))).toEqual([]);

  vi.setSystemTime(Date.now() + DAY);
  duty.request();
  await duty.idle();
  const owner = await lastSend();
  expect(owner).toMatchObject({ number: 3 });
  expect(owner).not.toHaveProperty('asked');
  vi.setSystemTime(Date.now() + 30 * DAY);
  duty.request();
  await duty.idle();
  expect(await lastSend()).toEqual(owner);
});

it('asks nobody twice after a restart', async () => {
  const { start, raise, lastSend } = await setup();
  await raise();
  const { chart } = createChart([seat('lead')]);
  const first = start();
  first.follow(chart);
  await first.idle();
  first.dispose();
  const second = start();
  second.follow(chart);
  await second.idle();
  expect(await lastSend()).toMatchObject({ number: 1, asked: { positionId: 'lead' } });
});

it('asks a replacement without restarting the wait, and passes a vacant seat', async () => {
  const { start, raise, lastSend } = await setup();
  await raise();
  const { chart, set, inbox } = createChart([seat('lead'), seat('director')]);
  const duty = start();
  duty.follow(chart);
  await duty.idle();
  const { movesUpAt } = (await lastSend())!;
  vi.setSystemTime(Date.now() + HOUR);
  set([seat('lead', 2), seat('director')]);
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 2, asked: { positionId: 'lead', tenure: 2 }, movesUpAt });
  expect(await inbox(seat('lead', 1))).toEqual([]);
  set([seat('lead', 2, { tenureOpen: false }), seat('director')]);
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 3, asked: { positionId: 'director' } });
});

it('starts again from the nearest supervisor when the evidence changes', async () => {
  const { start, raise, lastSend } = await setup();
  await raise();
  const { chart } = createChart([seat('lead')]);
  const duty = start();
  duty.follow(chart);
  await duty.idle();
  vi.setSystemTime(Date.now() + DAY);
  duty.request();
  await duty.idle();
  expect(await lastSend()).not.toHaveProperty('asked');
  await raise('The reviewer found a mistake');
  duty.request();
  await duty.idle();
  expect(await lastSend()).toMatchObject({ revision: 2, asked: { positionId: 'lead' } });
});

it('never asks the author through a second seat', async () => {
  const { start, raise, lastSend } = await setup();
  await raise();
  const { chart } = createChart([seat('lead', 1, { holderSessionId: 'member-session' })]);
  const duty = start();
  duty.follow(chart);
  await duty.idle();
  expect(await lastSend()).not.toHaveProperty('asked');
});

it('waits unsent while the chart is missing, and asks the owner directly for an assistant without a position', async () => {
  const { store, start, raise, lastSend } = await setup();
  const waiting = await raise();
  const duty = start();
  await duty.idle();
  expect(await lastSend()).toBeUndefined();
  await store.withdraw(waiting.id, { sessionId: 'member-session', positionId: 'member' }, 'Test');
  await store.raise({
    sessionId: 'free',
    requestId: 'one',
    blocker: waiting.blocker,
    questions: waiting.questions,
  });
  duty.request();
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 1 });
  expect(await lastSend()).not.toHaveProperty('asked');
});

it('keeps blockers open when the chart goes away mid-run, and catches up when it returns', async () => {
  const { start, raise, lastSend } = await setup();
  await raise();
  const { chart, listeners } = createChart([seat('lead'), seat('director')]);
  const duty = start();
  const stop = duty.follow(chart);
  await duty.idle();
  stop();
  expect(listeners.size).toBe(0);
  vi.setSystemTime(Date.now() + 2 * DAY);
  duty.request();
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 1, asked: { positionId: 'lead' } });
  duty.follow(chart);
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 2, asked: { positionId: 'director' } });
});

it('asks once when storage fails while asking', async () => {
  const { store, start, raise, lastSend, onError } = await setup();
  await raise();
  const { chart, inbox } = createChart([seat('lead')]);
  const send = vi.spyOn(store, 'send').mockRejectedValueOnce(new Error('disk is gone'));
  const duty = start();
  duty.follow(chart);
  await duty.idle();
  expect(onError).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 1, asked: { positionId: 'lead' } });
  expect(await inbox(seat('lead'))).toHaveLength(1);
  const calls = send.mock.calls.length;
  duty.request();
  await duty.idle();
  expect(send).toHaveBeenCalledTimes(calls);
});

it('reports a failed check and tries again', async () => {
  const { store, start, raise, lastSend, onError } = await setup();
  await raise(undefined, null);
  vi.spyOn(store, 'open').mockRejectedValueOnce(new Error('busy'));
  const duty = start();
  await duty.idle();
  expect(onError).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  await duty.idle();
  expect(await lastSend()).toMatchObject({ number: 1 });
});
