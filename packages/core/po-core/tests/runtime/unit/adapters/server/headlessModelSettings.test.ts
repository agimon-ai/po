import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { createHeadlessSessionHost } from '../../../../../src/systems/main/adapters/headlessSessionHost';

it.each(['config', 'cli'] as const)(
  'uses the %s model and preserves a selected model through prompts and reopening',
  async (scope) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-model-settings-'));
    const agentDir = path.join(root, 'agent');
    const cwd = path.join(root, 'project');
    fs.mkdirSync(agentDir);
    fs.mkdirSync(path.join(cwd, '.pi'), { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    fs.writeFileSync(path.join(agentDir, 'auth.json'), '{"openai-codex":{"type":"api_key","key":"fixture"}}');
    // Pi's settings files no longer choose the model: only the host config does.
    fs.writeFileSync(
      path.join(agentDir, 'settings.json'),
      JSON.stringify({ defaultProvider: 'test-provider', defaultModel: 'fallback' }),
    );
    fs.writeFileSync(path.join(cwd, '.pi', 'settings.json'), JSON.stringify({ defaultModel: 'fallback' }));
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
    const models: Model<Api>[] = ['first', 'fallback', 'config', 'cli', 'selected'].map((id) => ({
      id,
      name: id,
      provider: 'test-provider',
      api: 'test-api',
      baseUrl: 'http://localhost',
      reasoning: true,
      input: ['text'],
      contextWindow: 65536,
      maxTokens: 128,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }));
    const streamSimple = vi.fn((model: Model<Api>) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        stopReason: 'stop',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    });
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      registerProvider: vi.fn(),
      getModel: (provider: string, id: string) =>
        models.find((model) => model.provider === provider && model.id === id),
      getModels: () => models,
      getAvailable: async () => models,
      streamSimple,
    } as unknown as ModelRuntime);
    const platform = createNodePlatform({ sessionsRoot: path.join(root, 'sessions') });
    const options = {
      platform,
      cwd,
      repoRoot: cwd,
      sessionId: 'model-settings',
      sessionName: 'Model settings',
      ...(scope === 'cli' ? { launch: { provider: 'test-provider', model: 'cli', thinking: 'low' as const } } : {}),
      modelSettings: { default: 'test-provider/config', thinking: 'high' as const },
      environment: {},
      candidates: [],
      piExtensions: false,
      selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
    };
    const hostScope = await PoServerScope.open('host');
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
    const context = await PoServerScope.open('session', hostScope);
    let session: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
    try {
      session = await createHeadlessSessionHost(options);
      expect(ModelRuntime.create).toHaveBeenCalledWith({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
        refreshOnCreate: false,
      });
      await expect(session.runtime.readState()).resolves.toMatchObject({
        model: { provider: 'test-provider', id: scope },
        thinkingLevel: scope === 'config' ? 'high' : 'low',
      });
      await session.preparePackages(context);
      await session.activatePackages([]);
      await session.runtime.prompt('first message');
      expect(streamSimple.mock.calls.at(-1)?.[0].id).toBe(scope);
      await session.runtime.setModel({ provider: 'test-provider', id: 'selected' });
      await session.runtime.prompt('second message');
      expect(streamSimple.mock.calls.at(-1)?.[0].id).toBe('selected');
      await expect(session.runtime.readState()).resolves.toMatchObject({ model: { id: 'selected' } });
      await session.dispose();
      session = await createHeadlessSessionHost(options);
      await expect(session.runtime.readState()).resolves.toMatchObject({ model: { id: 'selected' } });
    } finally {
      await session?.dispose();
      await context.dispose();
      await hostScope.dispose();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
