import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { describe, expect, it, vi } from 'vitest';

import { bindMcpTool, COMPUTER_USE_MCP_TOOLS_SERVICE, type McpToolCatalog } from '../../src/services/mcpTools';

const TOOL_NAMES = ['computer_state', 'computer_action', 'computer_exec'] as const;

function fixture() {
  let activeModes: string[] = [];
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'observed' }] }));
  const tool = {
    name: 'computer_state',
    description: 'Observe the computer.',
    parameters: { type: 'object' },
    execute,
  } as unknown as PoHeadlessTool;
  const catalog: McpToolCatalog = {
    get: (name) => (name === tool.name ? tool : undefined),
    names: () => TOOL_NAMES,
  };
  const execution = {} as PoHeadlessExecutionContext;
  const context = {
    execution,
    services: { get: (name: string) => (name === COMPUTER_USE_MCP_TOOLS_SERVICE ? catalog : undefined) },
    selection: {
      read: () => ({ preset: 'copilot', activeLayers: [], domains: [], state: { mode: activeModes } }),
      change: async () => undefined,
    },
    signal: new AbortController().signal,
  } as unknown as PoMcpPluginContext;
  const gated = bindMcpTool(context, tool.name);
  if (!gated) throw new Error('The injected tool was not bound.');
  return {
    gated,
    execute,
    setActiveModes: (modes: string[]) => {
      activeModes = modes;
    },
  };
}

describe('computer use remote MCP tool gate', () => {
  it('contributes no MCP tool when there is no Desktop-owned catalog', () => {
    const context = { services: { get: () => undefined } } as unknown as PoMcpPluginContext;
    expect(bindMcpTool(context, 'computer_state')).toBeUndefined();
  });

  it('checks live mode state for every call without hiding the cached tool', async () => {
    const test = fixture();

    expect(() => test.gated.execute('inactive', {}, undefined, undefined, {} as PoHeadlessExecutionContext)).toThrow(
      'Computer Use mode is inactive. Inactive Computer Use tools: computer_action, computer_exec, computer_state.',
    );
    expect(test.execute).not.toHaveBeenCalled();

    test.setActiveModes(['computer-use']);
    await expect(
      test.gated.execute('active', {}, undefined, undefined, {} as PoHeadlessExecutionContext),
    ).resolves.toMatchObject({ content: [{ text: 'observed' }] });
    expect(test.execute).toHaveBeenCalledOnce();

    test.setActiveModes([]);
    expect(() =>
      test.gated.execute('inactive-again', {}, undefined, undefined, {} as PoHeadlessExecutionContext),
    ).toThrow('Computer Use mode is inactive.');
    expect(test.execute).toHaveBeenCalledOnce();
  });
});
