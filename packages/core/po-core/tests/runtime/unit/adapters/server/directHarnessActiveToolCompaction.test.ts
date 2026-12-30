import { MemoryStorage, type ActiveToolCompactionBoundary, type EntryId, type EntryRecord } from '@agimon-ai/po-agent';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context as ModelContext,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import {
  authorizeSummary,
  compactionControls,
  resolveActiveToolSummary,
  runActiveToolBeforeCompact,
} from '../../../../../src/server/directHarnessRuntimeCompaction';
import { readBranchEdits } from '../../../../../src/server/directHarnessRuntimeHistory';
import type { LaneRuntimeScope } from '../../../../../src/server/directHarnessRuntimeScope';
import type {
  DirectHarnessRuntime,
  DirectHarnessRuntimeOptions,
} from '../../../../../src/types/server/directHarnessRuntime';

function makeScope(overrides: Partial<Record<string, unknown>> = {}) {
  const recordCompactionMeta = vi.fn();
  const compactionMetaByTaskId = new Map<string, unknown>();
  const compactActiveTool = vi.fn();
  const waitForTask = vi.fn();
  const entries = vi.fn();
  const scope = {
    attached: false,
    disposePromise: undefined,
    context: { tag: 'ctx' },
    settings: {},
    switchGate: undefined,
    compactionMetaByTaskId,
    recordCompactionMeta,
    eventsSettled: Promise.resolve(),
    conversation: {
      id: 'conv-1',
      compactActiveTool,
      entries,
      latestHeadMarker: vi.fn(),
    },
    harness: {
      waitForTask,
    },
    ...overrides,
  } as unknown as LaneRuntimeScope<{ tag: string }>;
  return { scope, compactActiveTool, waitForTask, entries, recordCompactionMeta, compactionMetaByTaskId };
}

const boundary: ActiveToolCompactionBoundary = {
  generationTaskId: 'gen-1' as never,
  toolTaskId: 'tool-1' as never,
  assistant: 42 as EntryId,
  callId: 'call-1',
  summaryAttempt: 'attempt-1',
};

describe('readBranchEdits', () => {
  it('paginates with context projection and returns detached edits in oldest-to-newest order', async () => {
    const { scope, entries } = makeScope();
    const edit1 = { target: 1, action: 'omit' };
    const edit2 = { target: 1, action: 'replace', messages: [{ role: 'user', content: 'updated' }] };
    entries
      .mockResolvedValueOnce({
        items: [
          { id: '1', kind: 'pi.user', edits: [edit1] },
          { id: '2', kind: 'pi.assistant' },
        ],
        next: { after: '2' },
      })
      .mockResolvedValueOnce({
        items: [{ id: '3', kind: 'pi.user', edits: [edit2] }],
        next: undefined,
      });

    const result = await readBranchEdits(scope);

    expect(result).toEqual([edit1, edit2]);
    expect(result[0]).not.toBe(edit1);
    expect(result[1]).not.toBe(edit2);
    expect(entries).toHaveBeenNthCalledWith(
      1,
      { order: 'ascending', projection: 'context' },
      100,
      undefined,
      scope.context,
    );
    expect(entries).toHaveBeenNthCalledWith(
      2,
      { order: 'ascending', projection: 'context' },
      100,
      { after: '2' },
      scope.context,
    );
  });
});

