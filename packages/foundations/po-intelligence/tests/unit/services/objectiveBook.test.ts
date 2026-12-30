import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { PoEvidenceCheckRequest, PoEvidenceCheckResult } from '@agimon-ai/po-core/review';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createObjectiveBook } from '../../../src/services/objectiveBook';
import type {
  ObjectiveBook,
  ObjectiveDraft,
  ObjectiveKey,
  ObjectiveReadingInput,
} from '../../../src/services/objectiveBook/type';
import type { ObjectiveReceipt, ProfileObjective } from '../../../src/services/objectives/type';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const MONDAY = Date.UTC(2026, 11, 21);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const owner = { reason: 'Agreed with the owner.', approvedBy: 'owner' };
const org = (objectiveId: string): ObjectiveKey => ({ ownerType: 'organization', ownerId: 'org', objectiveId });
const at = (ownerId: string, objectiveId = 'calls'): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId });
const draft = (over: Partial<ObjectiveDraft> = {}): ObjectiveDraft =>
  ({
    measure: 'Verified follow-ups',
    unit: 'calls',
    kind: 'count',
    startValue: 0,
    target: 10,
    doneCondition: 'The customer replied.',
    requiredEvidence: 'Call record',
    numberSource: 'own',
    window: { period: 'weekly', timeZone: 'UTC' },
    ...over,
  }) as ObjectiveDraft;
const reading = (key: ObjectiveKey, id: string, amount: number, over: Partial<ObjectiveReadingInput> = {}) => ({
  readingId: id,
  key,
  expectedRevision: 1,
  amount,
  evidenceKey: 'evidence:' + id,
  ...over,
});

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const database of open.splice(0)) await database.close();
});

/** Director over two assistants, with holders the test can replace. */
async function company() {
  const connection = await objectiveBookDatabase();
  open.push(connection);
  const clock = { now: MONDAY + HOUR };
  const position = (id: string, session: string, reportsTo?: string): PoPosition => ({
    id,
    title: id,
    workspaceId: 'sales',
    role: id === 'director' ? 'lead' : 'member',
    holderSessionId: session,
    tenure: 1,
    tenureOpen: true,
    revision: 1,
    ...(reportsTo === undefined ? {} : { reportsTo }),
  });
  const chart = new Map(
    [position('director', 'dana'), position('north', 'mira', 'director'), position('south', 'ada', 'director')].map(
      (row) => [row.id, row],
    ),
  );
  const positions = {
    verifyCaller: ({ sessionId, main }) => {
      if (!main) return { ok: false, reason: 'not-main' };
      const found = [...chart.values()].find((row) => row.holderSessionId === sessionId);
      if (!found) return { ok: false, reason: 'not-assigned' };
      return found.tenureOpen ? { ok: true, position: found } : { ok: false, reason: 'not-trusted' };
    },
    route: (id) => {
      const steps = [];
      for (let next = chart.get(id)?.reportsTo; next !== undefined; next = chart.get(next)?.reportsTo) {
        const above = chart.get(next)!;
        steps.push({
          workspaceId: above.workspaceId,
          positionId: above.id,
          sessionId: above.holderSessionId!,
          tenure: above.tenure,
          state: 'live' as const,
        });
      }
      return { steps, skipped: [], endedBy: 'top' };
    },
  } as Pick<PoPositionsService, 'verifyCaller' | 'route'> as PoPositionsService;
  const make = () => createObjectiveBook({ connection, positions: () => positions, now: () => clock.now });
  return { book: make(), make, clock, chart, connection };
}
type Company = Awaited<ReturnType<typeof company>>;
const main = (sessionId: string) => ({ sessionId, main: true });
const tree = (book: ObjectiveBook) =>
  book.apply(
    [
      { kind: 'create', key: at('north'), draft: draft({ target: 6, parent: org('calls') }) },
      { kind: 'create', key: at('south'), draft: draft({ target: 4, parent: org('calls') }) },
      { kind: 'create', key: org('calls'), draft: draft({ numberSource: 'children' }) },
    ],
    owner,
  );
