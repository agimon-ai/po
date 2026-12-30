import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it } from 'vitest';

import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { objectiveReference, parseObjectiveReference } from '../../../src/services/objectiveBook/reference';
import type {
  ObjectiveChange,
  ObjectiveDecision,
  ObjectiveDraft,
  ObjectiveKey,
} from '../../../src/services/objectiveBook/type';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const NOW = Date.UTC(2026, 11, 22, 9);
const HOUR = 3_600_000;
const owner = { reason: 'Agreed.', approvedBy: 'owner' };
const at = (ownerId: string, objectiveId = 'calls'): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId });
const org = (objectiveId: string): ObjectiveKey => ({ ownerType: 'organization', ownerId: 'org', objectiveId });
const draft = (over: Partial<ObjectiveDraft> = {}): ObjectiveDraft =>
  ({
    measure: 'Follow-ups',
    unit: 'calls',
    kind: 'count',
    startValue: 0,
    target: 100,
    doneCondition: 'The customer replied.',
    requiredEvidence: 'Call record',
    numberSource: 'own',
    window: { period: 'weekly', timeZone: 'UTC' },
    ...over,
  }) as ObjectiveDraft;
/** Everything a supervisor can be given. */
const FULL = { mayAssign: true, targetChange: { raisePercent: 100, lowerPercent: 100 } };
const main = (sessionId: string) => ({ sessionId, main: true });
const target = (value: number, expectedRevision = 1): ObjectiveChange => ({
  kind: 'change',
  key: at('rep'),
  expectedRevision,
  draft: draft({ target: value }),
});

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const database of open.splice(0)) await database.close();
});

/** ceo > director > manager > rep, plus a second branch under the ceo. */
async function company() {
  const connection = await objectiveBookDatabase();
  open.push(connection);
  const clock = { now: NOW };
  const chart = new Map<string, PoPosition>();
  const seat = (id: string, reportsTo?: string) =>
    chart.set(id, {
      id,
      title: id,
      workspaceId: 'w-' + id,
      role: 'member',
      holderSessionId: 's-' + id,
      tenure: 1,
      tenureOpen: true,
      revision: 1,
      ...(reportsTo === undefined ? {} : { reportsTo }),
    });
  seat('ceo');
  seat('director', 'ceo');
  seat('manager', 'director');
  seat('rep', 'manager');
  seat('other', 'ceo');
  const change = (id: string, over: Partial<PoPosition>) => chart.set(id, { ...chart.get(id)!, ...over });
  const positions = {
    list: () => [...chart.values()],
    verifyCaller: ({ sessionId, main: isMain }) => {
      const found = [...chart.values()].find((row) => row.holderSessionId === sessionId);
      if (!isMain) return { ok: false, reason: 'not-main' };
      if (!found) return { ok: false, reason: 'not-assigned' };
      return found.tenureOpen ? { ok: true, position: found } : { ok: false, reason: 'not-trusted' };
    },
    route: (id) => {
      const steps = [];
      for (let next = chart.get(id)?.reportsTo; next !== undefined; next = chart.get(next)?.reportsTo) {
        const row = chart.get(next)!;
        if (row.tenureOpen)
          steps.push({
            workspaceId: row.workspaceId,
            positionId: row.id,
            sessionId: row.holderSessionId!,
            tenure: row.tenure,
            state: 'dormant' as const,
          });
      }
      return { steps, skipped: [], endedBy: 'top' };
    },
  } as Pick<PoPositionsService, 'list' | 'verifyCaller' | 'route'> as PoPositionsService;
  let id = 0;
  const make = () =>
    createObjectiveBook({
      connection,
      positions: () => positions,
      now: () => clock.now,
      newId: () => 'd' + String((id += 1)),
    });
  const book = make();
  await book.apply([{ kind: 'create', key: at('rep'), draft: draft() }], owner);
  const allow = (scopeId: string, rules: Parameters<typeof book.setRules>[2], revision = 0) =>
    book.setRules({ scopeType: 'position', scopeId }, revision, rules);
  return { book, make, clock, chart, change, allow, connection };
}
const answer = (decision: ObjectiveDecision, reply: 'approve' | 'decline' = 'approve') => ({
  decisionId: decision.decisionId,
  itemRevision: decision.itemRevision,
  digest: decision.digest,
  answer: reply,
});

