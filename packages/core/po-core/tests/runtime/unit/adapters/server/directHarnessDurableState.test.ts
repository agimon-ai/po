import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MemoryStorage } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import { InternalDeliveriesDoc, NextTurnDoc, TerminatingCallsDoc } from '../../../../../src/services/durableQueue/docs';
import type { DirectHarnessRuntime } from '../../../../../src/types/server/directHarnessRuntime';
const model: Model<Api> = {
  id: 'durable-test',
  name: 'Durable test',
  api: 'openai-completions',
  provider: 'durable-test',
  baseUrl: 'http://127.0.0.1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};

const models = {
  getModels: () => [model],
  getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
  getAvailable: async () => [model],
  streamSimple: vi.fn(),
  getAuth: vi.fn(),
} as unknown as Models;

describe('durable lane state across restart (plan P4)', () => {
  it('restores nextTurn messages, internal deliveries and both terminating call copies', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-durable-lane-'));
    const platform = createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() });
    const options = { cwd: root, platform, sessionId: 'durable_lane_restart', model, models };
    let runtime = await createDirectHarnessRuntime(options);
    let hostSave: ((ids: readonly string[]) => void) | undefined;
    await runtime.bindHostTerminatingCalls?.((restored, save) => {
      expect(restored).toEqual([]);
      hostSave = save;
    });
    await runtime.submitInternalMessage('remember for next turn', 'nextTurn');
    hostSave?.(['host-call-1']);
    await runtime.harness.commit(async (tx) => {
      (await tx.doc(InternalDeliveriesDoc)).json = JSON.stringify({
        items: { 'req-1': { message: { role: 'user', content: 'pending', timestamp: 1 }, conversationId: 1 } },
      });
      const terminating = await tx.doc(TerminatingCallsDoc);
      terminating.json = JSON.stringify({ ...JSON.parse(terminating.json), runtime: ['runtime-call-1'] });
    }, BACKGROUND_CONTEXT);
    await vi.waitFor(async () => {
      const doc = await runtime.harness.snapshot(NextTurnDoc, BACKGROUND_CONTEXT);
      expect(JSON.parse(doc?.json ?? '{}').messages).toHaveLength(1);
      const terminating = await runtime.harness.snapshot(TerminatingCallsDoc, BACKGROUND_CONTEXT);
      expect(JSON.parse(terminating?.json ?? '{}').host).toEqual(['host-call-1']);
    });
    await runtime.dispose();

    runtime = await createDirectHarnessRuntime({ ...options, resume: true });
    try {
      const state = await runtime.readState();
      // One restored nextTurn message counts as pending input for the next prompt.
      expect(Number(state.pendingMessageCount)).toBeGreaterThanOrEqual(1);
      let restoredHost: readonly string[] = [];
      await runtime.bindHostTerminatingCalls?.((restored) => {
        restoredHost = restored;
      });
      expect(restoredHost).toEqual(['host-call-1']);
      const terminating = await runtime.harness.snapshot(TerminatingCallsDoc, BACKGROUND_CONTEXT);
      expect(JSON.parse(terminating?.json ?? '{}').runtime).toEqual(['runtime-call-1']);
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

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
    api: model.api,
    provider: model.provider,
    model: model.id,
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
    getModels: () => [model],
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
    getAvailable: async () => [model],
    streamSimple,
    complete: vi.fn(),
    getAuth: vi.fn(),
  } as unknown as Models;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('active-tool compaction durable state across eviction/reopen', () => {
  it('reopening before active-tool compaction commits leaves zero unauthorized compaction entries', async () => {
    const storage = reopenable(new MemoryStorage());
    const platform = createNodePlatform();
    const entered = deferred<void>();
    const release = deferred<void>();
    let firstRef: DirectHarnessRuntime | undefined;
    const first = await createDirectHarnessRuntime({
      cwd: '/tmp',
      platform,
      durableStorage: storage,
      sessionId: 'active-tool-evict-before',
      model,
      models: makeModels([
        modelResponse([{ type: 'text', text: 'setup ok' }]),
        modelResponse([{ type: 'toolCall', id: 'call-evict-1', name: 'compact_hold', arguments: {} }], 'toolUse'),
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
              summaryAttempt: 'evict-before-1',
              signal: signal ?? new AbortController().signal,
              summarize: async (boundary) => {
                entered.resolve();
                await new Promise<void>((resolve, reject) => {
                  const onAbort = () => reject(signal?.reason ?? new Error('evicted'));
                  if (signal?.aborted) return onAbort();
                  signal?.addEventListener('abort', onAbort, { once: true });
                  void release.promise.then(() => {
                    signal?.removeEventListener('abort', onAbort);
                    resolve();
                  });
                });
                return {
                  summary: '## Goal\nShould not commit',
                  summarized: boundary.windowEntries.length,
                  model: 'fixture/aux-mini',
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
    release.resolve();
    await pending;

    const reopenedSummarize = vi.fn();
    const second = await createDirectHarnessRuntime({
      cwd: '/tmp',
      platform,
      durableStorage: storage,
      sessionId: 'active-tool-evict-before',
      resume: true,
      model,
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

  it('reopening after commit but before tool result preserves exactly one checkpoint with no duplicate', async () => {
    const storage = reopenable(new MemoryStorage());
    const platform = createNodePlatform();
    const committed = deferred<string>();
    const releaseTool = deferred<void>();
    let firstRef: DirectHarnessRuntime | undefined;
    const first = await createDirectHarnessRuntime({
      cwd: '/tmp',
      platform,
      durableStorage: storage,
      sessionId: 'active-tool-evict-after',
      model,
      models: makeModels([
        modelResponse([{ type: 'text', text: 'setup ok' }]),
        modelResponse([{ type: 'toolCall', id: 'call-evict-2', name: 'compact_then_hold', arguments: {} }], 'toolUse'),
      ]),
      compaction: { enabled: false },
      tools: [
        {
          name: 'compact_then_hold',
          description: 'commit then hold tool result',
          parameters: Type.Object({}),
          execute: async (callId, _params, _update, _toolContext, _invocation, context) => {
            const signal = context.abortSignal;
            const result = await firstRef!.compactActiveTool!({
              callId,
              summaryAttempt: 'evict-after-1',
              signal: signal ?? new AbortController().signal,
              summarize: async (boundary) => ({
                summary: '## Goal\nCommitted before eviction',
                summarized: boundary.windowEntries.length,
                model: 'fixture/aux-mini',
              }),
            });
            committed.resolve(result.entryId);
            await new Promise<void>((resolve) => {
              if (signal?.aborted) return resolve();
              signal?.addEventListener('abort', () => resolve(), { once: true });
              void releaseTool.promise.then(resolve);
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
    releaseTool.resolve();
    await pending;

    const reopenedSummarize = vi.fn();
    const second = await createDirectHarnessRuntime({
      cwd: '/tmp',
      platform,
      durableStorage: storage,
      sessionId: 'active-tool-evict-after',
      resume: true,
      model,
      models: makeModels([]),
      compaction: { enabled: false },
      beforeCompaction: reopenedSummarize,
    });
    try {
      const { entries } = await second.readEntries();
      const compactions = entries.filter((entry) => entry.type === 'compaction');
      expect(compactions).toHaveLength(1);
      expect(compactions[0]!.id).toBe(entryId);
      expect(compactions[0]!.summary).toContain('## Goal\nCommitted before eviction');
      expect(reopenedSummarize).not.toHaveBeenCalled();
    } finally {
      await second.dispose();
    }
  });
});