/** A claim that the owner confirms. */
async function proven({ book }: Pick<Company, 'book'>, session: string, input: ObjectiveReadingInput) {
  const claimed = await book.claim(main(session), input);
  return book.confirm('owner', claimed.readingId);
}

describe('objective book', () => {
  it('adds two assistants into their parent, counts proven results only, and never shows missing as zero', async () => {
    const c = await company();
    await tree(c.book);
    expect(await c.book.status(org('calls'))).toMatchObject({
      state: 'unknown',
      children: { reporting: 0, total: 2, notAdded: 0 },
    });
    expect(await c.book.status(org('calls'))).not.toHaveProperty('value');

    await c.book.claim(main('mira'), reading(at('north'), 'n1', 6));
    expect(await c.book.status(at('north'))).toMatchObject({ state: 'unknown', unproven: 6, met: false });
    await c.book.confirm(main('dana'), 'n1');
    expect(await c.book.status(org('calls'))).toMatchObject({
      value: 6,
      met: false,
      children: { reporting: 1, total: 2 },
    });

    await proven(c, 'ada', reading(at('south'), 's1', 4));
    expect(await c.book.status(org('calls'))).toMatchObject({
      value: 10,
      met: true,
      children: { reporting: 2, total: 2 },
    });
  });

  it('keeps the total when the assistant is replaced mid-period, and refuses a late write from the former one', async () => {
    const c = await company();
    await tree(c.book);
    await proven(c, 'mira', reading(at('north'), 'n1', 4));
    c.chart.set('north', { ...c.chart.get('north')!, holderSessionId: 'noah', tenure: 2 });
    await expect(c.book.claim(main('mira'), reading(at('north'), 'n2', 1))).rejects.toMatchObject({
      fault: 'not-allowed',
    });
    expect((await c.book.status(at('north'))).value).toBe(4);
    const next = await proven(c, 'noah', reading(at('north'), 'n3', 2));
    expect(next).toMatchObject({ positionId: 'north', tenure: 2 });
    expect((await c.book.status(at('north'))).value).toBe(6);
  });

  it('refuses an assistant that lost trust, a child session, and another position', async () => {
    const c = await company();
    await tree(c.book);
    await expect(c.book.claim({ sessionId: 'mira', main: false }, reading(at('north'), 'a', 1))).rejects.toMatchObject({
      fault: 'not-allowed',
    });
    await expect(c.book.claim(main('mira'), reading(at('south'), 'b', 1))).rejects.toMatchObject({
      fault: 'not-allowed',
    });
    c.chart.set('north', { ...c.chart.get('north')!, tenureOpen: false });
    await expect(c.book.claim(main('mira'), reading(at('north'), 'c', 1))).rejects.toMatchObject({
      fault: 'not-allowed',
    });
  });

  it('never lets an author confirm itself, even after a promotion', async () => {
    const c = await company();
    await tree(c.book);
    await c.book.claim(main('mira'), reading(at('north'), 'n1', 1));
    await expect(c.book.confirm(main('mira'), 'n1')).rejects.toMatchObject({ fault: 'not-allowed' });
    await expect(c.book.confirm(main('ada'), 'n1')).rejects.toMatchObject({ fault: 'not-allowed' });
    c.chart.set('north', { ...c.chart.get('north')!, holderSessionId: 'noah', tenure: 2 });
    c.chart.set('director', { ...c.chart.get('director')!, holderSessionId: 'mira', tenure: 2 });
    await expect(c.book.confirm(main('mira'), 'n1')).rejects.toMatchObject({ fault: 'not-allowed' });
  });

  it('counts one piece of evidence once across the tree, and again in a separate tree', async () => {
    const c = await company();
    await tree(c.book);
    await proven(c, 'mira', reading(at('north'), 'n1', 1, { evidenceKey: 'call-7' }));
    await expect(
      c.book.claim(main('ada'), reading(at('south'), 's1', 1, { evidenceKey: 'call-7' })),
    ).rejects.toMatchObject({ fault: 'evidence-used' });
    await c.book.apply([{ kind: 'create', key: at('south', 'minutes'), draft: draft({ unit: 'minutes' }) }], owner);
    await expect(
      c.book.claim(main('ada'), reading(at('south', 'minutes'), 's2', 30, { evidenceKey: 'call-7' })),
    ).resolves.toMatchObject({ amount: 30 });
  });

  it('repeats a submission without counting twice, and refuses a changed one under the same ID', async () => {
    const c = await company();
    await tree(c.book);
    const input = reading(at('north'), 'n1', 3);
    const first = await c.book.claim(main('mira'), input);
    expect(await c.book.claim(main('mira'), input)).toEqual(first);
    await expect(c.book.claim(main('mira'), { ...input, amount: 4 })).rejects.toMatchObject({
      fault: 'reading-conflict',
    });
    await c.book.confirm('owner', 'n1');
    await c.book.confirm('owner', 'n1');
    expect((await c.book.status(at('north'))).value).toBe(3);
  });

  it('replaces a corrected result, which needs proof again', async () => {
    const c = await company();
    await tree(c.book);
    await proven(c, 'mira', reading(at('north'), 'n1', 5));
    await c.book.claim(main('mira'), reading(at('north'), 'n2', 3, { corrects: 'n1', evidenceKey: 'evidence:n1' }));
    expect(await c.book.status(at('north'))).toMatchObject({ state: 'unknown', unproven: 3 });
    await c.book.confirm('owner', 'n2');
    expect((await c.book.status(at('north'))).value).toBe(3);
    await expect(c.book.claim(main('mira'), reading(at('north'), 'n3', 1, { corrects: 'n1' }))).rejects.toMatchObject({
      fault: 'reading-missing',
    });
  });

  it('keeps equal IDs of different owners apart', async () => {
    const c = await company();
    await c.book.apply(
      [
        { kind: 'create', key: at('north'), draft: draft({ target: 6 }) },
        { kind: 'create', key: at('south'), draft: draft({ target: 4 }) },
      ],
      owner,
    );
    await proven(c, 'mira', reading(at('north'), 'n1', 2));
    expect(await c.book.status(at('south'))).toMatchObject({ state: 'unknown', objective: { target: 4 } });
  });

  it('refuses loops, missing and retired parents, and applies all changes or none', async () => {
    const c = await company();
    await tree(c.book);
    await expect(
      c.book.apply(
        [
          { kind: 'create', key: org('extra'), draft: draft() },
          { kind: 'change', key: org('calls'), expectedRevision: 1, draft: draft({ parent: at('north') }) },
        ],
        owner,
      ),
    ).rejects.toMatchObject({ fault: 'cycle' });
    expect(await c.book.read(org('extra'))).toBeUndefined();
    await expect(
      c.book.apply([{ kind: 'create', key: at('north', 'x'), draft: draft({ parent: org('none') }) }], owner),
    ).rejects.toThrow();
    await c.book.apply([{ kind: 'create', key: org('old'), draft: draft() }], owner);
    await c.book.apply([{ kind: 'retire', key: org('old'), expectedRevision: 1 }], owner);
    await expect(
      c.book.apply([{ kind: 'create', key: at('north', 'x'), draft: draft({ parent: org('old') }) }], owner),
    ).rejects.toMatchObject({ fault: 'parent-missing' });
    await expect(c.book.apply([{ kind: 'create', key: org('old'), draft: draft() }], owner)).rejects.toMatchObject({
      fault: 'exists',
    });
  });

  it('refuses a stale revision for changes and results, and new results for a retired objective', async () => {
    const c = await company();
    await tree(c.book);
    const change = { kind: 'change' as const, key: at('north'), draft: draft({ target: 8, parent: org('calls') }) };
    await c.book.apply([{ ...change, expectedRevision: 1 }], owner);
    await expect(c.book.apply([{ ...change, expectedRevision: 1 }], owner)).rejects.toMatchObject({ current: 2 });
    await expect(c.book.claim(main('mira'), reading(at('north'), 'n1', 1))).rejects.toMatchObject({ current: 2 });
    await c.book.apply([{ kind: 'retire', key: at('north'), expectedRevision: 2 }], owner);
    await expect(
      c.book.claim(main('mira'), reading(at('north'), 'n1', 1, { expectedRevision: 2 })),
    ).rejects.toMatchObject({ fault: 'retired' });
  });

  it('keeps earlier results under the old parent when a child moves mid-period', async () => {
    const c = await company();
    await tree(c.book);
    await c.book.apply([{ kind: 'create', key: org('other'), draft: draft({ numberSource: 'children' }) }], owner);
    await proven(c, 'mira', reading(at('north'), 'n1', 4));
    c.clock.now += HOUR;
    await c.book.apply(
      [{ kind: 'change', key: at('north'), expectedRevision: 1, draft: draft({ target: 6, parent: org('other') }) }],
      owner,
    );
    c.clock.now += HOUR;
    await proven(c, 'mira', reading(at('north'), 'n2', 2, { expectedRevision: 2 }));
    expect((await c.book.status(org('calls'))).value).toBe(4);
    expect((await c.book.status(org('other'))).value).toBe(2);
    expect((await c.book.status(at('north'))).value).toBe(6);
  });

  it('keeps results under the old grandparent when a middle objective moves', async () => {
    const c = await company();
    const middle = org('region');
    await c.book.apply(
      [
        { kind: 'create', key: org('a'), draft: draft({ numberSource: 'children' }) },
        { kind: 'create', key: org('b'), draft: draft({ numberSource: 'children' }) },
        { kind: 'create', key: middle, draft: draft({ numberSource: 'children', parent: org('a') }) },
        { kind: 'create', key: at('north'), draft: draft({ parent: middle }) },
      ],
      owner,
    );
    c.clock.now += HOUR;
    await proven(c, 'mira', reading(at('north'), 'n1', 4));
    c.clock.now += HOUR;
    await c.book.apply(
      [
        {
          kind: 'change',
          key: middle,
          expectedRevision: 1,
          draft: draft({ numberSource: 'children', parent: org('b') }),
        },
      ],
      owner,
    );
    c.clock.now += HOUR;
    await proven(c, 'mira', reading(at('north'), 'n2', 3));
    expect((await c.book.status(org('a'))).value).toBe(4);
    expect((await c.book.status(org('b'))).value).toBe(3);
    expect((await c.book.status(middle)).value).toBe(7);
  });

  it('lets only the current lead claim for a workspace objective, and keeps its total when the lead changes', async () => {
    const c = await company();
    const key: ObjectiveKey = { ownerType: 'workspace', ownerId: 'sales', objectiveId: 'deals' };
    await c.book.apply([{ kind: 'create', key, draft: draft() }], owner);
    await expect(c.book.claim(main('mira'), reading(key, 'w0', 1))).rejects.toMatchObject({ fault: 'not-allowed' });
    await proven(c, 'dana', reading(key, 'w1', 4));
    c.chart.set('director', { ...c.chart.get('director')!, holderSessionId: 'noor', tenure: 2 });
    expect(await c.book.status(key)).toMatchObject({ state: 'known', value: 4 });
    await expect(c.book.claim(main('dana'), reading(key, 'w2', 1))).rejects.toMatchObject({ fault: 'not-allowed' });
    await proven(c, 'noor', reading(key, 'w3', 3));
    expect(await c.book.status(key)).toMatchObject({ state: 'known', value: 7 });
  });

  it('refuses a result of its own for an objective that adds up its children', async () => {
    const c = await company();
    await tree(c.book);
    const direct = { ...reading(org('calls'), 'd1', 3), sourceId: 'crm', proof: 'measured' as const };
    await expect(c.book.recordFromSource(direct)).rejects.toThrow('children');
    expect((await c.book.exportAll()).tables.readings).toEqual([]);
    expect(await c.book.status(org('calls'))).toMatchObject({ state: 'unknown', unproven: 0 });
  });

  it('never adds rates, or another unit, measure or period, into a parent, and says how many it left out', async () => {
    const c = await company();
    await tree(c.book);
    await c.book.apply(
      [
        { kind: 'create', key: at('north', 'rate'), draft: draft({ kind: 'level', unit: '%', parent: org('calls') }) },
        { kind: 'create', key: at('south', 'rate'), draft: draft({ kind: 'level', unit: '%', parent: org('calls') }) },
        { kind: 'create', key: at('south', 'minutes'), draft: draft({ unit: 'minutes', parent: org('calls') }) },
        { kind: 'create', key: at('south', 'sent'), draft: draft({ measure: 'Calls sent', parent: org('calls') }) },
        {
          kind: 'create',
          key: at('south', 'daily'),
          draft: draft({ window: { period: 'daily', timeZone: 'UTC' }, parent: org('calls') }),
        },
      ],
      owner,
    );
    await proven(c, 'mira', reading(at('north', 'rate'), 'r1', 40));
    for (const [id, amount] of Object.entries({ rate: 60, minutes: 50, sent: 5, daily: 2 }))
      await proven(c, 'ada', reading(at('south', id), id, amount));
    expect(await c.book.status(org('calls'))).toMatchObject({ state: 'unknown', children: { total: 2, notAdded: 5 } });
    await proven(c, 'mira', reading(at('north'), 'n1', 6));
    expect(await c.book.status(org('calls'))).toMatchObject({ state: 'known', value: 6 });
  });

  it('uses the latest reading of a level, so repeating it never adds', async () => {
    const c = await company();
    const key = at('north', 'rate');
    await c.book.apply([{ kind: 'create', key, draft: draft({ kind: 'level', unit: '%', target: 50 }) }], owner);
    for (const [index, amount] of [40, 44, 44, 42].entries()) {
      c.clock.now += HOUR;
      await c.book.recordFromSource({
        ...reading(key, 'l' + String(index), amount),
        sourceId: 'crm',
        proof: 'measured',
      });
      const expected = ['unknown', 'rising', 'flat', 'falling'][index];
      expect(await c.book.status(key)).toMatchObject({ value: amount, movement: expected });
    }
  });

  it('compares a count with the same point of last week and keeps eight periods of history', async () => {
    const c = await company();
    await tree(c.book);
    await proven(c, 'mira', reading(at('north'), 'w1a', 2));
    c.clock.now += 4 * DAY;
    await proven(c, 'mira', reading(at('north'), 'w1b', 5));
    c.clock.now = MONDAY + WEEK + 2 * HOUR;
    expect((await c.book.status(at('north'))).movement).toBe('unknown');
    await proven(c, 'mira', reading(at('north'), 'w2a', 3));
    const status = await c.book.status(at('north'));
    expect(status).toMatchObject({ value: 3, movement: 'rising' });
    expect(status.history).toHaveLength(8);
    expect(status.history.slice(-3).map(({ value }) => value)).toEqual([undefined, 7, 3]);
  });

  it('does not count a claim entered before proof ever arrives, and survives a restart', async () => {
    const c = await company();
    await tree(c.book);
    await c.book.recordFromSource({ ...reading(at('north'), 'e1', 9), sourceId: 'form', proof: 'entered' });
    await proven(c, 'mira', reading(at('north'), 'n1', 2));
    expect(await c.make().status(at('north'))).toMatchObject({ value: 2, unproven: 9 });
  });

  it('refuses a target that is not higher, levels built from children, and an unknown time zone', async () => {
    const { book } = await company();
    for (const over of [
      { target: 0 },
      { kind: 'level' as const, numberSource: 'children' as const },
      { window: { period: 'weekly' as const, timeZone: 'Mars/Base' } },
      { unit: ' ' },
    ])
      await expect(book.apply([{ kind: 'create', key: at('north'), draft: draft(over) }], owner)).rejects.toMatchObject(
        { fault: 'invalid' },
      );
  });

  it('tells listeners after a committed write only', async () => {
    const { book } = await company();
    const listener = vi.fn();
    const stop = book.onChanged(listener);
    await tree(book);
    await expect(tree(book)).rejects.toMatchObject({ fault: 'exists' });
    stop();
    expect(listener).toHaveBeenCalledOnce();
  });
});

