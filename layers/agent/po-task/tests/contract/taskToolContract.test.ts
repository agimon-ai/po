import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { it } from 'vitest';

import type { TaskStore } from '../../src/services/taskStore';
import { createHeadlessTaskTool } from '../../src/services/taskTool';

it('satisfies assertToolContract for "task"', async () => {
  const largeDescription = 'detail line\n'.repeat(4_000) + 'TASK_TAIL_MARKER';
  const doc = {
    rev: 1,
    nextId: 2,
    tasks: [
      {
        id: 1,
        subject: 'Large task',
        description: largeDescription,
        status: 'pending' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
  const store = {
    storePath: '/tmp/tasks.json',
    snapshot: doc,
    readFresh: async () => doc,
  } as unknown as TaskStore;

  const tool = createHeadlessTaskTool(store, undefined, 200);
  await assertToolContract(tool, {
    context: { sessionId: 'sess-1', caller: 'main' } as unknown as PoHeadlessExecutionContext,
    oversized: {
      args: { action: 'get', id: 1 },
      modelBudgetChars: 32_000,
      fullMarker: 'TASK_TAIL_MARKER',
    },
  });
});
