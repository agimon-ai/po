import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../generated/server';

const sink = vi.hoisted(() => ({
  isLevelEnabled: vi.fn<PoTelemetry['isLevelEnabled']>(() => true),
  runInSpan: vi.fn<PoTelemetry['runInSpan']>(async (_name, _attributes, work) => work()),
  recordTrace: vi.fn(async (_name: string, _attributes?: Record<string, unknown>) => {}),
  recordEvent: vi.fn(async (_name: string, _attributes?: Record<string, unknown>) => {}),
  recordDebug: vi.fn(async (_name: string, _attributes?: Record<string, unknown>) => {}),
  recordError: vi.fn(async (_name: string, _error?: unknown, _attributes?: Record<string, unknown>) => {}),
  recordWarning: vi.fn(async (_name: string, _error?: unknown, _attributes?: Record<string, unknown>) => {}),
  flush: vi.fn(async () => {}),
  shutdown: vi.fn(async () => {}),
  status: vi.fn(() => ({})),
}));
const createTelemetry = vi.hoisted(() => vi.fn(() => sink));
vi.mock('@agimon-ai/po-core/telemetry', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/telemetry')>()),
  createPoTelemetry: createTelemetry,
}));
const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function fixture(stopReason: 'stop' | 'aborted' = 'stop') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-log-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    id: 'log-fixture',
    name: 'Log fixture',
    api: 'test',
    provider: 'fixture',
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens: 128,
  };
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: 'private response' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason,
    usage: {
      input: 10,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 12,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    },
  };
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
    getAuth: vi.fn(),
    registerProvider: vi.fn(),
    getModels: () => [model],
    getAvailable: async () => [model],
    getModel: () => model,
    hasConfiguredAuth: () => true,
    streamSimple: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: message };
        yield stopReason === 'stop'
          ? { type: 'done', reason: 'stop', message }
          : { type: 'error', reason: 'aborted', error: message };
      },
      result: async () => message,
    }),
  } as unknown as ModelRuntime);
  vi.spyOn(SettingsManager, 'create').mockReturnValue(SettingsManager.inMemory({ compaction: { enabled: false } }));
  const declaration = {
    packageName: '@agimon-ai/po-log',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session' as const],
    required: true,
    owners: [{ preset: 'copilot', layer: 'default' }],
  };
  const session = await createHeadlessSessionHost({
    platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
    cwd: root,
    repoRoot: root,
    sessionId: 'native-log',
    sessionName: 'Native log',
    launch: { provider: model.provider, model: model.id },
    environment: { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
    piExtensions: false,
    candidates: [declaration],
    selection: { preset: 'copilot', activeLayers: [], domains: [] },
    requiredServerPackages: async () => [declaration.packageName],
  });
  cleanup.push(() => session.dispose());
  const apis = await serveSessionApis({
    platform: createNodePlatform(),
    sessionId: 'native-log',
    cwd: root,
    environment: { HOME: root },
    hubToken: 'fixture',
    apis: [],
    packages: [{ declaration, plugin: serverPlugin }],
    directEvents: { publish: () => {}, subscribe: () => () => {}, close: () => {} },
    preparePackages: session.preparePackages,
    activatePackages: session.activatePackages,
    canDispatch: session.canDispatch,
    onNotice: vi.fn(),
  });
  cleanup.push(() => apis.close());
  return session;
}

describe('single native log lifecycle owner on the real session host', () => {
  it('records startup, model changes, turn usage, distinct end/settled and shutdown once', async () => {
    const session = await fixture();
    await session.runtime.prompt('private prompt');
    await session.runtime.setModel({ provider: 'fixture', id: 'log-fixture' });
    await session.dispose();
    await session.dispose();
    const names = sink.recordEvent.mock.calls.map((call) => String(call[0]));
    for (const name of [
      'po.session.started',
      'po.agent.started',
      'po.turn.finished',
      'po.agent.finished',
      'po.session.finished',
    ]) {
      expect(
        names.filter((candidate) => candidate === name),
        name,
      ).toHaveLength(1);
    }
    expect(sink.recordDebug).toHaveBeenCalledWith(
      'po.agent.settled',
      expect.objectContaining({ 'po.session.id': 'native-log' }),
    );
    expect(sink.recordEvent).toHaveBeenCalledWith(
      'po.session.started',
      expect.objectContaining({
        'po.mode': 'json',
        'po.session.reason': 'startup',
        'po.session.previous': false,
      }),
    );
    expect(sink.recordEvent).toHaveBeenCalledWith(
      'po.agent.finished',
      expect.objectContaining({
        'po.message.count': 2,
        'po.agent.duration_ms': expect.any(Number),
      }),
    );
    expect(sink.recordEvent).toHaveBeenCalledWith(
      'po.turn.finished',
      expect.objectContaining({ 'gen_ai.usage.total_tokens': 12 }),
    );
    expect(sink.recordEvent).toHaveBeenCalledWith(
      'po.model.selected',
      expect.objectContaining({ 'po.model.source': 'set' }),
    );
    expect(sink.recordEvent).toHaveBeenCalledWith(
      'po.turn.finished',
      expect.objectContaining({ 'po.turn.index': 0, 'po.turn.duration_ms': expect.any(Number) }),
    );
    expect(names).not.toContain('po.user_prompt');
    expect(names).not.toContain('po.api_response');
    expect(names).not.toContain('po.session.stopped');
    expect(JSON.stringify(sink.recordEvent.mock.calls)).not.toContain('private');
    expect(sink.flush).toHaveBeenCalledOnce();
    expect(sink.shutdown).toHaveBeenCalledOnce();
    expect(sink.recordEvent.mock.invocationCallOrder.at(-1)).toBeLessThan(sink.shutdown.mock.invocationCallOrder[0]!);
  });
  it('keeps aborted usage on the finished record and emits one warning without duplicate tokens', async () => {
    const session = await fixture('aborted');
    // The provider ended the stream with an aborted message, not a user cancellation.
    await expect(session.runtime.prompt('cancelled fixture')).rejects.toThrow(
      'Agent submission failed: model_error: The model could not complete this response.',
    );
    expect(sink.recordWarning).toHaveBeenCalledWith(
      'po.turn.failed',
      undefined,
      expect.objectContaining({ outcome: 'aborted' }),
    );
    expect(sink.recordWarning).toHaveBeenCalledOnce();
    expect(JSON.stringify(sink.recordWarning.mock.calls)).not.toContain('gen_ai.usage');
    expect(sink.recordEvent.mock.calls.filter((call) => call[0] === 'po.turn.finished')).toHaveLength(1);
  });
});
