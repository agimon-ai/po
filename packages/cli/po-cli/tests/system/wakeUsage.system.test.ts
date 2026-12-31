import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import type { PoEphemeralForkService } from '@agimon-ai/po-core/childSession';
import type { DirectHarnessRuntime } from '@agimon-ai/po-core/server';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type Models,
  type ToolCall,
  type Usage,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');
const coreRequire = createRequire(resolve(REPO_ROOT, 'packages/core/po-core/package.json'));

async function loadModule<T>(relPath: string): Promise<T> {
  return (await import(pathToFileURL(resolve(REPO_ROOT, relPath)).href)) as T;
}

async function loadCoreAgent(): Promise<{
  Harness: {
    open(
      storage: unknown,
      deps: { models: Models; registry: unknown },
      context: unknown,
    ): Promise<{
      root(
        context: unknown,
        options: unknown,
      ): Promise<{
        id: string;
        configure(options: unknown, context: unknown): Promise<void>;
        submit(input: unknown, context: unknown): Promise<{ wait(context: unknown): Promise<{ entry?: string }> }>;
        waitForIdle(context: unknown): Promise<void>;
      }>;
      close(context: unknown): Promise<void>;
    }>;
  };
  MemoryStorage: new () => unknown;
  createRegistry: () => unknown;
}> {
  const entryPath = coreRequire.resolve('@agimon-ai/po-agent');
  return (await import(pathToFileURL(entryPath).href)) as ReturnType<typeof loadCoreAgent> extends Promise<infer R>
    ? R
    : never;
}

interface UsageSample {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

interface WakeEvaluatorUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  cost?: number;
}

interface RecordedUsageCall {
  usage: Usage;
  details: Record<string, unknown>;
}

interface CapturedLogEvent {
  eventName: string;
  attributes: Record<string, unknown>;
  traceContext?: { traceId?: string; spanId?: string };
}

interface CapturedForkTelemetryEvent {
  name: string;
  attributes: Record<string, unknown>;
}

interface CapturedSpan {
  name: string;
  attributes: Record<string, unknown>;
  traceContext: { traceId: string; spanId: string };
}

interface LogStorageLike {
  initializeDatabase(path: string, reset?: boolean): Promise<void>;
  insertBatch(
    rows: ReadonlyArray<{
      timestamp: Date;
      level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
      service: string;
      sessionId?: string;
      traceId?: string;
      spanId?: string;
      signalType?: 'log' | 'span' | 'metric';
      message: string;
      metadata?: Record<string, unknown>;
    }>,
  ): Promise<void>;
  disconnect(): Promise<void>;
}

interface AuxiliaryUsageReportLike {
  totals: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    reasoningOutputTokens: number | null;
    totalTokens: number | null;
    cost: number | null;
  };
  reconciliation: {
    groups: number;
    authoritativeGroups: number;
    evaluatorOnlyGroups: number;
    unavailableGroups: number;
    reconciledGroups: number;
    mismatchedGroups: number;
    ignoredEvaluatorDuplicates: number;
    deduplicatedAuthoritativeRecords: number;
    excludedSpanRecords: number;
  };
  groups: Array<{
    correlationKey: string;
    source: 'authoritative' | 'evaluator' | 'unavailable';
    usage: {
      inputTokens: number | null;
      outputTokens: number | null;
      cacheReadTokens: number | null;
      cacheWriteTokens: number | null;
      reasoningOutputTokens: number | null;
      totalTokens: number | null;
      cost: number | null;
    };
    reconciliation: {
      authoritativeRecords: number;
      evaluatorRecords: number;
      ignoredEvaluatorDuplicates: number;
      deduplicatedAuthoritativeRecords: number;
      matched: boolean;
      hasMismatch: boolean;
      delta: Record<string, number | null> | null;
    };
    metrics: Record<string, string | number | boolean>;
    lastSeen: string | null;
  }>;
}

interface LogUsageServiceLike {
  getAuxiliaryUsage(filters?: { sessionId?: string }): Promise<AuxiliaryUsageReportLike>;
}

function makeUsage(sample: UsageSample): Usage {
  return {
    input: sample.input,
    output: sample.output,
    cacheRead: sample.cacheRead,
    cacheWrite: sample.cacheWrite,
    totalTokens: sample.totalTokens,
    cost: {
      input: sample.cost * 0.4,
      output: sample.cost * 0.4,
      cacheRead: sample.cost * 0.1,
      cacheWrite: sample.cost * 0.1,
      total: sample.cost,
    },
  };
}

