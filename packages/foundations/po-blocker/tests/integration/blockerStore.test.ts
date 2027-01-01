import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { it, expect, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
const [contribution] = bundles;
import { createBlockerService } from '../../src/services/blockerService';
import { purgeBlockerSession } from '../../src/services/blockerStore';

const authorityPartition = 'partition';
const origin = { authorityPartition, workspaceId: 'w', sessionId: 's' };
const objective = { ownerId: 'w', ownerType: 'workspace', objectiveId: 'o' } as const;
const task = { ...origin, kind: 'task', taskId: 2 } as const;
const report = {
  requestId: 'one',
  category: 'technical',
  action: 'fix',
  links: [
    { entity: { ...objective, kind: 'objective', authorityPartition, revision: 1 }, relation: 'blocks' },
    { entity: task, relation: 'blocks' },
  ],
} as const;

it.each(['sqlite', 'postgres'])(
  'migrates, fences revisions, resumes once and replays purges on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'sqlite' ? ':memory:' : await openPgliteConnection());
    try {
      const ns = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
      await ns.migrate(contribution.migrations, models);
      const database = ns.connection;
      const now = () => 1800000000000;
      const service = createBlockerService({ database: scopedNamespace(ns), now });
      const changed = vi.fn();
      service.onChanged(changed);
      const first = await service.report(origin, report);
      if (first.status !== 'accepted') throw new Error(first.status);
      const blockerId = first.blocker.id;
      const request = { authorityPartition, blockerId, limit: 1 };
      expect(first.blocker).toMatchObject({
        revision: 1,
        nextRetryAt: now() + 900000,
        nextEscalationAt: now() + 3600000,
      });
      await ns.migrate(contribution.migrations, models);
      expect(await service.report(origin, report)).toEqual(first);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(await service.open()).toMatchObject([{ objective }]);
      expect(await service.closeObjective(objective)).toBe(1);
      expect(await service.closeObjective(objective)).toBe(0);
      expect((await service.list({ ...request, entity: task })).records).toMatchObject([
        { state: 'open', revision: 2, links: [report.links[1]] },
      ]);
      expect((await service.list({ ...request, authorityPartition: 'other' })).records).toEqual([]);
      await database.run(
        `UPDATE ${contribution.prefix}_items SET state='escalated',escalated_at=? WHERE blocker_id=?`,
        now(),
        blockerId,
      );
      const retry = { ...request, expectedRevision: 2, kind: 'retry' } as const;
      expect(await service.mutate({ ...origin, sessionId: 'other' }, retry)).toEqual({ status: 'unavailable' });
      expect(await service.mutate(origin, retry)).toMatchObject({
        blocker: { escalatedAt: now(), nextRetryAt: now() },
      });
      const resolve = () => service.mutate(origin, { ...request, kind: 'resolve', expectedRevision: 3 });
      expect(await Promise.all([resolve(), resolve()])).toEqual(
        expect.arrayContaining([
          { status: 'conflict', currentRevision: 4 },
          expect.objectContaining({ status: 'accepted' }),
        ]),
      );
      expect(
        await database.all(`SELECT session_id,resolution_gen,state FROM ${contribution.prefix}_resumptions`),
      ).toEqual([{ session_id: 's', resolution_gen: 4, state: 'pending' }]);
      expect(await service.history(request)).toMatchObject({ nextCursor: '1', records: [{ type: 'report' }] });
      expect(await service.open()).toEqual([]);
      const holder = { ...origin, seat: { positionId: 'p', tenureId: '1' } };
      await service.report(holder, { ...report, requestId: 'two' });
      expect(await service.open()).toMatchObject([{ positionId: 'p', sessionId: 's' }]);
      await db.notifySessionRemoved('s');
      const unregister = await scopedNamespace(ns).onSessionRemoved(purgeBlockerSession);
      await service.purgeSession('s');
      unregister();
      expect(await database.all(`SELECT * FROM ${contribution.prefix}_resumptions`)).toEqual([]);
      expect((await service.list({ authorityPartition, limit: 10 })).records).toMatchObject([
        { revision: 2, links: [report.links[0]], nextRetryAt: undefined },
      ]);
      expect(await service.report(holder, { ...report, requestId: 'two' })).toEqual({ status: 'unavailable' });
    } finally {
      await db.close();
    }
  },
  30000,
);
it('updates, reattaches and cancels without scheduling resumption', async () => {
  const db = await createTestPoDb(':memory:');
  try {
    const ns = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
    await ns.migrate(contribution.migrations, models);
    const service = createBlockerService({ database: scopedNamespace(ns) });
    const result = await service.report(origin, report);
    if (result.status !== 'accepted') throw new Error(result.status);
    const request = { authorityPartition, blockerId: result.blocker.id };
    const link = report.links[0];
    expect(await service.mutate(origin, { ...request, kind: 'detach', expectedRevision: 1, link })).toMatchObject({
      blocker: { links: [report.links[1]] },
    });
    expect(await service.mutate(origin, { ...request, kind: 'attach', expectedRevision: 2, link })).toMatchObject({
      blocker: { links: report.links },
    });
    expect(
      await service.mutate(origin, {
        ...request,
        kind: 'update',
        expectedRevision: 3,
        changes: { action: 'check', impact: 'urgent', decision: 'help' },
      }),
    ).toMatchObject({ blocker: { action: 'check', impact: 'urgent', decision: 'help' } });
    expect(await service.mutate(origin, { ...request, kind: 'cancel', expectedRevision: 4 })).toMatchObject({
      blocker: { state: 'cancelled' },
    });
    expect(await service.mutate(origin, { ...request, kind: 'resolve', expectedRevision: 5 })).toEqual({
      status: 'unavailable',
    });
    expect(await db.connection.all(`SELECT * FROM ${contribution.prefix}_resumptions`)).toEqual([]);
    expect((await service.history({ ...request, cursor: '4', limit: 5 })).records).toMatchObject([{ type: 'cancel' }]);
  } finally {
    await db.close();
  }
});
