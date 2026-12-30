import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { expect, it, vi } from 'vitest';

import { planRoutines } from '../../../../../layers/agent/po-routine/src/services/routinePlanner';
import taskBundles, { models } from '../../../../../layers/agent/po-task/generated/migrations';
import { taskCredits } from '../../../../../layers/agent/po-task/src/services/taskCredits';
import { createObjectiveBook } from '../../src/services/objectiveBook';
import { createMeasurementDuty, createMeasurementSources } from '../../src/services/objectiveBook/measurementDuty';
import { objectiveBookDatabase } from '../objectiveBookDatabase';

it('measures approved routine evidence once across incomplete coverage, replay and service restart', async () => {
  const connection = await objectiveBookDatabase();
  const db = await createTestPoDb(':memory:');
  const key = { ownerType: 'organization', ownerId: 'org', objectiveId: 'deliveries' };
  const metricRef = { sourceId: 'task_credits', metricId: 'deliveries' };
  const [{ binding }] = planRoutines('operations', [
    {
      id: 'delivery',
      objective: 'Deliver',
      checks: ['Receipt'],
      kpis: [
        {
          id: 'delivery',
          action: 'Deliver',
          window: 'daily',
          target: 1,
          timezone: 'UTC',
          objectiveRef: key,
          metricRef,
        },
      ],
    },
  ]);
  const now = () => Date.UTC(2026, 11, 21, 12);
  const credit = {
    definition: binding.definition,
    objectiveRef: key,
    metricRef,
    startedAt: new Date(now() - 1000).toISOString(),
    completedAt: new Date(now() - 1).toISOString(),
    evidenceHashes: ['a', 'b'],
  };
  const document = {
    version: 1,
    rev: 1,
    nextId: 2,
    tasks: [
      {
        id: 1,
        status: 'pending',
        subject: 'Deliver',
        binding,
        credits: [credit, { ...credit, evidenceHashes: ['b', 'a'] }],
      },
    ],
  };
  const onError = vi.fn();
  const readings = () => connection.raw.all('SELECT amount FROM agimon_ai_po_intelli_d161da7b_readings');
  try {
    const namespace = db.namespace(taskBundles[0].prefix, { ownerPackage: '@agimon-ai/po-task' });
    await namespace.migrate(taskBundles[0].migrations, models);
    for (const restart of [false, true]) {
      const registry = createMeasurementSources();
      const book = createObjectiveBook({
        connection,
        positions: () => undefined,
        now,
        sources: () => registry.sources.values(),
      });
      const provider = taskCredits(scopedNamespace(namespace), () => registration.changed(), onError);
      const registration = registry.service.register(provider.source);
      let covered = true;
      const handle = provider.attach(() => ({
        workspaceId: 'w',
        sessionId: 's',
        organizational: true,
        covered,
        document,
      }));
      const duty = createMeasurementDuty({ book, sources: registry.sources, now, onError });
      const refresh = async () => {
        duty.request();
        await duty.idle();
      };
      try {
        if (!restart) {
          await book.apply(
            [
              {
                kind: 'create',
                key,
                draft: {
                  measure: 'Deliveries',
                  unit: 'executions',
                  kind: 'count',
                  startValue: 0,
                  target: 1,
                  doneCondition: 'Delivered',
                  requiredEvidence: 'Receipt',
                  numberSource: 'own',
                  window: { period: 'weekly', timeZone: 'UTC' },
                },
              },
            ],
            { approvedBy: 'owner', reason: 'Approved delivery target' },
          );
          await refresh();
          expect(await readings()).toEqual([]);
          await book.setRules({ scopeType: 'organization', scopeId: 'org' }, 0, {
            metrics: [{ objectiveId: key.objectiveId, ...metricRef }],
          });

          covered = false;
          await refresh();
          expect(await book.status(key)).toMatchObject({ state: 'unavailable' });
          expect(await readings()).toEqual([]);
          covered = true;
        }
        await refresh();
        await refresh();
        expect(await book.status(key)).toMatchObject({ state: 'known', value: 1 });
        expect(await readings()).toEqual([{ amount: 1 }]);
        expect(book.measurements.isUnreadable(key)).toBe(false);
        expect(onError).not.toHaveBeenCalled();
      } finally {
        duty.dispose();
        handle.dispose();
        registration.dispose();
      }
      document.rev++;
      document.tasks[0].credits = [];
    }
  } finally {
    await db.close();
    await connection.close();
  }
});
