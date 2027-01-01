import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { describe, expect, it, onTestFinished } from 'vitest';

import bundles, { models } from '../../generated/migrations';
import { FEEDBACK_DB_OWNER } from '../../src/constants/feedback';
const [feedback] = bundles;
import { createBlockerStore } from '../../src/services/blockerStore';
import type { BlockerInput } from '../../src/services/blockerStore/type';
import { createFeedbackStore } from '../../src/services/feedbackStore';

const START = 1_797_926_400_000;
const DAY = 86_400_000;
const LEAD = { positionId: 'lead', tenure: 3 };
const answers = [{ questionIndex: 0, kind: 'option', answer: 'Yes' }];
const yes = { state: 'answered', answers } as const;
const holds = (stillHolds = true) => ({ ...LEAD, stillHolds: () => stillHolds });

const input = (patch: Partial<BlockerInput> = {}): BlockerInput => ({
  sessionId: 'writer',
  requestId: 'publish',
  author: { positionId: 'member', tenure: 1 },
  blocker: { action: 'Publish the page', tried: ['Asked the reviewer'], decision: 'May I publish?' },
  questions: [
    {
      question: 'May I publish?',
      header: 'Publish',
      options: [
        { label: 'Yes', description: 'Go ahead' },
        { label: 'No', description: 'Wait' },
      ],
    },
  ],
  objective: { ownerType: 'position', ownerId: 'member', objectiveId: 'pages', revision: 2 },
  ...patch,
});

