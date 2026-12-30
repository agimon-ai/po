import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { it, expect, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
const [contribution] = bundles;
import { blockerOrigin } from '../../src/services/blockerAuthority';
import { createBlockerService } from '../../src/services/blockerService';
import { blockerSnapshot, startBlockerTelemetry } from '../../src/services/blockerTelemetry';
it.each([false, true])('only emits numeric blocker aggregates (postgres=%s)', async (postgres) => {
  const db = await createTestPoDb(postgres ? await openPgliteConnection() : ':memory:');
  try {
    const ns = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
    await ns.migrate(contribution.migrations, models);
    const database = ns.connection;
    const service = createBlockerService({ database: scopedNamespace(ns), now: () => 100 });
    const first = await service.report(blockerOrigin('private-workspace', 'private-session'), {
      category: 'technical',
      requestId: 'private-request',
      action: 'private-action',
      links: [],
    });
    if (first.status !== 'accepted') throw new Error(first.status);
    await database.run(
      `INSERT INTO ${contribution.prefix}_attempts(blocker_id,attempt_no,claim_generation,request_key,lease_token,lease_deadline,outcome) VALUES(?,1,2,'private-key','private-token',500,'retry')`,
      first.blocker.id,
    );
    for (const state of ['pending', 'uncertain'])
      await database.run(
        `INSERT INTO ${contribution.prefix}_resumptions(delivery_key,blocker_id,resolution_gen,workspace_id,session_id,state,retry_count) VALUES(?,?,1,'private-workspace',?,?,0)`,
        'private-' + state,
        first.blocker.id,
        state,
        state,
      );
    const snapshot = await blockerSnapshot(scopedNamespace(ns), 900200);
    expect(snapshot).toMatchObject({
      open_technical: 1,
      oldest_ms_technical: 900100,
      deadline_lateness_ms: 100,
      claims: 2,
      admission_ratio: 0.5,
      resumptions_pending: 1,
      resumptions_uncertain: 1,
      oldest_uncertain_ms: 900100,
    });
    expect(Object.values(snapshot).every(Number.isFinite)).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('private');
  } finally {
    await db.close();
  }
});
const sink = vi.hoisted(() => ({
  recordEvent: vi.fn().mockResolvedValue(undefined),
  shutdown: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@agimon-ai/po-core/telemetry', () => ({ createPoTelemetry: () => sink }));
it('samples once a minute and stops on release', async () => {
  const db = await createTestPoDb(':memory:');
  try {
    const ns = db.namespace(contribution.prefix, { ownerPackage: '@agimon-ai/po-blocker' });
    await ns.migrate(contribution.migrations, models);
    vi.useFakeTimers();
    const stop = startBlockerTelemetry(scopedNamespace(ns));
    await vi.advanceTimersByTimeAsync(60001);
    await stop();
    await vi.advanceTimersByTimeAsync(60001);
    expect(sink.recordEvent).toHaveBeenCalledTimes(2);
    expect(sink.shutdown).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    await db.close();
  }
});