describe('objective decisions', () => {
  it('sends everything to the owner until a rule says otherwise, with no assistant running', async () => {
    const { book } = await company();
    const decision = await book.decisions.propose(main('s-rep'), target(110), 'Demand is up.');
    expect(decision).not.toHaveProperty('asked');
    expect(decision).not.toHaveProperty('movesUpAt');
    expect(await book.decisions.waitingFor()).toHaveLength(1);
    expect(await book.decisions.decide('owner', answer(decision))).toMatchObject({ state: 'applied' });
    expect(await book.read(at('rep'))).toMatchObject({
      target: 110,
      revision: 2,
      approvedBy: 'owner',
      decisionId: decision.decisionId,
      reason: 'Demand is up.',
    });
  });

  it('stops at the first position whose rules cover the exact change', async () => {
    const { book, allow } = await company();
    await allow('manager', { targetChange: { raisePercent: 10, lowerPercent: 0 } });
    await allow('director', { targetChange: { raisePercent: 50, lowerPercent: 20 } });
    const small = await book.decisions.propose(main('s-rep'), target(110), 'x');
    expect(small.asked).toEqual({ positionId: 'manager', tenure: 1 });
    expect(await book.decisions.decide(main('s-manager'), answer(small))).toMatchObject({ state: 'applied' });
    expect(await book.read(at('rep'))).toMatchObject({ approvedBy: 'position:manager:1' });
    const large = await book.decisions.propose(main('s-rep'), target(150, 2), 'x');
    expect(large.asked?.positionId).toBe('director');
    const lower = await book.decisions.propose(main('s-rep'), target(100, 2), 'x');
    expect(lower.asked?.positionId).toBe('director');
    const redefined = await book.decisions.propose(
      main('s-rep'),
      { kind: 'change', key: at('rep'), expectedRevision: 2, draft: draft({ target: 110, unit: 'emails' }) },
      'x',
    );
    expect(redefined).not.toHaveProperty('asked');
  });

  it('tells the owner exactly why a decision is theirs, without making it part of what is approved', async () => {
    const { book, allow, clock, connection } = await company();
    const propose = (value: number) => book.decisions.propose(main('s-rep'), target(value), 'x');
    expect((await propose(101)).ownerReason).toEqual({ kind: 'rules' });
    await allow('manager', { targetChange: { raisePercent: 10, lowerPercent: 0 } });
    await allow('director', { targetChange: { raisePercent: 20, lowerPercent: 0 } });
    const over = await propose(200);
    expect(over.ownerReason).toEqual({
      kind: 'limit',
      positionId: 'director',
      direction: 'raise',
      allowed: 20,
      asked: 100,
    });
    expect((await propose(50)).ownerReason).toEqual({ kind: 'rules' });
    const root: ObjectiveChange = { kind: 'create', key: org('all'), draft: draft() };
    expect((await book.decisions.propose(main('s-rep'), root, 'x')).ownerReason).toEqual({ kind: 'organization' });
    const hidden = await book.decisions.propose(main('s-rep'), target(105), 'x', [{ ref: 'a', withheld: 'Private' }]);
    expect(hidden.ownerReason).toEqual({ kind: 'withheld' });

    // An item saved before the reason existed stays answerable.
    const row = await connection.raw.get<{ basis_json: string }>(
      'SELECT basis_json FROM agimon_ai_po_intelli_d161da7b_decisions WHERE decision_id = ?',
      over.decisionId,
    );
    const { ownerReason: _reason, ...old } = JSON.parse(row!.basis_json) as Record<string, unknown>;
    await connection.raw.run(
      'UPDATE agimon_ai_po_intelli_d161da7b_decisions SET basis_json = ? WHERE decision_id = ?',
      JSON.stringify(old),
      over.decisionId,
    );
    expect(await book.decisions.decide('owner', answer(over))).toMatchObject({ state: 'applied' });

    const small = await book.decisions.propose(main('s-rep'), target(210, 2), 'x');
    expect(small.asked?.positionId).toBe('manager');
    expect(small).not.toHaveProperty('ownerReason');
    for (let step = 0; step < 2; step += 1) {
      clock.now += 24 * HOUR;
      await book.decisions.refresh();
    }
    expect(
      (await book.decisions.waitingFor()).find(({ change }) => change.kind === 'change' && change.draft.target === 210)
        ?.ownerReason,
    ).toEqual({
      kind: 'unanswered',
      positionId: 'director',
    });
  });

  it('does not let new wording hide a target change that the rules do not cover', async () => {
    const { book, allow } = await company();
    await allow('manager', { mayAssign: true, targetChange: { raisePercent: 10, lowerPercent: 0 } });
    const propose = async (value: number, measure: string) =>
      book.decisions.propose(
        main('s-rep'),
        { kind: 'change', key: at('rep'), expectedRevision: 1, draft: draft({ target: value, measure }) },
        'x',
      );
    expect((await propose(100, 'Good follow-ups')).asked?.positionId).toBe('manager');
    expect((await propose(105, 'Good follow-ups')).asked?.positionId).toBe('manager');
    expect(await propose(50, 'Good follow-ups')).not.toHaveProperty('asked');
  });

  it('never lets a position decide for itself, for its own objective or outside its branch', async () => {
    const { book, allow } = await company();
    for (const id of ['manager', 'other']) await allow(id, FULL);
    await book.apply([{ kind: 'create', key: at('manager'), draft: draft() }], owner);
    const own = await book.decisions.propose(
      main('s-manager'),
      { kind: 'change', key: at('manager'), expectedRevision: 1, draft: draft({ target: 90 }) },
      'x',
    );
    expect(own).not.toHaveProperty('asked');
    await expect(book.decisions.decide(main('s-manager'), answer(own))).rejects.toMatchObject({ fault: 'not-allowed' });
    await expect(book.decisions.propose(main('s-other'), target(90), 'x')).rejects.toMatchObject({
      fault: 'not-allowed',
    });
  });

  it('lets a manager assign to its own team at once, only as far as its own rules go', async () => {
    const { book, allow, change } = await company();
    await allow('manager', { mayAssign: true, targetChange: { raisePercent: 10, lowerPercent: 0 } });
    const extra: ObjectiveChange = { kind: 'create', key: at('rep', 'emails'), draft: draft() };
    const assigned = await book.decisions.propose(main('s-manager'), extra, 'New campaign.');
    expect(assigned).toMatchObject({
      state: 'applied',
      decidedBy: 'position:manager:1',
    });
    expect(assigned).not.toHaveProperty('asked');
    expect(await book.read(at('rep', 'emails'))).toMatchObject({
      approvedBy: 'position:manager:1',
      decisionId: assigned.decisionId,
    });
    expect(await book.decisions.waitingFor()).toEqual([]);
    await expect(book.decisions.propose(main('s-manager'), extra, 'x')).rejects.toMatchObject({ fault: 'exists' });

    const tooFar = await book.decisions.propose(main('s-manager'), target(150), 'x');
    expect(tooFar).toMatchObject({ state: 'waiting' });
    expect(tooFar).not.toHaveProperty('asked');
    expect(await book.read(at('rep'))).toMatchObject({ target: 100, revision: 1 });

    // One assistant in both seats would be deciding for itself.
    change('rep', { holderSessionId: 's-manager', tenure: 2 });
    const self = await book.decisions.propose(main('s-manager'), target(105), 'x');
    expect(self).toMatchObject({ state: 'waiting' });
    expect(self).not.toHaveProperty('asked');
  });

  it('lets nobody but the owner decide while everything is paused', async () => {
    const { book, allow } = await company();
    await allow('manager', FULL);
    const decision = await book.decisions.propose(main('s-rep'), target(90), 'x');
    await book.setRules({ scopeType: 'organization', scopeId: 'org' }, 0, { paused: true });
    await book.decisions.refresh();
    const [item] = await book.decisions.waitingFor('manager');
    expect(item?.itemRevision).toBe(decision.itemRevision + 1);
    await expect(book.decisions.decide(main('s-manager'), answer(item!))).rejects.toMatchObject({ fault: 'paused' });
    expect(await book.decisions.decide('owner', answer(item!))).toMatchObject({ state: 'applied' });
  });

  it('lets only someone who may decide for the parent attach a child to it', async () => {
    const { book, allow } = await company();
    await allow('manager', { mayAssign: true });
    await book.apply(
      [
        { kind: 'create', key: at('manager', 'team'), draft: draft({ numberSource: 'children' }) },
        { kind: 'create', key: org('revenue'), draft: draft({ numberSource: 'children' }) },
        { kind: 'create', key: at('other', 'team'), draft: draft({ numberSource: 'children' }) },
      ],
      owner,
    );
    const child = (id: string, parent: ObjectiveKey) =>
      book.decisions.propose(
        main('s-rep'),
        { kind: 'create', key: at('rep', id), draft: draft({ target: 5, parent }) },
        'x',
      );
    expect((await child('a', at('manager', 'team'))).asked?.positionId).toBe('manager');
    expect(await child('b', org('revenue'))).not.toHaveProperty('asked');
    // Its own manager may not add numbers to the objective of another team.
    expect(await child('c', at('other', 'team'))).not.toHaveProperty('asked');
  });

  it('lets a supervisor move a target within its rule while the link to a higher parent stays', async () => {
    const { book, allow } = await company();
    await allow('manager', { mayAssign: true, targetChange: { raisePercent: 20, lowerPercent: 0 } });
    await book.apply(
      [
        { kind: 'create', key: org('revenue'), draft: draft({ numberSource: 'children' }) },
        { kind: 'create', key: org('growth'), draft: draft({ numberSource: 'children' }) },
        { kind: 'create', key: at('rep', 'linked'), draft: draft({ parent: org('revenue') }) },
      ],
      owner,
    );
    const move = (value: number, parent: ObjectiveKey) =>
      book.decisions.propose(
        main('s-rep'),
        {
          kind: 'change',
          key: at('rep', 'linked'),
          expectedRevision: 1,
          draft: draft({ target: value, parent }),
        },
        'x',
      );
    expect((await move(120, org('revenue'))).asked?.positionId).toBe('manager');
    expect(await move(121, org('revenue'))).not.toHaveProperty('asked');
    // The same small move on a new link is a new link, so it is for someone higher.
    expect(await move(120, org('growth'))).not.toHaveProperty('asked');
  });

  it('refuses child sessions, former holders and untrusted ones', async () => {
    const { book, allow, change } = await company();
    await allow('manager', FULL);
    await expect(book.decisions.propose({ sessionId: 's-rep', main: false }, target(90), 'x')).rejects.toMatchObject({
      fault: 'not-allowed',
    });
    const decision = await book.decisions.propose(main('s-rep'), target(90), 'x');
    expect(decision.asked?.positionId).toBe('manager');
    await expect(
      book.decisions.decide({ sessionId: 's-manager', main: false }, answer(decision)),
    ).rejects.toMatchObject({ fault: 'not-allowed' });
    change('manager', { tenureOpen: false });
    await expect(book.decisions.decide(main('s-manager'), answer(decision))).rejects.toMatchObject({
      fault: 'not-allowed',
    });
    expect(await book.decisions.refresh()).toBe(1);
    const [moved] = await book.decisions.waitingFor();
    expect(moved).toMatchObject({ itemRevision: 2, change: { draft: { target: 90 } } });
    expect(await book.decisions.read(decision.decisionId)).toMatchObject({
      state: 'cancelled',
      replacedBy: moved!.decisionId,
    });
    change('manager', { tenure: 2, tenureOpen: true });
    await expect(book.decisions.decide(main('s-manager'), answer(moved!))).rejects.toMatchObject({
      fault: 'not-allowed',
    });
  });

  it.each([
    [
      'rules',
      async (c: Awaited<ReturnType<typeof company>>) => c.allow('manager', { ...FULL, moveUpAfterHours: 2 }, 1),
    ],
    ['chart', async (c: Awaited<ReturnType<typeof company>>) => c.change('rep', { reportsTo: 'director' })],
    [
      'holder',
      async (c: Awaited<ReturnType<typeof company>>) => c.change('manager', { holderSessionId: 'new', tenure: 2 }),
    ],
    [
      'trust in the manager',
      async (c: Awaited<ReturnType<typeof company>>) => c.change('manager', { tenureOpen: false }),
    ],
    ['right to decide', async (c: Awaited<ReturnType<typeof company>>) => c.allow('manager', {}, 1)],
  ])('voids a pending answer when the %s changed, and applies nothing', async (_name, act) => {
    const c = await company();
    await c.allow('manager', FULL);
    const decision = await c.book.decisions.propose(main('s-rep'), target(90), 'x');
    expect(decision.asked?.positionId).toBe('manager');
    await act(c);
    const outcome = await c.book.decisions.decide('owner', answer(decision));
    expect(outcome).toMatchObject({ state: 'replaced', next: { itemRevision: 2, state: 'waiting' } });
    expect((await c.book.read(at('rep')))?.target).toBe(100);
  });

  it('refuses the answer of a manager that lost trust or its rule, and gives the item to the owner', async () => {
    const c = await company();
    await c.allow('manager', FULL);
    const decision = await c.book.decisions.propose(main('s-rep'), target(90), 'x');
    c.change('manager', { tenureOpen: false });
    await expect(c.book.decisions.decide(main('s-manager'), answer(decision))).rejects.toThrow();
    c.change('manager', { tenureOpen: true });
    await c.allow('manager', {}, 1);
    expect(await c.book.decisions.decide(main('s-manager'), answer(decision))).toMatchObject({ state: 'replaced' });
    expect(await c.book.decisions.waitingFor()).toMatchObject([{ itemRevision: 2, state: 'waiting' }]);
    expect((await c.book.read(at('rep')))?.target).toBe(100);
  });

  it('keeps an open decision when a position is only renamed', async () => {
    const c = await company();
    await c.allow('manager', FULL);
    const decision = await c.book.decisions.propose(main('s-rep'), target(90), 'x');
    c.change('rep', { title: 'Account lead', revision: 2 });
    c.change('manager', { title: 'Sales lead', revision: 2 });
    expect(await c.book.decisions.refresh()).toBe(0);
    expect(await c.book.decisions.decide(main('s-manager'), answer(decision))).toMatchObject({ state: 'applied' });
    expect((await c.book.read(at('rep')))?.target).toBe(90);
  });

  it('applies all of a decision or none when it is interrupted, and once when answered again', async () => {
    const c = await company();
    const decision = await c.book.decisions.propose(main('s-rep'), target(110), 'x');
    await c.connection.raw.exec(
      "CREATE TRIGGER stop BEFORE UPDATE ON agimon_ai_po_intelli_d161da7b_decisions BEGIN SELECT RAISE(ABORT, 'power lost'); END",
    );
    await expect(c.book.decisions.decide('owner', answer(decision))).rejects.toThrow('power lost');
    await c.connection.raw.exec('DROP TRIGGER stop');
    const restarted = c.make();
    expect(await restarted.read(at('rep'))).toMatchObject({ target: 100, revision: 1 });
    expect(await restarted.decisions.waitingFor()).toMatchObject([{ decisionId: decision.decisionId }]);
    expect(await restarted.decisions.decide('owner', answer(decision))).toMatchObject({ state: 'applied' });
    expect(await restarted.decisions.decide('owner', answer(decision))).toMatchObject({ state: 'closed' });
    expect(await restarted.read(at('rep'))).toMatchObject({ target: 110, revision: 2 });
  });

  it('moves the other items up when one is damaged, and still reports the damage', async () => {
    const c = await company();
    await c.allow('manager', FULL);
    const damaged = await c.book.decisions.propose(main('s-rep'), target(90), 'x');
    c.clock.now += 1;
    const healthy = await c.book.decisions.propose(main('s-rep'), target(80), 'x');
    await c.connection.raw.run(
      "UPDATE agimon_ai_po_intelli_d161da7b_decisions SET basis_json = '{' WHERE decision_id = ?",
      damaged.decisionId,
    );
    c.clock.now += 25 * HOUR;
    await expect(c.book.decisions.refresh()).rejects.toThrow();
    expect(await c.book.decisions.read(healthy.decisionId)).toMatchObject({ state: 'cancelled' });
    expect(await c.book.decisions.waitingFor()).toMatchObject([{ itemRevision: 2, change: { draft: { target: 80 } } }]);
  });

  it('sends a proposal to the owner, and says why, when its evidence cannot be shared', async () => {
    const c = await company();
    await c.allow('manager', FULL);
    const evidence = [
      { ref: 'crm:1', copy: 'Six calls.' },
      { ref: 'hr:7', withheld: 'Only the owner may open it.' },
    ];
    const decision = await c.book.decisions.propose(main('s-rep'), target(90), 'x', evidence);
    expect(decision).not.toHaveProperty('asked');
    expect(decision.evidence).toEqual(evidence);
    expect(await c.book.decisions.waitingFor('manager')).toEqual([]);
    expect(await c.book.decisions.waitingFor()).toHaveLength(1);
    // The manager's own rules would allow this at once, but the owner must see that something is missing.
    const own = await c.book.decisions.propose(main('s-manager'), target(80), 'x', evidence);
    expect(own.state).toBe('waiting');
    expect(own).not.toHaveProperty('asked');
    expect((await c.book.read(at('rep')))?.target).toBe(100);
  });

  it('voids a decision when the result it cites changes', async () => {
    const { book } = await company();
    const claim = await book.claim(main('s-rep'), {
      readingId: 'r1',
      key: at('rep'),
      expectedRevision: 1,
      amount: 40,
      evidenceKey: 'crm:1',
    });
    const decision = await book.decisions.propose(main('s-rep'), target(90), 'x', [
      { ref: 'crm:1', copy: '40 calls', readingId: claim.readingId },
    ]);
    await book.confirm('owner', 'r1');
    expect(await book.decisions.decide('owner', answer(decision))).toMatchObject({ state: 'replaced' });
  });

  it('drops a proposal whose objective changed or whose author was replaced', async () => {
    const { book, change } = await company();
    const first = await book.decisions.propose(main('s-rep'), target(90), 'x');
    await book.apply([target(120)], owner);
    const outcome = await book.decisions.decide('owner', answer(first));
    expect(outcome).toMatchObject({ state: 'replaced' });
    expect(outcome).not.toHaveProperty('next');
    await book.decisions.propose(main('s-rep'), target(130, 2), 'x');
    change('rep', { holderSessionId: 'new', tenure: 2 });
    expect(await book.decisions.refresh()).toBe(1);
    expect(await book.decisions.waitingFor()).toEqual([]);
  });

  it('refuses a digest or item revision the person did not see', async () => {
    const { book } = await company();
    const decision = await book.decisions.propose(main('s-rep'), target(90), 'x');
    for (const over of [{ digest: 'other' }, { itemRevision: 9 }])
      await expect(book.decisions.decide('owner', { ...answer(decision), ...over })).rejects.toMatchObject({
        fault: 'changed',
      });
  });

  it('applies once when the answer is repeated or arrives late', async () => {
    const { book } = await company();
    const decision = await book.decisions.propose(main('s-rep'), target(110), 'x');
    await book.decisions.decide('owner', answer(decision));
    expect(await book.decisions.decide('owner', answer(decision))).toMatchObject({ state: 'closed' });
    expect(await book.decisions.decide('owner', answer(decision, 'decline'))).toMatchObject({
      state: 'closed',
      decision: { state: 'applied' },
    });
    expect((await book.read(at('rep')))?.revision).toBe(2);
  });

  it('moves an unanswered item up once, past everyone asked before, and waits for the owner forever', async () => {
    const { book, allow, clock, make } = await company();
    await allow('manager', { ...FULL, moveUpAfterHours: 2 });
    await allow('director', FULL);
    const first = await book.decisions.propose(main('s-rep'), target(90), 'x');
    expect(first.movesUpAt).toBe(NOW + 2 * HOUR);
    clock.now += HOUR;
    expect(await book.decisions.refresh()).toBe(0);
    clock.now += HOUR;
    // A restart does not lose the item or ask twice.
    expect(await make().decisions.refresh()).toBe(1);
    expect(await make().decisions.refresh()).toBe(0);
    const [second] = await book.decisions.waitingFor('director');
    expect(await book.decisions.waitingFor('manager')).toEqual([]);
    await expect(book.decisions.decide(main('s-manager'), answer(second!))).rejects.toMatchObject({
      fault: 'not-allowed',
    });
    // Rules change after it moved up. It must not fall back to the manager.
    await allow('director', { ...FULL, moveUpAfterHours: 24 }, 1);
    await book.decisions.refresh();
    expect(await book.decisions.waitingFor('manager')).toEqual([]);
    clock.now += 24 * HOUR;
    await book.decisions.refresh();
    const [last] = await book.decisions.waitingFor();
    clock.now += 365 * 24 * HOUR;
    expect(await book.decisions.refresh()).toBe(0);
    expect(await book.decisions.read(last!.decisionId)).toMatchObject({ state: 'waiting' });
    expect((await book.read(at('rep')))?.target).toBe(100);
  });

  it('keeps one item when the same proposal is sent again, and lets its author withdraw it', async () => {
    const { book } = await company();
    const first = await book.decisions.propose(main('s-rep'), target(90), 'x');
    expect(await book.decisions.propose(main('s-rep'), target(90), 'x')).toEqual(first);
    await expect(book.decisions.withdraw(main('s-manager'), first.decisionId, 'no')).rejects.toMatchObject({
      fault: 'not-allowed',
    });
    await book.decisions.withdraw(main('s-rep'), first.decisionId, 'Not needed.');
    expect(await book.decisions.waitingFor()).toEqual([]);
  });

  it('declines without changing anything', async () => {
    const { book } = await company();
    const decision = await book.decisions.propose(main('s-rep'), target(90), 'x');
    expect(await book.decisions.decide('owner', answer(decision, 'decline'))).toMatchObject({ state: 'declined' });
    expect((await book.read(at('rep')))?.revision).toBe(1);
  });
});

