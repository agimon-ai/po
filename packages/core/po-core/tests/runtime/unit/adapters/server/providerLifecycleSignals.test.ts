import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import { createAbort } from '../../../../../src/server/directHarnessRuntimeAdmission';

it('does not interrupt a successor when the selected run ends between observation and abort', async () => {
  const abortRun = vi.fn();
  const guardedAbort = vi.fn(async () => 'target_ended' as const);
  const abort = createAbort({
    execution: async () => ({ id: 'first', kind: 'run' }),
    providerSessionId: 'shared',
    options: { providerLifecycle: { abortRun } },
    writable: (write: () => Promise<unknown>) => write(),
    conversation: { abortRun: guardedAbort },
  } as unknown as Parameters<typeof createAbort>[0]);
  expect(await abort('first')).toBe('target_ended');
  expect(guardedAbort).toHaveBeenCalledOnce();
  expect(abortRun).not.toHaveBeenCalled();
});
const model: Model<Api> = {
  id: 'lifecycle-test',
  name: 'Lifecycle test',
  api: 'openai-completions',
  provider: 'lifecycle-test',
  baseUrl: 'http://127.0.0.1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};

const partial = (text: string): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'stop',
  timestamp: Date.now(),
});

describe('provider bridge lifecycle signals (plan P4.4)', () => {
  it('signals turn start before the model turn and abort when Stop ends the run', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-provider-lifecycle-'));
    const streamSimple = vi.fn((_model: Model<Api>, _context: unknown, options?: { signal?: AbortSignal }) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: partial('pending') });
      options?.signal?.addEventListener(
        'abort',
        () =>
          stream.push({ type: 'error', reason: 'aborted', error: { ...partial('aborted'), stopReason: 'aborted' } }),
        { once: true },
      );
      return stream;
    });
    const models = {
      getModels: () => [model],
      getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
      getAvailable: async () => [model],
      streamSimple,
      getAuth: vi.fn(),
    } as unknown as Models;
    const signals: string[] = [];
    const runtime = await createDirectHarnessRuntime({
      cwd: root,
      platform: createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() }),
      sessionId: 'provider_lifecycle',
      model,
      models,
      bindProviderSession: () => async () => undefined,
      providerLifecycle: {
        abortRun: (sessionId) => signals.push(`abort:${sessionId}`),
        turnStart: (sessionId) => signals.push(`turn:${sessionId}`),
      },
    });
    try {
      await runtime.submitPrompt('hello');
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalled());
      expect(signals).toContain('turn:provider_lifecycle');
      await runtime.abort();
      expect(signals.at(-1)).toBe('abort:provider_lifecycle');
      expect(signals.indexOf('turn:provider_lifecycle')).toBeLessThan(signals.indexOf('abort:provider_lifecycle'));
    } finally {
      await runtime.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
