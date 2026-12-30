import { expect, it, vi } from 'vitest';

import { createHeadlessSubagentTool } from '../../src/services/headlessSubagentTool';

it('forwards an explicit fresh or fork context to the spawn plan and omits it otherwise', async () => {
  const spawn = vi.fn(async () => ({ outcomes: [] }));
  const runtime = { asyncJobTracker: { forSession: () => ({ track: vi.fn() }) }, spawnPlanner: { spawn } };
  const execution = { sessionId: 's', cwd: '/w', environment: {} };
  const tool = createHeadlessSubagentTool(runtime as never, execution as never, {});
  await tool.execute(
    'call',
    {
      action: 'run',
      requests: [
        { agent: 'a', task: 't', context: 'fork' },
        { agent: 'b', task: 't' },
      ],
    } as never,
    undefined,
    undefined,
    execution as never,
  );
  const [plan] = spawn.mock.calls[0] as unknown as [{ tasks: Array<{ context?: string }> }];
  expect(plan.tasks[0]).toMatchObject({ context: 'fork' });
  expect(plan.tasks[1]).not.toHaveProperty('context');
});
