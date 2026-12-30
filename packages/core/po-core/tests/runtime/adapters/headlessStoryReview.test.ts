import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../src/schemas/hostServiceContracts';
import { PoServerScope } from '../../../src/server/serverScope';
import { createHeadlessSessionHost } from '../../../src/systems/main/adapters/headlessSessionHost';

const MiB = 1024 * 1024;
const frame = (bytes: number) => ({ mimeType: 'image/png', data: Buffer.alloc(bytes).toString('base64') });

it('enforces Story frame and output limits through the headless tool completion adapter', async ({
  onTestFinished,
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-story-adapter-'));
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'));
  const model: Model<Api> = {
    provider: 'test-provider',
    id: 'vision',
    name: 'Vision',
    api: 'test-api',
    baseUrl: 'https://example.invalid',
    input: ['text', 'image'],
    reasoning: false,
    contextWindow: 65536,
    maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const reference = model.provider + '/' + model.id;
  const response: AssistantMessage = {
    role: 'assistant',
    api: model.api,
    model: model.id,
    provider: model.provider,
    timestamp: Date.now(),
    content: [{ type: 'text', text: 'partial' }],
    stopReason: 'stop',
    usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { ...model.cost, total: 0 } },
  };
  const complete = vi.fn<ModelRuntime['complete']>().mockResolvedValue(response);
  const platform = createNodePlatform({ sessionsRoot: path.join(root, 'sessions') });
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
  const scope = await PoServerScope.open('session', hostScope);
  onTestFinished(async () => {
    await scope.dispose();
    await hostScope.dispose();
  });
  const host = await createHeadlessSessionHost({
    platform,
    cwd: root,
    repoRoot: root,
    sessionId: 'story-adapter',
    sessionName: 'Story adapter',
    environment: {},
    candidates: [],
    modelSettings: { default: reference },
    registerModelProviders: async (runtime) => {
      vi.spyOn(runtime, 'complete').mockImplementation(complete);
      runtime.registerProvider(model.provider, {
        api: model.api,
        baseUrl: model.baseUrl,
        apiKey: 'test-key',
        models: [model, { ...model, id: 'limited', maxTokens: 8192 }],
      });
    },
    mcpPlugins: [],
    piExtensions: false,
    selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: [] } },
  });
  onTestFinished(() => host.dispose());
  await host.preparePackages(scope);
  await host.activatePackages([]);
  const auxiliary = host.host!.context.toolCompletion!;
  const request = { systemPrompt: 'Review', input: 'Story', tools: [], maxTokens: 1024, recordUsage: true };
  const story = { ...request, imageBudget: 'story-frames' as const, maxTokens: 12288 };
  // Exactly 24 MiB, including a 5 MiB frame with base64 padding.
  const images = [5, 1, 3, 3, 3, 3, 3, 3].map((size) => frame(size * MiB));
  await auxiliary.complete(reference, { ...story, images });
  expect(complete).toHaveBeenCalledOnce();
  const [, context, options] = complete.mock.calls[0]!;
  expect(options).toMatchObject({ maxTokens: 12288, maxRetries: 0 });
  expect(context.messages[0]?.content).toEqual([
    { type: 'text', text: request.input },
    ...images.map((image) => ({ type: 'image', ...image })),
  ]);
  const small = Array.from({ length: 8 }, () => frame(1));
  await expect(
    auxiliary.complete(reference, { ...story, images: [...images.slice(0, 7), frame(3 * MiB + 1)] }),
  ).rejects.toThrow('24 MiB');
  await expect(
    auxiliary.complete(reference, { ...story, images: [frame(5 * MiB + 1), ...small.slice(1)] }),
  ).rejects.toThrow('5 MiB');
  await expect(auxiliary.complete(reference, { ...story, images: [...small, frame(1)] })).rejects.toThrow('At most 8');
  await expect(auxiliary.complete(reference, { ...request, images: small.slice(0, 5) })).rejects.toThrow('At most 4');
  expect(complete).toHaveBeenCalledOnce();
  await auxiliary.complete(reference, { ...request, images: small.slice(0, 4) });
  expect(complete.mock.lastCall?.[2]?.maxTokens).toBe(1024);
  const limited = model.provider + '/limited';
  for (const recordUsage of [true, false]) {
    complete.mockResolvedValueOnce({ ...response, stopReason: 'length' });
    await expect(auxiliary.complete(limited, { ...story, images: small, recordUsage })).rejects.toThrow(
      recordUsage
        ? 'Auxiliary model request exceeded its output limit'
        : 'Auxiliary tool request exceeded its output limit',
    );
    expect(complete.mock.lastCall?.[2]?.maxTokens).toBe(8192);
  }
  expect(complete).toHaveBeenCalledTimes(4);
});
