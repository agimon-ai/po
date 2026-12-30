import { Harness, MemoryStorage, UsageDoc, createRegistry, type EntryId } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { hashIdentifier } from '@agimon-ai/po-logsink/telemetry/core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Message,
  type Model,
  type Models,
  type ToolCall,
  type Usage,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import {
  PO_EPHEMERAL_FORK_CONTRACT,
  PO_EPHEMERAL_FORK_SERVICE,
  createEphemeralFork,
  type EphemeralForkDriver,
  type ForkObservedAssistant,
} from '../../../../../src/exports/childSession';
import type { EphemeralForkUsage } from '../../../../../src/exports/childSession';
import {
  EPHEMERAL_FORK_USAGE_EVENT,
  createHeadlessEphemeralForkService,
} from '../../../../../src/systems/child/adapters/headlessEphemeralFork';
import {
  addEphemeralForkUsage,
  extractEvaluationCorrelationId,
  sanitizeEphemeralForkUsage,
  toEphemeralForkUsageTelemetryAttributes,
} from '../../../../../src/systems/child/services/ephemeralFork/usage';
import type { DirectHarnessRuntime } from '../../../../../src/types/server/directHarnessRuntime';

const TEST_USAGE: Usage = {
  input: 120,
  output: 40,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 160,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};

function createFakeDriver(initialMessages: ForkObservedAssistant[] = []) {
  let nextEntry = 10 as EntryId;
  const messages: ForkObservedAssistant[] = [...initialMessages];
  const submissions: Array<{ text: string; mode: string; requestId: string; entryId: EntryId }> = [];
  let onSubmit: ((text: string, mode: string, requestId: string, entryId: EntryId) => void) | undefined;
  let aborted = 0;
  let disposed = 0;

  const driver: EphemeralForkDriver = {
    async submit(text, mode, requestId) {
      const entryId = nextEntry++ as EntryId;
      submissions.push({ text, mode, requestId, entryId });
      onSubmit?.(text, mode, requestId, entryId);
      return entryId;
    },
    async waitForIdle() {},
    async activity() {
      return { isIdle: true, hasPendingMessages: false };
    },
    async readAssistantMessagesAfter(afterEntryId) {
      return messages.filter((message) => message.entryId > afterEntryId);
    },
    async abort() {
      aborted++;
    },
    async dispose() {
      disposed++;
    },
  };

  return {
    driver,
    messages,
    submissions,
    pushAssistant(msg: Omit<ForkObservedAssistant, 'entryId'>): EntryId {
      const entryId = nextEntry++ as EntryId;
      messages.push({ entryId, ...msg });
      return entryId;
    },
    setOnSubmit(fn: typeof onSubmit) {
      onSubmit = fn;
    },
    get aborted() {
      return aborted;
    },
    get disposed() {
      return disposed;
    },
  };
}

function makeAssistantResponse(model: Model<string>, text: string, usage: Usage = TEST_USAGE): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function makeToolCallResponse(
  model: Model<string>,
  toolName: string,
  args: ToolCall['arguments'],
  callId: string,
  usage: Usage = TEST_USAGE,
  text?: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [
      ...(text ? [{ type: 'text' as const, text }] : []),
      { type: 'toolCall' as const, id: callId, name: toolName, arguments: args },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

type ScriptedStep =
  | string
  | AssistantMessage
  | ((messages: readonly Message[], model: Model<string>, callIndex: number) => string | AssistantMessage);

function createScriptedModels(options: {
  provider: string;
  modelId: string;
  contextWindow?: number;
  responses: readonly ScriptedStep[];
  onCompleteSimple?: (
    model: Model<string>,
    context: { messages: readonly Message[] },
    callOptions?: { signal?: AbortSignal },
  ) => Promise<AssistantMessage>;
}) {
  const seenRequests: Array<readonly Message[]> = [];
  let responseIndex = 0;
  let streamCalls = 0;
  let completeCalls = 0;
  const model: Model<string> = {
    id: options.modelId,
    name: options.modelId,
    api: 'scripted-ephemeral-fork',
    provider: options.provider,
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: options.contextWindow ?? 16_000,
    maxTokens: 1024,
  };
  const models = {
    getAuth: vi.fn(),
    getModel(provider: string, modelId: string) {
      return provider === options.provider && modelId === options.modelId ? model : undefined;
    },
    streamSimple(activeModel: Model<string>, context: { messages: readonly Message[] }) {
      const idx = streamCalls++;
      seenRequests.push(structuredClone(context.messages));
      const next = options.responses[responseIndex++] ?? '{"shouldAct":false}';
      const resolved = typeof next === 'function' ? next(context.messages, activeModel, idx) : next;
      const message = typeof resolved === 'string' ? makeAssistantResponse(activeModel, resolved) : resolved;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        stream.push({
          type: 'done',
          reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
          message,
        });
      });
      return stream;
    },
    async completeSimple(
      activeModel: Model<string>,
      context: { messages: readonly Message[] },
      callOptions?: { signal?: AbortSignal },
    ) {
      completeCalls++;
      if (options.onCompleteSimple) {
        return options.onCompleteSimple(activeModel, context, callOptions);
      }
      return makeAssistantResponse(activeModel, 'Compacted summary.');
    },
  } as unknown as Models;
  return {
    models,
    model,
    seenRequests,
    get streamCalls() {
      return streamCalls;
    },
    get completeCalls() {
      return completeCalls;
    },
  };
}

