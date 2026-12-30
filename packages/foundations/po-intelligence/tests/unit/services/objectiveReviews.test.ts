import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { createReviewDuty } from '../../../src/services/objectiveBook/reviewDuty';
import { createReviewWake } from '../../../src/services/objectiveBook/reviewWake';
import { createSessionObjectiveBook } from '../../../src/services/objectiveBook/session';
import type { ObjectiveDraft, ObjectiveKey } from '../../../src/services/objectiveBook/type';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const MONDAY = Date.UTC(2026, 11, 21);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const owner = { reason: 'Agreed with the owner.', approvedBy: 'owner' };
const ORG = { scopeType: 'organization', scopeId: 'org' } as const;
const calls: ObjectiveKey = { ownerType: 'position', ownerId: 'rep', objectiveId: 'calls' };
const draft: ObjectiveDraft = {
  measure: 'Verified follow-ups',
  unit: 'calls',
  kind: 'count',
  startValue: 0,
  target: 10,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'daily', timeZone: 'UTC' },
};
const weekly: ObjectiveDraft = { ...draft, window: { period: 'weekly', timeZone: 'UTC' } };
const position = (id: string, reportsTo?: string): PoPosition => ({
  id,
  title: id,
  workspaceId: 'sales',
  role: 'member',
  holderSessionId: id + '-session',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
  createdAt: MONDAY,
  ...(reportsTo === undefined ? {} : { reportsTo }),
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** director > manager > rep, and a peer of rep. Everything starts Monday at midnight UTC. */
async function company(first: ObjectiveDraft = draft) {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const clock = { now: MONDAY };
  const chart = new Map(
    [
      position('director'),
      position('manager', 'director'),
      position('rep', 'manager'),
      position('peer', 'manager'),
    ].map((row) => [row.id, row]),
  );
  const positions = {
    list: () => [...chart.values()],
    route: (id: string) => {
      const steps = [];
      const skipped = [];
      for (let next = chart.get(id)?.reportsTo; next !== undefined; next = chart.get(next)?.reportsTo) {
        const place = { workspaceId: 'sales', positionId: next };
        if (chart.get(next)?.holderSessionId === undefined) skipped.push({ ...place, reason: 'vacant' as const });
        else steps.push({ ...place, sessionId: 'x', tenure: 1, state: 'live' as const });
      }
      return { steps, skipped, endedBy: 'top' as const };
    },
    verifyCaller: ({ sessionId }: { sessionId: string }) => {
      const found = [...chart.values()].find(({ holderSessionId }) => holderSessionId === sessionId);
      return found ? { ok: true, position: found } : { ok: false, reason: 'not-assigned' };
    },
    onChanged: () => () => {},
  } as Partial<PoPositionsService> as PoPositionsService;
  let nextId = 0;
  const book = createObjectiveBook({
    connection,
    positions: () => positions,
    now: () => clock.now,
    newId: () => 'id-' + String((nextId += 1)),
  });
  await book.apply([{ kind: 'create', key: calls, draft: first }], owner);
  const change = (next: Partial<ObjectiveDraft>, expectedRevision = 1) =>
    book.apply(
      [{ kind: 'change', key: calls, expectedRevision, draft: { ...first, ...next } as ObjectiveDraft }],
      owner,
    );
  const record = (amount: number, id: string, expectedRevision = 1, sourceId = 'crm') =>
    book.recordFromSource({
      readingId: id,
      key: calls,
      expectedRevision,
      amount,
      evidenceKey: id,
      sourceId,
      proof: 'measured',
    });
  const view = (id: string) =>
    createSessionObjectiveBook({
      sessionId: id + '-session',
      book: () => book,
      positions: () => positions,
      blockers: () => undefined,
    });
  const wake = createReviewWake(() => book.reviews.today(chart.get('rep')!));
  const offers = (time: number) => wake.records(time, DAY);
  const replace = (id: string) =>
    chart.set(id, { ...chart.get(id)!, holderSessionId: id + '-next-session', tenure: 2, revision: 2 });
  return { book, clock, chart, positions, change, record, view, offers, replace };
}

/** Four calls on Monday, a change on Tuesday, then this many calls on Wednesday. Read on Thursday. */
async function changed(after: number, next: Partial<ObjectiveDraft> = { target: 12 }, source = 'crm') {
  const c = await company();
  c.clock.now = MONDAY + 9 * HOUR;
  await c.record(4, 'monday');
  c.clock.now = MONDAY + DAY + 9 * HOUR;
  await c.change(next);
  c.clock.now = MONDAY + 2 * DAY + 9 * HOUR;
  await c.record(after, 'wednesday', 2, source);
  c.clock.now = MONDAY + 3 * DAY + HOUR;
  return c;
}

describe('what a change led to', () => {
  it('says improved only for the same measure, source and length of time', async () => {
    const c = await changed(6);
    expect(await c.book.reviews.outcome(calls)).toMatchObject({
      revision: 2,
      verdict: 'improved',
      before: { value: 4, period: { start: MONDAY, end: MONDAY + DAY } },
      after: { value: 6, period: { start: MONDAY + 2 * DAY, end: MONDAY + 3 * DAY } },
    });
  });

  it('prepares a rollback after a drop and applies nothing', async () => {
    const c = await changed(2);
    const outcome = await c.book.reviews.outcome(calls);
    expect(outcome).toMatchObject({ verdict: 'dropped', rollback: { expectedRevision: 2, draft: { target: 10 } } });
    expect(await c.book.read(calls)).toMatchObject({ revision: 2, target: 12 });
    await c.book.checkSetup({ rules: [], objectives: [outcome.rollback!] });
  });

  it('proves nothing when the definition or the source changed', async () => {
    const definition = await changed(6, { requiredEvidence: 'Any note' });
    expect(await definition.book.reviews.outcome(calls)).toMatchObject({
      verdict: 'unproven',
      reason: 'definition-changed',
    });
    const source = await changed(6, { target: 12 }, 'other-crm');
    expect(await source.book.reviews.outcome(calls)).toMatchObject({ verdict: 'unproven', reason: 'source-changed' });
  });

  it('waits for a full period and never reads a missing number as zero', async () => {
    const c = await company();
    c.clock.now = MONDAY + 9 * HOUR;
    await c.record(4, 'monday');
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    await c.change({ target: 12 });
    expect(await c.book.reviews.outcome(calls)).toMatchObject({ verdict: 'unproven', reason: 'too-early' });
    c.clock.now = MONDAY + 3 * DAY;
    expect(await c.book.reviews.outcome(calls)).toMatchObject({ verdict: 'unproven', reason: 'no-number' });
  });
});

describe('daily review', () => {
  it('records no change once, and the same answer again is not a second review', async () => {
    const c = await company();
    c.clock.now = MONDAY + 17 * HOUR;
    const rep = c.view('rep');
    const input = { day: '2026-12-21', noChange: 'The plan works.' };
    const saved = await rep.finishReview(input);
    expect(saved).toMatchObject({ outcome: 'reviewed', noChange: 'The plan works.', tenure: 1 });
    expect(await rep.finishReview(input)).toEqual(saved);
    await expect(rep.finishReview({ ...input, noChange: 'Other.' })).rejects.toThrow('already recorded');
    expect((await rep.review()).days).toHaveLength(1);
    expect(await rep.lessons()).toEqual([]);
  });

  it('does not count a wake as a review', async () => {
    const c = await company();
    const [offer] = await c.offers(MONDAY + 17 * HOUR);
    expect(offer).toMatchObject({ due: true, covers: false });
    c.clock.now = MONDAY + DAY + HOUR;
    await c.book.reviews.closeDays();
    expect(await c.book.reviews.days('rep')).toEqual([
      expect.objectContaining({ day: '2026-12-21', outcome: 'missed', missed: 'not-finished' }),
    ]);
  });

  it('offers an interrupted review once more, and stops when it is finished', async () => {
    const c = await company();
    const key = async (hour: number) => {
      c.clock.now = MONDAY + hour * HOUR;
      return (await c.offers(c.clock.now))[0]?.deliveryKey;
    };
    expect(await key(9)).toBeUndefined();
    const first = await key(17);
    expect(first).toBeDefined();
    expect(await key(20)).toBe(first);
    const second = await key(21);
    expect(second).not.toBe(first);
    const [offer] = await c.offers(c.clock.now);
    expect(await offer!.isCurrent!()).toBe(true);
    await c.view('rep').finishReview({ day: '2026-12-21', noChange: 'Nothing new.' });
    expect(await offer!.isCurrent!()).toBe(false);
    expect(await c.offers(c.clock.now)).toEqual([]);
  });

  it('moves to the new assistant when one is replaced during the day', async () => {
    const c = await company();
    const former = c.view('rep');
    c.clock.now = MONDAY + 17 * HOUR;
    const [offer] = await c.offers(c.clock.now);
    c.replace('rep');
    expect(await offer!.isCurrent!()).toBe(false);
    await expect(former.finishReview({ day: '2026-12-21', noChange: 'Late.' })).rejects.toThrow();
    const saved = await c.view('rep-next').finishReview({
      day: '2026-12-21',
      lesson: { text: 'Call before noon.', evidence: ['crm:1'] },
    });
    expect(saved).toMatchObject({ outcome: 'reviewed', measurementDisposition: 'measurement_unavailable', tenure: 2 });
  });

  it('records every day a sleeping computer missed, and refuses a late answer', async () => {
    const c = await company();
    c.clock.now = MONDAY + 3 * DAY + HOUR;
    const onError = vi.fn();
    const duty = createReviewDuty({ book: c.book, positions: () => c.positions, onError, now: () => c.clock.now });
    cleanup.push(() => duty.dispose());
    await duty.idle();
    expect((await c.book.reviews.days('rep')).map(({ day, outcome }) => [day, outcome])).toEqual([
      ['2026-12-23', 'missed'],
      ['2026-12-22', 'missed'],
      ['2026-12-21', 'missed'],
    ]);
    await expect(c.view('rep').finishReview({ day: '2026-12-21', noChange: 'Late.' })).rejects.toThrow('closed');
    expect(await c.book.reviews.closeDays()).toBe(MONDAY + 4 * DAY);
    expect(await c.book.reviews.days('rep')).toHaveLength(3);
    expect(onError).not.toHaveBeenCalled();
  });

  it('says when nobody filled the position', async () => {
    const c = await company();
    const { holderSessionId: _holder, ...vacant } = c.chart.get('rep')!;
    c.chart.set('rep', { ...vacant, tenureOpen: false });
    c.clock.now = MONDAY + DAY;
    await c.book.reviews.closeDays();
    const [day] = await c.book.reviews.days('rep');
    expect(day).toMatchObject({ outcome: 'missed', measurementDisposition: 'missed', missed: 'vacant' });
    expect(day).not.toHaveProperty('tenure');
  });

  it('still records the days of an empty position that only has a team', async () => {
    const c = await company();
    const { holderSessionId: _holder, ...vacant } = c.chart.get('manager')!;
    c.chart.set('manager', { ...vacant, tenureOpen: false });
    c.clock.now = MONDAY + DAY;
    await c.book.reviews.closeDays();
    expect(await c.book.reviews.days('manager')).toMatchObject([
      { day: '2026-12-21', outcome: 'missed', measurementDisposition: 'missed', missed: 'vacant' },
    ]);
    // The manager above it keeps its own review, and its peer without any objective has none.
    expect(await c.book.reviews.days('director')).toMatchObject([{ outcome: 'missed', missed: 'not-finished' }]);
    expect(await c.book.reviews.days('peer')).toEqual([]);
  });

  it('gives nobody the organization objective while the top position is empty', async () => {
    const c = await company();
    const key: ObjectiveKey = { ownerType: 'organization', ownerId: 'org', objectiveId: 'all-calls' };
    await c.book.apply([{ kind: 'create', key, draft }], owner);
    const claim = (id: string) =>
      c.book.claim(
        { sessionId: id + '-session', main: true },
        { readingId: 'claim-' + id, key, expectedRevision: 1, amount: 1, evidenceKey: 'claim-' + id },
      );
    await claim('director');
    const { holderSessionId: _holder, ...vacant } = c.chart.get('director')!;
    c.chart.set('director', { ...vacant, tenureOpen: false });
    await expect(claim('manager')).rejects.toThrow();
  });

  it('asks nothing while the owner turned reviews off, and calls none of those days missed', async () => {
    const c = await company();
    const rules = (expectedRevision: number, dailyReview: boolean) =>
      c.book.setup({ rules: [{ scope: ORG, expectedRevision, rules: { dailyReview } }], objectives: [] }, owner);
    await rules(0, false);
    c.clock.now = MONDAY + 2 * DAY + HOUR;
    expect((await c.view('rep').review()).today).toBeUndefined();
    await c.book.reviews.closeDays();
    await rules(1, true);
    await c.book.reviews.closeDays();
    expect(await c.book.reviews.days('rep')).toEqual([]);
    expect((await c.view('rep').review()).today).toMatchObject({ day: '2026-12-23', done: false });
  });
});

describe('closed periods', () => {
  it('asks for each closed week once, and a new target only as a proposal', async () => {
    const c = await company(weekly);
    await c.record(7, 'week-1');
    c.clock.now = MONDAY + 7 * DAY + 17 * HOUR;
    const rep = c.view('rep');
    const { today } = await rep.review();
    expect(today!.periods).toEqual([expect.objectContaining({ key: calls, value: 7, target: 10, met: false })]);
    const base = { day: '2026-12-28', noChange: 'Same method.' };
    await expect(rep.finishReview(base)).rejects.toThrow('Review each closed period');
    const period = { key: calls, periodStart: MONDAY, note: 'Ten was too many.' };
    await expect(rep.finishReview({ ...base, periods: [{ ...period, next: 'target' }] })).rejects.toThrow(
      'objectives.propose',
    );
    const proposal = await c.book.decisions.propose(
      { sessionId: 'rep-session', main: true },
      { kind: 'change', key: calls, expectedRevision: 1, draft: { ...weekly, target: 8 } },
      'Ten was too many.',
    );
    const saved = await rep.finishReview({
      ...base,
      periods: [{ ...period, next: 'target', decisionId: proposal.decisionId }],
    });
    expect(saved.periods).toEqual([expect.objectContaining({ next: 'target', decisionId: proposal.decisionId })]);
    expect(await c.book.read(calls)).toMatchObject({ revision: 1, target: 10 });
    c.clock.now += DAY;
    expect((await rep.review()).today!.periods).toEqual([]);
  });
});

describe('lessons and improvement requests', () => {
  it('shows lessons upward only, and files one request that waits for the owner', async () => {
    const c = await company();
    const learn = async (day: string, text: string) => {
      const saved = await c.view('rep').finishReview({ day, lesson: { text, evidence: ['crm:1'], objective: calls } });
      return saved.lessonId!;
    };
    c.clock.now = MONDAY + 17 * HOUR;
    const first = await learn('2026-12-21', 'Mornings work.');
    c.clock.now += DAY;
    const second = await learn('2026-12-22', 'Mornings work again.');
    expect((await c.view('manager').lessons()).map(({ lessonId }) => lessonId)).toEqual([second, first]);
    expect(await c.view('peer').lessons()).toEqual([]);
    await expect(c.view('peer').lessons('rep')).rejects.toThrow();
    await expect(c.view('peer').outcome(calls)).rejects.toThrow();

    const input = { request: 'Add mornings to the call skill.', lessons: [first, second] };
    await expect(c.view('rep').requestImprovement(input)).rejects.toThrow('with a team');
    await expect(c.view('manager').requestImprovement({ ...input, lessons: [first, 'none'] })).rejects.toThrow(
      'does not exist',
    );
    const request = await c.view('manager').requestImprovement(input);
    expect(await c.view('manager').requestImprovement(input)).toEqual(request);
    expect(await c.book.reviews.requests()).toEqual([request]);
    const closed = await c.book.reviews.answer({ requestId: request.requestId, answer: 'done', note: 'Shipped.' });
    expect(closed.answer).toMatchObject({ answer: 'done', note: 'Shipped.' });
    expect(await c.book.reviews.requests()).toEqual([]);
    expect(await c.view('manager').lessons()).toHaveLength(2);
  });
});

describe('measurement disposition', () => {
  it('preserves v3 answers without inventing measurement evidence', async () => {
    const connection = await objectiveBookDatabase();
    cleanup.push(() => connection.close());
    await connection.raw.run(
      "INSERT INTO agimon_ai_po_intelli_d161da7b_daily_reviews(position_id,review_day,outcome,tenure,detail_json,recorded_at) VALUES ('rep','2026-12-20','reviewed',1,?,?)",
      JSON.stringify({ periods: [], noChange: 'Same plan.' }),
      MONDAY,
    );
    const book = createObjectiveBook({ connection, positions: () => undefined });
    expect(await book.reviews.days('rep')).toMatchObject([
      { outcome: 'reviewed', noChange: 'Same plan.', measurementDisposition: 'unknown', measurements: [] },
    ]);
  });
  it('keeps the per-objective snapshot when one number is missing', async () => {
    const c = await company();
    const other = { ...calls, objectiveId: 'emails' };
    await c.book.apply([{ kind: 'create', key: other, draft }], owner);
    await c.record(1, 'one');
    c.clock.now += 17 * HOUR;
    const input = { day: '2026-12-21', noChange: 'Same plan.' };
    const saved = await c.view('rep').finishReview(input);
    expect(saved).toMatchObject({
      measurementDisposition: 'measurement_unavailable',
      measurements: [
        { key: calls, disposition: 'measured' },
        { key: other, disposition: 'measurement_unavailable' },
      ],
    });
    expect(await c.view('manager').finishReview(input)).toMatchObject({ measurementDisposition: 'not_applicable' });
  });
  it('reports a linked blocker when no reading exists', async () => {
    const c = await company();
    c.clock.now += 17 * HOUR;
    const saved = await c.book.reviews.finish(
      { sessionId: 'rep-session', main: true },
      { day: '2026-12-21', noChange: 'Waiting.' },
      [
        {
          id: 'a',
          revision: 1,
          positionId: 'rep',
          action: 'Read',
          decision: 'Authorize',
          createdAt: MONDAY,
          waitingFor: 'owner',
          objective: { ...calls, revision: 1 },
        },
      ],
    );
    expect(saved.measurementDisposition).toBe('blocked');
  });
});
