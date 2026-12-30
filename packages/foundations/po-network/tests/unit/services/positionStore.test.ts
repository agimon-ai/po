import { expect, it } from 'vitest';

import { networkDrizzle } from '../../../src/services/networkDatabase';
import { positionChartFault } from '../../../src/services/positions';
import { createPositionStore } from '../../../src/services/positionStore';
import type { PositionChange, PositionDraft } from '../../../src/services/positionStore/type';
import { positionDatabase } from '../../positionDatabase';

const save = (id: string, over: Partial<PositionDraft> = {}): PositionChange => ({
  kind: 'save',
  position: { id, title: id, workspaceId: 'repo', role: 'member', ...over },
});
const assign = (positionId: string, sessionId: string | null): PositionChange => ({
  kind: 'assign',
  positionId,
  sessionId,
});

async function setup(...trusted: string[]) {
  const connection = await positionDatabase();
  const trust = new Set(trusted);
  const store = createPositionStore({
    connection,
    trusted: (id) => trust.has(id),
    now: () => 1_000,
    fault: (positions) =>
      positionChartFault({
        positions,
        workspaces: [{ id: 'repo', home: true, available: true }],
        sessionState: () => 'live',
      }),
  });
  const {
    db,
    tables: { tenures: t },
  } = networkDrizzle(connection);
  const tenures = () =>
    db
      .select({ tenure: t.tenure, sessionId: t.session_id, endReason: t.end_reason })
      .from(t)
      .orderBy(t.position_id, t.tenure);
  return { connection, store, trust, tenures };
}

it('keeps the position and its history when the assistant is replaced', async () => {
  const f = await setup('mira', 'noor');
  await f.store.apply(0, [save('sales', { responsibility: 'Follow-ups' }), assign('sales', 'mira')]);
  const { revision, positions } = await f.store.apply(1, [assign('sales', 'noor')]);
  expect(revision).toBe(2);
  expect(positions).toEqual([
    expect.objectContaining({ id: 'sales', holderSessionId: 'noor', tenure: 2, tenureOpen: true }),
  ]);
  expect((await f.tenures()).map((row) => ({ ...row }))).toEqual([
    { tenure: 1, sessionId: 'mira', endReason: 'replaced' },
    { tenure: 2, sessionId: 'noor', endReason: null },
  ]);
});

it('ends the tenure with trust and never revives it', async () => {
  const f = await setup('mira');
  await f.store.apply(0, [save('sales'), assign('sales', 'mira')]);
  expect((await f.store.trustChanged('mira', false)).positions[0]).toMatchObject({ tenure: 1, tenureOpen: false });
  const again = await f.store.trustChanged('mira', true);
  expect(again).toMatchObject({ revision: 3, positions: [{ tenure: 2, tenureOpen: true }] });
  expect((await f.store.trustChanged('mira', true)).revision).toBe(3);
  expect((await f.store.trustChanged('stranger', false)).revision).toBe(3);
  expect((await f.tenures())[0]).toMatchObject({ endReason: 'untrusted' });
});

it('lets the owner assign an untrusted session without giving it a tenure', async () => {
  const f = await setup();
  const { positions } = await f.store.apply(0, [save('sales'), assign('sales', 'plain')]);
  expect(positions[0]).toMatchObject({ holderSessionId: 'plain', tenure: 0, tenureOpen: false });
  expect(await f.tenures()).toEqual([]);
});

it('refuses a stale chart and saves nothing', async () => {
  const f = await setup();
  await f.store.apply(0, [save('sales')]);
  await expect(f.store.apply(0, [save('ops')])).rejects.toMatchObject({ name: 'PositionRevisionError', current: 1 });
  expect((await f.store.read()).positions).toHaveLength(1);
});