describe('objective rules', () => {
  it('uses the closest scope for each rule and grants nothing by default', async () => {
    const { book } = await company();
    const position = { id: 'manager', workspaceId: 'w-manager' };
    expect(await book.rulesFor(position)).toMatchObject({ mayAssign: false, alerts: [], moveUpAfterHours: 24 });
    await book.setRules({ scopeType: 'organization', scopeId: 'org' }, 0, { mayAssign: true, moveUpAfterHours: 48 });
    await book.setRules({ scopeType: 'workspace', scopeId: 'w-manager' }, 0, { moveUpAfterHours: 12 });
    await book.setRules({ scopeType: 'position', scopeId: 'manager' }, 0, { mayAssign: false });
    expect(await book.rulesFor(position)).toMatchObject({ mayAssign: false, moveUpAfterHours: 12 });
  });

  it('refuses a stale revision, an unknown rule, an unknown zone and pausing one position', async () => {
    const { allow } = await company();
    await allow('manager', { mayAssign: true });
    await expect(allow('manager', { mayAssign: false })).rejects.toMatchObject({ current: 1 });
    for (const rules of [
      { everything: true },
      { report: { to: 'owner', every: 'daily', at: '09:00', timeZone: 'Mars/Base' } },
      { paused: true },
    ])
      await expect(allow('director', rules as never)).rejects.toMatchObject({ fault: 'invalid' });
  });

  it('pauses new claims and proposals while the book stays readable and exportable', async () => {
    const { book } = await company();
    const scope = { scopeType: 'organization', scopeId: 'org' } as const;
    await book.setRules(scope, 0, { paused: true });
    await expect(book.decisions.propose(main('s-rep'), target(90), 'x')).rejects.toMatchObject({ fault: 'paused' });
    await expect(
      book.claim(main('s-rep'), { readingId: 'r', key: at('rep'), expectedRevision: 1, amount: 1, evidenceKey: 'e' }),
    ).rejects.toMatchObject({ fault: 'paused' });
    expect((await book.status(at('rep'))).state).toBe('unknown');
    const { tables } = await book.exportAll();
    expect(Object.keys(tables)).toHaveLength(10);
    expect(tables.revisions).toHaveLength(1);
    await book.setRules(scope, 1, {});
    await expect(book.decisions.propose(main('s-rep'), target(90), 'x')).resolves.toMatchObject({ state: 'waiting' });
  });
});

it('writes a full key as text that a bare profile objective ID can never match', () => {
  const key = at('north/1', 'calls:50%');
  expect(parseObjectiveReference(objectiveReference(key))).toEqual(key);
  for (const text of ['calls', 'book:', 'book:a/b', 'book:position/x/%', 'book:person/x/y'])
    expect(parseObjectiveReference(text)).toBeUndefined();
});
