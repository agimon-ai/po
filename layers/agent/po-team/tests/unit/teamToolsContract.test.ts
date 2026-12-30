import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { it } from 'vitest';

import { createHeadlessIntercomTool } from '../../src/services/headlessIntercomTool';
import { createHeadlessSubagentTool } from '../../src/services/headlessSubagentTool';
import type { NativeTeamRuntime } from '../../src/services/nativeTeamChannel';
import type { createTeamExtensionRuntime } from '../../src/services/teamRuntime';

it('satisfies assertToolContract for "intercom"', async () => {
  const channel = {
    current: () => undefined,
    snapshot: () => ({ members: [] }),
    execute: async () => ({ content: [{ type: 'text', text: 'Active members: none.' }], details: { members: [] } }),
  } as unknown as NativeTeamRuntime;
  const tool = createHeadlessIntercomTool(channel);
  await assertToolContract(tool, {
    context: { sessionId: 'sess-1', cwd: '/tmp' } as unknown as PoHeadlessExecutionContext,
    boundedOutput: 'intercom returns bounded roster summaries and short delivery confirmations',
    args: { action: 'members' },
  });
});

it('satisfies assertToolContract for "subagent"', async () => {
  const runtime = {
    asyncJobTracker: {
      forSession: () => ({
        list: () => [],
      }),
    },
    discovery: {
      discover: async () => ({ agents: [] }),
      find: async () => undefined,
    },
  } as unknown as ReturnType<typeof createTeamExtensionRuntime>;
  const context = { sessionId: 'sess-1', cwd: '/tmp' } as unknown as PoHeadlessExecutionContext;
  const tool = createHeadlessSubagentTool(runtime, context, {} as never);
  await assertToolContract(tool, {
    context,
    boundedOutput: 'subagent returns bounded agent lists and status summaries',
    args: { action: 'agents' },
  });
});