it('refuses loops, second leads, shared holders and unknown supervisors without saving any of the batch', async () => {
  const f = await setup('mira');
  await f.store.apply(0, [save('a', { role: 'lead' }), save('b', { reportsTo: 'a' }), assign('a', 'mira')]);
  for (const [kind, changes] of [
    ['cycle', [save('c'), save('a', { role: 'lead', reportsTo: 'b' })]],
    ['two-leads', [save('c', { role: 'lead' })]],
    ['holder-taken', [assign('b', 'mira')]],
    ['unknown-supervisor', [save('c', { reportsTo: 'lost' })]],
    ['unknown-supervisor', [{ kind: 'retire', positionId: 'a' }]],
  ] as const) {
    await expect(f.store.apply(1, changes)).rejects.toMatchObject({ name: 'PositionChartError', fault: { kind } });
  }
  expect(await f.store.read()).toMatchObject({ revision: 1, positions: [{ id: 'a' }, { id: 'b' }] });
});

it('swaps two assistants in one save', async () => {
  const f = await setup('mira', 'noor');
  await f.store.apply(0, [save('a'), save('b'), assign('a', 'mira'), assign('b', 'noor')]);
  const { positions } = await f.store.apply(1, [assign('a', 'noor'), assign('b', 'mira')]);
  expect(positions.map((position) => [position.holderSessionId, position.tenure])).toEqual([
    ['noor', 2],
    ['mira', 2],
  ]);
});

it('keeps the tenure when an edit saves the same holder', async () => {
  const f = await setup('mira');
  await f.store.apply(0, [save('a'), assign('a', 'mira')]);
  const { positions } = await f.store.apply(1, [save('a', { title: 'Director' }), assign('a', 'mira')]);
  expect(positions[0]).toMatchObject({ title: 'Director', tenure: 1, tenureOpen: true });
});

it('retires a position for good', async () => {
  const f = await setup('mira');
  await f.store.apply(0, [save('a', { role: 'lead' }), assign('a', 'mira')]);
  await f.store.apply(1, [{ kind: 'retire', positionId: 'a' }]);
  expect((await f.tenures())[0]).toMatchObject({ endReason: 'retired' });
  await expect(f.store.apply(2, [save('a')])).rejects.toThrow('new ID');
  const { positions } = await f.store.apply(2, [save('a2', { role: 'lead' }), assign('a2', 'mira')]);
  expect(positions).toEqual([expect.objectContaining({ id: 'a2', tenure: 1 })]);
  await expect(f.store.apply(3, [assign('a', 'mira')])).rejects.toThrow('does not exist');
});

it('refuses an empty or oversized position', async () => {
  const f = await setup();
  await expect(f.store.apply(0, [save('a', { title: ' ' })])).rejects.toThrow('title');
  await expect(f.store.apply(0, [save('a', { responsibility: 'x'.repeat(1_001) })])).rejects.toThrow('at most');
  await expect(f.store.apply(0, [save(' ')])).rejects.toThrow('ID');
  expect((await f.store.read()).revision).toBe(0);
});

it('saves new positions, their lines, their holders and a new lead in one batch, in any order', async () => {
  const f = await setup('mira', 'noor');
  await f.store.apply(0, [save('old', { role: 'lead' }), assign('old', 'mira')]);
  const { positions } = await f.store.apply(1, [
    assign('new', 'mira'),
    save('child', { reportsTo: 'new' }),
    save('new', { role: 'lead' }),
    save('old', { reportsTo: 'new' }),
    assign('old', 'noor'),
  ]);
  expect(positions).toEqual([
    expect.objectContaining({ id: 'child', reportsTo: 'new', tenure: 0 }),
    expect.objectContaining({ id: 'new', role: 'lead', holderSessionId: 'mira', tenure: 1 }),
    expect.objectContaining({ id: 'old', role: 'member', reportsTo: 'new', holderSessionId: 'noor', tenure: 2 }),
  ]);
});

it('rolls back earlier writes when a later draft fails', async () => {
  const { store } = await setup('mira');
  const original = await store.apply(0, [save('sales'), assign('sales', 'mira')]);
  await expect(store.apply(1, [assign('sales', null), save('ops'), save('bad', { title: ' ' })])).rejects.toThrow(
    /title/u,
  );
  expect(await store.read()).toEqual(original);
});
