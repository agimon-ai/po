import type { PoOperationalBlocker } from '@agimon-ai/po-core/hubChannel';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { expect, it } from 'vitest';

import { blockerRecords, blockerSignals, escalatedBlockers } from '../../../src/services/wakeProvider/session';
const origin = { workspaceId: 'w', sessionId: 's', authorityPartition: 'p' };
const row: PoOperationalBlocker = {
  id: 'one',
  requestId: 'req',
  origin,
  revision: 1,
  category: 'technical',
  policyId: 'p',
  action: 'private action',
  createdAt: 100,
  state: 'open',
  nextRetryAt: 500,
  nextEscalationAt: 300,
  links: [
    { relation: 'blocks', entity: { ...origin, kind: 'task', taskId: 2 } },
    {
      relation: 'blocks',
      entity: {
        authorityPartition: 'p',
        kind: 'objective',
        objectiveId: 'o',
        ownerType: 'workspace',
        ownerId: 'w',
        revision: 1,
      },
    },
  ],
};
function fixture(records: PoOperationalBlocker[]) {
  const service = {
    list: async () => ({ coverage: { sourceId: 's', state: 'ready' as const, sourceRevision: 1 }, records }),
  };
  return { origin: () => origin, service: () => service };
}
it('mirrors only active blockers without consuming recovery and fences stale revisions', async () => {
  const rows = [row, { ...row, state: 'resolved' as const }, { ...row, origin: { ...origin, sessionId: 'another' } }];
  const provider = blockerRecords(fixture(rows));
  const records = await provider.records(400, 100);
  expect(records).toMatchObject([{ due: false, dueSince: 100, dueAt: 300, blocksTasks: [2], blocksObjectives: ['o'] }]);
  expect(await records[0]!.isCurrent!()).toBe(true);
  await records[0]!.delivered!();
  rows[0] = { ...row, revision: 2 };
  expect(await records[0]!.isCurrent!()).toBe(false);
  await expect(blockerRecords({ origin: () => origin, service: () => undefined }).records(0, 0)).rejects.toThrow(
    'unavailable',
  );
});
it('bounds read-only signals and omits private text and foreign sessions', async () => {
  const contributor = blockerSignals(fixture(Array.from({ length: 10 }, (_, i) => ({ ...row, id: String(i) }))));
  const collect = (sessionId: string) =>
    contributor.collect({
      signal: new AbortController().signal,
      now: new Date(200).toISOString(),
      authority: {
        ...origin,
        sessionId,
        trustedAssistant: true,
        lane: 'private',
        partitionKey: 'private',
      } as unknown as IntelligenceAuthorityContext,
    });
  expect((await collect('foreign')).items).toHaveLength(0);
  const result = await collect('s');
  expect(result.items).toHaveLength(8);
  expect(JSON.stringify(result)).not.toContain('private action');
});

it('requires manual action without a pilot, never quoting private prose or promising recovery', async () => {
  const access = fixture([
    row,
    { ...row, id: 'ask', category: 'decision' },
    { ...row, id: 'stop', state: 'escalated' },
  ]);
  const records = await blockerRecords(access).records(400, 100);
  for (const record of records) {
    expect(record.line).toContain('automatic recovery is unavailable');
    expect(record.line).toContain('Continue unrelated work');
    expect(record.line).not.toContain('private action');
  }
  expect(records[0]?.line).toContain('manual action');
  expect(records[1]?.line).toContain('owning approval');
  expect(await escalatedBlockers(access)).toEqual([{ kind: 'escalated', entityId: 'stop', revision: '1' }]);
});
