import { PO_HOST_RUNTIME_SERVICE, type PoHostRuntimeService } from '@agimon-ai/po-contract';
import { PoHeadlessHost, type PoHeadlessHostService, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import {
  defineServiceContract,
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';

const PO_HOST_RUNTIME_CONTRACT = defineServiceContract<PoHostRuntimeService>()(PO_HOST_RUNTIME_SERVICE, {
  scope: 'host',
  description: 'Expose the runtime and its admitted host resources.',
});
const scopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

describe('native grep ownership', () => {
  it('registers one native owner per session and releases each independently', async () => {
    const mount = async () => {
      // Each session mounts on its own scope below a host scope that binds the filesystem.
      const hub = await PoServerScope.open('host');
      scopes.push(hub);
      await hub.bind(PO_FS_CONTRACT, new NodeExecutionEnv({ cwd: process.cwd() }));
      await hub.bind(PO_HOST_CRYPTO_CONTRACT, createNodePlatform().hostCrypto);
      await hub.bind(PO_HOST_RUNTIME_CONTRACT, {
        kind: 'node',
        spawnExtendedProcess: createNodePlatform().spawnExtendedProcess,
        environment: process.env,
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
    expect(first.tools.map((tool) => tool.name)).toEqual(['grep']);
    expect(second.tools.map((tool) => tool.name)).toEqual(['grep']);
    await first.cleanup?.();
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(second.dispose).not.toHaveBeenCalled();
    await second.cleanup?.();
    expect(second.dispose).toHaveBeenCalledOnce();
  });
});