function sumSamples(samples: readonly UsageSample[]): UsageSample {
  return samples.reduce<UsageSample>(
    (acc, item) => ({
      input: acc.input + item.input,
      output: acc.output + item.output,
      cacheRead: acc.cacheRead + item.cacheRead,
      cacheWrite: acc.cacheWrite + item.cacheWrite,
      totalTokens: acc.totalTokens + item.totalTokens,
      cost: Number((acc.cost + item.cost).toFixed(6)),
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
  );
}

function makeAssistantResponse(
  model: Model<string>,
  text: string,
  sample: UsageSample,
  options?: { stopReason?: 'stop' | 'error'; errorMessage?: string },
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeUsage(sample),
    stopReason: options?.stopReason ?? 'stop',
    ...(options?.errorMessage ? { errorMessage: options.errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function makeToolCallResponse(
  model: Model<string>,
  toolName: string,
  args: ToolCall['arguments'],
  callId: string,
  sample: UsageSample,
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
    usage: makeUsage(sample),
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

function createScriptedModels(responsesByCall: readonly AssistantMessage[]) {
  let responseIndex = 0;
  const model: Model<string> = {
    id: 'wake-usage-offline-model',
    name: 'wake-usage-offline-model',
    api: 'scripted-wake-usage',
    provider: 'offline',
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16_000,
    maxTokens: 1024,
  };
  const models = {
    getAuth: vi.fn(),
    getModel(provider: string, modelId: string) {
      return provider === model.provider && modelId === model.id ? model : undefined;
    },
    streamSimple() {
      const message =
        responsesByCall[responseIndex++] ??
        makeAssistantResponse(model, '{"shouldAct":false,"action":null}', {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: 0.0001,
        });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        if (message.stopReason === 'error') {
          stream.push({ type: 'error', reason: 'error', error: message });
        } else {
          stream.push({
            type: 'done',
            reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
            message,
          });
        }
      });
      return stream;
    },
    async completeSimple() {
      return makeAssistantResponse(model, 'Compacted summary.', {
        input: 5,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 10,
        cost: 0.0001,
      });
    },
  } as unknown as Models;
  return { models, model };
}

async function createForkHarness(options: { responses: readonly AssistantMessage[]; canaryEvidence?: string }) {
  const [{ Harness, MemoryStorage, createRegistry }, { createHeadlessEphemeralForkService }] = await Promise.all([
    loadCoreAgent(),
    loadModule<{
      createHeadlessEphemeralForkService: (opts: {
        runtime: DirectHarnessRuntime;
        models: () => Models;
        isAuthorized?: () => boolean | Promise<boolean>;
      }) => PoEphemeralForkService & { close(): Promise<void> };
    }>('packages/core/po-core/src/systems/child/adapters/headlessEphemeralFork.ts'),
  ]);

  const { models: parentModels, model } = createScriptedModels([]);
  const { models } = createScriptedModels(options.responses);
  const storage = new MemoryStorage();
  const registry = createRegistry();
  const parentHarness = await Harness.open(storage, { models: parentModels, registry }, BACKGROUND_CONTEXT);
  const parentLane = await parentHarness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  const parentSubmission = await parentLane.submit(
    { type: 'input', content: 'Parent context ready.', requestId: 'parent-seed-1' },
    BACKGROUND_CONTEXT,
  );
  await parentSubmission.wait(BACKGROUND_CONTEXT);

  const recordedUsage: RecordedUsageCall[] = [];
  const runtime = {
    lane: parentLane,
    readState: async () => ({ model: { provider: model.provider, id: model.id } }),
    getCurrentModel: () => model,
    getThinkingLevel: () => undefined,
    getSystemPrompt: () => 'You are a wake evaluator.',
    recordUsage: vi.fn(async (usage: Usage, meta?: { details?: JsonValue }) => {
      recordedUsage.push({
        usage,
        details: (meta?.details && typeof meta.details === 'object' && !Array.isArray(meta.details)
          ? meta.details
          : {}) as Record<string, unknown>,
      });
    }),
  } as unknown as DirectHarnessRuntime;

  const inspectTool = {
    name: 'inspect_status',
    label: 'Inspect status',
    description: 'Read-only status inspection tool',
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [
          {
            type: 'text' as const,
            text: options.canaryEvidence ?? 'Routine target status is pending.',
          },
        ],
        details: {},
      };
    },
  };

  const emittedUsageEvents: CapturedForkTelemetryEvent[] = [];
  const forkService = createHeadlessEphemeralForkService({
    runtime,
    models: () => models,
    isAuthorized: () => true,
    telemetry: {
      recordEvent(name: string, attributes?: Record<string, unknown>) {
        emittedUsageEvents.push({
          name,
          attributes: attributes ? { ...attributes } : {},
        });
      },
    },
  } as never);

  return {
    model,
    forkService,
    recordedUsage,
    emittedUsageEvents,
    inspectTool,
    async close() {
      await forkService.close();
      await parentHarness.close(BACKGROUND_CONTEXT);
    },
  };
}

function createCapturingWakeTelemetry() {
  const events: CapturedLogEvent[] = [];
  const spans: CapturedSpan[] = [];
  let spanCounter = 0;

  return {
    events,
    spans,
    telemetryFactory: async () =>
      ({
        backend: 'logsink',
        enabled: true,
        logger: {
          trace: vi.fn(),
          info: vi.fn(),
          debug: vi.fn(
            (
              eventName: string,
              payload?: { attributes?: Record<string, unknown> },
              traceContext?: { traceId?: string; spanId?: string },
            ) => {
              events.push({
                eventName,
                attributes: payload?.attributes ?? {},
                ...(traceContext ? { traceContext } : {}),
              });
            },
          ),
          warn: vi.fn(),
          error: vi.fn(),
          fatal: vi.fn(),
          getTraceContext: vi.fn(() => ({})),
          flush: vi.fn(async () => undefined),
          shutdown: vi.fn(async () => undefined),
        },
        runInSpan: async <T>(
          name: string,
          attributes: Record<string, unknown>,
          callback: (ctx: { traceId: string; spanId: string }) => Promise<T> | T,
          parent?: { traceId?: string; spanId?: string },
        ) => {
          spanCounter += 1;
          const ctx = {
            traceId: parent?.traceId ?? `trace-wake-${spanCounter}`,
            spanId: `span-wake-${spanCounter}`,
          };
          spans.push({ name, attributes, traceContext: ctx });
          return callback(ctx);
        },
        flush: vi.fn(async () => undefined),
        shutdown: vi.fn(async () => undefined),
      }) as never,
  };
}

function mapOutcomeStatus(
  status: 'act' | 'no-op' | 'discarded',
  reason?: string,
): 'act' | 'no-op' | 'invalid-schema' | 'superseded' | 'timeout' | 'unavailable' | 'aborted' | 'revoked' {
  if (status === 'act') return 'act';
  if (status === 'no-op') return 'no-op';
  if (reason === 'timeout') return 'timeout';
  if (reason === 'aborted') return 'aborted';
  if (reason === 'revoked') return 'revoked';
  if (reason === 'superseded') return 'superseded';
  if (reason === 'invalid_schema') return 'invalid-schema';
  return 'unavailable';
}

describe('wake usage reconciliation (offline end-to-end)', () => {
  it('reconciles actual multi-turn fork usage, wake telemetry, and logsink records with zero double counting across distinct evaluations and main turns', async () => {
    const [
      { evaluateWake },
      { buildWakeEvaluatorOutcomeEntry, createWakeTelemetry, WAKE_TELEMETRY_EVENT },
      { createNodeLogStorageHost },
      { LogStorageService },
      { LogUsageService },
      { hashIdentifier },
    ] = await Promise.all([
      loadModule<{
        evaluateWake: (input: {
          runId: string;
          fork: unknown;
          prompt: {
            slot: 'routine';
            now: number;
            maxTurns: number;
            timeoutMs: number;
            evidence?: string;
          };
          maxTurns: number;
        }) => Promise<{
          status: 'act' | 'no-op' | 'discarded';
          reason?: string;
          turnsUsed: number;
          schemaCorrections: number;
          usage?: WakeEvaluatorUsage;
        }>;
      }>('packages/foundations/po-wake/src/services/wakeEvaluator/index.ts'),
      loadModule<{
        WAKE_TELEMETRY_EVENT: { evaluator: string };
        createWakeTelemetry: (opts: { env: { PO_LOG_LEVEL: string }; telemetryFactory: () => Promise<unknown> }) => {
          evaluator?: (payload: {
            slot: 'routine';
            outcome: ReturnType<typeof mapOutcomeStatus>;
            durationMs: number;
            turnsUsed: number;
            schemaCorrections: number;
            freshnessRefreshes: number;
            usage?: WakeEvaluatorUsage;
            evaluationId?: string;
            traceContext?: { traceId?: string; spanId?: string };
          }) => void;
          runInSpan?: <T>(
            name: 'po_wake.evaluator',
            attributes: Record<string, string | number | boolean | undefined>,
            callback: (ctx?: { traceId?: string; spanId?: string }) => Promise<T> | T,
          ) => Promise<T>;
          shutdown(): Promise<void>;
        };
        buildWakeEvaluatorOutcomeEntry: (
          payload: {
            slot: 'routine';
            outcome: ReturnType<typeof mapOutcomeStatus>;
            durationMs: number;
            turnsUsed: number;
            schemaCorrections: number;
            freshnessRefreshes: number;
            usage?: WakeEvaluatorUsage;
          },
          at: number,
        ) => Record<string, unknown>;
      }>('packages/foundations/po-wake/src/services/wakeTelemetry/index.ts'),
      loadModule<{ createNodeLogStorageHost: () => unknown }>('packages/tooling/po-logsink/src/bin/nodeHost.ts'),
      loadModule<{ LogStorageService: new (host: unknown) => LogStorageLike }>(
        'packages/tooling/po-logsink/src/services/LogStorageService.ts',
      ),
      loadModule<{ LogUsageService: new (storage: LogStorageLike) => LogUsageServiceLike }>(
        'packages/tooling/po-logsink/src/services/LogUsageService.ts',
      ),
      loadModule<{ hashIdentifier: (value: string) => string }>(
        'packages/tooling/po-logsink/src/telemetry/core/sanitize.ts',
      ),
    ]);

    const evalATurn1: UsageSample = {
      input: 120,
      output: 30,
      cacheRead: 20,
      cacheWrite: 10,
      totalTokens: 180,
      cost: 0.002,
    };
    const evalATurn2: UsageSample = {
      input: 200,
      output: 50,
      cacheRead: 40,
      cacheWrite: 0,
      totalTokens: 290,
      cost: 0.0035,
    };
    const evalBTurn1: UsageSample = {
      input: 90,
      output: 25,
      cacheRead: 15,
      cacheWrite: 5,
      totalTokens: 135,
      cost: 0.0015,
    };
    const mainTurnSample: UsageSample = {
      input: 500,
      output: 120,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 620,
      cost: 0.01,
    };

    const canaryPrompt = 'CANARY_PROMPT_PRIVATE_771';
    const canaryThought = 'CANARY_THOUGHT_PRIVATE_882';
    const canaryAction = 'CANARY_ACTION_PRIVATE_993';
    const canaryEvidence = 'CANARY_EVIDENCE_PRIVATE_445';
    const canaryMetadata = 'CANARY_METADATA_PRIVATE_556';

    const probe = await createForkHarness({ responses: [] });
    const model = probe.model;
    await probe.close();

    const evalAHarness = await createForkHarness({
      canaryEvidence,
      responses: [
        makeToolCallResponse(model, 'inspect_status', {}, 'call-a-1', evalATurn1, canaryThought),
        makeAssistantResponse(
          model,
          JSON.stringify({ shouldAct: true, action: canaryAction, thought: canaryThought }),
          evalATurn2,
        ),
      ],
    });
    const evalBHarness = await createForkHarness({
      responses: [makeAssistantResponse(model, JSON.stringify({ shouldAct: false, action: null }), evalBTurn1)],
    });

    const capture = createCapturingWakeTelemetry();
    const wakeTelemetry = createWakeTelemetry({
      env: { PO_LOG_LEVEL: 'debug' },
      telemetryFactory: capture.telemetryFactory,
    });
    const storage = new LogStorageService(createNodeLogStorageHost());
    await storage.initializeDatabase(':memory:', true);
    const logUsage = new LogUsageService(storage);

    const sessionId = 'session-wake-usage-e2e';
    const evalAId = 'eval-req-a';
    const evalBId = 'eval-req-b';

    try {
      const evalAFork = await evalAHarness.forkService.open({
        tools: [evalAHarness.inspectTool] as never,
        maxTurns: 4,
        timeoutMs: 10_000,
        metadata: { kind: 'wake-evaluation', slot: 'routine', requestId: evalAId },
      });
      const evalAOutcome = await evaluateWake({
        runId: evalAId,
        fork: evalAFork,
        prompt: { slot: 'routine', now: 1_000, maxTurns: 4, timeoutMs: 10_000, evidence: canaryPrompt },
        maxTurns: 4,
      });

      const evalBFork = await evalBHarness.forkService.open({
        maxTurns: 3,
        timeoutMs: 10_000,
        metadata: { kind: 'wake-evaluation', slot: 'routine', requestId: evalBId },
      });
      const evalBOutcome = await evaluateWake({
        runId: evalBId,
        fork: evalBFork,
        prompt: { slot: 'routine', now: 2_000, maxTurns: 3, timeoutMs: 10_000, evidence: canaryPrompt },
        maxTurns: 3,
      });

      const expectedA = sumSamples([evalATurn1, evalATurn2]);
      const expectedB = sumSamples([evalBTurn1]);
      const expectedCombined = sumSamples([expectedA, expectedB]);

      expect(evalAOutcome.status).toBe('act');
      expect(evalAOutcome.usage).toEqual({
        inputTokens: expectedA.input,
        outputTokens: expectedA.output,
        cacheReadTokens: expectedA.cacheRead,
        cacheWriteTokens: expectedA.cacheWrite,
        totalTokens: expectedA.totalTokens,
        cost: expectedA.cost,
      });
      expect(evalAHarness.recordedUsage).toHaveLength(2);
      expect(evalAHarness.emittedUsageEvents).toHaveLength(2);
      expect(evalAHarness.recordedUsage[0]?.details).toMatchObject({
        source: 'ephemeral-fork',
        kind: 'wake-evaluation',
        slot: 'routine',
        requestId: evalAId,
      });

      expect(evalBOutcome.status).toBe('no-op');
      expect(evalBOutcome.usage).toEqual({
        inputTokens: expectedB.input,
        outputTokens: expectedB.output,
        cacheReadTokens: expectedB.cacheRead,
        cacheWriteTokens: expectedB.cacheWrite,
        totalTokens: expectedB.totalTokens,
        cost: expectedB.cost,
      });
      expect(evalBHarness.recordedUsage).toHaveLength(1);
      expect(evalBHarness.emittedUsageEvents).toHaveLength(1);

      const evalATrace = { traceId: 'trace-eval-a', spanId: 'span-eval-a' };
      const evalBTrace = { traceId: 'trace-eval-b', spanId: 'span-eval-b' };

      const payloadA = {
        slot: 'routine' as const,
        outcome: mapOutcomeStatus(evalAOutcome.status, evalAOutcome.reason),
        durationMs: 250,
        turnsUsed: evalAOutcome.turnsUsed,
        schemaCorrections: evalAOutcome.schemaCorrections,
        freshnessRefreshes: 0,
        usage: evalAOutcome.usage,
        evaluationId: evalAId,
        traceContext: evalATrace,
      };
      const payloadB = {
        slot: 'routine' as const,
        outcome: mapOutcomeStatus(evalBOutcome.status, evalBOutcome.reason),
        durationMs: 110,
        turnsUsed: evalBOutcome.turnsUsed,
        schemaCorrections: evalBOutcome.schemaCorrections,
        freshnessRefreshes: 0,
        usage: evalBOutcome.usage,
        evaluationId: evalBId,
        traceContext: evalBTrace,
      };

      const outcomeEntryA = buildWakeEvaluatorOutcomeEntry(payloadA, 1_250);
      const outcomeEntryB = buildWakeEvaluatorOutcomeEntry(payloadB, 2_110);

      wakeTelemetry.evaluator?.(payloadA);
      wakeTelemetry.evaluator?.(payloadB);
      await vi.waitFor(() => expect(capture.events).toHaveLength(2));
      await wakeTelemetry.shutdown();

      const eventA = capture.events[0]!;
      const eventB = capture.events[1]!;
      expect(eventA.eventName).toBe(WAKE_TELEMETRY_EVENT.evaluator);
      expect(eventB.eventName).toBe(WAKE_TELEMETRY_EVENT.evaluator);
      const hashedEvalAId = hashIdentifier(evalAId);
      const hashedEvalBId = hashIdentifier(evalBId);
      expect(eventA.attributes['wake.evaluation_id']).toBe(hashedEvalAId);
      expect(eventB.attributes['wake.evaluation_id']).toBe(hashedEvalBId);
      expect(evalAHarness.emittedUsageEvents[0]?.attributes['wake.evaluation_id']).toBe(hashedEvalAId);
      expect(evalAHarness.recordedUsage[0]?.details['wake.evaluation_id']).toBe(hashedEvalAId);
      expect(evalBHarness.emittedUsageEvents[0]?.attributes['wake.evaluation_id']).toBe(hashedEvalBId);
      expect(evalBHarness.recordedUsage[0]?.details['wake.evaluation_id']).toBe(hashedEvalBId);

      // Insert the actual emitted ephemeral_fork.llm_usage and po_wake.evaluator
      // events verbatim (no synthetic correlation key rewriting), plus a duplicate
      // authoritative record, duplicate evaluator summary, span copy, and an
      // unrelated main-agent turn that must stay excluded.
      const baseTime = new Date('2026-12-21T10:00:00.000Z').getTime();
      const firstForkEventA = evalAHarness.emittedUsageEvents[0]!;
      await storage.insertBatch([
        ...evalAHarness.emittedUsageEvents.map((ev, idx) => ({
          timestamp: new Date(baseTime + idx * 100),
          level: 'info' as const,
          service: 'po-core',
          sessionId,
          traceId: 'trace-fork-raw-a',
          spanId: `span-fork-raw-a-${idx + 1}`,
          message: ev.name,
          metadata: ev.attributes,
        })),
        // Duplicate authoritative record for Eval A turn 1 (same emitted attributes)
        {
          timestamp: new Date(baseTime + 150),
          level: 'info',
          service: 'po-core',
          sessionId,
          traceId: 'trace-fork-raw-a',
          spanId: 'span-fork-raw-a-dup',
          message: firstForkEventA.name,
          metadata: firstForkEventA.attributes,
        },
        // Evaluator summary event for Eval A + repeated summary + span copy
        {
          timestamp: new Date(baseTime + 300),
          level: 'info',
          service: 'po-wake',
          sessionId,
          traceId: evalATrace.traceId,
          spanId: evalATrace.spanId,
          message: eventA.eventName,
          metadata: eventA.attributes,
        },
        {
          timestamp: new Date(baseTime + 310),
          level: 'info',
          service: 'po-wake',
          sessionId,
          traceId: evalATrace.traceId,
          spanId: evalATrace.spanId,
          message: eventA.eventName,
          metadata: eventA.attributes,
        },
        {
          timestamp: new Date(baseTime + 320),
          level: 'info',
          service: 'po-wake',
          sessionId,
          traceId: evalATrace.traceId,
          spanId: evalATrace.spanId,
          signalType: 'span',
          message: eventA.eventName,
          metadata: eventA.attributes,
        },
        // Eval B actual emitted authoritative record + evaluator summary
        ...evalBHarness.emittedUsageEvents.map((ev, idx) => ({
          timestamp: new Date(baseTime + 1_000 + idx * 100),
          level: 'info' as const,
          service: 'po-core',
          sessionId,
          traceId: 'trace-fork-raw-b',
          spanId: `span-fork-raw-b-${idx + 1}`,
          message: ev.name,
          metadata: ev.attributes,
        })),
        {
          timestamp: new Date(baseTime + 1_200),
          level: 'info',
          service: 'po-wake',
          sessionId,
          traceId: evalBTrace.traceId,
          spanId: evalBTrace.spanId,
          message: eventB.eventName,
          metadata: eventB.attributes,
        },
        // Unrelated main-session turn (distinct trace, no wake.evaluation_id)
        {
          timestamp: new Date(baseTime + 2_000),
          level: 'info',
          service: 'pi',
          sessionId,
          traceId: 'trace-main-turn-1',
          spanId: 'span-main-turn-1',
          message: 'po.turn.finished',
          metadata: {
            'po.turn.index': 1,
            'gen_ai.usage.input_tokens': mainTurnSample.input,
            'gen_ai.usage.output_tokens': mainTurnSample.output,
            'gen_ai.usage.total_tokens': mainTurnSample.totalTokens,
            'gen_ai.usage.cost': mainTurnSample.cost,
          },
        },
      ]);

      const report = await logUsage.getAuxiliaryUsage({ sessionId });

      expect(report.reconciliation.groups).toBe(2);
      expect(report.reconciliation.authoritativeGroups).toBe(2);
      expect(report.reconciliation.evaluatorOnlyGroups).toBe(0);
      expect(report.reconciliation.unavailableGroups).toBe(0);
      expect(report.reconciliation.reconciledGroups).toBe(2);
      expect(report.reconciliation.mismatchedGroups).toBe(0);
      expect(report.reconciliation.ignoredEvaluatorDuplicates).toBe(3);
      expect(report.reconciliation.deduplicatedAuthoritativeRecords).toBe(1);
      expect(report.reconciliation.excludedSpanRecords).toBe(1);

      expect(report.totals.inputTokens).toBe(expectedCombined.input);
      expect(report.totals.outputTokens).toBe(expectedCombined.output);
      expect(report.totals.cacheReadTokens).toBe(expectedCombined.cacheRead);
      expect(report.totals.cacheWriteTokens).toBe(expectedCombined.cacheWrite);
      expect(report.totals.totalTokens).toBe(expectedCombined.totalTokens);
      expect(report.totals.cost).toBeCloseTo(expectedCombined.cost, 6);

      const groupA = report.groups.find((g) => g.correlationKey === hashedEvalAId);
      const groupB = report.groups.find((g) => g.correlationKey === hashedEvalBId);
      expect(groupA?.source).toBe('authoritative');
      expect(groupA?.reconciliation.matched).toBe(true);
      expect(groupA?.reconciliation.hasMismatch).toBe(false);
      expect(groupA?.reconciliation.ignoredEvaluatorDuplicates).toBe(2);
      expect(groupA?.reconciliation.deduplicatedAuthoritativeRecords).toBe(1);
      expect(groupB?.source).toBe('authoritative');
      expect(groupB?.reconciliation.matched).toBe(true);
      expect(groupB?.reconciliation.hasMismatch).toBe(false);

      // Private canary non-leakage across telemetry, outcome entries, and logsink report.
      const serialized = JSON.stringify({
        forkEventsA: evalAHarness.emittedUsageEvents,
        forkEventsB: evalBHarness.emittedUsageEvents,
        events: capture.events,
        spans: capture.spans,
        outcomeEntryA,
        outcomeEntryB,
        report,
      });
      for (const canary of [canaryPrompt, canaryThought, canaryAction, canaryEvidence, canaryMetadata]) {
        expect(serialized).not.toContain(canary);
      }
    } finally {
      await storage.disconnect();
      await evalAHarness.close();
      await evalBHarness.close();
    }
  });

  it('preserves partial fork usage on provider failure and keeps absent usage null without fabricating zero', async () => {
    const [
      { evaluateWake },
      { createWakeTelemetry },
      { createNodeLogStorageHost },
      { LogStorageService },
      { LogUsageService },
    ] = await Promise.all([
      loadModule<{
        evaluateWake: (input: {
          runId: string;
          fork: unknown;
          prompt: { slot: 'routine'; now: number; maxTurns: number; timeoutMs: number };
          maxTurns: number;
        }) => Promise<{ status: string; reason?: string; usage?: WakeEvaluatorUsage }>;
      }>('packages/foundations/po-wake/src/services/wakeEvaluator/index.ts'),
      loadModule<{
        createWakeTelemetry: (opts: { env: { PO_LOG_LEVEL: string }; telemetryFactory: () => Promise<unknown> }) => {
          evaluator?: (payload: Record<string, unknown>) => void;
          shutdown(): Promise<void>;
        };
      }>('packages/foundations/po-wake/src/services/wakeTelemetry/index.ts'),
      loadModule<{ createNodeLogStorageHost: () => unknown }>('packages/tooling/po-logsink/src/bin/nodeHost.ts'),
      loadModule<{ LogStorageService: new (host: unknown) => LogStorageLike }>(
        'packages/tooling/po-logsink/src/services/LogStorageService.ts',
      ),
      loadModule<{ LogUsageService: new (storage: LogStorageLike) => LogUsageServiceLike }>(
        'packages/tooling/po-logsink/src/services/LogUsageService.ts',
      ),
    ]);

    const canaryError = 'CANARY_ERROR_PRIVATE_664';
    const partialSample: UsageSample = {
      input: 77,
      output: 13,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 90,
      cost: 0.0009,
    };

    const probe = await createForkHarness({ responses: [] });
    const model = probe.model;
    await probe.close();

    const failHarness = await createForkHarness({
      responses: [
        makeAssistantResponse(model, '', partialSample, {
          stopReason: 'error',
          errorMessage: `provider exploded: ${canaryError}`,
        }),
      ],
    });
    const capture = createCapturingWakeTelemetry();
    const wakeTelemetry = createWakeTelemetry({
      env: { PO_LOG_LEVEL: 'debug' },
      telemetryFactory: capture.telemetryFactory,
    });
    const storage = new LogStorageService(createNodeLogStorageHost());
    await storage.initializeDatabase(':memory:', true);
    const logUsage = new LogUsageService(storage);

    try {
      const fork = await failHarness.forkService.open({
        maxTurns: 2,
        timeoutMs: 10_000,
        metadata: { kind: 'wake-evaluation', slot: 'routine', requestId: 'eval-fail-c' },
      });
      const outcome = await evaluateWake({
        runId: 'eval-fail-c',
        fork,
        prompt: { slot: 'routine', now: 3_000, maxTurns: 2, timeoutMs: 10_000 },
        maxTurns: 2,
      });

      expect(outcome.status).toBe('discarded');
      expect(outcome.reason).toBe('provider_error');
      expect(outcome.usage).toEqual({
        inputTokens: partialSample.input,
        outputTokens: partialSample.output,
        cacheReadTokens: partialSample.cacheRead,
        cacheWriteTokens: partialSample.cacheWrite,
        totalTokens: partialSample.totalTokens,
        cost: partialSample.cost,
      });

      wakeTelemetry.evaluator?.({
        slot: 'routine',
        outcome: 'unavailable',
        durationMs: 42,
        turnsUsed: 0,
        schemaCorrections: 0,
        freshnessRefreshes: 0,
        evaluationId: 'eval-absent-d',
      });
      await vi.waitFor(() => expect(capture.events).toHaveLength(1));
      await wakeTelemetry.shutdown();

      await storage.insertBatch([
        {
          timestamp: new Date('2026-12-21T10:05:00.000Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-wake-absent',
          message: capture.events[0]!.eventName,
          metadata: capture.events[0]!.attributes,
        },
      ]);

      const report = await logUsage.getAuxiliaryUsage({ sessionId: 'session-wake-absent' });
      expect(report.reconciliation.unavailableGroups).toBe(1);
      expect(report.groups[0]?.source).toBe('unavailable');
      expect(report.groups[0]?.usage.totalTokens).toBeNull();
      expect(report.groups[0]?.usage.cost).toBeNull();
      expect(report.totals.totalTokens).toBeNull();
      expect(JSON.stringify({ outcome, events: capture.events, report })).not.toContain(canaryError);
    } finally {
      await storage.disconnect();
      await failHarness.close();
    }
  });

  it('characterizes the metadata.requestId vs wake.evaluation_id correlation gap when no trace matches', async () => {
    const [{ createNodeLogStorageHost }, { LogStorageService }, { LogUsageService }] = await Promise.all([
      loadModule<{ createNodeLogStorageHost: () => unknown }>('packages/tooling/po-logsink/src/bin/nodeHost.ts'),
      loadModule<{ LogStorageService: new (host: unknown) => LogStorageLike }>(
        'packages/tooling/po-logsink/src/services/LogStorageService.ts',
      ),
      loadModule<{ LogUsageService: new (storage: LogStorageLike) => LogUsageServiceLike }>(
        'packages/tooling/po-logsink/src/services/LogUsageService.ts',
      ),
    ]);

    const storage = new LogStorageService(createNodeLogStorageHost());
    await storage.initializeDatabase(':memory:', true);
    const logUsage = new LogUsageService(storage);
    const sessionId = 'session-correlation-gap';

    try {
      await storage.insertBatch([
        {
          timestamp: new Date('2026-12-21T10:10:00.000Z'),
          level: 'info',
          service: 'model-proxy',
          sessionId,
          traceId: 'trace-raw-fork-1',
          message: 'model_proxy.llm_usage',
          metadata: {
            source: 'ephemeral-fork',
            kind: 'wake-evaluation',
            slot: 'routine',
            requestId: 'eval-gap-1',
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 20,
            'gen_ai.usage.total_tokens': 120,
            'gen_ai.usage.cost': 0.001,
          },
        },
        {
          timestamp: new Date('2026-12-21T10:10:01.000Z'),
          level: 'info',
          service: 'po-wake',
          sessionId,
          traceId: 'trace-evaluator-1',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-gap-1',
            'wake.usage.input_tokens': 100,
            'wake.usage.output_tokens': 20,
            'wake.usage.total_tokens': 120,
            'wake.usage.cost': 0.001,
          },
        },
      ]);

      const report = await logUsage.getAuxiliaryUsage({ sessionId });
      expect(report.reconciliation.groups).toBe(1);
      expect(report.reconciliation.reconciledGroups).toBe(0);
      expect(report.reconciliation.evaluatorOnlyGroups).toBe(1);
      expect(report.groups[0]?.source).toBe('evaluator');
    } finally {
      await storage.disconnect();
    }
  });

  it('reconciles retries sharing a deadline requestId without collapsing groups or leaking canaries using actual emitted keys', async () => {
    const [
      { evaluateWake },
      { createWakeTelemetry, WAKE_TELEMETRY_EVENT },
      { createNodeLogStorageHost },
      { LogStorageService },
      { LogUsageService },
    ] = await Promise.all([
      loadModule<{
        evaluateWake: (input: {
          runId: string;
          fork: unknown;
          prompt: {
            slot: 'routine';
            now: number;
            maxTurns: number;
            timeoutMs: number;
            evidence?: string;
          };
          maxTurns: number;
        }) => Promise<{
          status: 'act' | 'no-op' | 'discarded';
          reason?: string;
          turnsUsed: number;
          schemaCorrections: number;
          usage?: WakeEvaluatorUsage;
        }>;
      }>('packages/foundations/po-wake/src/services/wakeEvaluator/index.ts'),
      loadModule<{
        WAKE_TELEMETRY_EVENT: { evaluator: string };
        createWakeTelemetry: (opts: { env: { PO_LOG_LEVEL: string }; telemetryFactory: () => Promise<unknown> }) => {
          evaluator?: (payload: {
            slot: 'routine';
            outcome: ReturnType<typeof mapOutcomeStatus>;
            durationMs: number;
            turnsUsed: number;
            schemaCorrections: number;
            freshnessRefreshes: number;
            usage?: WakeEvaluatorUsage;
            evaluationId?: string;
            traceContext?: { traceId?: string; spanId?: string };
          }) => void;
          shutdown(): Promise<void>;
        };
      }>('packages/foundations/po-wake/src/services/wakeTelemetry/index.ts'),
      loadModule<{ createNodeLogStorageHost: () => unknown }>('packages/tooling/po-logsink/src/bin/nodeHost.ts'),
      loadModule<{ LogStorageService: new (host: unknown) => LogStorageLike }>(
        'packages/tooling/po-logsink/src/services/LogStorageService.ts',
      ),
      loadModule<{ LogUsageService: new (storage: LogStorageLike) => LogUsageServiceLike }>(
        'packages/tooling/po-logsink/src/services/LogUsageService.ts',
      ),
    ]);

    const sharedDeadlineRequestId = 'deadline-shared-retry-1';
    const retryAttempt1EvalId = 'wake-eval-retry-attempt-1';
    const retryAttempt2EvalId = 'wake-eval-retry-attempt-2';
    const canaryError = 'CANARY_RETRY_ERROR_PRIVATE_311';
    const canaryAction = 'CANARY_RETRY_ACTION_PRIVATE_422';
    const canaryPrompt = 'CANARY_RETRY_PROMPT_PRIVATE_533';

    const attempt1Partial: UsageSample = {
      input: 65,
      output: 15,
      cacheRead: 10,
      cacheWrite: 0,
      totalTokens: 90,
      cost: 0.001,
    };
    const attempt2Turn1: UsageSample = {
      input: 110,
      output: 20,
      cacheRead: 25,
      cacheWrite: 5,
      totalTokens: 160,
      cost: 0.0018,
    };
    const attempt2Turn2: UsageSample = {
      input: 140,
      output: 35,
      cacheRead: 30,
      cacheWrite: 0,
      totalTokens: 205,
      cost: 0.0024,
    };

    const probe = await createForkHarness({ responses: [] });
    const model = probe.model;
    await probe.close();

    const attempt1Harness = await createForkHarness({
      responses: [
        makeAssistantResponse(model, '', attempt1Partial, {
          stopReason: 'error',
          errorMessage: `temporary upstream failure: ${canaryError}`,
        }),
      ],
    });
    const attempt2Harness = await createForkHarness({
      responses: [
        makeToolCallResponse(model, 'inspect_status', {}, 'call-retry-2-1', attempt2Turn1),
        makeAssistantResponse(model, JSON.stringify({ shouldAct: true, action: canaryAction }), attempt2Turn2),
      ],
    });

    const capture = createCapturingWakeTelemetry();
    const wakeTelemetry = createWakeTelemetry({
      env: { PO_LOG_LEVEL: 'debug' },
      telemetryFactory: capture.telemetryFactory,
    });
    const storage = new LogStorageService(createNodeLogStorageHost());
    await storage.initializeDatabase(':memory:', true);
    const logUsage = new LogUsageService(storage);
    const sessionId = 'session-wake-retry-deadline';

    try {
      const fork1 = await attempt1Harness.forkService.open({
        maxTurns: 3,
        timeoutMs: 10_000,
        metadata: {
          kind: 'wake-evaluation',
          slot: 'routine',
          requestId: sharedDeadlineRequestId,
          evaluationId: retryAttempt1EvalId,
        },
      });
      const outcome1 = await evaluateWake({
        runId: retryAttempt1EvalId,
        fork: fork1,
        prompt: { slot: 'routine', now: 10_000, maxTurns: 3, timeoutMs: 10_000, evidence: canaryPrompt },
        maxTurns: 3,
      });

      const fork2 = await attempt2Harness.forkService.open({
        tools: [attempt2Harness.inspectTool] as never,
        maxTurns: 4,
        timeoutMs: 10_000,
        metadata: {
          kind: 'wake-evaluation',
          slot: 'routine',
          requestId: sharedDeadlineRequestId,
          evaluationId: retryAttempt2EvalId,
        },
      });
      const outcome2 = await evaluateWake({
        runId: retryAttempt2EvalId,
        fork: fork2,
        prompt: { slot: 'routine', now: 11_000, maxTurns: 4, timeoutMs: 10_000, evidence: canaryPrompt },
        maxTurns: 4,
      });

      expect(outcome1.status).toBe('discarded');
      expect(outcome1.reason).toBe('provider_error');
      expect(outcome2.status).toBe('act');
      expect(attempt1Harness.emittedUsageEvents).toHaveLength(1);
      expect(attempt2Harness.emittedUsageEvents).toHaveLength(2);

      wakeTelemetry.evaluator?.({
        slot: 'routine',
        outcome: mapOutcomeStatus(outcome1.status, outcome1.reason),
        durationMs: 90,
        turnsUsed: outcome1.turnsUsed,
        schemaCorrections: outcome1.schemaCorrections,
        freshnessRefreshes: 0,
        usage: outcome1.usage,
        evaluationId: retryAttempt1EvalId,
        traceContext: { traceId: 'trace-retry-eval-1', spanId: 'span-retry-eval-1' },
      });
      wakeTelemetry.evaluator?.({
        slot: 'routine',
        outcome: mapOutcomeStatus(outcome2.status, outcome2.reason),
        durationMs: 210,
        turnsUsed: outcome2.turnsUsed,
        schemaCorrections: outcome2.schemaCorrections,
        freshnessRefreshes: 0,
        usage: outcome2.usage,
        evaluationId: retryAttempt2EvalId,
        traceContext: { traceId: 'trace-retry-eval-2', spanId: 'span-retry-eval-2' },
      });
      await vi.waitFor(() => expect(capture.events).toHaveLength(2));
      await wakeTelemetry.shutdown();

      const evalEvent1 = capture.events[0]!;
      const evalEvent2 = capture.events[1]!;
      const forkEvent1 = attempt1Harness.emittedUsageEvents[0]!;
      const forkEvent2First = attempt2Harness.emittedUsageEvents[0]!;

      expect(evalEvent1.eventName).toBe(WAKE_TELEMETRY_EVENT.evaluator);
      expect(evalEvent2.eventName).toBe(WAKE_TELEMETRY_EVENT.evaluator);
      expect(forkEvent1.attributes['wake.evaluation_id']).toBe(evalEvent1.attributes['wake.evaluation_id']);
      expect(forkEvent2First.attributes['wake.evaluation_id']).toBe(evalEvent2.attributes['wake.evaluation_id']);
      expect(forkEvent1.attributes['wake.evaluation_id']).not.toBe(forkEvent2First.attributes['wake.evaluation_id']);
      expect(forkEvent1.attributes['wake.evaluation_id']).not.toBe(sharedDeadlineRequestId);
      expect(forkEvent1.attributes['wake.evaluation_id']).not.toBe(retryAttempt1EvalId);
      expect(attempt1Harness.recordedUsage[0]?.details['wake.evaluation_id']).toBe(
        forkEvent1.attributes['wake.evaluation_id'],
      );
      expect(attempt2Harness.recordedUsage[0]?.details['wake.evaluation_id']).toBe(
        forkEvent2First.attributes['wake.evaluation_id'],
      );

      // Insert the actual emitted events verbatim (distinct traceIds from the
      // evaluator spans, zero synthetic key rewriting), plus one duplicate per
      // retry attempt to verify deduplication without double counting.
      const baseTime = new Date('2026-12-21T10:20:00.000Z').getTime();
      await storage.insertBatch([
        ...attempt1Harness.emittedUsageEvents.map((ev, idx) => ({
          timestamp: new Date(baseTime + idx * 50),
          level: 'info' as const,
          service: 'po-core',
          sessionId,
          traceId: 'trace-fork-retry-1',
          spanId: `span-fork-retry-1-${idx + 1}`,
          message: ev.name,
          metadata: ev.attributes,
        })),
        {
          timestamp: new Date(baseTime + 80),
          level: 'info',
          service: 'po-wake',
          sessionId,
          traceId: 'trace-retry-eval-1',
          spanId: 'span-retry-eval-1',
          message: evalEvent1.eventName,
          metadata: evalEvent1.attributes,
        },
        ...attempt2Harness.emittedUsageEvents.map((ev, idx) => ({
          timestamp: new Date(baseTime + 500 + idx * 50),
          level: 'info' as const,
          service: 'po-core',
          sessionId,
          traceId: 'trace-fork-retry-2',
          spanId: `span-fork-retry-2-${idx + 1}`,
          message: ev.name,
          metadata: ev.attributes,
        })),
        // Duplicate authoritative event for attempt 2 turn 1
        {
          timestamp: new Date(baseTime + 575),
          level: 'info',
          service: 'po-core',
          sessionId,
          traceId: 'trace-fork-retry-2',
          spanId: 'span-fork-retry-2-dup',
          message: forkEvent2First.name,
          metadata: forkEvent2First.attributes,
        },
        {
          timestamp: new Date(baseTime + 700),
          level: 'info',
          service: 'po-wake',
          sessionId,
          traceId: 'trace-retry-eval-2',
          spanId: 'span-retry-eval-2',
          message: evalEvent2.eventName,
          metadata: evalEvent2.attributes,
        },
      ]);

      const expected = sumSamples([attempt1Partial, attempt2Turn1, attempt2Turn2]);
      const report = await logUsage.getAuxiliaryUsage({ sessionId });
      expect(report.reconciliation.groups).toBe(2);
      expect(report.reconciliation.authoritativeGroups).toBe(2);
      expect(report.reconciliation.evaluatorOnlyGroups).toBe(0);
      expect(report.reconciliation.unavailableGroups).toBe(0);
      expect(report.reconciliation.reconciledGroups).toBe(2);
      expect(report.reconciliation.mismatchedGroups).toBe(0);
      expect(report.reconciliation.deduplicatedAuthoritativeRecords).toBe(1);
      expect(report.reconciliation.ignoredEvaluatorDuplicates).toBe(2);

      expect(report.totals.inputTokens).toBe(expected.input);
      expect(report.totals.outputTokens).toBe(expected.output);
      expect(report.totals.cacheReadTokens).toBe(expected.cacheRead);
      expect(report.totals.cacheWriteTokens).toBe(expected.cacheWrite);
      expect(report.totals.totalTokens).toBe(expected.totalTokens);
      expect(report.totals.cost).toBeCloseTo(expected.cost, 6);

      const serialized = JSON.stringify({
        forkEvents1: attempt1Harness.emittedUsageEvents,
        forkEvents2: attempt2Harness.emittedUsageEvents,
        evalEvents: capture.events,
        report,
      });
      for (const canary of [canaryError, canaryAction, canaryPrompt]) {
        expect(serialized).not.toContain(canary);
      }
    } finally {
      await storage.disconnect();
      await attempt1Harness.close();
      await attempt2Harness.close();
    }
  });
});