describe('active-tool compaction authority and binding', () => {
  it('authorizes active-tool summary through beforeCompact, commits, and cleans up authority', async () => {
    const { scope, compactActiveTool, waitForTask, recordCompactionMeta } = makeScope();
    const controls = compactionControls(scope);
    const controller = new AbortController();
    const rawEntries = [
      { id: '10', kind: 'pi.user', model: [{ role: 'user', content: 'hi', timestamp: 1 }] },
    ] as unknown as EntryRecord[];

    compactActiveTool.mockResolvedValueOnce('task-99');
    waitForTask.mockImplementationOnce(async () => {
      expect(scope.settings.canPlaceSummary?.('attempt-1', false)).toBe(true);
      expect(scope.settings.canPlaceSummary?.('attempt-1', true)).toBe(true);
      const decision = await runActiveToolBeforeCompact(
        scope,
        { activeTool: boundary, firstKept: 42 as EntryId, entries: rawEntries },
        'task-99',
      );
      expect(decision).toEqual({ kind: 'summary', summary: '## Goal\nKeep API' });
      return { state: { outcome: { status: 'completed', result: { entryId: '50' } } } };
    });

    const result = await controls.compactActiveTool!({
      callId: 'call-1',
      summaryAttempt: 'attempt-1',
      instructions: 'focus on API',
      signal: controller.signal,
      summarize: async (b) => {
        expect(b.firstKept).toBe('42');
        expect(b.windowEntries).toHaveLength(1);
        return { summary: '## Goal\nKeep API', summarized: 1, model: 'openai/gpt-mini' };
      },
    });

    expect(result).toEqual({ entryId: '50', summarized: 1, model: 'openai/gpt-mini' });
    expect(compactActiveTool).toHaveBeenCalledWith(
      { callId: 'call-1', summaryAttempt: 'attempt-1', instructions: 'focus on API' },
      scope.context,
    );
    expect(recordCompactionMeta).toHaveBeenCalledWith('task-99', {
      source: 'po_autocompact',
      fromHook: true,
      model: 'openai/gpt-mini',
    });
    expect(resolveActiveToolSummary(scope, boundary)).toBeUndefined();
    expect(scope.settings.canPlaceSummary).toBeUndefined();
  });

  it('preserves concurrent settings-switch authority without overwriting either gate', async () => {
    const { scope, compactActiveTool, waitForTask } = makeScope();
    const gate = { owner: 'switch-1', released: Promise.resolve(), open: () => {} };
    scope.switchGate = gate;
    const switchAttempt = authorizeSummary(scope, { summaryAttempt: 'switch-attempt', allowNoopShortCircuit: false });
    const controls = compactionControls(scope);
    const controller = new AbortController();

    compactActiveTool.mockResolvedValueOnce('task-100');
    waitForTask.mockImplementationOnce(async () => {
      expect(scope.settings.canPlaceSummary?.(switchAttempt, false)).toBe(true);
      expect(scope.settings.canPlaceSummary?.('attempt-1', false)).toBe(true);
      expect(scope.settings.canPlaceSummary?.('unknown', false)).toBe(false);
      await runActiveToolBeforeCompact(
        scope,
        { activeTool: boundary, firstKept: 42 as EntryId, entries: [] },
        'task-100',
      );
      return { state: { outcome: { status: 'completed', result: { entryId: '51' } } } };
    });

    await controls.compactActiveTool!({
      callId: 'call-1',
      summaryAttempt: 'attempt-1',
      signal: controller.signal,
      summarize: async () => ({ summary: 'checkpoint', summarized: 2, model: 'anthropic/haiku' }),
    });

    // Switch authority remains intact after active-tool attempt completes.
    expect(scope.settings.canPlaceSummary?.(switchAttempt, false)).toBe(true);
    expect(scope.settings.canPlaceSummary?.('attempt-1', false)).toBe(false);
  });

  it('fails closed when summary authority is missing or callId mismatches', async () => {
    const { scope } = makeScope();
    await expect(
      runActiveToolBeforeCompact(scope, { activeTool: boundary, firstKept: 42 as EntryId, entries: [] }, 't1'),
    ).rejects.toMatchObject({ code: 'SUMMARY_ATTEMPT_REVOKED' });
  });

  it('propagates summarize error directly and never calls fallback', async () => {
    const { scope, compactActiveTool, waitForTask } = makeScope();
    const controls = compactionControls(scope);
    const controller = new AbortController();
    const boom = new Error('Auxiliary model unavailable');

    compactActiveTool.mockResolvedValueOnce('task-101');
    waitForTask.mockImplementationOnce(async () => {
      try {
        await runActiveToolBeforeCompact(
          scope,
          { activeTool: boundary, firstKept: 42 as EntryId, entries: [] },
          'task-101',
        );
      } catch (error) {
        return { state: { outcome: { status: 'failed', error: { message: String(error) } } } };
      }
      return { state: { outcome: { status: 'completed', result: { entryId: '99' } } } };
    });

    await expect(
      controls.compactActiveTool!({
        callId: 'call-1',
        summaryAttempt: 'attempt-1',
        signal: controller.signal,
        summarize: async () => {
          throw boom;
        },
      }),
    ).rejects.toBe(boom);
    expect(resolveActiveToolSummary(scope, boundary)).toBeUndefined();
  });

  it('rejects attached lanes, disposed scopes, and aborted signals before calling harness', async () => {
    const attached = makeScope({ attached: true });
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled'));
    await expect(
      compactionControls(attached.scope).compactActiveTool!({
        callId: 'call-1',
        summaryAttempt: 'a1',
        signal: new AbortController().signal,
        summarize: async () => ({ summary: 'x', summarized: 1, model: 'm' }),
      }),
    ).rejects.toThrow('main lane');
    expect(attached.compactActiveTool).not.toHaveBeenCalled();

    const disposed = makeScope({ disposePromise: Promise.resolve() });
    await expect(
      compactionControls(disposed.scope).compactActiveTool!({
        callId: 'call-1',
        summaryAttempt: 'a2',
        signal: new AbortController().signal,
        summarize: async () => ({ summary: 'x', summarized: 1, model: 'm' }),
      }),
    ).rejects.toThrow('closed');
    expect(disposed.compactActiveTool).not.toHaveBeenCalled();

    const live = makeScope();
    await expect(
      compactionControls(live.scope).compactActiveTool!({
        callId: 'call-1',
        summaryAttempt: 'a3',
        signal: aborted.signal,
        summarize: async () => ({ summary: 'x', summarized: 1, model: 'm' }),
      }),
    ).rejects.toThrow('cancelled');
    expect(live.compactActiveTool).not.toHaveBeenCalled();
  });
});

