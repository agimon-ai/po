import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { standingReviewToken } from '../src/models/task';
import { applyTaskMutation } from '../src/services/reducer';
import { TaskStore } from '../src/services/taskStore';
import { createTimeboxWakeProvider } from '../src/services/timeboxWake';
import { testPath } from './testPath';

const TIMEZONE = 'Australia/Sydney';
const DAY1_MORNING = '2026-11-24T09:00:00+11:00';
const DAY1_NOON = '2026-11-24T12:00:00+11:00';
const DAY1_EVENING = '2026-11-24T18:00:00+11:00';
const DAY2_MORNING = '2026-11-25T00:05:00+11:00';
const DAY1_END_MS = Date.parse('2026-11-25T00:00:00+11:00');
const HOUR_MS = 3_600_000;

describe('routine wake two-day acceptance', () => {
  it('covers cold start, one-off coexistence, mixed due/satisfied routines, full suppression, midnight rollover, disk restart, and playbook invalidation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'po-routine-wake-acceptance-'));
    const storePath = join(dir, 'tasks.json');
    let profileKey = 'assistant-daily:hash-v1';

    try {
      const fileSystem = createNodePlatform().env(dir);
      const store = new TaskStore({ fileSystem, hostProcess: process, path: testPath, storePath });
      const mutate = async (
        action: Parameters<typeof applyTaskMutation>[1],
        params: Parameters<typeof applyTaskMutation>[2],
        nowIso: string,
      ) =>
        store.mutate((current) => {
          const applied = applyTaskMutation(current, action, params, nowIso, 15, TIMEZONE, profileKey);
          return { document: applied.document, value: applied };
        });

      const makeProvider = (activeStore: TaskStore) =>
        createTimeboxWakeProvider({
          tasks: () => activeStore.snapshot.tasks,
          document: () => activeStore.snapshot,
          profileKey: () => profileKey,
        });

      const provider = makeProvider(store);

      // 1. Cold start (0 tasks, no Calendar): setup gap emitted, never fallbackCovered.
      const coldStart = await provider.readState!(Date.parse(DAY1_MORNING), HOUR_MS);
      expect(coldStart.fallbackCovered).toBe(false);
      expect(coldStart.setup?.key).toBeDefined();

      // 2. 0 standing tasks with an open one-off task still emits setup and never claims fallbackCovered.
      await mutate('upsert', { tasks: [{ subject: 'Send quarterly invoice' }] }, DAY1_MORNING);
      const oneOffOnly = await provider.readState!(Date.parse(DAY1_MORNING), HOUR_MS);
      expect(oneOffOnly.fallbackCovered).toBe(false);
      expect(oneOffOnly.setup?.key).toBeDefined();

      // 3. Reconcile two daily standing routines atomically with reviewToken.
      const reviewToken = standingReviewToken(store.snapshot.tasks, profileKey);
      await mutate(
        'upsert',
        {
          tasks: [
            { subject: 'Inbox triage', timebox: { window: '1d', target: 1 } },
            { subject: 'Evening metrics', timebox: { window: '1d', target: 1 } },
          ],
          reconcile: { reviewToken, sufficient: true },
        },
        DAY1_MORNING,
      );
      const reconciled = await provider.readState!(Date.parse(DAY1_MORNING), HOUR_MS);
      const reconciledRecords = await provider.records(Date.parse(DAY1_MORNING), HOUR_MS);
      expect(reconciled.fallbackCovered).toBe(true);
      expect(reconciled.setup).toBeUndefined();
      expect(reconciledRecords.filter((record) => record.due)).toHaveLength(2);

      // 4. Satisfy Task A while Task B remains due: Task B still wakes via routine (never silenced).
      const inbox = store.snapshot.tasks.find((task) => task.subject === 'Inbox triage')!;
      const metrics = store.snapshot.tasks.find((task) => task.subject === 'Evening metrics')!;
      await mutate('upsert', { tasks: [{ id: inbox.id, status: 'in_progress' }] }, DAY1_MORNING);
      await mutate(
        'upsert',
        {
          tasks: [
            { id: inbox.id, status: 'completed', note: 'Cleared 4 threads', reportedRef: 'https://mail.example/1' },
          ],
        },
        DAY1_NOON,
      );
      const mixed = await provider.readState!(Date.parse(DAY1_NOON), HOUR_MS);
      const mixedRecords = await provider.records(Date.parse(DAY1_NOON), HOUR_MS);
      expect(mixed.fallbackCovered).toBe(true);
      expect(mixedRecords.some((record) => record.title === 'Evening metrics' && record.due)).toBe(true);
      expect(mixedRecords.some((record) => record.title === 'Inbox triage' && record.covers)).toBe(false);

      // 5. Satisfy Task B: all reconciled standing routines satisfied -> full suppression + midnight rollover armed.
      await mutate('upsert', { tasks: [{ id: metrics.id, status: 'in_progress' }] }, DAY1_NOON);
      await mutate(
        'upsert',
        { tasks: [{ id: metrics.id, status: 'completed', note: 'Posted summary' }] },
        DAY1_EVENING,
      );
      const satisfied = await provider.readState!(Date.parse(DAY1_EVENING), HOUR_MS);
      const satisfiedRecords = await provider.records(Date.parse(DAY1_EVENING), HOUR_MS);
      expect(satisfied.fallbackCovered).toBe(true);
      expect(satisfied.setup).toBeUndefined();
      expect(satisfiedRecords.filter((record) => record.due)).toHaveLength(0);
      expect(satisfiedRecords.some((record) => record.dueAt === DAY1_END_MS)).toBe(true);

      // 6. Restart persistence: a freshly opened TaskStore preserves routineCoverage and fallbackCovered.
      const reopened = new TaskStore({ fileSystem, hostProcess: process, path: testPath, storePath });
      await reopened.readAsync();
      const reopenedProvider = makeProvider(reopened);
      const afterRestart = await reopenedProvider.readState!(Date.parse(DAY1_EVENING), HOUR_MS);
      expect(afterRestart.fallbackCovered).toBe(true);
      expect(afterRestart.setup).toBeUndefined();

      // 7. Day 2 after local midnight: window rolls over, both standing routines become due again.
      const day2 = await reopenedProvider.readState!(Date.parse(DAY2_MORNING), HOUR_MS);
      const day2Records = await reopenedProvider.records(Date.parse(DAY2_MORNING), HOUR_MS);
      expect(day2.fallbackCovered).toBe(true);
      expect(day2Records.filter((record) => record.due)).toHaveLength(2);

      // 8. Offline playbook edit invalidates routineCoverage -> fallbackCovered false and setup reappears.
      profileKey = 'assistant-daily:hash-v2';
      const afterPlaybookEdit = await reopenedProvider.readState!(Date.parse(DAY2_MORNING), HOUR_MS);
      expect(afterPlaybookEdit.fallbackCovered).toBe(false);
      expect(afterPlaybookEdit.setup?.key).toBeDefined();
      expect(afterPlaybookEdit.setup?.key).not.toBe(coldStart.setup?.key);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