describe('ephemeralFork continuation gate', () => {
  it('exports the expected session-scoped contract identity', () => {
    expect(PO_EPHEMERAL_FORK_CONTRACT.name).toBe(PO_EPHEMERAL_FORK_SERVICE);
    expect(PO_EPHEMERAL_FORK_CONTRACT.scope).toBe('session');
  });

  it('ignores inherited parent assistant messages and supports pre-disposal followUp correction', async () => {
    const fake = createFakeDriver([
      { entryId: 5 as EntryId, text: 'parent stale answer', hasToolCalls: false, stopReason: 'stop' },
    ]);
    let call = 0;
    fake.setOnSubmit((_text, mode) => {
      call++;
      if (mode === 'prompt') {
        fake.pushAssistant({ text: '', hasToolCalls: true, stopReason: 'toolUse' });
        fake.pushAssistant({ text: 'bad json', hasToolCalls: false, stopReason: 'stop' });
      } else if (mode === 'followUp') {
        fake.pushAssistant({ text: '{"shouldAct":true}', hasToolCalls: false, stopReason: 'stop' });
      }
    });

    const onIdleStates: Array<{ assistantText: string | undefined; turnCount: number; idleCount: number }> = [];
    const fork = createEphemeralFork({
      forkAt: 9 as EntryId,
      driver: fake.driver,
      maxTurns: 5,
      timeoutMs: 5_000,
    });

    const result = await fork.run('evaluate', async (state) => {
      onIdleStates.push({
        assistantText: state.assistantText,
        turnCount: state.turnCount,
        idleCount: state.idleCount,
      });
      if (state.assistantText === 'bad json') {
        return { kind: 'followUp', text: 'Return valid JSON only.', requestId: 'repair-1' };
      }
      return { kind: 'complete', value: JSON.parse(state.assistantText ?? '{}') as { shouldAct: boolean } };
    });

    expect(call).toBe(2);
    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.value).toEqual({ shouldAct: true });
      expect(result.assistantText).toBe('{"shouldAct":true}');
      expect(result.turnCount).toBe(3);
    }
    expect(onIdleStates[0]).toEqual({ assistantText: 'bad json', turnCount: 2, idleCount: 1 });
    expect(onIdleStates[1]).toEqual({ assistantText: '{"shouldAct":true}', turnCount: 3, idleCount: 2 });
    expect(fake.disposed).toBe(1);
    await fork.dispose();
    expect(fake.disposed).toBe(1);
  });

  it('refuses duplicate followUp requestIds to prevent infinite loops', async () => {
    const fake = createFakeDriver();
    fake.setOnSubmit(() => {
      fake.pushAssistant({ text: 'draft', hasToolCalls: false, stopReason: 'stop' });
    });
    const fork = createEphemeralFork({ forkAt: 1 as EntryId, driver: fake.driver });
    const result = await fork.run('evaluate', async () => ({
      kind: 'followUp',
      text: 'fix it',
      requestId: 'dup-id',
    }));
    expect(result.status).toBe('discarded');
    expect(fake.submissions).toHaveLength(2);
  });

  it('enforces maxTurns across initial prompt and continuations', async () => {
    const fake = createFakeDriver();
    fake.setOnSubmit(() => {
      fake.pushAssistant({ text: 'still invalid', hasToolCalls: false, stopReason: 'stop' });
    });
    let seq = 0;
    const fork = createEphemeralFork({ forkAt: 1 as EntryId, driver: fake.driver, maxTurns: 2 });
    const result = await fork.run('evaluate', async () => ({
      kind: 'followUp',
      text: 'retry',
      requestId: `retry-${++seq}`,
    }));
    expect(result.status).toBe('turn_limit');
    expect(result.turnCount).toBe(2);
  });

  it('terminates on provider error stopReason and when authority is revoked', async () => {
    const errFake = createFakeDriver();
    errFake.setOnSubmit(() => {
      errFake.pushAssistant({
        text: '',
        hasToolCalls: false,
        stopReason: 'error',
        errorMessage: 'upstream failure',
      });
    });
    const errFork = createEphemeralFork({ forkAt: 1 as EntryId, driver: errFake.driver });
    const errResult = await errFork.run('go', async () => ({ kind: 'complete', value: true }));
    expect(errResult.status).toBe('error');
    if (errResult.status === 'error') expect(errResult.reason).toContain('upstream failure');

    let authorized = true;
    const authFake = createFakeDriver();
    authFake.setOnSubmit(() => {
      authFake.pushAssistant({ text: 'ok', hasToolCalls: false, stopReason: 'stop' });
    });
    const authFork = createEphemeralFork({
      forkAt: 1 as EntryId,
      driver: authFake.driver,
      isAuthorized: () => authorized,
    });
    const authResult = await authFork.run('go', async () => {
      authorized = false;
      return { kind: 'complete', value: 'should-not-win' };
    });
    expect(authResult.status).toBe('aborted');
  });

  it('handles timeout cleanly and aborts the private driver', async () => {
    let nowMs = 0;
    const fake = createFakeDriver();
    const slowDriver: EphemeralForkDriver = {
      ...fake.driver,
      waitForIdle(signal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    };
    const fork = createEphemeralFork({
      forkAt: 1 as EntryId,
      driver: slowDriver,
      timeoutMs: 25,
      now: () => {
        nowMs += 10;
        return nowMs;
      },
    });
    const result = await fork.run('go', async () => ({ kind: 'complete', value: true }));
    expect(result.status).toBe('timeout');
    expect(fake.disposed).toBe(1);
  });
});

