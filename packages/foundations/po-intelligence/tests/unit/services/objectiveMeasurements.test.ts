import type { PoMeasurement, PoMeasurementRequest, PoMeasurementSource } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ObjectiveRules } from '../../../src/schemas/objectiveRules';
import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { createMeasurementDuty, createMeasurementSources } from '../../../src/services/objectiveBook/measurementDuty';
import type { ObjectiveDraft, ObjectiveKey } from '../../../src/services/objectiveBook/type';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const MONDAY = Date.UTC(2026, 11, 21);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const owner = { reason: 'Agreed with the owner.', approvedBy: 'owner' };
const org = (objectiveId: string): ObjectiveKey => ({ ownerType: 'organization', ownerId: 'org', objectiveId });
const SCOPE = { scopeType: 'organization', scopeId: 'org' } as const;
const draft = (over: Partial<ObjectiveDraft> = {}): ObjectiveDraft =>
  ({
    measure: 'Paid orders',
    unit: 'orders',
    kind: 'count',
    startValue: 0,
    target: 10,
    doneCondition: 'The order is paid.',
    requiredEvidence: 'Order record',
    numberSource: 'own',
    window: { period: 'weekly', timeZone: 'UTC' },
    ...over,
  }) as ObjectiveDraft;
const share = (objectiveId: string, metricId = 'orders') => ({ objectiveId, sourceId: 'shop', metricId });

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function shop(
  read: (request: PoMeasurementRequest) => PoMeasurement | Promise<PoMeasurement>,
  sourceId = 'shop',
) {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const clock = { now: MONDAY + HOUR };
  const measuring = createMeasurementSources();
  const book = createObjectiveBook({
    connection,
    positions: () => undefined,
    now: () => clock.now,
    sources: () => measuring.sources.values(),
  });
  const source: PoMeasurementSource = {
    id: sourceId,
    title: 'Shop',
    metrics: [
      { id: 'orders', title: 'Paid orders', unit: 'orders', kind: 'count' },
      { id: 'stock', title: 'Stock', unit: 'items', kind: 'level' },
      { id: 'weekly', title: 'Weekly number', kind: 'level' },
    ],
    read: vi.fn(async (request) => read(request)),
  };
  const registration = measuring.service.register(source);
  const onError = vi.fn();
  let revision = 0;
  const rules = async (next: ObjectiveRules) => {
    await book.setRules(SCOPE, revision, next);
    revision += 1;
  };
  const start = () => {
    const duty = createMeasurementDuty({ book, sources: measuring.sources, onError, now: () => clock.now });
    cleanup.push(() => duty.dispose());
    return duty;
  };
  return { book, clock, connection, source, registration, rules, start, onError };
}
const known = (amount: number, reference = 'r1'): PoMeasurement => ({
  state: 'known',
  amount,
  proof: 'measured',
  reference,
});

