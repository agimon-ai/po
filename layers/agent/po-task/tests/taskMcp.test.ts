import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_FS_SERVICE } from '@agimon-ai/po-core/platform';
import { PO_SERVER_HOST_SERVICE } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import { testPath } from './testPath';

const created = vi.hoisted(() => [] as unknown[]);
vi.mock('../src/services/taskStore', () => ({
  TaskStore: class {
    constructor(options: unknown) {
      created.push(options);
    }
    configureSession(): void {}
    async readAsync(): Promise<void> {}
  },
}));
vi.mock('../src/services/taskTool', () => ({
  createHeadlessTaskTool: () => ({
    name: 'task',
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: { action: 'list', tasks: [] } }),
  }),
}));

const { default: factory } = await import('../src/extensions/workspaces/sessions/(backend)/tool/task.mcp');

describe('remote MCP task tool', () => {
  it('uses the session filesystem and host home directory, like the session plugin', () => {
    const fileSystem = { kind: 'fs' };
    const services: Record<string, unknown> = {
      [PO_FS_SERVICE]: fileSystem,
      [PO_SERVER_HOST_SERVICE]: { context: { homeDirectory: '/home/person' } },
    };
    const context = {
      path: testPath,
      execution: { cwd: '/repo', environment: {}, sessionId: 's1' },
      services: { get: (name: string) => services[name] },
    } as unknown as PoMcpPluginContext;

    if (typeof factory !== 'function') throw new Error('task.mcp must build its tool per session');
    factory(context);

    expect(created).toEqual([expect.objectContaining({ fileSystem, homeDirectory: '/home/person' })]);
  });

  it('hands the widget the task details as structuredContent', async () => {
    const context = {
      path: testPath,
      execution: { cwd: '/repo', environment: {}, sessionId: 's1' },
      services: { get: () => undefined },
    } as unknown as PoMcpPluginContext;
    if (typeof factory !== 'function') throw new Error('task.mcp must build its tool per session');
    const tool = factory(context) as unknown as { execute: (...args: unknown[]) => Promise<unknown> };
    await expect(tool.execute('call', { action: 'list' })).resolves.toMatchObject({
      structuredContent: { action: 'list', tasks: [] },
    });
  });
});
