import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { describe, expect, it, vi } from 'vitest';

import mcpBash from '../../../src/extensions/workspaces/sessions/(backend)/tool/bash.mcp';
import { createHeadlessBashTool } from '../../../src/services/headless';

const execution = {
  cwd: '/repo',
  repoRoot: '/repo',
  sessionId: 'mcp-session',
  environment: {},
  selection: { preset: 'copilot', activeLayers: ['runner'], domains: [], state: {} },
  client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
  session: {
    entries: () => [],
    appendCustomEntry: vi.fn(),
    prompt: vi.fn(),
    abort: vi.fn(),
    compact: vi.fn(),
    activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
  },
  shutdown: vi.fn(),
} as unknown as PoHeadlessExecutionContext;

const completed = { content: [{ type: 'text' as const, text: '/repo' }] };

function factory(context: PoMcpPluginContext) {
  return (mcpBash as (context: PoMcpPluginContext) => ReturnType<typeof createHeadlessBashTool>)(context);
}

function servicesFor(tool: ReturnType<typeof createHeadlessBashTool>): PoMcpPluginContext['services'] {
  return { get: <T>() => ({ remoteTool: tool }) as unknown as T };
}

describe('MCP Bash adapter', () => {
  it('uses the session-owned runner tool', async () => {
    const run = vi.fn(async () => completed);
    const ownedTool = createHeadlessBashTool(run, {});
    const controller = new AbortController();
    const tool = factory({
      execution,
      services: servicesFor(ownedTool),
      selection: { read: () => execution.selection, change: vi.fn() },
      signal: controller.signal,
      refresh: () => {},
      loadContext: () => {
        throw new Error('Not used by this test.');
      },
    });

    await tool.execute('call', { command: ['pwd'] }, undefined, undefined, execution);

    expect(run).toHaveBeenCalledWith({ command: ['pwd'] }, execution, 'call', expect.any(AbortSignal), undefined);
  });

  it('tells the remote caller to poll a promoted runner', async () => {
    const run = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'running' }],
      details: { promoted: true, id: 'sequence-7' },
    }));
    const tool = factory({
      execution,
      services: servicesFor(createHeadlessBashTool(run, {})),
      selection: { read: () => execution.selection, change: vi.fn() },
      signal: new AbortController().signal,
      refresh: () => {},
      loadContext: () => {
        throw new Error('Not used by this test.');
      },
    });

    const result = await tool.execute('call', { command: ['make'], background: true }, undefined, undefined, execution);

    expect(result.content.at(-1)).toEqual({
      type: 'text',
      text: expect.stringContaining('`po-runner status sequence-7`'),
    });
    expect(JSON.stringify(result.content)).toContain('`po-runner logs sequence-7 --lines 100`');
    expect(tool.description).toContain('Do not pipe or redirect');
  });

  it('rejects calls after the MCP surface has closed', async () => {
    const controller = new AbortController();
    controller.abort();
    const tool = factory({
      execution,
      services: servicesFor(createHeadlessBashTool(vi.fn(), {})),
      selection: { read: () => execution.selection, change: vi.fn() },
      signal: controller.signal,
      refresh: () => {},
      loadContext: () => {
        throw new Error('Not used by this test.');
      },
    });

    await expect(tool.execute('call', { command: ['pwd'] }, undefined, undefined, execution)).rejects.toThrow(
      'Operation aborted',
    );
  });

  it('fails before launching when the runner session service is unavailable', () => {
    expect(() =>
      factory({
        execution,
        services: { get: <T>() => undefined as T | undefined },
        selection: { read: () => execution.selection, change: vi.fn() },
        signal: new AbortController().signal,
        refresh: () => {},
        loadContext: () => {
          throw new Error('Not used by this test.');
        },
      }),
    ).toThrow('Runner session service is unavailable.');
  });
});
