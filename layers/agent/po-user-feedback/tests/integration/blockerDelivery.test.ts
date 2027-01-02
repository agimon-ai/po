import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import { FEEDBACK_NEVER_EXPIRES } from '../../src/constants/feedback';
import { createFeedbackGlobalRoot } from '../../src/extensions/(backend)/_lib/feedbackGlobalRoot';
import { createBlockerDesk } from '../../src/services/blockerDesk';
import type { BlockerDeskChart } from '../../src/services/blockerDesk/type';
import { createBlockerStore } from '../../src/services/blockerStore';
import { createFeedbackRoot } from '../../src/services/feedbackRoot';
import { createFeedbackSession } from '../../src/services/feedbackSession';
import { createFeedbackStore } from '../../src/services/feedbackStore';
import { database } from '../services/feedbackDatabase';

const DAY = 24 * 3_600_000;
const answers = [{ questionIndex: 0, kind: 'option', answer: 'Yes' }];
const request = {
  blocker: { action: 'Publish the page', decision: 'May I?' },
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
};

/** member reports to lead. Each id is held by the session of the given name. */
function createChart(holders: Record<string, [session: string, tenure: number]>) {
  const listeners = new Set<() => void>();
  const list = () =>
    Object.entries(holders).map(
      ([id, [holderSessionId, tenure]]) => ({ id, title: id, tenure, tenureOpen: true, holderSessionId }) as PoPosition,
    );
  const held = (sessionId: string) => list().find((position) => position.holderSessionId === sessionId);
  const chart = {
    list,
    route: (id: string) => ({
      steps: id === 'member' ? [{ positionId: 'lead', tenure: holders.lead![1] }] : [],
      skipped: [],
      endedBy: 'top',
    }),
    positionOf: held,
    verifyCaller: ({ sessionId }: { sessionId: string }) => {
      const position = held(sessionId);
      return position ? { ok: true, position } : { ok: false, reason: 'unassigned' };
    },
    registerInboxSource: () => ({ changed: () => undefined, dispose: () => undefined }),
    onChanged(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as BlockerDeskChart;
  return {
    chart,
    replace(id: string, session: string, tenure: number) {
      holders[id] = [session, tenure];
      for (const listener of listeners) listener();
    },
  };
}

it.each(['admission close', 'root disposal'])('stops blocker reads on chart detachment after %s', async (phase) => {
  const { chart } = createChart({});
  const controller = new AbortController();
  let detach: (() => void) | undefined;
  const root = await createFeedbackGlobalRoot({
    host: { onNotice: vi.fn() },
    database: await database(),
    lifetime: {
      background: { ready: Effect.void, signal: controller.signal },
      runExit: (program) => Effect.runPromiseExit(program),
    },
    followChart(desk) {
      detach = desk.follow(chart);
      return () => detach?.();
    },
  });
  try {
    await vi.waitFor(() => expect(root.value?.readWait?.('member')).toBeDefined());
    const reads = vi.spyOn(root.value!.blockers!, 'open');
    if (phase === 'admission close') {
      controller.abort();
      detach?.();
      detach = undefined;
    } else await root.dispose();
    expect(reads).not.toHaveBeenCalled();
  } finally {
    await root.dispose();
  }
});

async function open(
  input: ReturnType<typeof database> | Awaited<ReturnType<typeof database>> = database(),
  chart?: BlockerDeskChart,
) {
  const db = await input;
  const onError = vi.fn();
  const blockers = await createBlockerDesk({ store: createBlockerStore({ database: db }), onError });
  const root = await createFeedbackRoot({ store: await createFeedbackStore({ database: db }), blockers, onError });
  const stop = chart ? blockers.follow(chart) : undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    stop?.();
    await blockers.dispose();
    await root.dispose();
  };
  onTestFinished(close);
  const join = (
    sessionId: string,
    askManager?: (text: string, signal: AbortSignal) => Promise<{ requestId: string } | undefined>,
  ) => {
    const admitMessage = vi.fn(async (_message: { text: string }) => undefined);
    const notify = vi.fn(async () => undefined);
    const session = createFeedbackSession({
      root,
      sessionId,
      session: { admitMessage },
      askManager,
      notify,
      onError,
    } as never);
    session.start();
    onTestFinished(() => session.dispose());
    return { session, admitMessage, notify };
  };
  return { db, root, blockers, join, close, onError };
}

beforeEach(() => vi.useFakeTimers({ now: 1_797_926_400_000, toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

it('keeps one owner card through silence and a restart, then delivers the answer once', async () => {
  const first = await open();
  const { session, notify } = first.join('worker');
  const receipt = await session.raise('call-1', request);
  expect(receipt).toMatchObject({ route: 'blocker', waitingFor: 'owner' });
  expect(notify).toHaveBeenCalledTimes(1);
  await first.close();

  vi.setSystemTime(Date.now() + 30 * DAY);
  const second = await open(first.db);
  const worker = second.join('worker');
  expect(await worker.session.raise('call-1', request)).toMatchObject({ id: receipt.id, revision: 1 });
  expect(await worker.session.cards()).toMatchObject([
    { id: receipt.id, sessionId: 'worker', lasting: true, expiresAt: FEEDBACK_NEVER_EXPIRES },
  ]);

  await expect(worker.session.answer(receipt.id, 1, answers)).rejects.toThrow('Only the owner');
  await expect(second.root.dismiss('worker', receipt.id, 1)).rejects.toThrow('cannot be dismissed');
  await worker.session.answer(receipt.id, 1, answers, true);
  await vi.waitFor(() => expect(worker.admitMessage).toHaveBeenCalledTimes(1));
  const text = worker.admitMessage.mock.calls[0]![0].text;
  expect(text).toContain('was answered by the owner');
  expect(text).toContain('does not authorize the blocked action');
  await vi.waitFor(async () => expect((await second.blockers.get(receipt.id))?.deliveredAt).toBeDefined());
  expect(await worker.session.cards()).toEqual([]);
  expect(second.onError).not.toHaveBeenCalled();
});

it('refuses a former supervisor and takes the answer of the current one', async () => {
  const { chart, replace } = createChart({ member: ['worker', 1], lead: ['old-lead', 1] });
  const { join } = await open(undefined, chart);
  const worker = join('worker');
  const former = join('old-lead');
  const current = join('new-lead');
  const { id, waitingFor } = await worker.session.raise('call-1', request);
  expect(waitingFor).toBe('position');
  expect(worker.notify).not.toHaveBeenCalled();
  expect(await worker.session.cards()).toEqual([]);
  expect(await former.session.waiting()).toMatchObject([{ id }]);

  replace('lead', 'new-lead', 2);
  await vi.waitFor(async () => expect(await current.session.waiting()).toMatchObject([{ id }]));
  expect(await former.session.waiting()).toEqual([]);
  await expect(former.session.decide(id, 1, { state: 'answered', answers })).rejects.toThrow('not asked');
  await expect(worker.session.decide(id, 1, { state: 'answered', answers })).rejects.toThrow('not asked');
  await current.session.decide(id, 1, { state: 'answered', answers });
  await vi.waitFor(() => expect(worker.admitMessage).toHaveBeenCalledTimes(1));
  expect(worker.admitMessage.mock.calls[0]![0].text).toContain('was answered by lead');
});

it('voids an answer to evidence that changed', async () => {
  const { chart } = createChart({ member: ['worker', 1], lead: ['boss', 1] });
  const { join } = await open(undefined, chart);
  const worker = join('worker');
  const boss = join('boss');
  const { id } = await worker.session.raise('call-1', request);
  const changed = { ...request, blocker: { ...request.blocker, evidence: 'The review failed' }, updates: id };
  expect(await worker.session.raise('call-2', changed)).toMatchObject({ id, revision: 2 });
  await expect(boss.session.decide(id, 1, { state: 'answered', answers })).rejects.toThrow('changed');
  expect(await boss.session.waiting()).toMatchObject([{ id, revision: 2 }]);
});

it('hands the outcome to whoever holds the author position now', async () => {
  const { chart, replace } = createChart({ member: ['worker', 1], lead: ['boss', 1] });
  const { join } = await open(undefined, chart);
  const former = join('worker');
  const current = join('successor');
  const boss = join('boss');
  const { id } = await former.session.raise('call-1', request);
  replace('member', 'successor', 2);
  await boss.session.decide(id, 1, { state: 'declined', reason: 'Not this week' });
  await vi.waitFor(() => expect(current.admitMessage).toHaveBeenCalledTimes(1));
  expect(current.admitMessage.mock.calls[0]![0].text).toContain('Reason: Not this week');
  expect(former.admitMessage).not.toHaveBeenCalled();
});

it('refuses a blocker without lasting storage instead of asking an expiring question', async () => {
  const store = await createFeedbackStore({ database: await database() });
  const root = await createFeedbackRoot({ store, onError: vi.fn() });
  onTestFinished(() => root.dispose());
  const session = createFeedbackSession({ root, sessionId: 'worker', session: {}, onError: vi.fn() } as never);
  await expect(session.raise('call-1', request)).rejects.toThrow('nothing was saved');
  expect(await store.pending('worker')).toEqual([]);
});

it('pages blockers before questions without gaps or repeats', async () => {
  const { root, join } = await open();
  const { session } = join('worker');
  await session.raise('a', request);
  await session.raise('b', request);
  await session.ask('c', { questions: request.questions });
  await session.ask('d', { questions: request.questions });
  const all = (await root.cards()).map(({ id }) => id);
  expect(new Set(all).size).toBe(4);
  const pages: string[] = [];
  for (let offset = 0; offset < 5; offset += 3)
    pages.push(...(await root.cards(undefined, { offset, limit: 3 })).map(({ id }) => id));
  expect(pages).toEqual(all);
});

it('routes blockers to the position supervisor instead of the workspace coordinator', async () => {
  const { chart } = createChart({ member: ['worker', 1], lead: ['supervisor', 1] });
  const { join, root, onError } = await open(undefined, chart);
  const askManager = vi.fn(async () => ({ requestId: 'coordinator-1' }));
  const worker = join('worker', askManager);
  const supervisor = join('supervisor');
  const coordinator = join('workspace-coordinator');

  await expect(worker.session.ask('ask-1', { questions: request.questions })).resolves.toEqual({
    id: 'coordinator-1',
    route: 'manager',
  });
  expect(askManager).toHaveBeenCalledTimes(1);

  const raised = await worker.session.raise('blocker-1', request);
  expect(raised).toMatchObject({ route: 'blocker', waitingFor: 'position' });
  expect(askManager).toHaveBeenCalledTimes(1);
  expect(worker.notify).not.toHaveBeenCalled();
  expect(await worker.session.cards()).toEqual([]);
  expect(await root.cards('worker')).toEqual([]);
  expect(await supervisor.session.waiting()).toMatchObject([{ id: raised.id, revision: 1 }]);
  expect(await coordinator.session.waiting()).toEqual([]);
  await expect(coordinator.session.decide(raised.id, 1, { state: 'answered', answers })).rejects.toThrow('not asked');

  await supervisor.session.decide(raised.id, 1, { state: 'answered', answers });
  await vi.waitFor(() => expect(worker.admitMessage).toHaveBeenCalledTimes(1));
  expect(worker.admitMessage.mock.calls[0]![0].text).toContain('was answered by lead');
  expect(onError).not.toHaveBeenCalled();
});

it('keeps independent work moving while a position blocker stays open across a restart', async () => {
  const { chart } = createChart({ member: ['worker', 1], lead: ['supervisor', 1] });
  const first = await open(undefined, chart);
  const worker1 = first.join('worker');
  const blocker = await worker1.session.raise('blocker-1', request);
  expect(blocker).toMatchObject({ route: 'blocker', waitingFor: 'position' });
  const beforeRestart = await worker1.session.ask('work-before', { questions: request.questions });
  await first.close();

  const second = await open(first.db, chart);
  const worker2 = second.join('worker');
  const supervisor2 = second.join('supervisor');
  expect(await supervisor2.session.waiting()).toMatchObject([{ id: blocker.id, revision: 1 }]);
  expect(await worker2.session.raised()).toMatchObject([
    { id: blocker.id, revision: 1, lastSend: { number: 1, asked: { positionId: 'lead' } } },
  ]);

  const afterRestart = await worker2.session.ask('work-after', { questions: request.questions });
  expect((await worker2.session.cards()).map(({ id }) => id).sort()).toEqual(
    [afterRestart.id, beforeRestart.id].sort(),
  );
  await worker2.session.answer(afterRestart.id, 1, answers);
  await vi.waitFor(() => expect(worker2.admitMessage).toHaveBeenCalledTimes(1));
  expect(worker2.admitMessage.mock.calls[0]![0].text).toContain(afterRestart.id);
  expect(await supervisor2.session.waiting()).toMatchObject([{ id: blocker.id, revision: 1 }]);

  await supervisor2.session.decide(blocker.id, 1, { state: 'answered', answers });
  await vi.waitFor(() => expect(worker2.admitMessage).toHaveBeenCalledTimes(2));
  expect(worker2.admitMessage.mock.calls[1]![0].text).toContain('was answered by lead');
  expect(await supervisor2.session.waiting()).toEqual([]);
  expect(second.onError).not.toHaveBeenCalled();
});

it('reads synchronous scoped wait facts only from complete current snapshots across both queues', async () => {
  const first = await open();
  const read = first.root.readWait!;
  expect(read('worker')).toMatchObject({ pendingIds: [], blockedTaskIds: [] });
  const escalation = {
    action: request.blocker.action,
    impact: 'Public',
    taskId: 12,
    dispatchKey: 'worker:12',
    dormantSeatWorkspaceId: 'lead',
    evidenceRefs: ['report:1'],
    expiresAt: Date.now() + DAY,
  };
  const ask = first.root.ask('worker', 'publish', { questions: request.questions, escalation });
  expect(read('worker')).toBeUndefined();
  const card = await ask;
  const pending = read('worker');
  expect(pending).toMatchObject({ pendingIds: [card.id], blockedTaskIds: ['12'] });
  expect(read('other')?.pendingIds).toEqual([]);
  const blocker = await first.blockers.raise('worker', 'request', {
    ...request,
    blocker: { ...request.blocker, impact: 'Public' },
    escalation,
  });
  await vi.waitFor(() =>
    expect(read('worker')).toMatchObject({ pendingIds: [card.id, blocker.id], blockedTaskIds: ['12'] }),
  );
  expect(read('worker')?.revision).not.toBe(pending?.revision);
  await first.close();
  expect(read('worker')).toBeUndefined();
  const second = await open(first.db);
  const current = second.root.readWait!;
  expect(current('worker')).toMatchObject({ pendingIds: [card.id, blocker.id], blockedTaskIds: ['12'] });
  const plain = await second.root.ask('worker', 'plain', { questions: request.questions });
  expect(current('worker')?.pendingIds).toContain(plain.id);
  expect(current('worker')?.blockedTaskIds).toBeUndefined();
  await second.root.answer('worker', plain.id, 1, answers);
  expect(current('worker')?.blockedTaskIds).toEqual(['12']);
  vi.setSystemTime(escalation.expiresAt);
  expect(current('worker')).toBeUndefined();
});