describe('objective measurements', () => {
  it('requests the exact approved objective from task credits and deduplicates zero', async () => {
    const s = await shop(() => known(0), 'task_credits');
    await s.book.apply([{ kind: 'create', key: org('weekly-orders'), draft: draft() }], owner);
    await s.rules({ metrics: [{ ...share('weekly-orders'), sourceId: 'task_credits' }] });
    const duty = s.start();
    await duty.idle();
    duty.request();
    await duty.idle();
    expect(s.source.read).toHaveBeenCalledWith(
      expect.objectContaining({ objectiveId: 'weekly-orders', metricId: 'orders' }),
      expect.anything(),
    );
    expect(await s.connection.raw.all('SELECT amount FROM agimon_ai_po_intelli_d161da7b_readings')).toEqual([
      { amount: 0 },
    ]);
  });
  it('reads nothing until the owner shares the number', async () => {
    const s = await shop(() => known(4));
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.start().idle();
    expect(s.source.read).not.toHaveBeenCalled();
    expect(await s.book.status(org('orders'))).toMatchObject({ state: 'unknown' });
  });

  it('records a period total once, then only its rises and falls', async () => {
    let amount = 4;
    const s = await shop(() => known(amount));
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.rules({ metrics: [share('orders')] });
    const duty = s.start();
    await duty.idle();
    duty.request();
    await duty.idle();
    expect(await s.book.status(org('orders'))).toMatchObject({ state: 'known', value: 4, met: false });
    for (amount of [11, 9]) {
      duty.request();
      await duty.idle();
      expect(await s.book.status(org('orders'))).toMatchObject({ value: amount, met: amount >= 10 });
    }
    const rows = await s.connection.raw.all('SELECT * FROM agimon_ai_po_intelli_d161da7b_readings');
    expect(rows).toHaveLength(3);
    expect(s.onError).not.toHaveBeenCalled();
  });

  it('keeps one reading for a repeated level and corrects a changed one', async () => {
    let amount = 20;
    const s = await shop(() => known(amount, '2026-12-21'));
    await s.book.apply(
      [{ kind: 'create', key: org('stock'), draft: draft({ unit: 'items', kind: 'level', target: 30 }) }],
      owner,
    );
    await s.rules({ metrics: [share('stock', 'stock')] });
    const duty = s.start();
    await duty.idle();
    duty.request();
    await duty.idle();
    expect(await s.connection.raw.all('SELECT * FROM agimon_ai_po_intelli_d161da7b_readings')).toHaveLength(1);
    amount = 18;
    duty.request();
    await duty.idle();
    expect(await s.book.status(org('stock'))).toMatchObject({ state: 'known', value: 18, met: false });
  });

  it('refuses a number of another unit or kind, and an objective that does not exist', async () => {
    const s = await shop(() => known(4));
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await expect(s.rules({ metrics: [share('orders', 'stock')] })).rejects.toMatchObject({ fault: 'invalid' });
    await expect(s.rules({ metrics: [share('other')] })).rejects.toMatchObject({ fault: 'missing' });
    expect((await s.book.rules(SCOPE)).rules.metrics).toBeUndefined();
  });

  it('asks a source that names no unit for the unit of the objective, and still checks the kind', async () => {
    const s = await shop(({ unit }) => (unit === 'deals' ? known(3) : { state: 'unavailable' }));
    await s.book.apply(
      [
        { kind: 'create', key: org('deals'), draft: draft({ unit: 'deals', kind: 'level' }) },
        { kind: 'create', key: org('leads'), draft: draft({ unit: 'leads', kind: 'level' }) },
        { kind: 'create', key: org('orders'), draft: draft() },
      ],
      owner,
    );
    await expect(s.rules({ metrics: [share('orders', 'weekly')] })).rejects.toMatchObject({ fault: 'invalid' });
    await s.rules({ metrics: [share('deals', 'weekly'), share('leads', 'weekly')] });
    await s.start().idle();
    expect(await s.book.status(org('deals'))).toMatchObject({ state: 'known', value: 3 });
    const other = await s.book.status(org('leads'));
    expect(other).toMatchObject({ state: 'unavailable' });
    expect(other).not.toHaveProperty('value');
  });

  it('refuses a shared number for an objective that adds up its children', async () => {
    const s = await shop(() => known(4));
    await s.book.apply([{ kind: 'create', key: org('all'), draft: draft({ numberSource: 'children' }) }], owner);
    await expect(s.rules({ metrics: [share('all')] })).rejects.toMatchObject({ fault: 'invalid' });
  });

  it('keeps how a saved result was proven when its source is turned off', async () => {
    const s = await shop(() => known(4));
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.rules({ metrics: [share('orders')] });
    const duty = s.start();
    await duty.idle();
    const saved = await s.connection.raw.all('SELECT * FROM agimon_ai_po_intelli_d161da7b_readings');
    expect(saved).toMatchObject([{ amount: 4, proof: 'measured' }]);
    s.registration.dispose();
    duty.request();
    await duty.idle();
    expect(await s.connection.raw.all('SELECT * FROM agimon_ai_po_intelli_d161da7b_readings')).toEqual(saved);
    expect(await s.book.status(org('orders'))).toMatchObject({ state: 'known', value: 4 });
  });

  it('counts one source once under the same parent', async () => {
    const s = await shop(() => known(4));
    await s.book.apply(
      [
        { kind: 'create', key: org('north'), draft: draft({ parent: org('all') }) },
        { kind: 'create', key: org('south'), draft: draft({ parent: org('all') }) },
        { kind: 'create', key: org('all'), draft: draft({ numberSource: 'children' }) },
      ],
      owner,
    );
    await s.rules({ metrics: [share('north'), share('south')] });
    await s.start().idle();
    expect(await s.book.status(org('all'))).toMatchObject({ value: 4 });
    expect(s.onError).toHaveBeenCalledWith(expect.objectContaining({ fault: 'evidence-used' }));
  });

  it('saves nothing when sharing stops during a read, and hides what it read before', async () => {
    let during = async () => {};
    const s = await shop(async () => {
      await during();
      return known(7);
    });
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.rules({ metrics: [share('orders')] });
    during = () => s.rules({});
    const duty = s.start();
    await duty.idle();
    expect(await s.connection.raw.all('SELECT * FROM agimon_ai_po_intelli_d161da7b_readings')).toHaveLength(0);
    expect(s.onError).not.toHaveBeenCalled();

    during = async () => {};
    await s.rules({ metrics: [share('orders')] });
    duty.request();
    await vi.waitFor(async () => expect(await s.book.status(org('orders'))).toMatchObject({ value: 7 }));
    await s.rules({});
    const hidden = await s.book.status(org('orders'));
    expect(hidden).toMatchObject({ state: 'unavailable', met: false });
    expect(hidden).not.toHaveProperty('value');
  });

  it.each([
    ['refuses', () => ({ state: 'unavailable' }) as const, 0],
    [
      'fails',
      () => {
        throw new Error('Signed out');
      },
      1,
    ],
  ])('shows unavailable, never zero, when the source %s', async (_name, read, errors) => {
    const s = await shop(read);
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.rules({ metrics: [share('orders')] });
    await s.start().idle();
    const status = await s.book.status(org('orders'));
    expect(status).toMatchObject({ state: 'unavailable', met: false });
    expect(status).not.toHaveProperty('value');
    expect(s.onError).toHaveBeenCalledTimes(errors);
  });

  it('shows unavailable when the plugin is missing', async () => {
    const s = await shop(() => known(4));
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.rules({ metrics: [share('orders')] });
    s.registration.dispose();
    await s.start().idle();
    expect(await s.book.status(org('orders'))).toMatchObject({ state: 'unavailable' });
  });

  it('does not count an entered number until someone confirms it', async () => {
    const s = await shop(() => ({ state: 'known', amount: 12, proof: 'entered', reference: 'r1' }));
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.rules({ metrics: [share('orders')] });
    await s.start().idle();
    expect(await s.book.status(org('orders'))).toMatchObject({ state: 'unknown', unproven: 12, met: false });
    // Nobody supervises the organization, so it waits for the owner.
    const [waiting] = await s.book.unconfirmed();
    expect(waiting).toMatchObject({
      measure: 'Paid orders',
      unit: 'orders',
      reading: { amount: 12, proof: 'entered' },
    });
    const { readingId } = waiting!.reading;
    // A number the owner stopped sharing is not shown and cannot be confirmed.
    await s.rules({});
    expect(await s.book.unconfirmed()).toEqual([]);
    await expect(s.book.confirm('owner', readingId)).rejects.toMatchObject({ fault: 'not-shared' });
    await s.rules({ metrics: [share('orders')] });
    expect(await s.book.confirm('owner', readingId)).toMatchObject({ proof: 'confirmed' });
    expect(await s.book.status(org('orders'))).toMatchObject({ state: 'known', value: 12, unproven: 0, met: true });
    expect(await s.book.unconfirmed()).toEqual([]);
  });

  it('reads a closed week once more, and leaves the new week alone', async () => {
    let last = 5;
    const s = await shop(({ start }) => known(start === MONDAY ? last : 1));
    await s.book.apply([{ kind: 'create', key: org('orders'), draft: draft() }], owner);
    await s.rules({ metrics: [share('orders')] });
    const duty = s.start();
    await duty.idle();
    last = 8;
    s.clock.now = MONDAY + 7 * DAY + HOUR;
    duty.request();
    await duty.idle();
    expect(await s.book.status(org('orders'))).toMatchObject({ value: 1 });
    const rows = await s.connection.raw.all<{ period_start: number; amount: number }>(
      'SELECT period_start, amount FROM agimon_ai_po_intelli_d161da7b_readings ORDER BY period_start, amount',
    );
    expect(rows.filter((row) => row.period_start === MONDAY).reduce((sum, row) => sum + row.amount, 0)).toBe(8);
  });
});
