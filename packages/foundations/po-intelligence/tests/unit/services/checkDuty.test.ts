import type { PoPosition, PoPositionInboxSource, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { createCheckDuty } from '../../../src/services/objectiveBook/checkDuty';
import type { ObjectiveBook, ObjectiveDraft, ObjectiveKey } from '../../../src/services/objectiveBook/type';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const MONDAY = Date.UTC(2026, 11, 21);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const owner = { reason: 'Agreed with the owner.', approvedBy: 'owner' };
const at = (ownerId: string): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId: 'calls' });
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
const position = (id: string, reportsTo?: string): PoPosition => ({
  id,
  title: id,
  workspaceId: 'sales',
  role: id === 'director' ? 'lead' : 'member',
  holderSessionId: id + '-session',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
  ...(reportsTo === undefined ? {} : { reportsTo }),
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function team() {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const clock = { now: MONDAY + HOUR };
  const chart = new Map([position('director'), position('north', 'director')].map((row) => [row.id, row]));
  let source: PoPositionInboxSource | undefined;
  const changed = vi.fn();
  const positions = {
    list: () => [...chart.values()],
    route: (id: string) => {
      const above = chart.get(chart.get(id)?.reportsTo ?? '');
      return {
        steps: above
          ? [{ workspaceId: 'sales', positionId: above.id, sessionId: 'x', tenure: 1, state: 'live' as const }]
          : [],
        skipped: [],
        endedBy: 'top' as const,
      };
    },
    registerInboxSource: (next: PoPositionInboxSource) => {
      source = next;
      return { changed, dispose: () => void (source = undefined) };
    },
    onChanged: () => () => {},
  } as Partial<PoPositionsService> as PoPositionsService;
  const book = createObjectiveBook({ connection, positions: () => positions, now: () => clock.now });
  const onError = vi.fn();
  const start = (over: Partial<ObjectiveBook> = {}) => {
    const duty = createCheckDuty({ book: { ...book, ...over }, onError, now: () => clock.now });
    cleanup.push(() => duty.dispose(), duty.follow(positions));
    return duty;
  };
  const inbox = async (id: string) => (await source!.openFor(chart.get(id)!)).map(({ title }) => title);
  const record = (amount: number, id: string) =>
    book.recordFromSource({
      readingId: id,
      key: at('north'),
      expectedRevision: 1,
      amount,
      evidenceKey: id,
      sourceId: 'test',
      proof: 'measured',
    });
  return { book, clock, chart, start, inbox, record, changed, onError };
}

describe('objective checks', () => {
  it('tells the position that split a target until its children cover it', async () => {
    const t = await team();
    await t.book.apply(
      [
        { kind: 'create', key: at('north'), draft: draft({ target: 6, parent: at('director') }) },
        { kind: 'create', key: at('director'), draft: draft({ numberSource: 'children' }) },
      ],
      owner,
    );
    const duty = t.start();
    expect(await t.inbox('director')).toEqual(['Children do not cover the target: calls']);
    expect(await t.inbox('north')).toEqual([]);
    await t.book.apply(
      [
        {
          kind: 'change',
          key: at('north'),
          expectedRevision: 1,
          draft: draft({ target: 10, parent: at('director') }),
        },
      ],
      owner,
    );
    await duty.idle();
    expect(await t.inbox('director')).toEqual([]);
  });

  it('asks the supervisor about a missing number at mid-period, then an old one, once each', async () => {
    const t = await team();
    await t.book.apply([{ kind: 'create', key: at('north'), draft: draft() }], owner);
    const duty = t.start();
    expect(await t.inbox('director')).toEqual([]);
    t.clock.now = MONDAY + 4 * DAY;
    duty.request();
    expect(await t.inbox('director')).toEqual(['No proven number yet: calls']);
    expect(await t.inbox('north')).toEqual([]);
    const calls = t.changed.mock.calls.length;
    duty.request();
    await duty.idle();
    expect(t.changed).toHaveBeenCalledTimes(calls);

    await t.record(3, 'r1');
    await duty.idle();
    expect(await t.inbox('director')).toEqual([]);

    t.clock.now = MONDAY + 7 * DAY + HOUR;
    await t.record(3, 'r2');
    t.clock.now += 4 * DAY;
    duty.request();
    expect(await t.inbox('director')).toEqual(['The number is old: calls']);
  });

  it('stays quiet about a met target, a paused organization and a source that still answers', async () => {
    const t = await team();
    await t.book.apply([{ kind: 'create', key: at('north'), draft: draft() }], owner);
    await t.record(10, 'r1');
    t.clock.now = MONDAY + 5 * DAY;
    const met = t.start();
    expect(await met.findings()).toEqual([]);

    t.clock.now = MONDAY + 7 * DAY;
    await t.record(2, 'r2');
    t.clock.now += 5 * DAY;
    let unreadable = false;
    const measured = t.start({
      measurements: {
        ...t.book.measurements,
        shared: async () => [{ key: at('north'), sourceId: 's', metricId: 'm' }],
        isUnreadable: () => unreadable,
      },
    });
    expect(await measured.findings()).toEqual([]);
    unreadable = true;
    measured.request();
    expect(await measured.findings()).toMatchObject([{ kind: 'old' }]);
    await t.book.setRules({ scopeType: 'organization', scopeId: 'org' }, 0, { paused: true });
    expect(await measured.findings()).toEqual([]);
  });

  it('follows a new supervisor, and leaves organization objectives to the owner', async () => {
    const t = await team();
    const key: ObjectiveKey = { ownerType: 'organization', ownerId: 'org', objectiveId: 'all' };
    await t.book.apply(
      [
        { kind: 'create', key: at('north'), draft: draft() },
        { kind: 'create', key, draft: draft({ numberSource: 'children' }) },
      ],
      owner,
    );
    t.clock.now = MONDAY + 4 * DAY;
    const duty = t.start();
    expect(await duty.findings()).toHaveLength(2);
    expect(await t.inbox('director')).toEqual(['No proven number yet: calls']);
    t.chart.set('manager', position('manager', 'director'));
    t.chart.set('north', position('north', 'manager'));
    expect(await t.inbox('director')).toEqual([]);
    expect(await t.inbox('manager')).toEqual(['No proven number yet: calls']);
  });

  it('reports a failed check as unavailable, never as nothing to do', async () => {
    const t = await team();
    const duty = t.start({ list: () => Promise.reject(new Error('Disk')) });
    await duty.idle();
    await expect(t.inbox('director')).rejects.toThrow('could not be checked');
    expect(t.onError).toHaveBeenCalledOnce();
  });
});
