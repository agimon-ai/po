import { expect, it } from 'vitest';

import { wakeInspection } from '../../../src/services/wakeInspection';

it('requests plugin discovery only within the evaluation tier and limits carriers to foreground reads', async () => {
  const { discoverForkReads, beforeTool } = wakeInspection();
  expect(discoverForkReads).toBe('standard');
  expect(wakeInspection({ includeIntelligence: true }).discoverForkReads).toBe('steering');
  for (const toolName of ['read', 'grep', 'find', 'ls', 'discover', 'exec']) {
    expect(await beforeTool({ toolCallId: 't', toolName, args: {} }, {} as Parameters<typeof beforeTool>[1])).toEqual(
      {},
    );
  }
  for (const toolName of ['write', 'edit', 'bash', 'intercom', 'sessions', 'network.send', 'mcp', 'approval', 'exec']) {
    const result = await beforeTool(
      { toolCallId: 't', toolName, args: { background: toolName === 'exec' } },
      {} as Parameters<typeof beforeTool>[1],
    );
    expect(result?.block).toBeTruthy();
  }
});
