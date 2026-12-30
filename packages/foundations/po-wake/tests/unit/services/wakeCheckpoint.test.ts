import { expect, it } from 'vitest';

import { readWakeRecords } from '../../../src/services/wake';
import type { WakeEvaluationRequest } from '../../../src/services/wake/type';
import { checkpointChangesAt } from '../../../src/services/wakeSession/checkpoint';

const prompt = (dueAts: (number | undefined)[]) =>
  ({
    maxPeriodMs: 1_000,
    records: dueAts.map((dueAt) => (dueAt === undefined ? {} : { dueAt })),
  }) as unknown as WakeEvaluationRequest['prompt'];

it('rechecks at the earliest of upcoming due work and an early recheck', () => {
  expect(checkpointChangesAt(prompt([]), undefined, 100)).toBeUndefined();
  expect(checkpointChangesAt(prompt([undefined]), 1_000, 100)).toBeUndefined();
  expect(checkpointChangesAt(prompt([900, 500]), undefined, 100)).toBe(500);
  expect(checkpointChangesAt(prompt([900]), 300, 100)).toBe(400);
  // Work already due was in front of the last check, so it is not a new change.
  expect(checkpointChangesAt(prompt([50, 100]), undefined, 100)).toBeUndefined();
});

it('holds the exact linked objective window while a task is blocked', async () => {
  const window = { id: 'x', start: 1, end: 10 };
  const base = { source: 'task', title: 'task', covers: false, due: true };
  const result = await readWakeRecords(
    [
      {
        source: 'task',
        records: async () => [
          { ...base, taskId: 3, linkedObjectiveWindow: window },
          { ...base, objectiveWindow: window },
          { ...base, objectiveWindow: { ...window, end: 11 } },
          { ...base, due: false, blocksTasks: [3] },
        ],
      },
    ],
    2,
    100,
  );
  expect(result).toMatchObject({
    status: 'ok',
    records: [{ due: false, waitingObjectiveWindow: window }, { due: false }, { due: true }, { due: false }],
  });
});
