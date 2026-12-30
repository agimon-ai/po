import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '@agimon-ai/po-core/contextContributions';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { vi } from 'vitest';

import guidancePlugin from '../../../../../layers/platform/po-model-guidance/dist/extensions/server.mjs';
import { headlessPlugin } from '../helpers/effectPlugin.js';

export async function openClaudeBridgeHost(
  root: string,
  streamSimple: Models['streamSimple'],
  pressure = false,
  selected?: Pick<Model<Api>, 'provider' | 'api' | 'id' | 'name' | 'reasoning'>,
): Promise<{
  runtime: Awaited<ReturnType<typeof createHeadlessSessionHost>>['runtime'];
  setPlan: (active: boolean) => Promise<void>;
  updateTask: (id: number, status: 'pending' | 'in_progress' | 'completed') => Promise<void>;
  state: { notice: string };
  removeNotice: () => void;
  dispose: () => Promise<void>;
}> {
  const model: Model<Api> = {
    provider: 'claude-bridge',
    api: 'claude-bridge',
    id: 'claude-haiku-4-5',
    name: 'Haiku',
    baseUrl: 'https://test.invalid',
    input: ['text'],
    reasoning: false,
    ...selected,
    contextWindow: 200000,
    maxTokens: 256,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const registry = {
    getAuth: vi.fn(),
    registerProvider: vi.fn(),
    getModel: () => model,
    getModels: () => [model],
    getAvailable: async () => [model],
    streamSimple,
    completeSimple: ((requested, context, options) =>
      streamSimple(requested, context, options).result()) satisfies Models['completeSimple'],
  };
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(registry as unknown as ModelRuntime);
  vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory());
  const declaration = {
    packageName: '@test/bridge',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session' as const],
    required: true,
    owners: [{ preset: 'development', layer: 'tools' }],
  };
  const plugins = [guidancePlugin];
  if (pressure)
    plugins.push(
      (await import('@agimon-ai/po-mode/extensions/server')).default,
      (await import('../../../../modes/po-plan/dist/extensions/server.mjs')).default,
      (await import('../../../../../layers/agent/po-task/dist/extensions/server.mjs')).default,
    );
  const extras = plugins.map((plugin) => ({
    declaration: { ...declaration, packageName: plugin.name },
    plugin,
    retained: true as const,
    initiallyEligible: true,
  }));
  const home = join(root, 'home');
  mkdirSync(join(home, '.po'), { recursive: true });
  writeFileSync(
    join(home, '.po', 'model-guidance.yaml'),
    JSON.stringify({ modelGuidance: { [model.id]: `Follow synthetic ${model.name} guidance.` } }),
  );
  const state = { notice: 'Synthetic notice one' };
  let removeNotice!: () => void;
  const plugin = headlessPlugin(declaration.packageName, (host, scope) => {
    const registration = scope.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT)!.register({
      source: 'bridge',
      id: 'status',
      label: 'Status',
      order: 1,
      snapshot: () => undefined,
      unstable_prompt: () => state.notice,
    });
    removeNotice = () => registration.dispose();
    host.registerResource({ name: 'policy', kind: 'context', read: () => 'Always respect synthetic permissions.' });
    for (const name of ['check_status', 'list_status']) {
      host.registerTool({
        name,
        description: 'Read synthetic status',
        parameters: Type.Object({ key: Type.String() }),
        execute: async () => ({ content: [{ type: 'text', text: 'synthetic result' }] }),
      });
    }
    return removeNotice;
  });
  const shared = {
    platform: createNodePlatform({ sessionsRoot: root, homeDirectory: home }),
    cwd: root,
    sessionId: 'bridge-host',
    environment: { HOME: home },
  };
  const session = await createHeadlessSessionHost({
    ...shared,
    repoRoot: root,
    sessionName: 'Bridge',
    piExtensions: false,
    launch: { provider: model.provider, model: model.id },
    candidates: [...extras.map((item) => item.declaration), declaration],
    selection: { preset: 'development', activeLayers: ['tools'], domains: [], state: { mode: [] } },
  });
  try {
    if (pressure)
      session.onPresentationFrame((frame) => {
        if (
          frame.type === 'extension_ui_request' &&
          frame.method === 'select' &&
          Array.isArray(frame.options) &&
          frame.options.includes('Normal')
        )
          session.respondToExtensionUi({ type: 'extension_ui_response', id: frame.id, value: 'Normal' });
      });
    const apis = await serveSessionApis({
      ...shared,
      hubToken: 'test',
      // This headless fixture has no dashboard subscribers.
      mountChannel: () => ({ mounted: true, dispose: () => undefined }),
      apis: [],
      packages: [...extras, { declaration, plugin, retained: true as const, initiallyEligible: true }],
      directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
      preparePackages: async (scope) => {
        for (const item of extras) scope.admitStaticParticipant(item.declaration, item.plugin);
        await session.preparePackages(scope);
      },
      activatePackages: session.activatePackages,
      canDispatch: session.canDispatch,
      onNotice: vi.fn(),
    });
    return {
      runtime: session.runtime,
      async setPlan(active) {
        await session.runtime.prompt('/mode plan ' + (active ? 'activate' : 'deactivate'));
        if (Boolean(session.host?.context.selection.state?.['mode']?.includes('plan')) !== active)
          throw new Error('Plan switch failed');
      },
      async updateTask(id, status) {
        const surface = session.toolSurface.readSurface();
        const result = await session.toolSurface.invokeTool({
          revision: surface.revision,
          name: 'task',
          arguments: {
            action: 'upsert',
            tasks: [status === 'pending' ? { subject: 'Synthetic inventory batch ' + id } : { id, status }],
          },
        });
        if (!JSON.stringify(result).includes('Updated') && !JSON.stringify(result).includes('Created'))
          throw new Error(JSON.stringify(result).slice(0, 400));
      },
      state,
      removeNotice,
      async dispose() {
        await session.dispose();
        await apis.close();
      },
    };
  } catch (error) {
    await session.dispose();
    throw error;
  }
}
