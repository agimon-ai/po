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

import { createDirectHarnessRuntime, type DirectHarnessRuntime } from '../../src/server/directHarnessRuntime';

/**
 * Plan Phase 8 soak: 200 active agents, each holding a ~128k-token transcript, under concurrent prompts,
 * steers, stops, nextTurn deliveries and closes. Gate: host (heapUsed + external) / N <= ~7 MB at peak
 * and in steady state. The numbers are reported, never loosened.
 */
const AGENTS = Number(process.env['PO_SOAK_AGENTS'] ?? 200);
const GATE_BYTES = 7 * 1024 * 1024;
/** ~128k tokens at roughly 4 characters per token, split across messages. */
const FIXTURE_CHARS = 128_000 * 4;
const FIXTURE_MESSAGES = 32;

const model: Model<Api> = {
  id: 'soak',
  name: 'Soak',
  api: 'openai-completions',
  provider: 'soak',
  baseUrl: 'http://127.0.0.1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 1_000,
};

const reply = (text: string): AssistantMessage => ({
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

const models = {
  getModels: () => [model],
  getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
  getAvailable: async () => [model],
  // Each turn streams briefly and then ends, unless Stop aborts it first.
  streamSimple: (_model: Model<Api>, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: reply('') });
    const timer = setTimeout(() => stream.push({ type: 'done', reason: 'stop', message: reply('ok') }), 20);
    options?.signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        stream.push({ type: 'error', reason: 'aborted', error: { ...reply(''), stopReason: 'aborted' } });
      },
      { once: true },
    );
    return stream;
  },
  getAuth: vi.fn(),
} as unknown as Models;

const gc = (): void => {
  const collect = (globalThis as { gc?: () => void }).gc;
  if (!collect) throw new Error('Run the soak with --expose-gc (vitest.soak.config.ts).');
  collect();
  collect();
};
const hostBytes = (): number => {
  gc();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.external;
};

describe('200-agent lifecycle soak', () => {
  it(`keeps host memory per agent at or under 7 MB with ${AGENTS} active agents`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-soak-'));
    const platform = createNodePlatform({ sessionsRoot: root, historyOwnership: createHistoryOwnership() });
    const chunk = 'x'.repeat(Math.floor(FIXTURE_CHARS / FIXTURE_MESSAGES));
    const baseline = hostBytes();
    const runtimes: DirectHarnessRuntime[] = [];
    try {
      for (let index = 0; index < AGENTS; index++) {
        const runtime = await createDirectHarnessRuntime({
          cwd: root,
          platform,
          sessionId: `soak_${index}`,
          model,
          models,
        });
        for (let message = 0; message < FIXTURE_MESSAGES; message++)
          await runtime.appendMessage({ role: 'user', content: `${message}:${chunk}`, timestamp: Date.now() });
        runtimes.push(runtime);
      }
      const seeded = hostBytes();

      // Concurrent lifecycle traffic across every agent: prompt, steer, nextTurn, stop, resume.
      await Promise.all(
        runtimes.map(async (runtime, index) => {
          const { settled } = await runtime.submitPrompt(`go ${index}`);
          if (index % 3 === 0) await runtime.steer(`steer ${index}`).catch(() => undefined);
          await runtime.submitInternalMessage(`next ${index}`, 'nextTurn');
          if (index % 2 === 0) await runtime.abort();
          await settled.catch(() => undefined);
          if (index % 2 === 0) await runtime.resumeQueue();
        }),
      );
      const peak = hostBytes();
      await Promise.all(runtimes.map((runtime) => runtime.readState()));
      const steady = hostBytes();

      const perAgent = {
        seeded: (seeded - baseline) / AGENTS,
        peak: (peak - baseline) / AGENTS,
        steady: (steady - baseline) / AGENTS,
      };
      const mb = (value: number) => (value / 1024 / 1024).toFixed(2);
      console.info(
        `[soak] agents=${AGENTS} baseline=${mb(baseline)}MB seeded/agent=${mb(perAgent.seeded)}MB ` +
          `peak/agent=${mb(perAgent.peak)}MB steady/agent=${mb(perAgent.steady)}MB gate=${mb(GATE_BYTES)}MB`,
      );
      expect(perAgent.peak).toBeLessThanOrEqual(GATE_BYTES);
      expect(perAgent.steady).toBeLessThanOrEqual(GATE_BYTES);
    } finally {
      await Promise.allSettled(runtimes.map((runtime) => runtime.dispose()));
      fs.rmSync(root, { recursive: true, force: true });
    }
    // Closing every agent must return the host near its baseline (no leak per closed agent).
    const closed = hostBytes();
    console.info(`[soak] after close delta/agent=${((closed - baseline) / AGENTS / 1024).toFixed(1)}KB`);
    expect((closed - baseline) / AGENTS).toBeLessThanOrEqual(GATE_BYTES / 8);
  });
});
