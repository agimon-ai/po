import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { describe, expect, it } from 'vitest';

import { PoHeadlessHost, type PoHeadlessTool } from '../../../../../src/exports/headless';
import type { PoServerBundleEntry } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';
import { headlessPlugin } from '../../../../support/effectPlugin';

/**
 * Phase 0 baseline: the cold winner when two packages register the same tool or command name.
 * Today the first registration wins, so the winner follows install order. Phase 3 makes it
 * timing-independent; any change to a legacy winner needs fresh approval.
 */
const entry = (packageName: string): PoServerBundleEntry => ({
  packageName,
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: false,
  owners: [{ preset: 'development', layer: 'default' }],
});

async function mount(order: readonly string[]) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  let applied: readonly PoHeadlessTool[] = [];
  const ran: string[] = [];
  const host = new HeadlessHost(root, {
    candidates: order.map(entry),
    selection: { preset: 'development', activeLayers: [], domains: [] },
    context: (selection) => ({ selection, sessionId: 'session-1' }) as never,
    applyTools: (tools) => {
      applied = tools;
    },
    applyResources: () => undefined,
  });
  await root.bind(PoHeadlessHost, host);
  for (const packageName of order)
    await root.install([
      {
        declaration: entry(packageName),
        plugin: headlessPlugin(packageName, (service) => {
          service.registerTool({
            name: 'shared',
            description: packageName,
            parameters: Type.Object({}),
            execute: async () => ({ content: [{ type: 'text', text: packageName }] }),
          });
          service.registerCommand({
            name: 'shared',
            description: packageName,
            execute: async () => void ran.push(packageName),
          });
          service.registerHook({ event: 'agent_settled', handle: () => undefined });
        }),
      },
    ]);
  host.setAvailableSources(order);
  await host.select({});
  return { host, applied: () => applied, ran };
}

describe('cold tool/command/hook precedence baseline', () => {
  it.each([
    [['@acme/a', '@acme/b'], '@acme/a'],
    [['@acme/b', '@acme/a'], '@acme/b'],
  ])('install order %j: %s wins tools and commands; every hook stays in order', async (order, winner) => {
    const { host, applied, ran } = await mount(order);

    const tools = applied().filter((tool) => tool.name === 'shared');
    expect(tools.map((tool) => tool.description)).toEqual([winner]);
    const result = await tools[0]!.execute('call-1', {}, undefined, undefined, {} as never);
    expect(result.content).toEqual([{ type: 'text', text: winner }]);

    expect(host.listCommands().filter((command) => command.name === 'shared')).toEqual([
      { name: 'shared', description: winner },
    ]);
    await host.dispatchCommand('shared', '');
    expect(ran).toEqual([winner]);

    expect(
      host
        .inspectLifecycle()
        .hooks.filter((hook) => hook.event === 'agent_settled')
        .map(({ source, order: position }) => [source, position]),
    ).toEqual(order.map((source, position) => [source, position]));
  });
});
