import type { PoOperationalGraphRecord } from '@agimon-ai/po-core/intelligence';
import { expect, it } from 'vitest';

import { unavailable } from '../../../src/services/operationalHealth';
import { reconcile } from '../../../src/services/operationalReconciliation';
const sourceId = 'po-intelligence';
const authorityPartition = 'partition';
const signal = new AbortController().signal;
const edge = {
  kind: 'edge',
  sourceId,
  sourceRevision: 2,
  observedAt: 1,
  confidence: 'confirmed',
  approved: true,
  relation: 'measured',
  from: { authorityPartition, kind: 'position', ownerType: 'workspace', ownerId: 'w', id: 'p' },
  to: { authorityPartition, kind: 'objective', ownerType: 'position', ownerId: 'p', objectiveId: 'goal', revision: 1 },
} as const satisfies PoOperationalGraphRecord;
const ready = (records: PoOperationalGraphRecord[], sourceRevision = 2) => ({
  coverage: { state: 'ready' as const, sourceId, sourceRevision },
  records,
});
it('retains approval only on confirmed links and strips nested private fields', async () => {
  const from = { ...edge.from, privateText: 'secret' };
  const page = await reconcile(
    sourceId,
    authorityPartition,
    async ({ afterRevision }) =>
      ready(
        afterRevision
          ? []
          : [
              { ...edge, from },
              { ...edge, relation: 'possible', confidence: 'suggested' },
            ],
      ),
    signal,
  );
  expect(page.records).toEqual([edge, { ...edge, relation: 'possible', confidence: 'suggested', approved: false }]);
});
it('discards staged rows when an owner disappears mid-page', async () => {
  expect(
    await reconcile(
      sourceId,
      authorityPartition,
      async ({ cursor }) =>
        cursor ? unavailable(sourceId, 'missingSource') : { ...ready([edge]), nextCursor: 'more' },
      signal,
    ),
  ).toEqual({ coverage: { state: 'missingSource', sourceId, sourceRevision: null }, records: [] });
});
it.each([
  ready([edge], 3),
  ready([{ ...edge, sourceId: 'other' }]),
  ready([{ ...edge, sourceRevision: 3 }]),
  ready([{ ...edge, to: { ...edge.to, authorityPartition: 'other' } }]),
  ready(Array(251).fill(edge)),
])('fails closed on inconsistent continuation %#', async (second) => {
  expect(
    await reconcile(
      sourceId,
      authorityPartition,
      async ({ cursor }) => (cursor ? second : { ...ready([edge]), nextCursor: 'more' }),
      signal,
    ),
  ).toEqual({ coverage: { sourceId, state: 'unavailable', sourceRevision: null }, records: [] });
});
it('prefers equal-revision tombstones even when live data is replayed', async () => {
  const deleted = { ...edge, tombstonedAt: 3 };
  const page = await reconcile(
    sourceId,
    authorityPartition,
    async ({ afterRevision }) => ready(afterRevision ? [edge] : [edge, deleted]),
    signal,
  );
  expect(page.records).toEqual([deleted]);
});
it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid watermark %s', async (revision) => {
  expect(await reconcile(sourceId, authorityPartition, async () => ready([], revision), signal)).toEqual(
    unavailable(sourceId),
  );
});
it('rejects a regressing delta watermark', async () => {
  expect(
    await reconcile(
      sourceId,
      authorityPartition,
      async ({ afterRevision }) => ready([], afterRevision ? 1 : 2),
      signal,
    ),
  ).toEqual(unavailable(sourceId));
});
it('bounds nonterminating pagination', async () => {
  let reads = 0;
  expect(
    await reconcile(sourceId, authorityPartition, async () => ({ ...ready([]), nextCursor: String(++reads) }), signal),
  ).toEqual(unavailable(sourceId));
  expect(reads).toBe(32);
});
it('rejects oversized relations and malformed record revisions', async () => {
  for (const record of [
    { ...edge, relation: 'x'.repeat(4097) },
    { ...edge, sourceRevision: -1 },
    { ...edge, sourceRevision: 0.5 },
  ])
    expect(await reconcile(sourceId, authorityPartition, async () => ready([record]), signal)).toEqual(
      unavailable(sourceId),
    );
});