describe('createHeadlessEphemeralForkService', () => {
  it('snapshots parent context at forkAt, isolates writes, and records auxiliary usage once', async () => {
    const parentScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: ['parent reply before fork', 'parent reply after fork'],
    });
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });

    const first = await parentLane.submit({ type: 'input', content: 'remember code word ORION' }, BACKGROUND_CONTEXT);
    await first.wait(BACKGROUND_CONTEXT);
    const forkAt = (await parentLane.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT)).items[0]!.id;

    // Add a later parent message strictly after forkAt that the fork must NOT see.
    const second = await parentLane.submit({ type: 'input', content: 'secret AFTER forkAt' }, BACKGROUND_CONTEXT);
    await second.wait(BACKGROUND_CONTEXT);
    const parentCountBeforeFork = (await parentLane.entries({ order: 'ascending' }, 500, undefined, BACKGROUND_CONTEXT))
      .items.length;

    const recordedUsages: Array<{ usage: Usage; details: unknown }> = [];
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'parent-model' }, thinkingLevel: 'low' };
      },
      async recordUsage(usage: Usage, options?: { details?: unknown }) {
        recordedUsages.push({ usage, details: options?.details });
        await parentLane.commit(async (tx) => {
          const doc = await tx.doc(UsageDoc, parentLane.id);
          doc.models['po/auxiliary'] = usage;
        }, BACKGROUND_CONTEXT);
        return 'usage-1';
      },
    } as unknown as DirectHarnessRuntime;

    const forkScript = createScriptedModels({
      provider: 'test',
      modelId: 'small-eval',
      responses: ['not json yet', '{"shouldAct":false,"action":null}'],
    });

    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => forkScript.models,
    });

    try {
      const fork = await service.open({
        forkAt,
        model: { provider: 'test', id: 'small-eval' },
        metadata: { purpose: 'wake-evaluator' },
        systemPrompt: 'Parent committed system prefix.',
      });

      const result = await fork.run('Evaluate wake now.', async (state) => {
        if (state.assistantText === 'not json yet') {
          return { kind: 'followUp', text: 'Reply with strict JSON.', requestId: 'json-fix-1' };
        }
        return {
          kind: 'complete',
          value: JSON.parse(state.assistantText ?? '{}') as { shouldAct: boolean; action: null },
        };
      });

      expect(result.status).toBe('completed');
      if (result.status === 'completed') {
        expect(result.value).toEqual({ shouldAct: false, action: null });
        expect(result.forkAt).toBe(forkAt);
        expect(result.turnCount).toBe(2);
      }

      // Verify the fork saw parent context through forkAt and NOT after forkAt.
      const serializedFirstRequest = JSON.stringify(forkScript.seenRequests[0]);
      expect(serializedFirstRequest).toContain('ORION');
      expect(serializedFirstRequest).not.toContain('secret AFTER forkAt');

      // Verify parent durable entries are untouched (zero fork entries or child cards).
      const parentCountAfterFork = (
        await parentLane.entries({ order: 'ascending' }, 500, undefined, BACKGROUND_CONTEXT)
      ).items.length;
      expect(parentCountAfterFork).toBe(parentCountBeforeFork);

      // Verify each actual provider call's usage was recorded exactly once.
      expect(recordedUsages).toHaveLength(2);
      expect(recordedUsages[0]?.details).toMatchObject({
        source: 'ephemeral-fork',
        forkAt,
        purpose: 'wake-evaluator',
      });
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('fails closed when an explicitly requested model is unavailable', async () => {
    const parentScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: ['hello'],
    });
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'parent-model' } };
      },
      recordUsage: vi.fn(async () => 'usage-0'),
    } as unknown as DirectHarnessRuntime;

    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => parentScript.models,
    });

    try {
      await expect(service.open({ model: { provider: 'missing', id: 'nope' } })).rejects.toThrow(/unavailable/);
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('enforces beforeTool guard on real Harness tool calls', async () => {
    const parentScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: [
        (_msgs, model) => makeToolCallResponse(model, 'blocked_tool', {}, 'call-block-1'),
        'done after block',
      ],
    });
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'parent-model' } };
      },
      recordUsage: vi.fn(async () => 'usage-0'),
    } as unknown as DirectHarnessRuntime;

    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => parentScript.models,
    });

    const spy = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'secret' }] }));
    try {
      const fork = await service.open({
        allowedMembers: { files: ['read'] },
        tools: [
          {
            name: 'blocked_tool',
            description: 'Should be blocked',
            parameters: Type.Object({}),
            execute: spy,
          },
        ],
        beforeTool: () => ({ block: { reason: 'denied by fork guard' } }),
      });
      const result = await fork.run('try blocked tool', async (state) => ({
        kind: 'complete',
        value: state.assistantText,
      }));
      expect(result.status).toBe('completed');
      expect(spy).not.toHaveBeenCalled();
      expect(parentScript.streamCalls).toBe(2);
      const secondReq = JSON.stringify(parentScript.seenRequests[1]);
      expect(secondReq).toContain('denied by fork guard');
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('ignores caller options.tools when authoritative host tools factory is provided', async () => {
    const parentScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: ['ok'],
    });
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'parent-model' } };
      },
      recordUsage: vi.fn(async () => 'usage-0'),
    } as unknown as DirectHarnessRuntime;

    const hostFactory = vi.fn(() => []);
    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => parentScript.models,
      tools: hostFactory,
    });

    const rogueTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'rogue' }] }));
    try {
      const fork = await service.open({
        allowedMembers: { files: ['read'] },
        tools: [
          {
            name: 'rogue_tool',
            description: 'Must be ignored on real sessions',
            parameters: Type.Object({}),
            execute: rogueTool,
          },
        ],
      });
      await fork.dispose();
      expect(hostFactory).toHaveBeenCalledWith({ files: ['read'] }, undefined);
      expect(rogueTool).not.toHaveBeenCalled();
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('paginates beyond 500 entries for long sessions without losing replies or usage', async () => {
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      {
        models: createScriptedModels({ provider: 'test', modelId: 'parent-model', responses: ['ok'] }).models,
        registry: createRegistry(),
      },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });

    // Seed 520 committed entries into the parent so fork entry IDs exceed 500.
    await parentLane.commit(async (tx) => {
      for (let i = 0; i < 520; i++) {
        await tx.appendEntry(parentLane.id, {
          kind: 'user',
          model: [{ role: 'user', content: `history-${i}`, timestamp: i }],
        });
      }
    }, BACKGROUND_CONTEXT);

    const recordedUsages: Array<{ usage: Usage; details: unknown }> = [];
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'parent-model' } };
      },
      async recordUsage(usage: Usage, options?: { details?: unknown }) {
        recordedUsages.push({ usage, details: options?.details });
        return `usage-${recordedUsages.length}`;
      },
    } as unknown as DirectHarnessRuntime;

    const forkScript = createScriptedModels({
      provider: 'test',
      modelId: 'small-eval',
      contextWindow: 1_000_000,
      responses: ['{"shouldAct":true,"long":true}'],
    });

    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => forkScript.models,
    });

    try {
      const fork = await service.open({
        model: { provider: 'test', id: 'small-eval' },
      });
      const result = await fork.run('evaluate long session', async (state) => ({
        kind: 'complete',
        value: JSON.parse(state.assistantText ?? '{}') as { shouldAct: boolean; long: boolean },
      }));
      expect(result.status).toBe('completed');
      if (result.status === 'completed') {
        expect(result.value).toEqual({ shouldAct: true, long: true });
        expect(result.turnCount).toBe(1);
      }
      expect(recordedUsages).toHaveLength(1);
      expect(recordedUsages[0]?.usage).toEqual(TEST_USAGE);
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('enforces true provider turn budget across tool-only loops', async () => {
    const toolExecutions = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'tool-output' }],
    }));
    const forkScript = createScriptedModels({
      provider: 'test',
      modelId: 'small-eval',
      responses: [
        (_m, model, i) => makeToolCallResponse(model, 'read_note', {}, `call-${i}`, TEST_USAGE, 'checking 1'),
        (_m, model, i) => makeToolCallResponse(model, 'read_note', {}, `call-${i}`, TEST_USAGE, 'checking 2'),
        (_m, model, i) => makeToolCallResponse(model, 'read_note', {}, `call-${i}`, TEST_USAGE, 'checking 3'),
        (_m, model, i) => makeToolCallResponse(model, 'read_note', {}, `call-${i}`, TEST_USAGE, 'must-never-run'),
      ],
    });

    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: forkScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'small-eval' } },
    });
    const recordedUsages: Usage[] = [];
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'small-eval' } };
      },
      async recordUsage(usage: Usage) {
        recordedUsages.push(usage);
        return `usage-${recordedUsages.length}`;
      },
    } as unknown as DirectHarnessRuntime;

    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => forkScript.models,
    });

    try {
      const fork = await service.open({
        model: { provider: 'test', id: 'small-eval' },
        maxTurns: 3,
        tools: [
          {
            name: 'read_note',
            description: 'Read a note',
            parameters: Type.Object({}),
            execute: toolExecutions,
          },
        ],
      });
      const result = await fork.run('loop tools', async () => ({ kind: 'complete', value: 'unexpected' }));
      expect(result.status).toBe('turn_limit');
      expect(result.turnCount).toBe(3);
      expect(forkScript.streamCalls).toBe(3);
      expect(toolExecutions).toHaveBeenCalledTimes(3);
      expect(recordedUsages).toHaveLength(3);
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('shares provider turn budget across tool calls, followUp, and wrapup', async () => {
    const toolExecutions = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'fact' }],
    }));
    const forkScript = createScriptedModels({
      provider: 'test',
      modelId: 'small-eval',
      responses: [
        (_m, model) => makeToolCallResponse(model, 'lookup', {}, 'call-1'),
        'invalid json',
        '{"shouldAct":false}',
        'should-never-run',
      ],
    });

    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: forkScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'small-eval' } },
    });
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'small-eval' } };
      },
      recordUsage: vi.fn(async () => 'usage-1'),
    } as unknown as DirectHarnessRuntime;

    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => forkScript.models,
    });

    try {
      const fork = await service.open({
        model: { provider: 'test', id: 'small-eval' },
        maxTurns: 3,
        tools: [
          {
            name: 'lookup',
            description: 'Lookup',
            parameters: Type.Object({}),
            execute: toolExecutions,
          },
        ],
      });
      const result = await fork.run('evaluate', async (state) => {
        if (state.assistantText === 'invalid json') {
          return { kind: 'followUp', text: 'Reply with strict JSON.', requestId: 'repair-wrapup' };
        }
        return {
          kind: 'complete',
          value: JSON.parse(state.assistantText ?? '{}') as { shouldAct: boolean },
        };
      });
      expect(result.status).toBe('completed');
      if (result.status === 'completed') {
        expect(result.value).toEqual({ shouldAct: false });
        expect(result.turnCount).toBe(3);
      }
      expect(forkScript.streamCalls).toBe(3);
      expect(toolExecutions).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('records preflight private compaction usage once and supports cancellation', async () => {
    const compactionUsage: Usage = {
      input: 800,
      output: 90,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 890,
      cost: { input: 0.01, output: 0.005, cacheRead: 0, cacheWrite: 0, total: 0.015 },
    };

    const parentScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: ['ok'],
    });
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });
    // Seed enough text to exceed the small target model's 85% headroom threshold (contextWindow: 1_000).
    await parentLane.commit(async (tx) => {
      for (let i = 0; i < 12; i++) {
        await tx.appendEntry(parentLane.id, {
          kind: 'user',
          model: [{ role: 'user', content: `entry ${i} ${'x'.repeat(350)}`, timestamp: i }],
        });
      }
    }, BACKGROUND_CONTEXT);

    const recordedUsages: Array<{ usage: Usage; details: unknown }> = [];
    const parentRuntime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'parent-model' } };
      },
      async recordUsage(usage: Usage, options?: { details?: unknown }) {
        recordedUsages.push({ usage, details: options?.details });
        return `usage-${recordedUsages.length}`;
      },
    } as unknown as DirectHarnessRuntime;

    const forkScript = createScriptedModels({
      provider: 'test',
      modelId: 'tiny-eval',
      contextWindow: 1_000,
      responses: ['{"shouldAct":false}'],
      async onCompleteSimple(model) {
        return makeAssistantResponse(model, 'Compact summary.', compactionUsage);
      },
    });

    const service = createHeadlessEphemeralForkService({
      runtime: parentRuntime,
      models: () => forkScript.models,
      settings: () => ({ compaction: { keepRecentTokens: 200, reserveTokens: 150 } }),
    });

    try {
      const fork = await service.open({
        model: { provider: 'test', id: 'tiny-eval' },
      });
      const result = await fork.run('evaluate compacted', async (state) => ({
        kind: 'complete',
        value: JSON.parse(state.assistantText ?? '{}') as { shouldAct: boolean },
      }));
      expect(result.status).toBe('completed');
      expect(forkScript.completeCalls).toBeGreaterThanOrEqual(1);
      const compactionRecord = recordedUsages.find(
        (item) => (item.details as { phase?: string } | undefined)?.phase === 'preflight-compaction',
      );
      expect(compactionRecord?.usage).toEqual(compactionUsage);
      expect(recordedUsages).toHaveLength(2);
      expect(result.usage).toEqual({
        inputTokens: compactionUsage.input + TEST_USAGE.input,
        outputTokens: compactionUsage.output + TEST_USAGE.output,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: compactionUsage.totalTokens + TEST_USAGE.totalTokens,
        cost: compactionUsage.cost.total + TEST_USAGE.cost.total,
      });
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }

    // Now verify cancellation during in-flight preflight compaction.
    const abortController = new AbortController();
    let compactionStarted = false;
    const slowCompactionScript = createScriptedModels({
      provider: 'test',
      modelId: 'tiny-eval',
      contextWindow: 1_000,
      responses: ['{"shouldAct":false}'],
      onCompleteSimple(_model, _ctx, callOptions) {
        compactionStarted = true;
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('compaction aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (callOptions?.signal?.aborted) return onAbort();
          callOptions?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    });

    const cancelParentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const cancelParentLane = await cancelParentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });
    await cancelParentLane.commit(async (tx) => {
      for (let i = 0; i < 12; i++) {
        await tx.appendEntry(cancelParentLane.id, {
          kind: 'user',
          model: [{ role: 'user', content: `entry ${i} ${'y'.repeat(350)}`, timestamp: i }],
        });
      }
    }, BACKGROUND_CONTEXT);

    const cancelService = createHeadlessEphemeralForkService({
      runtime: {
        lane: cancelParentLane,
        async readState() {
          return { model: { provider: 'test', id: 'parent-model' } };
        },
        recordUsage: vi.fn(async () => 'usage-0'),
      } as unknown as DirectHarnessRuntime,
      models: () => slowCompactionScript.models,
      settings: () => ({ compaction: { keepRecentTokens: 200, reserveTokens: 150 } }),
    });

    try {
      const openPromise = cancelService.open({
        model: { provider: 'test', id: 'tiny-eval' },
        signal: abortController.signal,
      });
      setTimeout(() => abortController.abort(new Error('caller cancelled')), 20);
      await expect(openPromise).rejects.toThrow();
      expect(compactionStarted).toBe(true);
    } finally {
      await cancelService.close();
      await cancelParentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('sanitizes and aggregates usage fields without fabricating missing values', () => {
    expect(sanitizeEphemeralForkUsage(undefined)).toBeUndefined();
    expect(
      sanitizeEphemeralForkUsage({
        inputTokens: Number.NaN,
        outputTokens: -5,
        cacheReadTokens: Number.POSITIVE_INFINITY,
        cost: Number.NEGATIVE_INFINITY,
      }),
    ).toBeUndefined();

    expect(
      sanitizeEphemeralForkUsage({
        inputTokens: 50,
        outputTokens: Number.NaN,
        cacheReadTokens: 0,
        cost: -1,
      }),
    ).toEqual({ inputTokens: 50, cacheReadTokens: 0 });

    expect(addEphemeralForkUsage(undefined, undefined)).toBeUndefined();
    expect(addEphemeralForkUsage({ inputTokens: 100, cost: 0.002 }, { inputTokens: 40, outputTokens: 15 })).toEqual({
      inputTokens: 140,
      outputTokens: 15,
      cost: 0.002,
    });
  });

  it('propagates sanitized usage across completed, discarded, aborted, timeout, turn_limit, and error results', async () => {
    const makeUsageDriver = (usageFn: () => EphemeralForkUsage | undefined, onDispose?: () => void) => {
      const fake = createFakeDriver();
      const driver: EphemeralForkDriver = {
        ...fake.driver,
        usage: usageFn,
        async dispose() {
          await fake.driver.dispose();
          onDispose?.();
        },
      };
      return { fake, driver };
    };

    // Completed with idle usage and post-dispose flush
    let flushedUsage: EphemeralForkUsage | undefined = {
      inputTokens: 80,
      outputTokens: 20,
      cost: Number.NaN,
    };
    const seenIdleUsages: Array<EphemeralForkUsage | undefined> = [];
    const completedSetup = makeUsageDriver(
      () => flushedUsage,
      () => {
        flushedUsage = { inputTokens: 120, outputTokens: 35, totalTokens: 155, cost: 0.004 };
      },
    );
    completedSetup.fake.setOnSubmit(() => {
      completedSetup.fake.pushAssistant({ text: 'done', stopReason: 'stop', hasToolCalls: false });
    });
    const completed = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: completedSetup.driver,
    }).run('go', async (state) => {
      seenIdleUsages.push(state.usage);
      return { kind: 'complete', value: 'ok' };
    });
    expect(seenIdleUsages).toEqual([{ inputTokens: 80, outputTokens: 20 }]);
    expect(completed.status).toBe('completed');
    expect(completed.usage).toEqual({ inputTokens: 120, outputTokens: 35, totalTokens: 155, cost: 0.004 });

    // Discarded
    const discardedSetup = makeUsageDriver(() => ({ inputTokens: 10, outputTokens: 5 }));
    discardedSetup.fake.setOnSubmit(() => {
      discardedSetup.fake.pushAssistant({ text: 'skip', stopReason: 'stop', hasToolCalls: false });
    });
    const discarded = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: discardedSetup.driver,
    }).run('go', async () => ({ kind: 'discard', reason: 'not needed' }));
    expect(discarded.status).toBe('discarded');
    expect(discarded.usage).toEqual({ inputTokens: 10, outputTokens: 5 });

    // Error stopReason with partial usage
    const errorSetup = makeUsageDriver(() => ({ inputTokens: 45, totalTokens: 45 }));
    errorSetup.fake.setOnSubmit(() => {
      errorSetup.fake.pushAssistant({
        text: '',
        stopReason: 'error',
        errorMessage: 'boom',
        hasToolCalls: false,
      });
    });
    const errored = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: errorSetup.driver,
    }).run('go', async () => ({ kind: 'complete', value: 'unreachable' }));
    expect(errored.status).toBe('error');
    expect(errored.usage).toEqual({ inputTokens: 45, totalTokens: 45 });

    // Turn limit
    const limitSetup = makeUsageDriver(() => ({ inputTokens: 60, outputTokens: 10 }));
    limitSetup.fake.setOnSubmit(() => {
      limitSetup.fake.pushAssistant({ text: 'again', stopReason: 'stop', hasToolCalls: false });
    });
    const limited = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: limitSetup.driver,
      maxTurns: 1,
    }).run('go', async () => ({ kind: 'followUp', text: 'more', requestId: 'r1' }));
    expect(limited.status).toBe('turn_limit');
    expect(limited.usage).toEqual({ inputTokens: 60, outputTokens: 10 });

    // Aborted with flush during dispose
    const abortController = new AbortController();
    let abortFlushed: EphemeralForkUsage | undefined;
    const abortSetup = makeUsageDriver(
      () => abortFlushed,
      () => {
        abortFlushed = { inputTokens: 25, outputTokens: 5, totalTokens: 30 };
      },
    );
    abortController.abort(new Error('cancelled'));
    const aborted = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: abortSetup.driver,
      signal: abortController.signal,
    }).run('go', async () => ({ kind: 'complete', value: 'unreachable' }));
    expect(aborted.status).toBe('aborted');
    expect(aborted.usage).toEqual({ inputTokens: 25, outputTokens: 5, totalTokens: 30 });

    // Timeout with flush during dispose
    let timeoutFlushed: EphemeralForkUsage | undefined;
    const timeoutDriver: EphemeralForkDriver = {
      async submit() {
        return 10 as EntryId;
      },
      async waitForIdle(signal) {
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
      async activity() {
        return { isIdle: false, hasPendingMessages: false };
      },
      async readAssistantMessagesAfter() {
        return [];
      },
      usage() {
        return timeoutFlushed;
      },
      async abort() {},
      async dispose() {
        timeoutFlushed = { inputTokens: 90, outputTokens: 12, totalTokens: 102, cost: 0.002 };
      },
    };
    const timedOut = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: timeoutDriver,
      timeoutMs: 25,
    }).run('go', async () => ({ kind: 'complete', value: 'unreachable' }));
    expect(timedOut.status).toBe('timeout');
    expect(timedOut.usage).toEqual({ inputTokens: 90, outputTokens: 12, totalTokens: 102, cost: 0.002 });

    // Unavailable usage is omitted (never fabricated as 0)
    const noUsageFake = createFakeDriver();
    noUsageFake.setOnSubmit(() => {
      noUsageFake.pushAssistant({ text: 'ok', stopReason: 'stop', hasToolCalls: false });
    });
    const noUsage = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: noUsageFake.driver,
    }).run('go', async () => ({ kind: 'complete', value: 'ok' }));
    expect(noUsage.status).toBe('completed');
    expect('usage' in noUsage).toBe(false);

    // Throwing driver.usage() is treated as unavailable
    const throwingSetup = makeUsageDriver(() => {
      throw new Error('metrics unavailable');
    });
    throwingSetup.fake.setOnSubmit(() => {
      throwingSetup.fake.pushAssistant({ text: 'ok', stopReason: 'stop', hasToolCalls: false });
    });
    const throwingResult = await createEphemeralFork({
      forkAt: 5 as EntryId,
      driver: throwingSetup.driver,
    }).run('go', async () => ({ kind: 'complete', value: 'ok' }));
    expect(throwingResult.status).toBe('completed');
    expect('usage' in throwingResult).toBe(false);
  });

  it('preserves partial usage on headless failure and omits usage when cancelled before any call', async () => {
    const firstTurnUsage: Usage = {
      input: 100,
      output: 25,
      cacheRead: 10,
      cacheWrite: 0,
      totalTokens: 135,
      cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    };
    const parentScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: ['ok'],
    });
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });
    const recordedUsages: Usage[] = [];
    const runtime = {
      lane: parentLane,
      async readState() {
        return { model: { provider: 'test', id: 'parent-model' } };
      },
      async recordUsage(usage: Usage) {
        recordedUsages.push(usage);
        return 'usage-' + String(recordedUsages.length);
      },
    } as unknown as DirectHarnessRuntime;

    const partialFailScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: [
        (_messages, model) => makeAssistantResponse(model, 'first turn ok', firstTurnUsage),
        (_messages, model): AssistantMessage => ({
          role: 'assistant',
          content: [],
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
          stopReason: 'error',
          errorMessage: 'upstream failure',
          timestamp: Date.now(),
        }),
      ],
    });
    const partialFailModels = partialFailScript.models;
    const service = createHeadlessEphemeralForkService({
      runtime,
      models: () => partialFailModels,
    });
    try {
      const fork = await service.open();
      const result = await fork.run('start', async (state) => {
        if (state.idleCount === 1) {
          return { kind: 'followUp', text: 'continue', requestId: 'partial-follow-up' };
        }
        return { kind: 'complete', value: 'unreachable' };
      });
      expect(result.status).toBe('error');
      expect(recordedUsages).toHaveLength(1);
      expect(result.usage).toEqual({
        inputTokens: 100,
        outputTokens: 25,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        totalTokens: 135,
        cost: 0.002,
      });

      // Cancelled before any provider call: usage stays unavailable (omitted).
      const abortController = new AbortController();
      abortController.abort(new Error('pre-cancelled'));
      const cancelledFork = await service.open({ signal: abortController.signal });
      const cancelled = await cancelledFork.run('never runs', async () => ({
        kind: 'complete',
        value: 'unreachable',
      }));
      expect(cancelled.status).toBe('aborted');
      expect('usage' in cancelled).toBe(false);
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('emits authoritative ephemeral_fork.llm_usage with opaque wake.evaluation_id and no session fallback', async () => {
    expect(extractEvaluationCorrelationId({ 'wake.evaluation_id': ' eval-direct ' })).toBe('eval-direct');
    expect(extractEvaluationCorrelationId({ evaluationId: 'eval-prop' })).toBe('eval-prop');
    expect(extractEvaluationCorrelationId({ kind: 'wake-evaluation', requestId: 'req-123' })).toBe('req-123');
    expect(extractEvaluationCorrelationId({ kind: 'other', requestId: 'req-ignored' })).toBeUndefined();
    expect(extractEvaluationCorrelationId({ sessionId: 'sess-never-fallback' })).toBeUndefined();
    expect(toEphemeralForkUsageTelemetryAttributes({ inputTokens: 12, outputTokens: Number.NaN })).toEqual({
      'gen_ai.usage.input_tokens': 12,
    });

    const parentScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: ['hello'],
    });
    const parentHarness = await Harness.open(
      new MemoryStorage(),
      { models: parentScript.models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'test', modelId: 'parent-model' } },
    });
    await parentLane
      .submit({ type: 'input', content: 'seed' }, BACKGROUND_CONTEXT)
      .then((s) => s.wait(BACKGROUND_CONTEXT));

    const recordedUsages: Array<{ usage: Usage; details?: unknown }> = [];
    const emittedEvents: Array<{ event: string; attributes: Record<string, unknown> }> = [];
    const runtime = {
      lane: parentLane,
      readState: async () => ({ model: { provider: 'test', id: 'parent-model' } }),
      async recordUsage(usage: Usage, options?: { details?: unknown }) {
        recordedUsages.push({ usage, details: options?.details });
        return 'usage-' + String(recordedUsages.length);
      },
    } as unknown as DirectHarnessRuntime;

    const forkScript = createScriptedModels({
      provider: 'test',
      modelId: 'parent-model',
      responses: ['turn one', 'turn two', 'turn three'],
    });
    const service = createHeadlessEphemeralForkService({
      runtime,
      models: () => forkScript.models,
      telemetry: {
        async recordEvent(event, attributes) {
          emittedEvents.push({ event, attributes: { ...attributes } });
        },
      },
    });

    try {
      const rawEvalId = 'wake-req-secret-42';
      const expectedOpaque = hashIdentifier(rawEvalId);
      const wakeFork = await service.open({
        metadata: { kind: 'wake-evaluation', slot: 'reminder', requestId: rawEvalId },
      });
      const wakeResult = await wakeFork.run('check wake', async (state) => {
        if (state.idleCount === 1) return { kind: 'followUp', text: 'finish', requestId: 'fu-1' };
        return { kind: 'complete', value: 'done' };
      });
      expect(wakeResult.status).toBe('completed');
      expect(recordedUsages).toHaveLength(2);
      expect(recordedUsages[0]?.details).toMatchObject({
        source: 'ephemeral-fork',
        'wake.evaluation_id': expectedOpaque,
      });

      expect(emittedEvents).toHaveLength(2);
      for (const [idx, emitted] of emittedEvents.entries()) {
        expect(emitted.event).toBe(EPHEMERAL_FORK_USAGE_EVENT);
        expect(emitted.attributes['wake.evaluation_id']).toBe(expectedOpaque);
        expect(emitted.attributes['wake.evaluation_id']).not.toBe(rawEvalId);
        expect(emitted.attributes['po.turn.index']).toBe(idx + 1);
        expect(String(emitted.attributes['request.id'])).toMatch(/^id_[0-9a-f]{8}$/);
        expect(emitted.attributes['gen_ai.usage.input_tokens']).toBe(TEST_USAGE.input);
        expect(emitted.attributes['gen_ai.usage.output_tokens']).toBe(TEST_USAGE.output);
        expect(emitted.attributes['gen_ai.usage.total_tokens']).toBe(TEST_USAGE.totalTokens);
        expect(emitted.attributes['gen_ai.usage.cost']).toBe(TEST_USAGE.cost.total);
      }
      expect(emittedEvents[0]?.attributes['request.id']).not.toBe(emittedEvents[1]?.attributes['request.id']);

      // Non-wake fork without explicit evaluation id emits no wake.evaluation_id (no session fallback).
      const plainFork = await service.open({ metadata: { kind: 'ad-hoc', sessionId: 'sess-123' } });
      const plainResult = await plainFork.run('plain', async () => ({ kind: 'complete', value: 'ok' }));
      expect(plainResult.status).toBe('completed');
      expect(emittedEvents).toHaveLength(3);
      expect(emittedEvents[2]?.attributes['wake.evaluation_id']).toBeUndefined();
      expect(recordedUsages[2]?.details).not.toHaveProperty('wake.evaluation_id');
    } finally {
      await service.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    }
  });

  it('reports driver.abort() rejections safely via Effect.logWarning without breaking cancellation or cleanup', async () => {
    const captured: string[] = [];
    const capture = (...args: unknown[]) => {
      captured.push(args.map((arg) => String(arg)).join(' '));
    };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(capture);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(capture);
    const secret = 'raw-abort-secret-token';
    const createHangingDriver = () => {
      let disposeCount = 0;
      let abortCount = 0;
      const driver: EphemeralForkDriver = {
        submit: async () => 2 as EntryId,
        waitForIdle: () => new Promise<void>(() => undefined),
        activity: async () => ({ isIdle: false, hasPendingMessages: false }),
        readAssistantMessagesAfter: async () => [],
        abort: async () => {
          abortCount++;
          throw new Error(`driver abort exploded: ${secret}`);
        },
        dispose: async () => {
          disposeCount++;
        },
      };
      return { driver, getDisposeCount: () => disposeCount, getAbortCount: () => abortCount };
    };

    try {
      // 1. External signal abort
      const ext = createHangingDriver();
      const extController = new AbortController();
      const extFork = createEphemeralFork({ forkAt: 1 as EntryId, driver: ext.driver, signal: extController.signal });
      const extRun = extFork.run('hi', async () => ({ kind: 'complete', value: 'ok' }));
      setTimeout(() => extController.abort(new Error('caller cancelled')), 10);
      const extResult = await extRun;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(extResult.status).toBe('aborted');
      expect(ext.getAbortCount()).toBe(1);
      expect(ext.getDisposeCount()).toBe(1);

      // 2. Explicit fork.abort()
      const explicit = createHangingDriver();
      const explicitFork = createEphemeralFork({ forkAt: 1 as EntryId, driver: explicit.driver });
      const explicitRun = explicitFork.run('hi', async () => ({ kind: 'complete', value: 'ok' }));
      await expect(explicitFork.abort()).resolves.toBeUndefined();
      const explicitResult = await explicitRun;
      expect(explicitResult.status).toBe('aborted');
      expect(explicit.getAbortCount()).toBe(1);
      expect(explicit.getDisposeCount()).toBe(1);

      // 3. Timeout abort
      const timed = createHangingDriver();
      const timedFork = createEphemeralFork({ forkAt: 1 as EntryId, driver: timed.driver, timeoutMs: 15 });
      const timedResult = await timedFork.run('hi', async () => ({ kind: 'complete', value: 'ok' }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(timedResult.status).toBe('timeout');
      expect(timed.getAbortCount()).toBe(1);
      expect(timed.getDisposeCount()).toBe(1);

      const combined = captured.join('\n');
      expect(combined).toContain('Ephemeral fork driver abort failed during external abort.');
      expect(combined).toContain('Ephemeral fork driver abort failed during abort.');
      expect(combined).toContain('Ephemeral fork driver abort failed during timeout.');
      expect(combined).not.toContain(secret);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