describe('importing old receipts', () => {
  const profile = (over: Partial<ProfileObjective> = {}): ProfileObjective =>
    ({
      id: 'calls',
      measure: 'Verified follow-ups',
      unit: 'calls',
      target: 6,
      doneCondition: 'The customer replied.',
      requiredEvidence: 'Call record',
      window: { period: 'weekly', timeZone: 'UTC' },
      ...over,
    }) as ProfileObjective;
  const receipt = (receiptId: string, actual: number, over: Partial<ObjectiveReceipt> = {}): ObjectiveReceipt => ({
    objectiveId: 'calls',
    definitionToken: 'token',
    window: String(MONDAY) + ':' + String(MONDAY + WEEK),
    actual,
    evidenceRef: 'ref-' + receiptId,
    runId: 'run-' + receiptId,
    receiptId,
    recordedAt: MONDAY + HOUR,
    late: false,
    ...over,
  });

  it('copies each receipt once as a claim, follows corrections, and reports names it cannot match', async () => {
    const c = await company();
    const receipts = [
      receipt('a', 2),
      receipt('b', 3, { corrects: 'a', recordedAt: MONDAY + 2 * HOUR }),
      receipt('c', 1, { objectiveId: 'renamed' }),
    ];
    const run = () => c.book.importReceipts('north', 'mira', [profile()], receipts);
    expect(await run()).toEqual({ imported: 2, alreadyImported: 0, unmatched: ['renamed'] });
    expect(await run()).toEqual({ imported: 0, alreadyImported: 2, unmatched: ['renamed'] });
    expect(await c.book.status(at('north'))).toMatchObject({ state: 'unknown', unproven: 3 });
    await c.book.confirm('owner', 'receipt:b');
    await run();
    expect(await c.book.status(at('north'))).toMatchObject({ value: 3, unproven: 0 });
  });

  it('adds the results of a new conversation to the same total, also after the position is renamed', async () => {
    const c = await company();
    await c.book.importReceipts('north', 'mira', [profile()], [receipt('a', 2)]);
    await c.book.confirm('owner', 'receipt:a');
    c.chart.set('north', { ...c.chart.get('north')!, title: 'Northern region' });
    // A new conversation starts with its own journal, which no longer holds the first receipt.
    await c.book.importReceipts('north', 'mira', [profile()], [receipt('b', 3)]);
    await c.book.confirm('owner', 'receipt:b');
    expect(await c.book.status(at('north'))).toMatchObject({ value: 5, unproven: 0, objective: { revision: 1 } });
  });

  it('keeps two positions that share one profile apart', async () => {
    const c = await company();
    await c.book.importReceipts('north', 'mira', [profile()], [receipt('a', 2)]);
    await c.book.importReceipts('south', 'ada', [profile()], [receipt('z', 1)]);
    expect((await c.book.status(at('north'))).unproven).toBe(2);
    expect((await c.book.status(at('south'))).unproven).toBe(1);
  });

  it('never writes profile results into a different objective the book already owns', async () => {
    const c = await company();
    await c.book.apply([{ kind: 'create', key: at('north'), draft: draft() }], owner);
    expect(await c.book.importReceipts('north', 'mira', [profile()], [receipt('a', 2)])).toMatchObject({
      imported: 0,
      unmatched: ['calls'],
    });
  });

  it('adds a revision when the profile definition changed', async () => {
    const c = await company();
    await c.book.importReceipts('north', 'mira', [profile()], [receipt('a', 2)]);
    await c.book.importReceipts('north', 'mira', [profile({ target: 9 })], [receipt('b', 1)]);
    expect(await c.book.status(at('north'))).toMatchObject({ objective: { revision: 2, target: 9 }, unproven: 3 });
  });

  it('counts a result at once only when the cited tool result proves the exact amount', async () => {
    const c = await company();
    await tree(c.book);
    const check = vi.fn(async ({ citations, statement }: PoEvidenceCheckRequest): Promise<PoEvidenceCheckResult> =>
      statement === 'Verified follow-ups: 6 calls'
        ? { state: 'proved', references: [citations[0] === 'alias' ? 'call-1' : citations[0]!] }
        : { state: 'refused', feedback: 'The record shows 6.' },
    );
    const claim = (readingId: string, amount: number, toolCallId = 'call-1', extra = {}) =>
      c.book.claimChecked(
        main('mira'),
        { readingId, key: at('north'), expectedRevision: 1, amount, toolCallId, ...extra },
        check,
      );
    await expect(claim('a', 7)).rejects.toThrow('The record shows 6.');
    expect(await c.book.status(org('calls'))).toMatchObject({ state: 'unknown', unproven: 0 });
    expect(await claim('a', 6)).toMatchObject({ proof: 'checked', evidenceKey: 'tool:mira:call-1' });
    expect(check).toHaveBeenLastCalledWith(
      expect.objectContaining({ since: MONDAY, until: c.clock.now + 1, citations: ['call-1'] }),
    );
    expect(await c.book.status(org('calls'))).toMatchObject({ value: 6 });

    // A retry needs no second review. The same call under another name, or in a new result, never counts again.
    const reviews = check.mock.calls.length;
    expect(await claim('a', 6)).toMatchObject({ readingId: 'a', proof: 'checked' });
    expect(check).toHaveBeenCalledTimes(reviews);
    await expect(claim('a', 5)).rejects.toMatchObject({ fault: 'reading-conflict' });
    await expect(claim('b', 6, 'alias')).rejects.toMatchObject({ fault: 'evidence-used' });
    expect(await c.book.status(org('calls'))).toMatchObject({ value: 6 });
    await expect(
      c.book.claimChecked(
        main('ada'),
        { readingId: 'x', key: at('north'), expectedRevision: 1, amount: 6, toolCallId: 'call-9' },
        check,
      ),
    ).rejects.toMatchObject({ fault: 'not-allowed' });
    expect(check).toHaveBeenCalledTimes(reviews + 1);
  });

  it('keeps a result as a claim without a reviewer, and proves it later as a correction', async () => {
    const c = await company();
    await tree(c.book);
    const input = { readingId: 'a', key: at('north'), expectedRevision: 1, amount: 6, toolCallId: 'call-1' };
    const none = async (): Promise<PoEvidenceCheckResult> => ({ state: 'unavailable' });
    expect(await c.book.claimChecked(main('mira'), input, none)).toMatchObject({ proof: 'claimed' });
    expect(await c.book.status(org('calls'))).toMatchObject({ state: 'unknown', unproven: 6 });
    const proved = async (): Promise<PoEvidenceCheckResult> => ({ state: 'proved', references: ['call-1'] });
    await c.book.claimChecked(main('mira'), { ...input, readingId: 'b', corrects: 'a' }, proved);
    expect(await c.book.status(org('calls'))).toMatchObject({ value: 6, unproven: 0 });
  });

  it('saves nothing when the seat, objective or period changes during the review', async () => {
    const changes: ((c: Company) => unknown)[] = [
      (c) => c.chart.set('north', { ...c.chart.get('north')!, holderSessionId: 'noor', tenure: 2 }),
      (c) => c.book.apply([{ kind: 'retire', key: at('north'), expectedRevision: 1 }], owner),
      (c) => (c.clock.now += WEEK),
      (c) => c.book.setRules({ scopeType: 'organization', scopeId: 'org' }, 0, { paused: true }),
    ];
    for (const change of changes) {
      const c = await company();
      await tree(c.book);
      const claimed = c.book.claimChecked(
        main('mira'),
        { readingId: 'a', key: at('north'), expectedRevision: 1, amount: 6, toolCallId: 'call-1' },
        async () => {
          await change(c);
          return { state: 'proved', references: ['call-1'] };
        },
      );
      await expect(claimed).rejects.toThrow();
      const { tables } = await c.book.exportAll();
      expect(tables.readings).toEqual([]);
    }
  });
});
