import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { migrationRunner } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { expect, it, onTestFinished } from 'vitest';

import contributions, { models } from '../../generated/migrations';
import { createObjectiveBook } from '../../src/services/objectiveBook';
import type { ObjectiveDraft, ObjectiveKey } from '../../src/services/objectiveBook/type';

const OWNER = '@agimon-ai/po-intelligence';
const approval = { reason: 'Agreed.', approvedBy: 'owner' };
const total: ObjectiveKey = { ownerType: 'organization', ownerId: 'org', objectiveId: 'calls' };
const calls: ObjectiveKey = { ownerType: 'position', ownerId: 'rep', objectiveId: 'calls' };
const draft: ObjectiveDraft = {
  measure: 'Follow-ups',
  unit: 'calls',
  kind: 'count',
  startValue: 0,
  target: 10,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'weekly', timeZone: 'UTC' },
};
const rep = { id: 'rep', workspaceId: 'w', holderSessionId: 's', tenure: 1, tenureOpen: true } as PoPosition;
const positions = {
  verifyCaller: () => ({ ok: true, position: rep }),
  route: () => ({ steps: [], skipped: [], endedBy: 'top' }),
} as unknown as PoPositionsService;

it.each(['sqlite', 'postgres'] as const)(
  'keeps claims, proof and totals on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'sqlite' ? ':memory:' : await openPgliteConnection());
    onTestFinished(() => db.close());
    const [report] = await migrationRunner(db, [
      { ownerPackage: OWNER, required: true, contributions, models: models[db.dialect as 'sqlite'] },
    ]).apply();
    expect(report).toMatchObject({ prefix: contributions[0].prefix, committed: true });
    const connection = scopedNamespace(db.namespace(contributions[0].prefix, { ownerPackage: OWNER }));
    const open = () => createObjectiveBook({ connection, positions: () => positions });

    const book = open();
    await book.apply(
      [
        { kind: 'create', key: total, draft: { ...draft, numberSource: 'children' } },
        { kind: 'create', key: calls, draft: { ...draft, parent: total } },
      ],
      approval,
    );
    const claim = { readingId: 'r1', key: calls, expectedRevision: 1, amount: 4, evidenceKey: 'crm:1' };
    await book.claim({ sessionId: 's', main: true }, claim);
    expect(await book.status(total)).toMatchObject({ state: 'unknown', unproven: 4 });
    expect(await book.unconfirmed()).toMatchObject([{ reading: { readingId: 'r1', amount: 4 } }]);
    await book.confirm('owner', 'r1');
    // The same claim again counts nothing twice, also after a restart.
    const reopened = open();
    await reopened.claim({ sessionId: 's', main: true }, claim);
    expect(await reopened.status(total)).toMatchObject({
      state: 'known',
      value: 4,
      children: { reporting: 1, total: 1 },
    });
    await expect(reopened.claim({ sessionId: 's', main: true }, { ...claim, readingId: 'r2' })).rejects.toMatchObject({
      fault: 'evidence-used',
    });
  },
  30000,
);
