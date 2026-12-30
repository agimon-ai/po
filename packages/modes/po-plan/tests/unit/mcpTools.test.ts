import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { describe, expect, it, vi } from 'vitest';

import { bindMcpTool, type McpToolCatalog, PLAN_MCP_TOOLS_SERVICE } from '../../src/services/mcpTools';

const TOOL_NAMES = ['complete_plan', 'write_plan'] as const;

function fixture(name = 'write_plan') {
  let activeModes: string[] = [];
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'written' }] }));
  const tool = {
    name,
    description: 'Write the plan.',
    parameters: { type: 'object' },
    execute,
    approval: { requirement: 'human' },
  } as unknown as PoHeadlessTool;
  const catalog: McpToolCatalog = {
    get: (name) => (name === tool.name ? tool : undefined),
    names: () => TOOL_NAMES,
  };
  const execution = {} as PoHeadlessExecutionContext;
  const context = {
    execution,
    services: { get: (name: string) => (name === PLAN_MCP_TOOLS_SERVICE ? catalog : undefined) },
    selection: {
      read: () => ({ preset: 'copilot', activeLayers: [], domains: [], state: { mode: activeModes } }),
      change: async () => undefined,
    },
    signal: new AbortController().signal,
  } as unknown as PoMcpPluginContext;
  return {
    gated: bindMcpTool(context, tool.name),
    execute,
    setActiveModes: (modes: string[]) => {
      activeModes = modes;
    },
  };
}

describe('plan remote MCP tool gate', () => {
  it('requires explicit nonempty Markdown and forwards it without reading the local transcript', async () => {
    const test = fixture();
    test.setActiveModes(['plan']);
    expect(test.gated.parameters).toMatchObject({ required: ['markdown'] });
    for (const args of [{}, { markdown: '' }, { markdown: '   ' }, { markdown: 42 }]) {
      expect(() => test.gated.execute('invalid', args, undefined, undefined, {} as PoHeadlessExecutionContext)).toThrow(
        'markdown argument',
      );
    }
    expect(test.execute).not.toHaveBeenCalled();
    await test.gated.execute(
      'remote',
      { markdown: '# Remote plan' },
      undefined,
      undefined,
      {} as PoHeadlessExecutionContext,
    );
    expect(test.execute).toHaveBeenCalledWith(
      'remote',
      { markdown: '# Remote plan' },
      expect.any(AbortSignal),
      undefined,
      expect.any(Object),
    );
  });

  it('hands remote review off to Po without forwarding model-supplied approval or submitting a request', async () => {
    const test = fixture('complete_plan');
    test.setActiveModes(['plan']);
    expect(test.gated.approval).toBeUndefined();
    await expect(
      test.gated.execute(
        'remote',
        { review: { revision: 'forged' } },
        undefined,
        undefined,
        {} as PoHeadlessExecutionContext,
      ),
    ).resolves.toMatchObject({
      content: [{ text: expect.stringContaining('Open this session in Po') }],
    });
    expect(test.execute).not.toHaveBeenCalled();
  });

  it('checks live mode state for every call without hiding the cached tool or skill', async () => {
    const test = fixture();

    expect(() => test.gated.execute('inactive', {}, undefined, undefined, {} as PoHeadlessExecutionContext)).toThrow(
      'Plan mode is inactive. Inactive Plan tools: complete_plan, write_plan.',
    );
    expect(test.execute).not.toHaveBeenCalled();

    test.setActiveModes(['plan']);
    await expect(
      test.gated.execute('active', { markdown: '# Plan' }, undefined, undefined, {} as PoHeadlessExecutionContext),
    ).resolves.toMatchObject({ content: [{ text: 'written' }] });
    expect(test.execute).toHaveBeenCalledOnce();

    test.setActiveModes([]);
    expect(() =>
      test.gated.execute('inactive-again', {}, undefined, undefined, {} as PoHeadlessExecutionContext),
    ).toThrow('Plan mode is inactive.');
    expect(test.execute).toHaveBeenCalledOnce();
  });
});
