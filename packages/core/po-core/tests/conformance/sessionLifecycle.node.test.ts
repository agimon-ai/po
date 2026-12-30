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
import { afterAll, describe, expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../src/server/directHarnessRuntime';
import { resolveHumanIdentity } from '../support/steeringOperator';
import { defineSessionLifecycleConformance } from './sessionLifecycle.conformance';

const model: Model<Api> = {
  id: 'conformance',
  name: 'Conformance',
  api: 'openai-completions',
  provider: 'conformance',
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
// Turns stream until Stop, so every scenario observes a live run.
const models = {
  getModels: () => [model],
  getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
  getAvailable: async () => [model],
  streamSimple: (_model: Model<Api>, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: partial('working') });
    options?.signal?.addEventListener(
      'abort',
      () => stream.push({ type: 'error', reason: 'aborted', error: { ...partial(''), stopReason: 'aborted' } }),
      { once: true },
    );
    return stream;
  },
  getAuth: vi.fn(),
} as unknown as Models;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-conformance-'));
const platform = createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('session lifecycle conformance (Node host)', () => {
  defineSessionLifecycleConformance(
    {
      name: 'node',
      open: (sessionId, options) =>
        createDirectHarnessRuntime({
          resolveHumanIdentity,
          cwd: root,
          platform,
          sessionId,
          model,
          models,
          ...(options?.resume ? { resume: true } : {}),
        }),
    },
    // The Stop window scenario waits out the real 5 s release.
    { it: (name, run) => it(name, run, 20_000), expect, waitFor: vi.waitFor },
  );
});
