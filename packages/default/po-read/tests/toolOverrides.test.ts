import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';

const scopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

describe('native read ownership', () => {
  it('registers one native owner per session and releases each independently', async () => {
    const mount = async () => {
      // Each session mounts on its own scope below a host scope that serves the real Node platform.
      const hub = await PoServerScope.open('host');
      scopes.push(hub);
      await hub.serve({
        host: { scope: 'host', context: { cwd: process.cwd() } } as PoServerHostService,
        platform: createNodePlatform(),
      });
      const scope = await PoServerScope.open('session', hub);
      const dispose = vi.fn();
      const tools: PoHeadlessTool[] = [];
      const registerTool = vi.fn((tool: PoHeadlessTool) => {
        tools.push(tool);
        return { dispose };
      });
      await scope.bind(PoHeadlessHost, { registerTool } as unknown as PoHeadlessHostService);
      await scope.install([serverPlugin]);
      const cleanup = () => scope.dispose();
      return { tools, registerTool, dispose, cleanup };
    };
    const first = await mount();
    const second = await mount();
    expect(first.registerTool).toHaveBeenCalledOnce();
    expect(second.registerTool).toHaveBeenCalledOnce();
    expect(first.tools.map((tool) => tool.name)).toEqual(['read']);
    expect(second.tools.map((tool) => tool.name)).toEqual(['read']);
    const execute = first.tools[0]!.execute;
    const context = { cwd: process.cwd() } as PoHeadlessExecutionContext;
    await expect(execute('read', { path: import.meta.filename }, undefined, undefined, context)).resolves.toMatchObject(
      {
        content: [{ type: 'text', text: expect.stringContaining('native read ownership') }],
      },
    );
    await expect(
      execute('read', { path: import.meta.filename, offset: 100_000 }, undefined, undefined, context),
    ).rejects.toThrow('beyond end of file');
    await first.cleanup?.();
    await expect(execute('read', { path: import.meta.filename }, undefined, undefined, context)).rejects.toMatchObject({
      name: 'PoProtocolError',
      code: 'reloading',
    });
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(second.dispose).not.toHaveBeenCalled();
    await second.cleanup?.();
    expect(second.dispose).toHaveBeenCalledOnce();
  });
});
