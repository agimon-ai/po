import type {
  PoPosition,
  PoPositionBlocker,
  PoPositionBlockersService,
  PoPositionInboxSource,
  PoPositionsService,
} from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { createAlertDuty } from '../../../src/services/objectiveBook/alertDuty';
import { createBlockerClosing } from '../../../src/services/objectiveBook/blockerClosing';
import { createReportDuty } from '../../../src/services/objectiveBook/reportDuty';
import { reportDue } from '../../../src/services/objectiveBook/reportSchedule';
import { createSessionObjectiveBook } from '../../../src/services/objectiveBook/session';
import { supervisoryRows, teamRows } from '../../../src/services/objectiveBook/team';
import type { ObjectiveDraft, ObjectiveKey } from '../../../src/services/objectiveBook/type';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const MONDAY = Date.UTC(2026, 11, 21);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const owner = { reason: 'Agreed with the owner.', approvedBy: 'owner' };
const ORG = { scopeType: 'organization', scopeId: 'org' } as const;
const at = (ownerId: string): ObjectiveKey => ({ ownerType: 'position', ownerId, objectiveId: 'calls' });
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
const position = (id: string, reportsTo?: string): PoPosition => ({
  id,
  title: id,
  workspaceId: 'sales',
  role: 'member',
  holderSessionId: id + '-session',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
  ...(reportsTo === undefined ? {} : { reportsTo }),
});
const blocker = (id: string, positionId: string): PoPositionBlocker => ({
  id,
  revision: 1,
  positionId,
  action: 'Waiting for the price list',
  decision: 'Which list applies?',
  createdAt: MONDAY,
  waitingFor: 'position',
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** director > manager > rep, with a daily report at 09:00 to the supervisor. */
async function company() {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const clock = { now: MONDAY + HOUR };
  const chart = new Map(
    [position('director'), position('manager', 'director'), position('rep', 'manager')].map((row) => [row.id, row]),
  );
  let source: PoPositionInboxSource | undefined;
  const positions = {
    list: () => [...chart.values()],
    route: (id: string) => {
      const steps = [];
      for (let next = chart.get(id)?.reportsTo; next !== undefined; next = chart.get(next)?.reportsTo)
        steps.push({ workspaceId: 'sales', positionId: next, sessionId: 'x', tenure: 1, state: 'live' as const });
      return { steps, skipped: [], endedBy: 'top' as const };
    },
    verifyCaller: ({ sessionId }: { sessionId: string }) => {
      const found = [...chart.values()].find(({ holderSessionId }) => holderSessionId === sessionId);
      return found ? { ok: true, position: found } : { ok: false, reason: 'not-assigned' };
    },
    registerInboxSource: (next: PoPositionInboxSource) => {
      source = next;
      return { changed: () => {}, dispose: () => void (source = undefined) };
    },
    onChanged: () => () => {},
  } as Partial<PoPositionsService> as PoPositionsService;
  const book = createObjectiveBook({ connection, positions: () => positions, now: () => clock.now });
  await book.apply([{ kind: 'create', key: at('rep'), draft }], owner);
  const open: PoPositionBlocker[] = [];
  const blockers: PoPositionBlockersService = {
    open: async () => open,
    closeObjective: vi.fn(async () => 1),
    onChanged: () => () => {},
  };
  const onError = vi.fn();
  const start = () => {
    const duty = createReportDuty({
      book,
      positions: () => positions,
      blockers: () => blockers,
      onError,
      now: () => clock.now,
    });
    cleanup.push(() => duty.dispose(), duty.follow(positions));
    return duty;
  };
  const report = (to: 'supervisor' | 'owner' = 'supervisor') =>
    book.setup(
      {
        rules: [
          { scope: ORG, expectedRevision: 0, rules: { report: { to, every: 'daily', at: '09:00', timeZone: 'UTC' } } },
        ],
        objectives: [],
      },
      owner,
    );
  const record = (amount: number, id: string) =>
    book.recordFromSource({
      readingId: id,
      key: at('rep'),
      expectedRevision: 1,
      amount,
      evidenceKey: id,
      sourceId: 'test',
      proof: 'measured',
    });
  const inbox = async (id: string) => (await source!.openFor(chart.get(id)!)).map((item) => item.id);
  const view = (id: string, services: { blockers?: PoPositionBlockersService } = { blockers }) =>
    createSessionObjectiveBook({
      sessionId: id + '-session',
      book: () => book,
      positions: () => positions,
      blockers: () => services.blockers,
    });
  return { book, positions, clock, chart, open, blockers, start, report, record, inbox, view, onError };
}

describe('report times', () => {
  const daily = { every: 'daily', at: '09:00', timeZone: 'Australia/Sydney' } as const;

  it('reports the newest closed period once its time has come', () => {
    const before = reportDue({ ...daily, timeZone: 'UTC' }, MONDAY + 8 * HOUR);
    expect(before.period).toEqual({ start: MONDAY - 2 * DAY, end: MONDAY - DAY });
    expect(before.nextAt).toBe(MONDAY + 9 * HOUR);
    const after = reportDue({ ...daily, timeZone: 'UTC' }, MONDAY + 9 * HOUR);
    expect(after).toEqual({
      period: { start: MONDAY - DAY, end: MONDAY },
      dueAt: MONDAY + 9 * HOUR,
      nextAt: MONDAY + DAY + 9 * HOUR,
    });
  });

  it('keeps the local clock time on days that change the clock', () => {
    // Sydney moves from +10 to +11 on 4 October 2026, and back on 4 April 2027.
    expect(reportDue(daily, Date.UTC(2026, 9, 3, 23)).dueAt).toBe(Date.UTC(2026, 9, 3, 22));
    expect(reportDue(daily, Date.UTC(2027, 3, 3, 23, 30)).dueAt).toBe(Date.UTC(2027, 3, 3, 23));
  });
});

describe('scheduled reports', () => {
  it('saves nothing without a schedule, and starts with the first report time after approval', async () => {
    const c = await company();
    await c.record(4, 'a');
    c.clock.now = MONDAY + DAY + 10 * HOUR;
    const duty = c.start();
    await duty.idle();
    expect(await c.book.reports.read('rep')).toBeUndefined();
    await c.report();
    duty.request();
    await duty.idle();
    expect(await c.book.reports.read('rep')).toBeUndefined();
    c.clock.now = MONDAY + 2 * DAY + 9 * HOUR;
    duty.request();
    await duty.idle();
    expect((await c.book.reports.read('rep'))?.period).toEqual({ start: MONDAY + DAY, end: MONDAY + 2 * DAY });
    expect(c.onError).not.toHaveBeenCalled();
  });

  it('saves one version, tells only the direct supervisor, and builds no backlog after a pause', async () => {
    const c = await company();
    await c.report();
    await c.record(4, 'a');
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    const duty = c.start();
    await duty.idle();
    duty.request();
    await duty.idle();
    expect(await c.book.reports.read('rep')).toMatchObject({ version: 1, rows: [{ objectives: [{ value: 4 }] }] });
    expect(await c.inbox('manager')).toEqual(['report:rep:' + MONDAY]);
    expect(await c.inbox('director')).toEqual(['report:manager:' + MONDAY]);
    c.clock.now = MONDAY + 5 * DAY + 9 * HOUR;
    duty.request();
    await duty.idle();
    expect((await c.book.reports.read('rep'))?.period.start).toBe(MONDAY + 4 * DAY);
    expect(await c.book.reports.read('rep', MONDAY + 2 * DAY)).toBeUndefined();
  });

  it('adds a version when a result is confirmed after the report, without a second notice', async () => {
    const c = await company();
    await c.report();
    await c.book.claim(
      { sessionId: 'rep-session', main: true },
      { readingId: 'a', key: at('rep'), expectedRevision: 1, amount: 4, evidenceKey: 'a' },
    );
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    const duty = c.start();
    await duty.idle();
    const first = await c.book.reports.read('rep', MONDAY);
    expect(first).toMatchObject({ version: 1, rows: [{ objectives: [{ state: 'unknown', unproven: 4 }] }] });
    expect(first!.rows[0]!.objectives[0]).not.toHaveProperty('value');
    const before = await c.inbox('manager');
    await c.book.confirm('owner', 'a');
    duty.request();
    await duty.idle();
    expect(await c.book.reports.read('rep', MONDAY)).toMatchObject({
      version: 2,
      rows: [{ objectives: [{ value: 4, state: 'known', unproven: 0 }] }],
    });
    expect(await c.inbox('manager')).toEqual(before);
  });

  it('follows the schedule of one position over that of the organization', async () => {
    const c = await company();
    await c.report();
    const late = { to: 'supervisor', every: 'daily', at: '17:00', timeZone: 'UTC' } as const;
    await c.book.setRules({ scopeType: 'position', scopeId: 'rep' }, 0, { report: late });
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    const duty = c.start();
    await duty.idle();
    expect(await c.book.reports.read('manager')).toMatchObject({ period: { start: MONDAY } });
    // Its own time has not come today, so its newest report is still the one of yesterday evening.
    expect(await c.book.reports.read('rep')).toMatchObject({ period: { start: MONDAY - DAY } });
    c.clock.now = MONDAY + DAY + 17 * HOUR;
    duty.request();
    await duty.idle();
    expect(await c.book.reports.read('rep')).toMatchObject({ version: 1, period: { start: MONDAY } });
    expect(await c.inbox('manager')).toEqual(['report:rep:' + MONDAY]);
  });

  it('takes a report up one of five layers at a time, and to the new supervisor once the chart changes', async () => {
    const c = await company();
    c.chart.set('ceo', position('ceo'));
    c.chart.set('director', position('director', 'ceo'));
    c.chart.set('worker', position('worker', 'rep'));
    await c.report();
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    const duty = c.start();
    await duty.idle();
    const layers = ['ceo', 'director', 'manager', 'rep', 'worker'];
    const inboxes = () => Promise.all(layers.map(async (id) => (await c.inbox(id)).map((item) => item.split(':')[1])));
    // The worker has no number and no team, so there is nothing to report.
    expect(await inboxes()).toEqual([['director'], ['manager'], ['rep'], [], []]);
    const covered = async (id: string) =>
      (await c.book.reports.read(id))?.rows.map(({ positionId }) => positionId).sort();
    expect(await covered('ceo')).toEqual([...layers].sort());
    expect(await covered('manager')).toEqual(['manager', 'rep', 'worker']);
    c.chart.set('rep', position('rep', 'director'));
    duty.request();
    await duty.idle();
    const [, director, manager] = await inboxes();
    expect(director!.sort()).toEqual(['manager', 'rep']);
    expect(manager).toEqual([]);
  });

  it('repeats no report after a change of timezone, and continues on the new local days', async () => {
    const c = await company();
    await c.report();
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    const duty = c.start();
    await duty.idle();
    const first = await c.book.reports.read('rep');
    expect(first).toMatchObject({ version: 1, period: { start: MONDAY, end: MONDAY + DAY } });
    // Sydney is 11 hours ahead, so its Tuesday started at 13:00 UTC on Monday.
    const sydney = { to: 'supervisor', every: 'daily', at: '09:00', timeZone: 'Australia/Sydney' } as const;
    await c.book.setRules(ORG, 1, { report: sydney });
    duty.request();
    await duty.idle();
    expect(await c.book.reports.read('rep')).toEqual(first);
    c.clock.now = MONDAY + DAY + 22 * HOUR;
    duty.request();
    await duty.idle();
    expect(await c.book.reports.read('rep')).toMatchObject({
      version: 1,
      period: { start: MONDAY + 13 * HOUR, end: MONDAY + DAY + 13 * HOUR },
    });
    expect(c.onError).not.toHaveBeenCalled();
  });

  it('keeps a report for the owner out of the supervisor inbox', async () => {
    const c = await company();
    await c.report('owner');
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    await c.start().idle();
    expect(await c.book.reports.read('rep')).toBeDefined();
    expect(await c.inbox('manager')).toEqual([]);
  });
});

describe("a position's team", () => {
  it('redacts only indirect reports and rechecks the same rows after reassignment', async () => {
    const c = await company();
    const rows = ['rep', 'director', 'other', 'manager'].map((positionId) => ({ positionId, detail: positionId }));
    const redact = vi.fn((row: (typeof rows)[number]) => ({ ...row, detail: '' }));
    const read = () => supervisoryRows(c.positions, 'director', rows, redact);
    expect(read()).toEqual([{ positionId: 'rep', detail: '' }, rows[1], rows[3]]);
    expect(redact).toHaveBeenCalledExactlyOnceWith(rows[0]);
    c.chart.set('rep', position('rep', 'director'));
    c.chart.set('manager', position('manager'));
    expect(read()).toEqual([{ positionId: 'rep', detail: 'rep' }, rows[1]]);
  });

  it('shows numbers of everyone below, and blocker text of direct reports only', async () => {
    const c = await company();
    c.open.push(blocker('b', 'rep'));
    const manager = await c.view('manager').team();
    expect(manager.team).toMatchObject([{ positionId: 'rep', health: 'blocked', blockers: [{ id: 'b' }] }]);
    const director = await c.view('director').team();
    expect(director.team.map(({ positionId }) => positionId)).toEqual(['manager', 'rep']);
    expect(director.team[1]).toMatchObject({ health: 'blocked', openBlockers: 1, blockers: [] });
    expect((await c.view('rep').team()).team).toEqual([]);
  });

  it('says blockers are unknown when that service is not running', async () => {
    const c = await company();
    const { team, missing } = await c.view('manager', {}).team();
    expect(missing).toEqual(['blockers', 'reviewer']);
    expect(team[0]).toMatchObject({ health: 'unknown' });
    expect(team[0]).not.toHaveProperty('openBlockers');
  });

  it('names a reviewer lost mid-run, and keeps the next result as a claim', async () => {
    const c = await company();
    let running = true;
    const check = vi.fn(async () =>
      running ? { state: 'proved' as const, references: ['call-1'] } : { state: 'unavailable' as const },
    );
    const view = createSessionObjectiveBook({
      sessionId: 'rep-session',
      book: () => c.book,
      positions: () => c.positions,
      blockers: () => c.blockers,
      evidence: () => ({ ready: () => running, check }),
    });
    const claim = (readingId: string, amount: number) =>
      view.claim(
        { readingId, key: at('rep'), expectedRevision: 1, amount, toolCallId: 'call-' + readingId },
        new AbortController().signal,
      );
    expect((await view.team()).missing).toEqual([]);
    expect(await claim('1', 4)).toMatchObject({ proof: 'checked' });
    // The service stays registered, so only its answer shows that nobody reviews.
    running = false;
    expect((await view.team()).missing).toEqual(['reviewer']);
    expect(await claim('2', 3)).toMatchObject({ proof: 'claimed' });
    expect(await c.book.status(at('rep'))).toMatchObject({ value: 4, unproven: 3 });
  });

  it('checks an old report against the chart of today', async () => {
    const c = await company();
    await c.report();
    c.clock.now = MONDAY + DAY + 9 * HOUR;
    await c.start().idle();
    expect(await c.view('manager').report({ positionId: 'rep' })).toMatchObject({ positionId: 'rep' });
    await expect(c.view('rep').report({ positionId: 'manager' })).rejects.toMatchObject({ fault: 'not-allowed' });
    c.chart.set('rep', position('rep', 'director'));
    await expect(c.view('manager').report({ positionId: 'rep' })).rejects.toMatchObject({ fault: 'not-allowed' });
    expect((await c.view('manager').report())?.rows.map(({ positionId }) => positionId)).toEqual(['manager']);
  });
});

it('ends blockers of a retired objective only, also one retired while this was off', async () => {
  const c = await company();
  const objective = { ...at('rep'), revision: 1 };
  c.open.push(
    { ...blocker('b', 'rep'), objective },
    { ...blocker('c', 'rep'), objective: { ...at('gone'), revision: 1 } },
  );
  const start = () => {
    const closing = createBlockerClosing({ book: c.book, blockers: c.blockers, onError: c.onError });
    cleanup.push(() => closing.dispose());
    return closing;
  };
  const first = start();
  await first.idle();
  expect(c.blockers.closeObjective).not.toHaveBeenCalled();
  first.dispose();
  await c.book.apply([{ kind: 'retire', key: at('rep'), expectedRevision: 1 }], owner);
  await start().idle();
  expect(vi.mocked(c.blockers.closeObjective).mock.calls).toEqual([[at('rep')]]);
});

describe('alerts', () => {
  const alerting = async (alerts: ('missed' | 'falling' | 'blocked')[]) => {
    const c = await company();
    await c.book.setRules(ORG, 0, { alerts });
    const tell = vi.fn();
    const start = () => {
      const duty = createAlertDuty({
        book: c.book,
        positions: () => c.positions,
        blockers: () => c.blockers,
        tell,
        onError: c.onError,
        now: () => c.clock.now,
      });
      cleanup.push(() => duty.dispose());
      return duty;
    };
    const look = async (duty: ReturnType<typeof start>) => {
      duty.request();
      return duty.read();
    };
    return { ...c, tell, start, look };
  };

  it('says nothing the owner did not ask to hear about', async () => {
    const c = await alerting([]);
    c.open.push(blocker('b1', 'rep'));
    expect(await c.look(c.start())).toEqual([]);
    expect(c.tell).not.toHaveBeenCalled();
  });

  it('tells once about a blocker, and drops it once the blocker is gone', async () => {
    const c = await alerting(['blocked']);
    const duty = c.start();
    await duty.idle();
    c.open.push({ ...blocker('b1', 'rep'), createdAt: c.clock.now + 1 });
    c.clock.now += 2;
    expect(await c.look(duty)).toMatchObject([
      { kind: 'blocked', positionId: 'rep', action: 'Waiting for the price list' },
    ]);
    await c.look(duty);
    expect(c.tell).toHaveBeenCalledTimes(1);
    c.open[0] = { ...c.open[0]!, impact: 'No quotes go out.', sessionId: 'rep-session' };
    expect(await c.look(duty)).toMatchObject([
      { impact: 'No quotes go out.', decision: 'Which list applies?', sessionId: 'rep-session' },
    ]);
    // The reports of a team name the block, and never the session behind it.
    expect(JSON.stringify(await teamRows(c.book, c.positions.list(), c.open))).not.toContain('rep-session');
    c.open.length = 0;
    expect(await c.look(duty)).toEqual([]);
  });

  it('reports a missed target only for a day the objective covered from its start', async () => {
    const c = await alerting(['missed']);
    const duty = c.start();
    c.clock.now = MONDAY + DAY + HOUR;
    expect(await c.look(duty)).toEqual([]);
    await c.record(3, 'tuesday');
    c.clock.now = MONDAY + 2 * DAY + HOUR;
    expect(await c.look(duty)).toMatchObject([
      { kind: 'missed', since: MONDAY + 2 * DAY, number: { target: 10, value: 3 } },
    ]);
    expect(c.tell).toHaveBeenCalledTimes(1);
  });

  it('reports a fall against the same point of the day before', async () => {
    const c = await alerting(['falling']);
    const duty = c.start();
    await c.record(5, 'monday');
    c.clock.now = MONDAY + DAY + 2 * HOUR;
    await c.record(2, 'tuesday');
    expect(await c.look(duty)).toMatchObject([{ kind: 'falling', number: { value: 2 } }]);
  });

  it('shows an older problem after a restart without telling the owner again', async () => {
    const c = await alerting(['blocked']);
    c.open.push(blocker('b1', 'rep'));
    expect(await c.look(c.start())).toHaveLength(1);
    expect(c.tell).not.toHaveBeenCalled();
  });

  it('invalidates isCurrent when an alert clears, is disabled, is paused, fails or is disposed', async () => {
    const c = await alerting(['blocked']);
    const duty = c.start();
    await duty.idle();
    c.open.push({ ...blocker('b1', 'rep'), createdAt: c.clock.now + 1 });
    c.clock.now += 2;
    const [first] = (await c.look(duty))!;
    expect(duty.isCurrent(first!.alertId)).toBe(true);

    // Clearing the blocker drops validity after re-check.
    c.open.length = 0;
    await c.look(duty);
    expect(duty.isCurrent(first!.alertId)).toBe(false);

    // Re-trigger with a new blocker, then disable alerts in rules.
    c.open.push({ ...blocker('b2', 'rep'), createdAt: c.clock.now + 1 });
    c.clock.now += 2;
    const [second] = (await c.look(duty))!;
    expect(duty.isCurrent(second!.alertId)).toBe(true);
    await c.book.setRules(ORG, 1, { alerts: [] });
    // Fails closed immediately when rules change, before the settled pass finishes.
    expect(duty.isCurrent(second!.alertId)).toBe(false);
    await c.look(duty);
    expect(duty.isCurrent(second!.alertId)).toBe(false);

    // Re-enable, re-trigger, then pause the organization.
    await c.book.setRules(ORG, 2, { alerts: ['blocked'] });
    c.open.push({ ...blocker('b3', 'rep'), createdAt: c.clock.now + 1 });
    c.clock.now += 2;
    const [third] = (await c.look(duty))!;
    expect(duty.isCurrent(third!.alertId)).toBe(true);
    await c.book.setRules(ORG, 3, { paused: true });
    expect(duty.isCurrent(third!.alertId)).toBe(false);
    await c.look(duty);
    expect(duty.isCurrent(third!.alertId)).toBe(false);

    // Unpause, re-trigger, then dispose.
    await c.book.setRules(ORG, 4, { alerts: ['blocked'], paused: false });
    await c.look(duty);
    expect(duty.isCurrent(third!.alertId)).toBe(true);
    duty.dispose();
    expect(duty.isCurrent(third!.alertId)).toBe(false);
  });

  it('fails closed on isCurrent when a read fails', async () => {
    const c = await alerting(['blocked']);
    const duty = c.start();
    await duty.idle();
    c.open.push({ ...blocker('b1', 'rep'), createdAt: c.clock.now + 1 });
    c.clock.now += 2;
    const [alert] = (await c.look(duty))!;
    expect(duty.isCurrent(alert!.alertId)).toBe(true);
    const original = c.blockers.open;
    c.blockers.open = async () => {
      throw new Error('boom');
    };
    await c.look(duty);
    expect(duty.isCurrent(alert!.alertId)).toBe(false);
    c.blockers.open = original;
  });
});
