import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type PoHeadlessSelection,
} from '../../../../../src/exports/headless';
import type { PoServerBundleEntry } from '../../../../../src/exports/serverPlugin';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { defineServiceContract } from '../../../../../src/schemas/serverScope';
import { bindGenerationContext } from '../../../../../src/server/generationGate';
import { generationContext, makeGenerationGate } from '../../../../../src/server/generationGate';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { HeadlessHost } from '../../../../../src/systems/main/adapters/headlessHost';
import { headlessPlugin, scopePlugin } from '../../../../support/effectPlugin';

const declaration: PoServerBundleEntry = {
  packageName: '@test/restrictions',
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: true,
  owners: [{ preset: 'development', layer: 'default' }],
};

async function createHost(options?: {
  allowedTools?: (selection: PoHeadlessSelection) => readonly string[] | undefined;
  register?: (host: PoHeadlessHostService) => void;
  secondOwner?: (host: PoHeadlessHostService) => void;
}) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const secondDeclaration = { ...declaration, packageName: '@test/second-owner' };
  const selection: PoHeadlessSelection = {
    preset: 'development',
    activeLayers: [],
    domains: [],
    state: { mode: ['help'] },
  };
  const host = new HeadlessHost(root, {
    candidates: options?.secondOwner ? [declaration, secondDeclaration] : [declaration],
    selection,
    context: (current) => ({ selection: current }) as never,
    allowedTools: options?.allowedTools,
    applyTools: () => undefined,
    applyResources: () => undefined,
    onError: vi.fn(),
  });
  let service: PoHeadlessHostService | undefined;
  await root.bind(PoHeadlessHost, host);
  await root.install([
    {
      declaration,
      plugin: headlessPlugin(declaration.packageName, (owned) => {
        service = owned;
        owned.registerTool({
          name: 'mcp_test_server',
          description: 'Manage test MCP servers.',
          parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        });
        options?.register?.(owned);
      }),
    },
  ]);
  const secondOwner = options?.secondOwner;
  if (secondOwner) {
    await root.install([
      { declaration: secondDeclaration, plugin: headlessPlugin(secondDeclaration.packageName, secondOwner) },
    ]);
  }
  host.setAvailableSources([declaration.packageName, secondDeclaration.packageName]);
  await host.select({});
  return { root, host, service: service! };
}

const metadata = defineServiceContract<{ description: string }>('test/metadata', { scope: 'session' });

it('inspects dynamic tool descriptions without allowing stale request dispatch', async () => {
  const { root, host, service } = await createHost();
  try {
    await root.install([
      scopePlugin('metadata-provider', async (scope) => {
        await scope.provide(metadata, { description: 'Live metadata' });
      }),
    ]);
    service.registerTool({
      name: 'dynamic_tool',
      get description() {
        return root.resolve(metadata)!.description;
      },
      parameters: Type.Object({}),
      execute: async () => ({ content: [] }),
    });
    await host.select({});
    const lease = makeGenerationGate().admitRequest()!;
    const stale = lease.run(() => generationContext.current())!;
    lease.release();
    generationContext.run(stale, () => {
      expect(host.inspectCapabilities().capabilities).toContainEqual(
        expect.objectContaining({ name: 'dynamic_tool', description: 'Live metadata' }),
      );
      expect(() => root.resolve(metadata)).toThrow(
        "Stale request context cannot resolve 'test/metadata' after handoff.",
      );
    });
  } finally {
    await root.dispose();
  }
});

it('detaches non-leased followers from the request on initial attachment and rebinding', async () => {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const lease = makeGenerationGate().admitRequest()!;
  try {
    const unbind = await root.bind(metadata, { description: 'First' });
    const contexts: unknown[] = [];
    await lease.run(async () => {
      const stop = root.follow(metadata, () => {
        contexts.push(generationContext.current());
      });
      await unbind();
      await root.bind(metadata, { description: 'Second' });
      stop();
    });
    expect(contexts).toEqual([undefined, undefined]);
  } finally {
    lease.release();
    await root.dispose();
  }
});