describe.each(['sqlite', 'postgres'] as const)('blocker store on %s', { timeout: 30_000 }, (dialect) => {
  const setup = async () => {
    const db = await createTestPoDb(dialect === 'sqlite' ? ':memory:' : await openPgliteConnection());
    onTestFinished(() => db.close());
    const raw = db.namespace(feedback.prefix, { ownerPackage: FEEDBACK_DB_OWNER });
    await raw.migrate(feedback.migrations, models);
    const connection = scopedNamespace(raw);
    const clock = { now: START };
    const open = () => createBlockerStore({ database: connection, now: () => clock.now });
    return { store: open(), reopen: open, clock, connection };
  };

  it('persists escalation packets, revises evidence and expires both channels without consent', async () => {
    const { store, reopen, clock, connection } = await setup();
    const escalation = {
      action: 'Publish the page',
      impact: 'Public',
      taskId: 12,
      dispatchKey: 'writer:12',
      dormantSeatWorkspaceId: 'lead',
      evidenceRefs: ['report:1'],
      expiresAt: START + 1000,
    };
    const packet = input({ blocker: { ...input().blocker, impact: 'Public' }, escalation });
    const first = await store.raise(packet);
    const feedback = () => createFeedbackStore({ database: connection, now: () => clock.now });
    const cards = await feedback();
    const card = await cards.insert('writer', 'publish', { questions: packet.questions, escalation });
    await cards.close();
    escalation.evidenceRefs[0] = 'report:2';
    const restarted = reopen();
    const resumed = await feedback();
    expect(await resumed.get(card.id)).toEqual(card);
    expect(await restarted.get(first.id)).toEqual(first);
    expect(first.escalation?.evidenceRefs).toEqual(['report:1']);
    expect(await restarted.raise(packet)).toMatchObject({ revision: 2, escalation });
    expect(await restarted.decide(first.id, 1, 'owner', yes)).toEqual({ ok: false, reason: 'changed' });
    expect(await resumed.transition('writer', card.id, 'answered', 2, answers)).toBeUndefined();
    clock.now = escalation.expiresAt;
    expect(await restarted.decide(first.id, 2, 'owner', yes)).toEqual({ ok: false, reason: 'finished' });
    expect(await resumed.transition('writer', card.id, 'answered', 1, answers)).toBeUndefined();
    expect(await reopen().undelivered()).toMatchObject([{ state: 'expired', revision: 3, escalation }]);
    expect(await (await feedback()).owed('writer')).toMatchObject([
      { state: 'expired', revision: 2, escalation: card.escalation },
    ]);
    expect(await restarted.open()).toEqual([]);
    expect(await resumed.pending()).toEqual([]);
    await resumed.close();
  });

  it('stays open through 24 hours of silence and a restart, as one blocker', async () => {
    const { store, reopen, clock } = await setup();
    const raised = await store.raise(input());
    await store.send(raised.id, 1, { ...LEAD, movesUpAt: START + 1000 });
    clock.now += DAY;
    const again = reopen();
    expect(await again.raise(input())).toMatchObject({ id: raised.id, revision: 1, state: 'open' });
    await again.send(raised.id, 1, LEAD);
    expect(await again.open()).toMatchObject([
      { id: raised.id, lastSend: { number: 1, asked: LEAD, movesUpAt: START + 1000 } },
    ]);
  });

  it('keeps concurrent raises of one request to one blocker', async () => {
    const { store } = await setup();
    const raised = await Promise.all([store.raise(input()), store.raise(input()), store.raise(input())]);
    expect(new Set(raised.map(({ id }) => id)).size).toBe(1);
    expect(await store.open()).toHaveLength(1);
  });

  it('accepts an answer from the tenure asked, once', async () => {
    const { store } = await setup();
    const { id } = await store.raise(input());
    await store.send(id, 1, LEAD);
    const both = await Promise.all([store.decide(id, 1, holds(), yes), store.decide(id, 1, 'owner', yes)]);
    expect(both.filter(({ ok }) => ok)).toHaveLength(1);
    expect(both.filter(({ ok }) => !ok)).toEqual([{ ok: false, reason: 'finished' }]);
    expect(await store.get(id)).toMatchObject({ state: 'answered', answers });
    expect(await store.open()).toEqual([]);
  });

  it('refuses a former holder, a holder that lost its seat and anyone never asked', async () => {
    const { store } = await setup();
    const { id } = await store.raise(input());
    const refused = { ok: false, reason: 'not-asked' };
    expect(await store.decide(id, 1, holds(), yes)).toEqual(refused);
    await store.send(id, 1, LEAD);
    expect(await store.decide(id, 1, holds(false), yes)).toEqual(refused);
    await store.send(id, 1, { ...LEAD, tenure: 4 });
    expect(await store.decide(id, 1, holds(), yes)).toEqual(refused);
    await store.send(id, 1, 'owner');
    expect(await store.decide(id, 1, { ...holds(), tenure: 4 }, yes)).toEqual(refused);
    expect(await store.decide(id, 1, 'owner', yes)).toMatchObject({ ok: true, record: { outcomeBy: 'owner' } });
  });

  it('voids answers to an earlier version when the evidence changes', async () => {
    const { store } = await setup();
    const { id } = await store.raise(input());
    await store.send(id, 1, LEAD);
    const changed = input({ blocker: { ...input().blocker, evidence: 'The reviewer found a mistake' } });
    expect(await store.raise(changed)).toMatchObject({ id, revision: 2, lastSend: { revision: 1 } });
    expect(await store.decide(id, 1, holds(), yes)).toEqual({ ok: false, reason: 'changed' });
    expect(await store.decide(id, 1, 'owner', yes)).toEqual({ ok: false, reason: 'changed' });
    expect(await store.decide(id, 2, holds(), yes)).toEqual({ ok: false, reason: 'not-asked' });
    await store.send(id, 2, LEAD);
    expect(await store.decide(id, 2, holds(), { state: 'declined', reason: 'Fix it first' })).toMatchObject({
      ok: true,
      record: { state: 'declined', reason: 'Fix it first', outcomeBy: 'position:lead', lastSend: { number: 2 } },
    });
  });

  it('voids an answer when only the action changes', async () => {
    const { store } = await setup();
    const { id } = await store.raise(input());
    await store.send(id, 1, LEAD);
    const changed = input({ blocker: { ...input().blocker, action: 'Delete the page' } });
    expect(await store.raise(changed)).toMatchObject({ id, revision: 2 });
    expect(await store.decide(id, 1, holds(), yes)).toEqual({ ok: false, reason: 'changed' });
    expect(await store.get(id)).toMatchObject({ state: 'open', blocker: { action: 'Delete the page' } });
  });

  it('leaves the blocker open when an answer is incomplete', async () => {
    const { store } = await setup();
    const { id } = await store.raise(input());
    await expect(store.decide(id, 1, 'owner', { state: 'answered', answers: [] })).rejects.toThrow();
    expect(await store.get(id)).toMatchObject({ state: 'open' });
  });

  it('lets only the author withdraw, with a reason', async () => {
    const { store } = await setup();
    const { id } = await store.raise(input());
    await expect(store.withdraw(id, { sessionId: 'writer', positionId: 'member' }, ' ')).rejects.toThrow('Say why');
    expect(await store.withdraw(id, { sessionId: 'other' }, 'Done')).toEqual({ ok: false, reason: 'not-found' });
    // The session that raised it no longer speaks for the position once it is replaced.
    expect(await store.withdraw(id, { sessionId: 'writer' }, 'Done')).toEqual({ ok: false, reason: 'not-found' });
    expect(await store.withdraw(id, { sessionId: 'replacement', positionId: 'member' }, 'Done')).toMatchObject({
      ok: true,
      record: { state: 'withdrawn', reason: 'Done', deliveredAt: START },
    });
    const own = await store.raise(input({ requestId: 'own', author: undefined }));
    expect(await store.withdraw(own.id, { sessionId: 'writer' }, 'Done')).toMatchObject({ ok: true });
  });

  it('closes with its objective only', async () => {
    const { store } = await setup();
    const { objective } = input();
    const linked = await store.raise(input());
    await store.raise(input({ requestId: 'other', objective: { ...objective!, ownerId: 'someone-else' } }));
    await store.raise(input({ requestId: 'free', objective: undefined }));
    expect(await store.closeObjective(objective!)).toBe(1);
    expect(await store.get(linked.id)).toMatchObject({ state: 'closed', outcomeBy: 'objective' });
    expect(await store.open()).toHaveLength(2);
  });

  it('delivers an outcome once, to whoever holds the author position now', async () => {
    const { store } = await setup();
    const { id } = await store.raise(input());
    await store.decide(id, 1, 'owner', yes);
    expect(await store.owed({ sessionId: 'writer' })).toEqual([]);
    expect(await store.owed({ sessionId: 'replacement', positionId: 'member' })).toMatchObject([{ id, answers }]);
    await store.delivered(id);
    expect(await store.owed({ sessionId: 'replacement', positionId: 'member' })).toEqual([]);
  });

  it('cleans up old delivered outcomes and never an open or undelivered one', async () => {
    const { store, clock } = await setup();
    const [done, undelivered] = [await store.raise(input()), await store.raise(input({ requestId: 'late' }))];
    const open = await store.raise(input({ requestId: 'open' }));
    await store.send(done.id, 1, LEAD);
    for (const { id } of [done, undelivered]) await store.decide(id, 1, 'owner', yes);
    await store.delivered(done.id);
    clock.now += 90 * DAY;
    await store.cleanup(clock.now);
    expect(await store.get(done.id)).toBeUndefined();
    expect(await store.get(undelivered.id)).toBeDefined();
    expect(await store.get(open.id)).toMatchObject({ state: 'open' });
  });

  it('refuses a blocker without a decision to make', async () => {
    const { store } = await setup();
    await expect(store.raise(input({ blocker: { action: 'Publish', decision: '' } }))).rejects.toThrow(
      'Invalid blocker details.',
    );
    await expect(store.raise(input({ questions: [] }))).rejects.toThrow();
  });
});
