import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readPresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import { PO_EXTENSIONS_STATE, sessionExtensionReceipt } from '@agimon-ai/po-core/headless';
import type { LoadedMcpPlugin } from '@agimon-ai/po-core/mcpFacet';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope, type PoServerBundleEntry } from '@agimon-ai/po-core/serverPlugin';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, expect, it, vi } from 'vitest';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

const extension = (contentRevision: string): PoServerBundleEntry => ({
  packageName: 'blue',
  entry: './server.ts',
  module: './server.mjs',
  scopes: ['session'],
  required: false,
  owners: [{ preset: 'other', layer: 'blue' }],
  contentRevision,
});

async function open(id: string, onTool?: () => Promise<void>, lazy = false, approved = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-reactive-'));
  const cwd = path.join(root, 'repo');
  const file = path.join(cwd, '.po', 'presets.yaml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (layer?: string) =>
    fs.writeFileSync(
      file,
      JSON.stringify({
        preset: { main: layer ? [layer] : [], other: ['blue'] },
        layers: { red: { packages: [] }, blue: { packages: [] } },
      }),
    );
  write('red');
  const platform = createNodePlatform({ sessionsRoot: path.join(root, 'sessions') });
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
  const scope = await PoServerScope.open('session', hostScope);
  cleanup.push(async () => {
    await scope.dispose();
    await hostScope.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const model = {
    provider: 'broker',
    id: 'test',
    name: 'Test',
    api: 'test',
    baseUrl: 'https://test.invalid',
    input: ['text'],
    contextWindow: 65536,
    maxTokens: 128,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const registerProvider = vi.fn();
  const sharedRegister = vi.fn();
  const unregisterProvider = vi.fn();
  const privateRegistry = {
    getAuth: vi.fn(),
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: () => model,
    getRegisteredNativeProvider: () => undefined,
    registerProvider,
    unregisterProvider,
    getRegisteredProviderConfig: () => (lazy ? { baseUrl: 'https://original.invalid' } : undefined),
  };
  const dependencies = {
    agentDir: root,
    projectContextFiles: [],
    modelRuntime: privateRegistry as unknown as ModelRuntime,
    resolveModel: async () => ({ model: model as ReturnType<ModelRuntime['getModels']>[number] }),
  };
  const detachProviders = vi.fn(async () => dependencies);
  if (!lazy) vi.spyOn(ModelRuntime, 'create').mockResolvedValueOnce(dependencies.modelRuntime);
  const environment = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') };
  let selected = 'red';
  const session = await createHeadlessSessionHost({
    platform,
    cwd,
    repoRoot: cwd,
    sessionId: id,
    sessionName: id,
    environment,
    piExtensions: false,
    ...(lazy
      ? {
          modelDependencies: async () => ({
            ...dependencies,
            modelRuntime: { ...privateRegistry, registerProvider: sharedRegister } as unknown as ModelRuntime,
            detachProviders,
          }),
        }
      : {}),
    candidates: approved ? [extension('r1')] : [],
    extensionLayers: () => ['blue'],
    selection: {
      preset: 'main',
      activeLayers: ['red'],
      domains: [],
      ...(approved && {
        state: {
          [PO_EXTENSIONS_STATE]: [
            sessionExtensionReceipt({ layer: 'blue', packages: [{ packageName: 'blue', contentRevision: 'r1' }] }),
          ],
        },
      }),
    },
    async resolveSelection(requested) {
      const layers = resolveLayers(
        await readPresetsConfig(platform.env(cwd), cwd, BACKGROUND_CONTEXT, {
          homeDirectory: root,
          environment: environment,
          path,
        }),
        requested.preset,
      );
      // The fixture's profile and domain select a package layer just like a preset.
      const activeLayers = requested.profile === 'blue' || requested.domains.includes('blue') ? ['blue'] : layers;
      selected = activeLayers[0]!;
      return { ...requested, activeLayers };
    },
    providerOverrides: () =>
      lazy && selected !== 'blue' ? [] : [{ name: 'broker', baseUrl: `https://${id}-${selected}.invalid` }],
    mcpPlugins: ['red', 'blue'].map<LoadedMcpPlugin>((layer) => ({
      declaration: {
        packageName: layer,
        entry: './mcp.mjs',
        module: './mcp.mjs',
        sha256: '0'.repeat(64),
        owners: ['main', 'other'].map((preset) => ({ preset, layer })),
      },
      plugin: {
        name: layer,
        session: ({ selection }) => ({
          tools: selection.read().state?.mode?.includes('quiet')
            ? []
            : [
                {
                  name: `${id}_${layer}`,
                  description: layer,
                  parameters: Type.Object({}),
                  execute: async () => {
                    await onTool?.();
                    return { content: [{ type: 'text', text: layer }] };
                  },
                },
              ],
        }),
      },
    })),
  });
  cleanup.push(async () => session.dispose());
  await session.preparePackages(scope);
  await session.activatePackages([]);
  return {
    file,
    write,
    sharedRegister,
    detachProviders,
    unregisterProvider,
    rebuild: (revision: string) =>
      session.runtime.runAtToolBoundary(() => session.reloadPackages!([extension(revision)], ['blue'])),
    inherit: (inherited: { preset: string; profile: string; domains: string[] }) =>
      session.runtime.runAtToolBoundary(() => session.host!.inheritSelection(inherited)),
    replaceMcp: (mcpPlugins: LoadedMcpPlugin[]) =>
      session.runtime.runAtToolBoundary(() =>
        session.reloadPackages!([], [], { mcpPlugins, refresh: ['preset', 'domains', 'profile'] }),
      ),
    revision: () => session.mcpSurface.readSurface().revision,
    invoke: (name: string, revision = session.mcpSurface.readSurface().revision) =>
      session.mcpSurface.invokeTool({ revision, name, arguments: {} }),
    tools: () => session.mcpSurface.readSurface().tools.map((tool) => tool.name),
    provider: () => registerProvider.mock.calls.findLast(([name]) => name === 'broker')?.[1]?.baseUrl,
    change: (change: Parameters<NonNullable<typeof session.host>['changeSelection']>[0]) =>
      session.host!.changeSelection(change, { atToolBoundary: true }),
    refresh: () => session.runtime.runAtToolBoundary(() => session.refreshSelection!(['preset'])),
  };
}

it.each(['preset', 'profile', 'domains', 'mode'] as const)(
  'reconciles %s without restarting or changing the other workspace',
  async (axis) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = vi.fn(() => held);
    const a = await open('first', started);
    const b = await open('second');
    const toggle = (on: boolean) => {
      if (axis === 'mode') return a.change({ axis: 'state', key: 'mode', values: on ? ['quiet'] : [] });
      if (axis === 'domains') return a.change({ axis, domains: on ? ['blue'] : [] });
      if (axis === 'profile') return a.change({ axis, profile: on ? 'blue' : undefined });
      return a.change({ axis, preset: on ? 'other' : 'main' });
    };
    expect(a.tools()).toEqual(['first_red']);
    expect(a.provider()).toBe('https://first-red.invalid');
    const tool = a.invoke('first_red');
    let pending: Promise<void>;
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
      pending = toggle(true);
      await b.refresh();
      expect(a.tools()).toEqual(['first_red']);
    } finally {
      release();
      await tool;
    }
    await pending;
    expect(a.tools()).toEqual(axis === 'mode' ? [] : ['first_blue']);
    await expect(a.invoke('first_red')).rejects.toThrow("Tool 'first_red' is not active");
    expect(started).toHaveBeenCalledOnce();
    expect.soft(a.provider()).toBe(axis === 'mode' ? 'https://first-red.invalid' : 'https://first-blue.invalid');
    expect(b.tools()).toEqual(['second_red']);
    expect(b.provider()).toBe('https://second-red.invalid');
    await toggle(false);
    expect(a.tools()).toEqual(['first_red']);
    await Promise.all([toggle(true), toggle(false)]);
    expect(a.tools()).toEqual(['first_red']);
    expect(a.provider()).toBe('https://first-red.invalid');
    expect(b.tools()).toEqual(['second_red']);
  },
);

it('replaces a same-name preset layer, rejects malformed YAML and recovers on repair', async () => {
  const a = await open('first');
  const b = await open('second');
  a.write();
  await a.refresh();
  expect(a.tools()).toEqual([]);
  await expect(a.invoke('first_red')).rejects.toThrow("Tool 'first_red' is not active");
  a.write('blue');
  await a.refresh();
  expect(a.tools()).toEqual(['first_blue']);
  const revision = a.revision();
  fs.writeFileSync(a.file, 'preset: [');
  await expect(a.refresh()).rejects.toThrow();
  expect(a.tools).toThrow('MCP capability preparation is not ready');
  await expect(a.invoke('first_blue', revision)).rejects.toThrow();
  expect(b.provider()).toBe('https://second-red.invalid');
  expect(b.tools()).toEqual(['second_red']);
  a.write('red');
  await a.refresh();
  expect(a.tools()).toEqual(['first_red']);
  await expect(a.invoke('first_red')).resolves.toBeDefined();
  await expect(a.invoke('first_blue')).rejects.toThrow("Tool 'first_blue' is not active");
});

it('keeps explicit selections local when the same defaults change in both workspaces', async () => {
  const a = await open('first');
  const b = await open('second');
  await a.change({ axis: 'preset', preset: 'main' });
  await a.change({ axis: 'profile', profile: 'red' });
  await a.change({ axis: 'domains', domains: ['red'] });
  const defaults = { preset: 'other', profile: 'blue', domains: ['blue'] };
  await Promise.all([a.inherit(defaults), b.inherit(defaults)]);
  expect(a.tools()).toEqual(['first_red']);
  expect(a.provider()).toBe('https://first-red.invalid');
  expect(b.tools()).toEqual(['second_blue']);
  expect(b.provider()).toBe('https://second-blue.invalid');
});

it('detaches a shared registry only on first override, restores the underlying provider and remounts MCP', async () => {
  const a = await open('lazy', undefined, true);
  expect(a.detachProviders).not.toHaveBeenCalled();
  await a.change({ axis: 'preset', preset: 'other' });
  expect(a.provider()).toBe('https://lazy-blue.invalid');
  await a.change({ axis: 'preset', preset: 'main' });
  expect(a.unregisterProvider).toHaveBeenCalledWith('broker');
  expect(a.provider()).toBe('https://original.invalid');
  await a.replaceMcp([]);
  expect(a.tools()).toEqual([]);
  await a.replaceMcp([
    {
      declaration: {
        packageName: 'replaced',
        entry: 'new',
        module: 'new',
        sha256: '1'.repeat(64),
        owners: [{ preset: 'main', layer: 'red' }],
      },
      plugin: {
        name: 'replaced',
        session: {
          tools: [
            { name: 'new', description: 'new', parameters: Type.Object({}), execute: async () => ({ content: [] }) },
          ],
        },
      },
    },
  ]);
  expect(a.tools()).toEqual(['new']);
  await a.change({ axis: 'preset', preset: 'other' });
  expect(a.tools()).toEqual([]);
  expect(a.provider()).toBe('https://lazy-blue.invalid');
  expect(a.detachProviders).toHaveBeenCalledOnce();
  expect(a.sharedRegister).not.toHaveBeenCalled();
});

it('withdraws an approved extra layer when its build changes without affecting another workspace', async () => {
  const a = await open('first', undefined, false, true);
  const b = await open('second', undefined, false, true);
  expect(a.tools()).toEqual(['first_red', 'first_blue']);
  await a.rebuild('r1');
  expect(a.tools()).toEqual(['first_red', 'first_blue']);
  await a.rebuild('r2');
  expect(a.tools()).toEqual(['first_red']);
  await expect(a.invoke('first_blue')).rejects.toThrow("Tool 'first_blue' is not active");
  expect(b.tools()).toEqual(['second_red', 'second_blue']);
});