describe('HeadlessHost capability restriction reasons', () => {
  it('reports descriptions for active and inactive tools and each owner of a shadowed skill', async () => {
    const { root, host } = await createHost({
      register(service) {
        service.registerTool({
          name: 'plan_tool',
          description: 'Only available in Plan mode.',
          when: { state: { mode: 'plan' } },
          parameters: Type.Object({}),
          execute: async () => ({ content: [] }),
        });
        service.registerResource({
          name: 'shared',
          kind: 'skill',
          description: 'First description.',
          path: '/first/SKILL.md',
          read: () => 'First skill.',
        });
      },
      secondOwner(service) {
        service.registerResource({
          name: 'shared',
          kind: 'skill',
          description: 'Second description.',
          path: '/second/SKILL.md',
          read: () => 'Second skill.',
        });
      },
    });
    try {
      expect(host.inspectCapabilities().capabilities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'mcp_test_server', active: true, description: 'Manage test MCP servers.' }),
          expect.objectContaining({
            name: 'plan_tool',
            reason: 'inactive',
            description: 'Only available in Plan mode.',
          }),
          expect.objectContaining({
            name: 'shared',
            source: declaration.packageName,
            reason: 'shadowed',
            description: 'First description.',
          }),
          expect.objectContaining({
            name: 'shared',
            source: '@test/second-owner',
            active: true,
            description: 'Second description.',
          }),
        ]),
      );
    } finally {
      await root.dispose();
    }
  });
  it('emits superseded when only active reason: superseded restrictions exclude a tool', async () => {
    const { root, host, service } = await createHost({
      register(hostService) {
        hostService.registerToolRestriction({ excludedTools: ['mcp_test_server'], reason: 'superseded' });
        // Inactive regular restriction must not override the active superseded reason.
        hostService.registerToolRestriction({
          when: { state: { mode: 'plan' } },
          excludedTools: ['mcp_test_server'],
        });
      },
    });
    try {
      const capability = host.inspectCapabilities().capabilities.find(({ name }) => name === 'mcp_test_server');
      expect(capability).toMatchObject({ active: false, discoverable: false, reason: 'superseded' });

      // Adding a regular restriction alongside the superseded one switches the reason to restricted.
      const regular = service.registerToolRestriction({ excludedTools: ['mcp_test_server'] });
      await host.select({});
      expect(host.inspectCapabilities().capabilities.find(({ name }) => name === 'mcp_test_server')).toMatchObject({
        active: false,
        discoverable: false,
        reason: 'restricted',
      });

      // Disposing the regular restriction restores superseded.
      regular.dispose();
      await host.select({});
      expect(host.inspectCapabilities().capabilities.find(({ name }) => name === 'mcp_test_server')).toMatchObject({
        active: false,
        discoverable: false,
        reason: 'superseded',
      });
    } finally {
      await root.dispose();
    }
  });

  it('emits restricted when a restriction allowedTools ceiling also blocks a superseded tool', async () => {
    const { root, host } = await createHost({
      register(hostService) {
        hostService.registerToolRestriction({ excludedTools: ['mcp_test_server'], reason: 'superseded' });
        hostService.registerToolRestriction({ allowedTools: ['other_tool'] });
      },
    });
    try {
      expect(host.inspectCapabilities().capabilities.find(({ name }) => name === 'mcp_test_server')).toMatchObject({
        active: false,
        discoverable: false,
        reason: 'restricted',
      });
    } finally {
      await root.dispose();
    }
  });

  it('emits restricted when host-level allowedTools blocks a superseded tool', async () => {
    const { root, host } = await createHost({
      allowedTools: () => ['other_tool'],
      register(hostService) {
        hostService.registerToolRestriction({ excludedTools: ['mcp_test_server'], reason: 'superseded' });
      },
    });
    try {
      expect(host.inspectCapabilities().capabilities.find(({ name }) => name === 'mcp_test_server')).toMatchObject({
        active: false,
        discoverable: false,
        reason: 'restricted',
      });
    } finally {
      await root.dispose();
    }
  });

  it('re-applies tools when an activity registers a tool restriction during initial select', async () => {
    const { root, host } = await createHost({
      register(hostService) {
        hostService.registerActivity({
          name: 'supersede-during-start',
          start() {
            const restriction = hostService.registerToolRestriction({
              excludedTools: ['mcp_test_server'],
              reason: 'superseded',
            });
            return () => restriction.dispose();
          },
        });
      },
    });
    try {
      expect(host.inspectCapabilities().capabilities.find(({ name }) => name === 'mcp_test_server')).toMatchObject({
        active: false,
        discoverable: false,
        reason: 'superseded',
      });
    } finally {
      await root.dispose();
    }
  });
});
