import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it, vi } from 'vitest';

import bundles, { models } from '../../../generated/migrations';
const [migration] = bundles;
import type { TaskDocument } from '../../../src/models/task';
import { taskCredits } from '../../../src/services/taskCredits';

it.each(['sqlite', 'postgres'])(
  'reconciles committed executions once, retaining only attributable credit across cleanup on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : ':memory:');
    try {
      const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-task' });
      await namespace.migrate(migration.migrations, models);
      const failed = vi.fn();
      const provider = taskCredits(scopedNamespace(namespace), vi.fn(), failed);
      const objectiveRef = { ownerType: 'workspace' as const, ownerId: 'w', objectiveId: 'o' };
      const metricRef = { sourceId: 'task_credits', metricId: 'posts' };
      const binding = {
        objectiveRef,
        metricRef,
        key: 'post',
        definition: 'v1',
        subject: 'Post',
        description: 'Post',
        timezone: 'UTC',
        target: 1,
      };
      const credit = {
        objectiveRef,
        metricRef,
        definition: 'v1',
        startedAt: new Date(1).toISOString(),
        completedAt: new Date(10).toISOString(),
        evidenceHashes: ['a', 'b'],
      };
      const document: TaskDocument = {
        rev: 1,
        nextId: 2,
        version: 1,
        tasks: [
          {
            id: 1,
            status: 'pending',
            subject: 'Post',
            binding,
            credits: [
              credit,
              { ...credit, evidenceHashes: ['b', 'a'] },
              { ...credit, evidenceHashes: [] },
              { ...credit, definition: 'old' },
            ],
          },
        ],
      };
      let covered = true;
      const handle = provider.attach(() => ({ workspaceId: 'w', sessionId: 's', document, covered }));
      const read = (change = {}) =>
        provider.source.read(
          { ...objectiveRef, metricId: 'posts', unit: 'executions', start: 10, end: 20, ...change },
          new AbortController().signal,
        );
      expect(await read()).toMatchObject({ state: 'known', amount: 1 });
      expect(await read({ start: 0, end: 10 })).toMatchObject({ state: 'known', amount: 0 });
      for (const change of [{ unit: 'USD' }, { ownerId: 'other' }, { objectiveId: 'other' }, { metricId: 'other' }])
        expect(await read(change)).toEqual({ state: 'unavailable' });
      const incomplete = provider.attach(() => ({ workspaceId: 'w', sessionId: 'other', document, covered: false }));
      expect(await read()).toEqual({ state: 'unavailable' });
      incomplete.dispose();
      document.rev++;
      document.tasks[0]!.credits = [];
      expect(await read()).toMatchObject({ state: 'known', amount: 1 });
      binding.definition = 'v2';
      document.rev++;
      expect(await read()).toMatchObject({ state: 'known', amount: 0 });
      covered = false;
      expect(await read()).toEqual({ state: 'unavailable' });
      handle.dispose();
      expect(provider.source.metrics).toEqual([]);
      expect(failed).not.toHaveBeenCalled();
    } finally {
      await db.close();
    }
  },
  30000,
);