const testModel: Model<Api> = {
  id: 'test',
  name: 'Test',
  api: 'test',
  provider: 'fixture',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
  maxTokens: 256,
};

const testUsage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function modelResponse(content: AssistantMessage['content'], stopReason: 'stop' | 'toolUse' = 'stop') {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: 'assistant',
    content,
    api: testModel.api,
    provider: testModel.provider,
    model: testModel.id,
    timestamp: Date.now(),
    usage: testUsage,
    stopReason,
  };
  stream.push({ type: 'start', partial: message });
  stream.push({ type: 'done', reason: stopReason, message });
  stream.end();
  return stream;
}

async function createRealRuntime(
  options: Partial<DirectHarnessRuntimeOptions>,
  answers: ReturnType<typeof modelResponse>[],
) {
  const capturedContexts: ModelContext[] = [];
  const streamSimple = vi.fn<Models['streamSimple']>((_model, context) => {
    capturedContexts.push(structuredClone(context));
    const answer = answers.shift();
    if (!answer) throw new Error('Unexpected model request');
    return answer;
  });
  const models = {
    getModels: () => [testModel],
    getAvailable: async () => [testModel],
    getModel: (provider: string, id: string) =>
      provider === testModel.provider && id === testModel.id ? testModel : undefined,
    streamSimple,
    complete: vi.fn(),
    getAuth: vi.fn(),
  } as unknown as Models;
  const storage = new MemoryStorage();
  const runtime = await createDirectHarnessRuntime({
    platform: createNodePlatform(),
    cwd: '/tmp',
    durableStorage: storage,
    models,
    model: testModel,
    compaction: { enabled: false },
    ...options,
  });
  return { runtime, streamSimple, capturedContexts, storage };
}

function toolCallNamesAndIds(context: ModelContext) {
  return context.messages.map((message) => {
    if (message.role === 'user') {
      const text =
        typeof message.content === 'string'
          ? message.content
          : message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('');
      return `user:${text}`;
    }
    if (message.role === 'assistant') {
      const parts = message.content.map((part) =>
        part.type === 'toolCall' ? `call:${part.name}:${part.id}` : part.type === 'text' ? part.text : part.type,
      );
      return `assistant:${parts.join(',')}`;
    }
    if (message.role === 'toolResult') return `toolResult:${message.toolName}:${message.toolCallId}`;
    return message.role;
  });
}

