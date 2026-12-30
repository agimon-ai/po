import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { afterEach, expect, it, vi } from 'vitest';

import { objectiveSource } from '../../../src/services/operationalSources';
import { visibility } from '../../../src/services/operationalVisibility';
import { store } from '../../../src/services/storage';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const request = { authorityPartition: JSON.stringify(['w', 's']), limit: 250 };
const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of close.splice(0)) await dispose();
});
async function fixture(count = 2) {
  const db = await objectiveBookDatabase();
  close.push(db.close);
  const position = { workspaceId: 'w', id: 'seat', tenure: 2, revision: 1 };
  const verifyCaller = vi.fn(() => ({ ok: true, position }));
  const list = vi.fn(async () =>
    Array.from({ length: count }, (_, i) => ({
      key: { ownerType: 'position', ownerId: 'seat', objectiveId: 'goal' + i },
      revision: 3,
    })),
  );
  const status = vi.fn().mockResolvedValueOnce({ value: 0 }).mockResolvedValue({});
  const { insert } = store(db);
  await insert('rules', {
    scope_type: 'position',
    scope_id: 'seat',
    revision: 1,
    approved_by: 'owner',
    created_at: 0,
    rules_json: JSON.stringify({
      metrics: [{ objectiveId: 'goal0', sourceId: 'provider', metricId: 'privateMetric' }],
    }),
  });
  await insert('daily_reviews', {
    position_id: 'seat',
    review_day: '2026-01-01',
    outcome: 'reviewed',
    tenure: 2,
    detail_json: 'privateReview',
    recorded_at: 1,
    measurement_disposition: 'blocked',
  });
  for (const i of [0, 1]) {
    const key = { owner_type: 'position' as const, owner_id: 'seat', objective_id: 'goal' + i, revision: 3 };
    await insert('objectives', { ...key, created_at: 0, updated_at: 0 });
    await insert('revisions', {
      ...key,
      measure: 'goal',
      unit: 'calls',
      kind: 'count',
      start_value: 0,
      target: 1,
      done_condition: 'done',
      required_evidence: 'proof',
      deadline: '2026-01-01',
      number_source: 'own',
      reason: 'test',
      approved_by: 'owner',
      created_at: 0,
    });
    await insert('readings', {
      ...key,
      reading_id: 'r' + i,
      period_start: 0,
      period_end: 1,
      amount: 1,
      proof: 'confirmed',
      evidence_key: 'privateKey',
      source_id: 'source',
      recorded_at: 0,
    });
  }
  const all = vi.spyOn(db.raw, 'allRows');
  const read = objectiveSource(
    ...([{ resolve: () => ({ verifyCaller }) }, { list, status }, db] as unknown as Parameters<typeof objectiveSource>),
  );
  return { read, position, list, status, all, verifyCaller };
}
it('limits objective evidence to the current seat and tenure and distinguishes zero from missing', async () => {
  const { read, list, all, verifyCaller } = await fixture();
  const page = await read(request);
  expect(verifyCaller).toHaveBeenCalledWith({ sessionId: 's', main: true });
  expect(list).toHaveBeenCalledWith({ ownerType: 'position', ownerId: 'seat' });
  expect(all).toHaveBeenCalledWith(expect.stringContaining('_readings'), 'position', 'seat', 'goal0', 3, 20);
  expect(all).toHaveBeenCalledWith(expect.stringContaining('daily_reviews'), 'seat', 2, 30);
  expect(page.coverage.state).toBe('ready');
  expect(page.records.flatMap((r) => (r.kind === 'edge' ? [r.relation] : []))).toEqual([
    'sharedMetric',
    'measured',
    'confirmed',
    'measurementUnavailable',
    'confirmed',
    'reviewed',
    'measurement:blocked',
  ]);
  expect(JSON.stringify(page)).not.toContain('private');
});
it('does not consult the book for another workspace', async () => {
  const { position, read, list, all } = await fixture();
  position.workspaceId = 'other';
  expect(await read(request)).toMatchObject({ coverage: { state: 'partial' }, records: [] });
  expect(list).not.toHaveBeenCalled();
  expect(all).not.toHaveBeenCalled();
});
it('marks truncated objective lists partial', async () => {
  const { read, status } = await fixture(51);
  expect((await read(request)).coverage.state).toBe('partial');
  expect(status).toHaveBeenCalledTimes(50);
});
it('rejects untrusted or incomplete authority and revokes a replaced seat', async () => {
  const { position, verifyCaller } = await fixture();
  const auth = { trustedAssistant: true, workspaceId: 'w', sessionId: 's' } as IntelligenceAuthorityContext;
  const chart = () => ({ verifyCaller }) as unknown as ReturnType<Parameters<typeof visibility>[1]>;
  for (const patch of [{ trustedAssistant: false }, { workspaceId: '' }, { sessionId: '' }])
    expect(visibility(() => ({ ...auth, ...patch }), chart)).toBeUndefined();
  const access = visibility(() => auth, chart);
  expect(access?.partition).toBe(request.authorityPartition);
  expect(access?.current()).toBe(true);
  position.tenure++;
  expect(access?.current()).toBe(false);
});
