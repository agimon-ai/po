import { MemoryStorage } from '@agimon-ai/po-agent';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../src/server/directHarnessRuntime';
import type { DirectHarnessRuntime } from '../../src/types/server/directHarnessRuntime';

const edgeModel: Model<Api> = {
  id: 'edge-test',
  name: 'Edge test',
  api: 'openai-completions',
  provider: 'edge-test',
  baseUrl: 'http://127.0.0.1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};

function reopenable(storage: MemoryStorage): MemoryStorage {
  return new Proxy(storage, {
    get(target, key) {
      if (key === 'close') return async () => {};
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function modelResponse(content: AssistantMessage['content'], stopReason: 'stop' | 'toolUse' = 'stop') {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: 'assistant',
    content,
    api: edgeModel.api,
    provider: edgeModel.provider,
    model: edgeModel.id,
    timestamp: Date.now(),
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
  };
  stream.push({ type: 'start', partial: message });
  stream.push({ type: 'done', reason: stopReason, message });
  stream.end();
  return stream;
}

function makeModels(answers: ReturnType<typeof modelResponse>[]) {
  const streamSimple = vi.fn<Models['streamSimple']>(() => {
    const answer = answers.shift();
    if (!answer) throw new Error('Unexpected model request');
    return answer;
  });
  return {
    getModels: () => [edgeModel],
    getModel: (provider: string, id: string) =>
      provider === edgeModel.provider && id === edgeModel.id ? edgeModel : undefined,
    getAvailable: async () => [edgeModel],
    streamSimple,
    complete: vi.fn(),
    getAuth: vi.fn(),
  } as unknown as Models;
}

const edgePlatform = { env: () => ({ cleanup: async () => {} }) } as never;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('active-tool compaction DO eviction on the edge', () => {
  it('evicting before active-tool compaction commits leaves zero unauthorized checkpoints', async () => {
    const storage = reopenable(new MemoryStorage());
    const entered = deferred<void>();
    let firstRef: DirectHarnessRuntime | undefined;
    const first = await createDirectHarnessRuntime({
      cwd: '/workspace',
      platform: edgePlatform,
      durableStorage: storage,
      sessionId: 'edge-evict-before',
      model: edgeModel,
      models: makeModels([
        modelResponse([{ type: 'text', text: 'setup ok' }]),
        modelResponse([{ type: 'toolCall', id: 'edge-call-1', name: 'compact_hold', arguments: {} }], 'toolUse'),
      ]),
      compaction: { enabled: false },
      tools: [
        {
          name: 'compact_hold',
          description: 'hold inside summarize',
          parameters: Type.Object({}),
          execute: async (callId, _params, _update, _toolContext, _invocation, context) => {
            const signal = context.abortSignal;
            const result = await firstRef!.compactActiveTool!({
              callId,
              summaryAttempt: 'edge-evict-before-1',
              signal: signal ?? new AbortController().signal,
              summarize: async (boundary) => {
                entered.resolve();
                await new Promise<void>((_, reject) => {
                  const onAbort = () => reject(signal?.reason ?? new Error('evicted'));
                  if (signal?.aborted) return onAbort();
                  signal?.addEventListener('abort', onAbort, { once: true });
                });
                return {
                  summary: '## Goal\nShould not commit on edge',
                  summarized: boundary.windowEntries.length,
                  model: 'edge/aux-mini',
                };
              },
            });
            return { content: [{ type: 'text', text: result.entryId }], details: result };
          },
        },
      ],
    });
    firstRef = first;
    await first.prompt('setup');
    const pending = first.prompt('run compact_hold').catch(() => undefined);
    await entered.promise;
    await first.dispose();
    await pending;

    const reopenedSummarize = vi.fn();
    const second = await createDirectHarnessRuntime({
      cwd: '/workspace',
      platform: edgePlatform,
      durableStorage: storage,
      sessionId: 'edge-evict-before',
      resume: true,
      model: edgeModel,
      models: makeModels([]),
      compaction: { enabled: false },
      beforeCompaction: reopenedSummarize,
    });
    try {
      const { entries } = await second.readEntries();
      expect(entries.filter((entry) => entry.type === 'compaction')).toHaveLength(0);
      expect(reopenedSummarize).not.toHaveBeenCalled();
    } finally {
      await second.dispose();
    }
  });

  it('evicting after commit but before tool result preserves one checkpoint with no duplicate', async () => {
    const storage = reopenable(new MemoryStorage());
    const committed = deferred<string>();
    let firstRef: DirectHarnessRuntime | undefined;
    const first = await createDirectHarnessRuntime({
      cwd: '/workspace',
      platform: edgePlatform,
      durableStorage: storage,
      sessionId: 'edge-evict-after',
      model: edgeModel,
      models: makeModels([
        modelResponse([{ type: 'text', text: 'setup ok' }]),
        modelResponse([{ type: 'toolCall', id: 'edge-call-2', name: 'compact_then_hold', arguments: {} }], 'toolUse'),
      ]),
      compaction: { enabled: false },
      tools: [
        {
          name: 'compact_then_hold',
          description: 'commit then wait for eviction',
          parameters: Type.Object({}),
          execute: async (callId, _params, _update, _toolContext, _invocation, context) => {
            const signal = context.abortSignal;
            const result = await firstRef!.compactActiveTool!({
              callId,
              summaryAttempt: 'edge-evict-after-1',
              signal: signal ?? new AbortController().signal,
              summarize: async (boundary) => ({
                summary: '## Goal\nCommitted before edge eviction',
                summarized: boundary.windowEntries.length,
                model: 'edge/aux-mini',
              }),
            });
            committed.resolve(result.entryId);
            await new Promise<void>((resolve) => {
              if (signal?.aborted) return resolve();
              signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return { content: [{ type: 'text', text: result.entryId }], details: result };
          },
        },
      ],
    });
    firstRef = first;
    await first.prompt('setup');
    const pending = first.prompt('run compact_then_hold').catch(() => undefined);
    const entryId = await committed.promise;
    await first.dispose();
    await pending;

    const reopenedSummarize = vi.fn();
    const second = await createDirectHarnessRuntime({
      cwd: '/workspace',
      platform: edgePlatform,
      durableStorage: storage,
      sessionId: 'edge-evict-after',
      resume: true,
      model: edgeModel,
      models: makeModels([]),
      compaction: { enabled: false },
      beforeCompaction: reopenedSummarize,
    });
    try {
      const { entries } = await second.readEntries();
      const compactions = entries.filter((entry) => entry.type === 'compaction');
      expect(compactions).toHaveLength(1);
      expect(compactions[0]!.id).toBe(entryId);
      expect(compactions[0]!.summary).toContain('## Goal\nCommitted before edge eviction');
      expect(reopenedSummarize).not.toHaveBeenCalled();
    } finally {
      await second.dispose();
    }
  });
});