describe('end-to-end direct harness active-tool compaction', () => {
  it('commits a real pi.compaction checkpoint from a running tool and continues with active assistant intact', async () => {
    let runtimeRef: DirectHarnessRuntime | undefined;
    let observedBoundary: { firstKept: string; windowEntries: readonly unknown[] } | undefined;
    let committedResult: { entryId: string; summarized: number; model: string } | undefined;
    const beforeCompaction = vi.fn();
    const { runtime, capturedContexts } = await createRealRuntime(
      {
        beforeCompaction,
        tools: [
          {
            name: 'compact_now',
            description: 'compact active session',
            parameters: Type.Object({}),
            execute: async (callId, _params, _update, _toolContext, _invocation, context) => {
              const result = await runtimeRef!.compactActiveTool!({
                callId,
                summaryAttempt: 'e2e-attempt-1',
                instructions: 'Keep the API contract',
                signal: context.abortSignal ?? new AbortController().signal,
                summarize: async (boundary) => {
                  observedBoundary = boundary;
                  return {
                    summary: '## Goal\nKeep the API contract',
                    summarized: boundary.windowEntries.length,
                    model: 'fixture/aux-mini',
                  };
                },
              });
              committedResult = result;
              return {
                content: [{ type: 'text', text: `compacted:${result.entryId}` }],
                details: result,
              };
            },
          },
        ],
      },
      [
        modelResponse([{ type: 'text', text: 'first answer' }]),
        modelResponse([{ type: 'toolCall', id: 'call-compact-1', name: 'compact_now', arguments: {} }], 'toolUse'),
        modelResponse([{ type: 'text', text: 'continued after compaction' }]),
      ],
    );
    runtimeRef = runtime;
    const compactionEnds: Record<string, unknown>[] = [];
    runtime.onEvent((event) => {
      if (event.type === 'compaction_end') compactionEnds.push(event as unknown as Record<string, unknown>);
    });
    try {
      await runtime.prompt('first request');
      await runtime.prompt('compact please');
      await runtime.readState();

      expect(beforeCompaction).not.toHaveBeenCalled();
      expect(observedBoundary).toBeDefined();
      expect(committedResult).toBeDefined();
      expect(committedResult!.model).toBe('fixture/aux-mini');
      expect(committedResult!.summarized).toBeGreaterThanOrEqual(3);

      const { entries } = await runtime.readEntries();
      const compactions = entries.filter((entry) => entry.type === 'compaction');
      expect(compactions).toHaveLength(1);
      const compaction = compactions[0]!;
      expect(compaction.id).toBe(committedResult!.entryId);
      expect(compaction.firstKeptEntryId).toBe(observedBoundary!.firstKept);
      expect(compaction.summary).toContain('## Goal\nKeep the API contract');
      expect(compactionEnds).toHaveLength(1);
      expect(compactionEnds[0]).toMatchObject({
        type: 'compaction_end',
        status: 'completed',
        entryId: committedResult!.entryId,
        fromHook: true,
        summarySource: 'po_autocompact',
        summaryModel: 'fixture/aux-mini',
      });
      // Third model call is the post-tool continuation.
      expect(capturedContexts).toHaveLength(3);
      const continuation = toolCallNamesAndIds(capturedContexts[2]!);
      expect(continuation[0]).toBe('system');
      expect(continuation[1]).toContain('## Goal\nKeep the API contract');
      expect(continuation.slice(2, 4)).toEqual([
        'assistant:call:compact_now:call-compact-1',
        'toolResult:compact_now:call-compact-1',
      ]);
      expect(continuation[4]).toBe('system');
    } finally {
      await runtime.dispose();
    }
  });

  it('preserves parallel sibling tool calls and results in call order across active-tool compaction', async () => {
    let runtimeRef: DirectHarnessRuntime | undefined;
    let releaseCompact!: () => void;
    const compactEntered = new Promise<void>((resolve) => {
      releaseCompact = resolve;
    });
    const { runtime, capturedContexts } = await createRealRuntime(
      {
        tools: [
          {
            name: 'compact_now',
            description: 'compact active session',
            parameters: Type.Object({}),
            execute: async (callId, _params, _update, _toolContext, _invocation, context) => {
              const result = await runtimeRef!.compactActiveTool!({
                callId,
                summaryAttempt: 'e2e-parallel-1',
                signal: context.abortSignal ?? new AbortController().signal,
                summarize: async (boundary) => {
                  releaseCompact();
                  return {
                    summary: '## Goal\nParallel safe',
                    summarized: boundary.windowEntries.length,
                    model: 'fixture/aux-mini',
                  };
                },
              });
              return { content: [{ type: 'text', text: result.entryId }], details: result };
            },
          },
          {
            name: 'sibling_tool',
            description: 'parallel sibling',
            parameters: Type.Object({}),
            execute: async () => {
              await compactEntered;
              return { content: [{ type: 'text', text: 'sibling done' }], details: undefined };
            },
          },
        ],
      },
      [
        modelResponse([{ type: 'text', text: 'setup done' }]),
        modelResponse(
          [
            { type: 'toolCall', id: 'call-1', name: 'compact_now', arguments: {} },
            { type: 'toolCall', id: 'call-2', name: 'sibling_tool', arguments: {} },
          ],
          'toolUse',
        ),
        modelResponse([{ type: 'text', text: 'both done' }]),
      ],
    );
    runtimeRef = runtime;
    try {
      await runtime.prompt('setup');
      await runtime.prompt('run both');
      await runtime.readState();

      expect(capturedContexts).toHaveLength(3);
      const continuation = toolCallNamesAndIds(capturedContexts[2]!);
      expect(continuation[0]).toBe('system');
      expect(continuation[1]).toContain('## Goal\nParallel safe');
      expect(continuation.slice(2, 5)).toEqual([
        'assistant:call:compact_now:call-1,call:sibling_tool:call-2',
        'toolResult:compact_now:call-1',
        'toolResult:sibling_tool:call-2',
      ]);
      expect(continuation[5]).toBe('system');
    } finally {
      await runtime.dispose();
    }
  });

  it('propagates auxiliary summarizer failures without committing a checkpoint or falling back', async () => {
    let runtimeRef: DirectHarnessRuntime | undefined;
    const beforeCompaction = vi.fn();
    let caughtError: unknown;
    const boom = new Error('Auxiliary model unavailable');
    const { runtime, capturedContexts } = await createRealRuntime(
      {
        beforeCompaction,
        tools: [
          {
            name: 'compact_fail',
            description: 'fail compaction',
            parameters: Type.Object({}),
            execute: async (callId, _params, _update, _toolContext, _invocation, context) => {
              try {
                await runtimeRef!.compactActiveTool!({
                  callId,
                  summaryAttempt: 'e2e-fail-1',
                  signal: context.abortSignal ?? new AbortController().signal,
                  summarize: async () => {
                    throw boom;
                  },
                });
              } catch (error) {
                caughtError = error;
                throw error;
              }
              return { content: [{ type: 'text', text: 'unexpected' }], details: undefined };
            },
          },
        ],
      },
      [
        modelResponse([{ type: 'text', text: 'first answer' }]),
        modelResponse([{ type: 'toolCall', id: 'call-fail-1', name: 'compact_fail', arguments: {} }], 'toolUse'),
        modelResponse([{ type: 'text', text: 'continued without compaction' }]),
      ],
    );
    runtimeRef = runtime;
    try {
      await runtime.prompt('first request');
      await runtime.prompt('try compact');
      await runtime.readState();

      expect(caughtError).toBe(boom);
      expect(beforeCompaction).not.toHaveBeenCalled();
      const { entries } = await runtime.readEntries();
      expect(entries.filter((entry) => entry.type === 'compaction')).toHaveLength(0);
      expect(capturedContexts).toHaveLength(3);
      expect(toolCallNamesAndIds(capturedContexts[2]!)).toEqual([
        'system',
        'user:first request',
        'assistant:first answer',
        'user:try compact',
        'assistant:call:compact_fail:call-fail-1',
        'toolResult:compact_fail:call-fail-1',
        'system',
      ]);
    } finally {
      await runtime.dispose();
    }
  });
});
