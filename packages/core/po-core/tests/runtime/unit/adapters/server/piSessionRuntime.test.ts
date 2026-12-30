import { spawn } from 'node:child_process';

import type { ConversationId, EntryId, EntryRecord } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { createPoTelemetryService } from '@agimon-ai/po-logsink/telemetry/core';
import {
  contractFingerprint,
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
  memoryLinkPair,
} from '@agimon-ai/po-transport';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  PoProtocolError,
  PoSessionContract,
  PoSessionDeliveryContract,
  PoSessionHistoryContract,
  PoSessionPromptReceiptContract,
  PoSessionTargetedSteerContract,
  PoSessionTranscriptContract,
  PoSessionSwitchContract,
  type ProtocolClient,
} from '../../../../../src/exports/sessionProtocol';
import type { SessionSwitchRequest } from '../../../../../src/schemas/sessionSwitch';
import { createAgentSessionRuntime } from '../../../../../src/server/agentSessionRuntime';
import { serveAgentSessions, type AgentSessionBinding } from '../../../../../src/server/agentSessionServe';
import { CLOUD_CHAT_METHODS } from '../../../../../src/server/headlessProtocol';
import { switchModelSettings } from '../../../../../src/server/sessionModelSwitch';
import type { ServerTelemetry } from '../../../../../src/services/serverTelemetry';
import type { DirectHarnessFrame, DirectHarnessRuntime } from '../../../../../src/types/server/directHarnessRuntime';
import type { PoTelemetryHandle } from '../../../../../src/types/telemetry';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function tracing(): ServerTelemetry {
  return {
    recordTrace: vi.fn(async () => undefined),
    recordDebug: vi.fn(async () => undefined),
    recordEvent: vi.fn(async () => undefined),
    recordWarning: vi.fn(async () => undefined),
    recordError: vi.fn(async () => undefined),
    isLevelEnabled: () => true,
    runInSpan: vi.fn(async (_name, _attributes, callback) => callback()),
    flush: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  } as ServerTelemetry;
}

// A deadline is only a hang guard. Gates, not elapsed time, select each ordering.
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('runtime regression timed out')), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function fixture(
  telemetry?: ServerTelemetry,
  translate?: (key: string, fallback: string) => string,
  settingsSwitch?: DirectHarnessRuntime['settingsSwitch'],
) {
  const listeners = new Set<(frame: DirectHarnessFrame) => void>();
  let operation: { id: string; kind: 'run'; status: 'open' } | null = null;
  const exit = deferred<number>();
  const unsubscribe = vi.fn();
  const direct = {
    settingsSwitch,
    exited: exit.promise,
    onPresentationFrame(listener: (frame: DirectHarnessFrame) => void) {
      listeners.add(listener);
      return () => {
        unsubscribe();
        listeners.delete(listener);
      };
    },
    readEntries: vi.fn(async () => ({ entries: [], leafId: null })),
    scanEntries: vi.fn(async () => ({ items: [] })),
    readIdentities: vi.fn(async () => undefined),
    readState: vi.fn(async () => ({ sessionId: 's1', thinkingLevel: 'off' })),
    readLifecycle: vi.fn(async () => ({ operation, paused: false, revision: 0, queue: [] })),
    enqueueAutomatic: vi.fn(async () => ({ id: 'queue-1' })),
    removeQueued: vi.fn(async () => 'removed'),
    promoteQueued: vi.fn(async () => 'promoted'),
    resumeQueue: vi.fn(async () => undefined),
    listCommands: vi.fn(() => [{ name: 'run', description: 'Run' }]),
    dispatchCommand: vi.fn(async () => false),
    availableModels: vi.fn(async () => [{ provider: 'test', id: 'm', api: 'test', name: 'Test M', reasoning: true }]),
    availableThinkingLevels: vi.fn(async () => ['off', 'high']),
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(async () => undefined),
    setFastMode: vi.fn(async () => undefined),
    setAgentLock: vi.fn(async () => undefined),
    setSteeringMode: vi.fn(async () => undefined),
    setFollowUpMode: vi.fn(async () => undefined),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    navigateTree: vi.fn(async () => ({ cancelled: false, entries: [] })),
    submitPrompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    submitUserPrompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    prompt: vi.fn(async () => undefined),
    steer: vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    compact: vi.fn(async () => undefined),
    admitCompact: vi.fn(async () => ({
      status: 'accepted' as const,
      taskId: 'task-1',
      settled: Promise.resolve({ status: 'completed' as const, entryId: 'entry-1' }),
    })),
    appendCustomEntry: vi.fn(async () => undefined),
    setName: vi.fn(async () => undefined),
    getSessionStats: vi.fn(async () => ({
      messageCount: 2,
      usage: {
        input: 100,
        output: 20,
        cacheRead: 30,
        cacheWrite: 10,
        totalTokens: 160,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.03, cacheWrite: 0.01, total: 0.34 },
      },
    })),
  } as unknown as DirectHarnessRuntime;
  Object.assign(direct, { sessionId: 's1', laneName: 'main' });
  const respondToExtensionUi = vi.fn(() => true);
  const runtime = createAgentSessionRuntime({
    runtime: direct,
    sessionId: 's1',
    sessionName: 'test',
    cwd: '/test',
    respondToExtensionUi,
    telemetry,
    translate,
  });
  return {
    direct,
    runtime,
    exit,
    unsubscribe,
    respondToExtensionUi,
    emit(frame: DirectHarnessFrame) {
      if (frame.type === 'agent_start') operation = { id: 'op-1', kind: 'run', status: 'open' };
      if (frame.type === 'agent_settled') operation = null;
      for (const listener of listeners) listener(frame);
    },
  };
}

describe('typed session runtime controls', () => {
  it('journals the context-cleared notice in the current admitted language without changing clear behavior', async () => {
    let chinese = false;
    const { direct, runtime } = fixture(undefined, (key, fallback) => {
      expect(key).toBe('core.notifications.contextCleared');
      return chinese ? '上下文已清空。Po 将从这里重新开始。' : fallback;
    });
    for (const locale of [false, true, false]) {
      chinese = locale;
      await runtime.compact({ clear: true }, BACKGROUND_CONTEXT);
      expect(direct.compact).toHaveBeenLastCalledWith(undefined, true);
      expect(direct.appendCustomEntry).toHaveBeenLastCalledWith(
        'po-notification',
        expect.objectContaining({
          body: chinese ? '上下文已清空。Po 将从这里重新开始。' : 'Context cleared. Po starts fresh from here.',
        }),
      );
    }
    await runtime.dispose();
  });
  it('admits /compact with waitFor accepted, correlates commandId telemetry, and journals one manual outcome notice', async () => {
    const recordEvent = vi.fn(async () => undefined);
    const { direct, runtime } = fixture({ recordEvent, recordError: vi.fn(async () => undefined) } as never);
    let resolveSettled!: (outcome: { status: 'completed'; entryId: string }) => void;
    const settled = new Promise<{ status: 'completed'; entryId: string }>((resolve) => {
      resolveSettled = resolve;
    });
    vi.mocked(direct.admitCompact).mockResolvedValueOnce({
      status: 'accepted',
      taskId: 'task-compact-1',
      settled,
    });

    const reply = await runtime.compact(
      { customInstructions: 'focus on APIs', waitFor: 'accepted', commandId: 'cmd-compact-1' },
      BACKGROUND_CONTEXT,
    );
    expect(reply).toEqual({ status: 'accepted', taskId: 'task-compact-1' });
    expect(direct.admitCompact).toHaveBeenCalledWith('focus on APIs', {
      clear: false,
      commandId: 'cmd-compact-1',
    });
    expect(direct.appendCustomEntry).not.toHaveBeenCalled();

    resolveSettled({ status: 'completed', entryId: 'entry-99' });
    await vi.waitFor(() =>
      expect(direct.appendCustomEntry).toHaveBeenCalledWith(
        'po-notification',
        expect.objectContaining({ body: 'Conversation context compacted.' }),
      ),
    );
    expect(recordEvent).toHaveBeenCalledWith(
      'po_server.compact_admitted',
      expect.objectContaining({ status: 'accepted', task_id: 'task-compact-1', command_id: 'cmd-compact-1' }),
    );
    expect(recordEvent).toHaveBeenCalledWith(
      'po_server.compact_completed',
      expect.objectContaining({ outcome: 'completed', task_id: 'task-compact-1', command_id: 'cmd-compact-1' }),
    );

    vi.mocked(direct.admitCompact).mockResolvedValueOnce({ status: 'noop', reason: 'nothing_to_compact' });
    const noopReply = await runtime.compact({ waitFor: 'accepted', commandId: 'cmd-compact-2' }, BACKGROUND_CONTEXT);
    expect(noopReply).toEqual({ status: 'noop', reason: 'nothing_to_compact' });
    expect(direct.appendCustomEntry).toHaveBeenLastCalledWith(
      'po-notification',
      expect.objectContaining({ body: 'Nothing new to compact.' }),
    );

    vi.mocked(direct.admitCompact).mockResolvedValueOnce({
      status: 'accepted',
      taskId: 'task-compact-3',
      settled: Promise.resolve({ status: 'cancelled' }),
    });
    await runtime.compact({ waitFor: 'accepted' }, BACKGROUND_CONTEXT);
    await vi.waitFor(() =>
      expect(direct.appendCustomEntry).toHaveBeenLastCalledWith(
        'po-notification',
        expect.objectContaining({ body: 'Compaction cancelled.' }),
      ),
    );

    vi.mocked(direct.admitCompact).mockResolvedValueOnce({
      status: 'accepted',
      taskId: 'task-compact-4',
      settled: Promise.resolve({ status: 'failed', error: 'provider timeout' }),
    });
    await runtime.compact({ waitFor: 'accepted' }, BACKGROUND_CONTEXT);
    await vi.waitFor(() =>
      expect(direct.appendCustomEntry).toHaveBeenLastCalledWith(
        'po-notification',
        expect.objectContaining({ body: 'Compaction failed: provider timeout', level: 'error' }),
      ),
    );

    await runtime.dispose();
  });
  it('projects settings changes on attach and live updates and retries by id only', async () => {
    const failed = {
      id: 'switch-1',
      phase: 'failed' as const,
      from: { mode: ['Chat'] },
      to: { mode: ['Plan'] },
      retryable: true,
    };
    const unsubscribe = vi.fn();
    const retry = vi.fn();
    let publish!: (s: typeof failed) => void;
    const { runtime } = fixture(undefined, undefined, {
      current: () => failed,
      subscribe(listener) {
        publish = listener;
        return unsubscribe;
      },
      request: vi.fn(),
      isApplying: () => false,
      retry,
      cancel: vi.fn(),
    });
    const projection = () =>
      runtime.state.value.presentation?.projections?.filter(({ frame }) => frame.type === 'settings_switch');
    expect(projection()).toMatchObject([{ frame: { settingsSwitch: failed } }]);
    const response = { id: 'settings-switch:' + failed.id, confirmed: true };
    await expect(runtime.extensionUiResponse({ ...response, confirmed: false }, BACKGROUND_CONTEXT)).rejects.toThrow(
      'not retryable',
    );
    expect(retry).not.toHaveBeenCalled();
    await runtime.extensionUiResponse(response, BACKGROUND_CONTEXT);
    expect(retry).toHaveBeenCalledWith(failed.id);
    publish({ ...failed, retryable: false });
    expect(projection()).toMatchObject([{ frame: { settingsSwitch: { retryable: false } } }]);
    await runtime.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
    await expect(runtime.extensionUiResponse(response, BACKGROUND_CONTEXT)).rejects.toThrow('disposed');
  });
  it('dismisses a failed settings switch through a tunneled cancelled response', async () => {
    const failed = {
      id: 'switch-9',
      phase: 'failed' as const,
      from: { mode: ['Chat'] },
      to: { mode: ['Plan'] },
      retryable: true,
    };
    const dismiss = vi.fn();
    const retry = vi.fn();
    const { runtime } = fixture(undefined, undefined, {
      current: () => failed,
      subscribe: () => vi.fn(),
      request: vi.fn(),
      isApplying: () => false,
      retry,
      dismiss,
      cancel: vi.fn(),
    });
    await runtime.extensionUiResponse({ id: 'settings-switch:switch-9', cancelled: true }, BACKGROUND_CONTEXT);
    expect(dismiss).toHaveBeenCalledWith('switch-9');
    expect(retry).not.toHaveBeenCalled();
    await expect(
      runtime.extensionUiResponse({ id: 'settings-switch:other', cancelled: true }, BACKGROUND_CONTEXT),
    ).rejects.toThrow('not retryable');
    await runtime.dispose();
  });
  it('stop all aborts the live operation and cancels a pending switch over abortOperation', async () => {
    const cancel = vi.fn();
    const { direct, runtime } = fixture(undefined, undefined, {
      current: () => undefined,
      subscribe: () => vi.fn(),
      request: vi.fn(),
      isApplying: () => false,
      retry: vi.fn(),
      cancel,
    });
    vi.mocked(direct.readLifecycle).mockResolvedValue({
      revision: 1,
      operation: { id: 'op-7', kind: 'run', status: 'open' },
      paused: false,
      queue: [],
    } as never);
    await runtime.abortOperation({ operationId: 'po.stop_all' }, BACKGROUND_CONTEXT);
    expect(direct.abort).toHaveBeenCalledWith('op-7', 'all');
    expect(cancel).toHaveBeenCalled();
    await runtime.dispose();
  });
  it('validates session fast mode controls and projects the opt-in', async () => {
    const { direct, runtime } = fixture();
    expect((await runtime.getState(BACKGROUND_CONTEXT)).fastMode).toBe(false);
    await expect(runtime.setFastMode('on' as never, BACKGROUND_CONTEXT)).rejects.toThrow('Invalid fast mode');
    expect(direct.setFastMode).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    await expect(runtime.setFastMode(true, withAbortSignal(controller.signal, BACKGROUND_CONTEXT))).rejects.toThrow(
      'caller cancelled',
    );
    expect(direct.setFastMode).not.toHaveBeenCalled();
    await runtime.setFastMode(true, BACKGROUND_CONTEXT);
    expect(direct.setFastMode).toHaveBeenCalledWith(true);
    expect(runtime.state.value.snapshot.fastMode).toBe(true);
    vi.mocked(direct.setFastMode).mockRejectedValueOnce(new Error('Codex account unavailable'));
    await expect(runtime.setFastMode(false, BACKGROUND_CONTEXT)).rejects.toThrow('Codex account unavailable');
    expect(runtime.state.value.snapshot.fastMode).toBe(true);
    await runtime.dispose();
    await expect(runtime.setFastMode(false, BACKGROUND_CONTEXT)).rejects.toThrow('disposed');
  });
  it('projects the agent lock from frames and the control', async () => {
    const { direct, runtime, emit } = fixture();
    await expect(runtime.setAgentLock('on' as never, BACKGROUND_CONTEXT)).rejects.toThrow('Invalid agent lock');
    await runtime.setAgentLock(true, BACKGROUND_CONTEXT);
    expect(direct.setAgentLock).toHaveBeenCalledWith(true);
    expect(runtime.state.value.snapshot.locked).toBe(true);
    emit({ type: 'agent_start' });
    emit({ type: 'agent_settled' });
    expect(runtime.state.value.snapshot.locked).toBe(true);
    emit({ type: 'agent_lock_changed', locked: false });
    expect(runtime.state.value.snapshot.locked).toBe(false);
    await runtime.dispose();
  });
  it('keeps the unjournalled part of a run in live state until it settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { runtime, emit } = fixture();
    const live = () => runtime.state.value.live;
    emit({ type: 'agent_start' });
    expect(live()).toEqual({ phase: 'turn', tools: {} });
    emit({ type: 'message_start', message: { role: 'assistant', model: 'm', timestamp: 5, content: [] } });
    emit({
      type: 'message_update',
      message: {
        role: 'assistant',
        model: 'm',
        timestamp: 5,
        usage: { cost: { total: undefined } },
        content: [
          { type: 'thinking', thinking: 'hm', thinkingSignature: 'sig' },
          { type: 'text', text: 'Hel' },
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} },
        ],
      },
    });
    emit({
      type: 'message_update',
      message: {
        role: 'assistant',
        model: 'm',
        timestamp: 5,
        usage: { cost: { total: 0.07 } },
        content: [{ type: 'text', text: 'Hello' }],
      },
    });
    // The first partial writes at once; the next waits for its throttle window.
    expect(live()?.message?.content).toEqual([
      { type: 'thinking', thinking: 'hm' },
      { type: 'text', text: 'Hel' },
    ]);
    expect(live()?.message).not.toHaveProperty('usage');
    vi.advanceTimersByTime(66);
    expect(live()?.message).toEqual({
      role: 'assistant',
      model: 'm',
      timestamp: 5,
      usage: { cost: { total: 0.07 } },
      content: [{ type: 'text', text: 'Hello' }],
    });
    emit({ type: 'message_update', message: { role: 'user', content: [{ type: 'text', text: 'ignored' }] } });
    emit({ type: 'message_end', message: { role: 'assistant' } });
    expect(live()).toEqual({ phase: 'turn', tools: {} });
    emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls', cwd: undefined } });
    emit({
      type: 'tool_execution_update',
      toolCallId: 't1',
      partialResult: { content: [{ type: 'text', text: 'a' }], details: { n: 1, skip: undefined } },
    });
    emit({
      type: 'tool_execution_update',
      toolCallId: 't1',
      partialResult: { content: [{ type: 'text', text: 'ab' }] },
    });
    emit({ type: 'tool_execution_update', toolCallId: 'unknown', partialResult: { content: [] } });
    // A partial still waiting on its window lands before the next non-streaming frame.
    emit({ type: 'auto_retry_start' });
    expect(live()).toStrictEqual({
      phase: 'retry',
      tools: {
        t1: {
          toolCallId: 't1',
          toolName: 'bash',
          args: { command: 'ls' },
          partialResult: { content: [{ type: 'text', text: 'ab' }] },
        },
      },
    });
    emit({ type: 'auto_retry_end' });
    emit({ type: 'tool_execution_end', toolCallId: 't1' });
    expect(live()).toEqual({ phase: 'turn', tools: {} });
    emit({ type: 'agent_settled' });
    expect(live()).toBeUndefined();
    emit({ type: 'agent_start' });
    emit({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } });
    emit({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'ab' }] } });
    await runtime.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('presents saved images by reference and leaves the harness frame untouched', async () => {
    const { runtime, emit } = fixture();
    const image = { type: 'image', data: 'A'.repeat(1024), mimeType: 'image/png' };
    const details = { calls: [{ name: 'read', result: { content: [image] } }] };
    const toolResult = {
      role: 'toolResult',
      toolCallId: 't1',
      content: [{ type: 'text', text: 'ok' }, image],
      details,
    };
    const appended = { type: 'entry_appended', entry: { id: '7', seq: 7, type: 'message', message: toolResult } };
    const ended = {
      type: 'tool_execution_end',
      toolCallId: 't1',
      entryId: '7',
      result: { content: toolResult.content, details },
    };
    // pi-durable's order for one saved tool result, then the turn_end that repeats it without an entry id.
    emit(ended);
    emit({ type: 'message_start', message: toolResult, entryId: '7' });
    emit(appended);
    emit({ type: 'message_end', message: toolResult, entryId: '7' });
    const turnEnded = { type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [toolResult] };
    emit(turnEnded);
    const ref = { type: 'image', mimeType: 'image/png', ref: { entryId: '7', part: 1 } };
    const nested = {
      calls: [
        {
          name: 'read',
          result: {
            content: [
              {
                type: 'image',
                mimeType: 'image/png',
                ref: { entryId: '7', path: ['details', 'calls', 0, 'result', 'content', 0] },
              },
            ],
          },
        },
      ],
    };
    const message = expect.objectContaining({ content: [{ type: 'text', text: 'ok' }, ref], details: nested });
    const frames = runtime.state.value.presentation!.events.map((event) => event.frame);
    expect(frames).toEqual([
      expect.objectContaining({
        type: 'tool_execution_end',
        result: { content: [{ type: 'text', text: 'ok' }, ref], details: nested },
      }),
      expect.objectContaining({ type: 'message_start', message }),
      expect.objectContaining({ type: 'entry_appended', entry: expect.objectContaining({ message }) }),
      expect.objectContaining({ type: 'message_end', message }),
      expect.objectContaining({ type: 'turn_end', toolResults: [message] }),
    ]);
    expect(JSON.stringify(frames)).not.toContain('AAAA');
    // The frames the harness emitted, which other listeners and the model see, keep their data.
    expect(toolResult.content[1]).toBe(image);
    expect(ended.result.content[1]).toBe(image);
    expect(details.calls[0]!.result.content[0]).toBe(image);
    expect(turnEnded.toolResults[0]).toBe(toolResult);
    await runtime.dispose();
  });
  it('recovers command reads during startup without retrying other failures', async () => {
    const { direct, runtime } = fixture();
    const list = vi.mocked(direct.listCommands);
    list.mockImplementationOnce(() => {
      throw new Error('Headless capabilities are not installed.');
    });
    await expect(runtime.getCommands(BACKGROUND_CONTEXT)).resolves.toEqual([
      { name: 'run', description: 'Run', source: 'extension' },
    ]);
    const failure = new Error('unexpected');
    list.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(runtime.getCommands(BACKGROUND_CONTEXT)).rejects.toBe(failure);
    expect(list).toHaveBeenCalledTimes(3);
    await runtime.dispose();
  });

  it('preserves the final readiness error after bounded command retries', async () => {
    const { direct, runtime } = fixture();
    const failure = Object.assign(new Error('startup'), { code: 'PO_STARTUP_NOT_READY' });
    vi.mocked(direct.listCommands).mockImplementation(() => {
      throw failure;
    });
    vi.useFakeTimers();
    try {
      const rejected = expect(runtime.getCommands(BACKGROUND_CONTEXT)).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(1550);
      await rejected;
      expect(direct.listCommands).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
      await runtime.dispose();
    }
  });

  it('uses direct typed reads and model controls', async () => {
    const { direct, runtime } = fixture();

    await expect(runtime.getCommands(BACKGROUND_CONTEXT)).resolves.toEqual([
      { name: 'run', description: 'Run', source: 'extension' },
    ]);
    await expect(runtime.getAvailableModels(BACKGROUND_CONTEXT)).resolves.toEqual([
      { provider: 'test', id: 'm', name: 'Test M', reasoning: true },
    ]);
    await expect(runtime.getAvailableThinkingLevels(BACKGROUND_CONTEXT)).resolves.toEqual(['off', 'high']);
    await expect(runtime.getState(BACKGROUND_CONTEXT)).resolves.toMatchObject({ sessionId: 's1' });
    await runtime.setModel({ provider: 'test', id: 'm' }, BACKGROUND_CONTEXT);
    await runtime.setThinking('high', BACKGROUND_CONTEXT);

    expect(direct.setModel).toHaveBeenCalledWith({ provider: 'test', id: 'm' });
    expect(direct.setThinkingLevel).toHaveBeenCalledWith('high');
    await runtime.dispose();
  });

  it('projects durable stats without rereading or mutating the transcript', async () => {
    const { direct, runtime } = fixture();
    const stats = await direct.getSessionStats();
    vi.mocked(direct.getSessionStats).mockResolvedValue({
      ...stats,
      contextUsage: { tokens: 140, contextWindow: 1_000, percent: 14 },
    });
    await runtime.initialize();
    vi.mocked(direct.readState).mockClear();
    await expect(runtime.getSessionStats(BACKGROUND_CONTEXT)).resolves.toEqual({
      sessionId: 's1',
      totalMessages: 2,
      tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, total: 160 },
      cost: 0.34,
      contextUsage: { tokens: 140, contextWindow: 1_000, percent: 14 },
    });
    expect(direct.readEntries).not.toHaveBeenCalled();
    expect(direct.readState).not.toHaveBeenCalled();
    expect(direct.availableModels).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it('pages the live lane from bounded durable scans, never the whole transcript', async () => {
    const { direct, runtime } = fixture();
    const records: EntryRecord[] = Array.from({ length: 420 }, (_, index) => ({
      id: (index + 1) as EntryId,
      conversationId: 1 as ConversationId,
      kind: 'pi.message',
      model: [{ role: 'user', content: `line ${index}`, timestamp: index }],
    }));
    vi.mocked(direct.scanEntries).mockImplementation(async (_query, limit) => ({
      items: records.toReversed().slice(0, limit),
    }));
    try {
      const latest = await runtime.readTranscriptPage({}, BACKGROUND_CONTEXT);
      expect(latest.entries.map((entry) => (entry as { seq: number }).seq)).toEqual(
        Array.from({ length: 100 }, (_, index) => 321 + index),
      );
      expect(latest.entries[0]).toMatchObject({ type: 'message', message: { content: 'line 320' } });
      expect(direct.scanEntries).toHaveBeenCalledWith({ order: 'descending' }, 100, undefined, BACKGROUND_CONTEXT);
      expect(direct.readIdentities).toHaveBeenCalledTimes(1);
      expect(direct.readEntries).not.toHaveBeenCalled();
      expect(records[0]?.id).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it('only cancels a waiting switch observed before the idle Stop lookup', async () => {
    const cancel = vi.fn();
    let id = 'first';
    const { direct, runtime } = fixture(undefined, undefined, {
      request: vi.fn(),
      retry: vi.fn(),
      isApplying: () => false,
      subscribe: () => vi.fn(),
      cancel,
      current: () => ({ id, phase: 'waiting', from: {}, to: {}, retryable: false }),
    });
    await runtime.initialize();
    const idle = await direct.readLifecycle();
    vi.mocked(direct.readLifecycle).mockImplementationOnce(async () => {
      id = 'successor';
      return idle;
    });
    await runtime.abort(BACKGROUND_CONTEXT);
    expect(cancel).not.toHaveBeenCalled();
    await runtime.abort(BACKGROUND_CONTEXT);
    expect(cancel).toHaveBeenCalledOnce();
    expect(direct.abort).not.toHaveBeenCalled();
    await runtime.dispose();
  });
  it('never widens an idle Stop to an untargeted abort of later work', async () => {
    const { direct, runtime, emit } = fixture();
    await runtime.initialize();
    const idle = await direct.readLifecycle();
    vi.mocked(direct.readLifecycle).mockImplementationOnce(async () => {
      emit({ type: 'agent_start' });
      return idle;
    });
    await runtime.abort(BACKGROUND_CONTEXT);
    expect(direct.abort).not.toHaveBeenCalled();
    await runtime.abort(BACKGROUND_CONTEXT);
    expect(direct.abort).toHaveBeenCalledExactlyOnceWith('op-1');
    await runtime.dispose();
  });

  it('publishes native lifecycle independently of presentation phase and targets queue operations', async () => {
    const { direct, runtime, emit } = fixture();
    const active = {
      revision: 4,
      operation: { id: 'op-4', kind: 'run' as const, status: 'open' as const },
      paused: false,
      queue: [{ id: 'item-1', text: 'later', delivery: 'followUp', scheduling: 'automatic', disposition: 'pending' }],
    } as const;
    vi.mocked(direct.readLifecycle).mockResolvedValue(active as never);
    await runtime.initialize();
    expect(runtime.state.value.snapshot.lifecycle).toEqual(active);
    // Presentation compaction/idle transitions must not hide an owned native operation.
    emit({ type: 'compaction_end' });
    expect(runtime.state.value.snapshot.lifecycle?.operation?.id).toBe('op-4');
    await runtime.steer('change course', BACKGROUND_CONTEXT);
    await runtime.abortOperation({ operationId: 'op-4' }, BACKGROUND_CONTEXT);
    expect(direct.steer).toHaveBeenCalledWith('change course', undefined);
    expect(direct.abort).toHaveBeenCalledWith('op-4');

    await expect(runtime.enqueueAutomatic({ text: 'next' }, BACKGROUND_CONTEXT)).resolves.toEqual({ id: 'queue-1' });
    await expect(runtime.removeQueued({ id: 'item-1' }, BACKGROUND_CONTEXT)).resolves.toBe('removed');
    await expect(runtime.promoteQueued({ id: 'item-1', operationId: 'op-4' }, BACKGROUND_CONTEXT)).resolves.toBe(
      'promoted',
    );
    await runtime.resumeQueue(BACKGROUND_CONTEXT);
    expect(direct.enqueueAutomatic).toHaveBeenCalledWith('next', undefined);
    expect(direct.removeQueued).toHaveBeenCalledWith('item-1');
    expect(direct.promoteQueued).toHaveBeenCalledWith('item-1', 'op-4');
    expect(direct.resumeQueue).toHaveBeenCalledOnce();

    const aborting = { ...active, operation: { ...active.operation, status: 'aborting' as const } };
    emit({ type: 'lifecycle_update', lifecycle: aborting });
    expect(runtime.state.value.snapshot.lifecycle?.operation?.status).toBe('aborting');
    emit({ type: 'agent_settled' });
    expect(runtime.state.value.snapshot.lifecycle?.operation?.status).toBe('aborting');
    await runtime.dispose();
  });

  it('never publishes an internal settlement fence as a steerable run, even on reconnect', async () => {
    const { direct, runtime, emit } = fixture();
    const settling = {
      revision: 2,
      operation: { id: 'settling:old', kind: 'run', status: 'open' },
      paused: false,
      queue: [],
    };
    vi.mocked(direct.readLifecycle).mockResolvedValue(settling as never);
    await runtime.initialize();
    expect(runtime.state.value.snapshot.lifecycle?.operation).toBeNull();
    emit({ type: 'lifecycle_update', lifecycle: { ...settling, settlementHook: 'story-review-settled' } });
    expect(runtime.state.value.snapshot.lifecycle).toMatchObject({
      operation: null,
      settlementHook: 'story-review-settled',
    });
    emit({ type: 'lifecycle_update', lifecycle: { ...settling, revision: 3 } });
    expect(runtime.state.value.snapshot.lifecycle).toMatchObject({ operation: null, revision: 3 });
    expect(runtime.state.value.snapshot.lifecycle?.settlementHook).toBeUndefined();
    emit({
      type: 'lifecycle_update',
      lifecycle: { ...settling, revision: 4, operation: { ...settling.operation, id: 'next' } },
    });
    expect(runtime.state.value.snapshot.lifecycle?.operation?.id).toBe('next');
    await runtime.dispose();
  });

  it.each([1, 2])('keeps the newer turn over delayed hydration at revision %i', async (revision) => {
    const { direct, runtime, emit } = fixture();
    let resolveInitial!: (value: unknown) => void;
    vi.mocked(direct.readLifecycle).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitial = resolve;
        }) as never,
    );
    const initialization = runtime.initialize();
    const current = { revision: 2, operation: { id: 'new', kind: 'run', status: 'open' }, paused: false, queue: [] };
    emit({ type: 'lifecycle_update', lifecycle: current });
    resolveInitial({ revision, operation: null, paused: false, queue: [], settlementHook: 'old-hook' });
    await initialization;
    emit({ type: 'lifecycle_update', lifecycle: { revision: 1, operation: null, paused: false, queue: [] } });
    expect(runtime.state.value.snapshot.lifecycle).toEqual(current);
    await runtime.dispose();
  });

  it('forwards queue and rewind controls through direct methods', async () => {
    const { direct, runtime } = fixture();
    vi.mocked(direct.scanEntries).mockResolvedValue({
      items: [{ id: 1, kind: 'pi.message', model: [{ role: 'user', timestamp: 123, content: 'hello' }] }],
    } as never);

    await expect(runtime.clearQueue(BACKGROUND_CONTEXT)).resolves.toEqual({ steering: [], followUp: [] });
    await expect(runtime.rewind({ itemId: 'user-123', summarize: true }, BACKGROUND_CONTEXT)).resolves.toMatchObject({
      cancelled: false,
      editorText: 'hello',
    });
    expect(direct.navigateTree).toHaveBeenCalledWith('1', { summarize: true });
    await runtime.dispose();
  });

  it('preserves images and routes extension dialog responses to the host', async () => {
    const { direct, runtime, respondToExtensionUi } = fixture();
    const images = [{ type: 'image' as const, data: 'image', mimeType: 'image/png' }];

    await runtime.followUp({ text: 'later', images }, BACKGROUND_CONTEXT);
    await runtime.extensionUiResponse({ id: 'dialog-1', value: 'yes' }, BACKGROUND_CONTEXT);

    expect(direct.followUp).toHaveBeenCalledWith('later', images);
    expect(respondToExtensionUi).toHaveBeenCalledWith({ type: 'extension_ui_response', id: 'dialog-1', value: 'yes' });
    await runtime.dispose();
  });

  it('waits for settlement while accepted acknowledgement returns after direct admission', async () => {
    const { direct, runtime, emit } = fixture();

    const settled = runtime.prompt('hello', BACKGROUND_CONTEXT);
    await Promise.resolve();
    expect(direct.submitPrompt).toHaveBeenCalledWith('hello', undefined, 'steer', undefined);
    let finished = false;
    void settled.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    emit({ type: 'agent_settled' });
    await settled;

    await runtime.prompt({ text: 'accepted', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
    expect(direct.submitPrompt).toHaveBeenLastCalledWith('accepted', undefined, 'steer', undefined);
    await runtime.dispose();
  });

  it.each(['/preset', '/domains', '/profile', '/mode'] as const)(
    'dispatches %s while a turn is running',
    async (command) => {
      const { direct, runtime, emit } = fixture();
      const active = runtime.prompt('active turn', BACKGROUND_CONTEXT);
      await vi.waitFor(() =>
        expect(direct.submitPrompt).toHaveBeenCalledWith('active turn', undefined, 'steer', undefined),
      );
      emit({ type: 'agent_start' });
      vi.mocked(direct.dispatchCommand).mockResolvedValueOnce(true);

      const registration = {
        verifiedPrincipal: 'principal',
        originHostId: 'host',
        logicalDeviceId: 'device',
        instanceId: 'tab',
        registrationId: 'issued',
        registrationGeneration: 1,
        hubConnectionId: 'hub',
        mediaConnectionId: 'media',
      };
      await expect(
        runtime.prompt(`${command} value`, BACKGROUND_CONTEXT, undefined, undefined, registration),
      ).resolves.toBeUndefined();
      expect(direct.dispatchCommand).toHaveBeenCalledWith(`${command} value`, undefined, registration);
      expect(direct.submitPrompt).toHaveBeenCalledOnce();
      expect(direct.abort).not.toHaveBeenCalled();

      let finished = false;
      void active.then(() => {
        finished = true;
      });
      await Promise.resolve();
      expect(finished).toBe(false);
      emit({ type: 'agent_settled' });
      await active;
      await runtime.dispose();
    },
  );

  it.each(['accepted', 'settled'] as const)('admits overlapping prompts with %s acknowledgement', async (waitFor) => {
    const { direct, runtime, emit } = fixture();
    const active = runtime.prompt('active turn', BACKGROUND_CONTEXT);
    await vi.waitFor(() => expect(direct.submitPrompt).toHaveBeenCalledOnce());
    emit({ type: 'agent_start' });
    const overlap = runtime.prompt({ text: 'ordinary text', waitFor }, BACKGROUND_CONTEXT);
    await vi.waitFor(() => expect(direct.submitPrompt).toHaveBeenCalledTimes(2));
    expect(direct.submitPrompt).toHaveBeenLastCalledWith('ordinary text', undefined, 'steer', undefined);
    if (waitFor === 'accepted') await overlap;
    expect(direct.abort).not.toHaveBeenCalled();
    emit({ type: 'agent_settled' });
    await Promise.all([active, overlap]);
    await runtime.dispose();
  });

  it('submits unrelated slash commands through native steer admission while busy', async () => {
    const f = fixture();
    f.emit({ type: 'agent_start' });
    vi.mocked(f.direct.submitPrompt).mockResolvedValueOnce({ settled: Promise.resolve(), handledCommand: true });
    await f.runtime.prompt('/run', BACKGROUND_CONTEXT);
    expect(f.direct.submitPrompt).toHaveBeenCalledWith('/run', undefined, 'steer', undefined);
    expect(f.direct.dispatchCommand).not.toHaveBeenCalled();
    expect(f.direct.abort).not.toHaveBeenCalled();
    await f.runtime.dispose();
  });

  it('admits an idle prompt while an earlier receipt remains outstanding', async () => {
    const f = fixture();
    const firstEngine = deferred<void>();
    const ownEngine = deferred<void>();
    vi.mocked(f.direct.submitPrompt)
      .mockResolvedValueOnce({ settled: firstEngine.promise })
      .mockResolvedValueOnce({ settled: ownEngine.promise });
    const first = f.runtime.prompt('first', BACKGROUND_CONTEXT);
    await vi.waitFor(() => expect(f.direct.submitPrompt).toHaveBeenCalledOnce());
    const second = f.runtime.prompt('second', BACKGROUND_CONTEXT);
    await vi.waitFor(() => expect(f.direct.submitPrompt).toHaveBeenCalledTimes(2));
    f.emit({ type: 'agent_settled' });
    firstEngine.resolve();
    await first;
    let finished = false;
    void second.then(() => {
      finished = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).toBe(false);
    const third = f.runtime.prompt({ text: 'idle', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
    await third;
    expect(f.direct.submitPrompt).toHaveBeenLastCalledWith('idle', undefined, 'steer', undefined);
    ownEngine.resolve();
    await second;
    await f.runtime.dispose();
  });

  it('reports accepted for overlapping prompts from their own clocks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const telemetry = tracing();
    const f = fixture(telemetry);
    try {
      const admission = deferred<Awaited<ReturnType<DirectHarnessRuntime['submitPrompt']>>>();
      vi.mocked(f.direct.submitPrompt).mockImplementationOnce(() => admission.promise);
      const first = f.runtime.prompt({ text: 'first', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.direct.submitPrompt).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(100);
      await f.runtime.prompt({ text: 'overlap', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
      expect(telemetry.recordDebug).toHaveBeenCalledWith(
        'po_server.prompt_latency',
        expect.objectContaining({ phase: 'accepted', duration_ms: 0 }),
      );
      await vi.advanceTimersByTimeAsync(50);
      admission.resolve({ settled: Promise.resolve() });
      await first;
      expect(telemetry.recordDebug).toHaveBeenCalledWith(
        'po_server.prompt_latency',
        expect.objectContaining({ phase: 'accepted', duration_ms: 150 }),
      );
      // The overlap did not clear the owner's record: the next frames still report against it.
      f.emit({ type: 'agent_start' });
      expect(telemetry.recordDebug).toHaveBeenCalledWith(
        'po_server.prompt_latency',
        expect.objectContaining({ phase: 'agent_started', duration_ms: 150 }),
      );
      f.emit({ type: 'agent_settled' });
    } finally {
      await f.runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('starts a fresh prompt clock after a handled command', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const telemetry = tracing();
    const f = fixture(telemetry);
    try {
      vi.mocked(f.direct.submitPrompt).mockResolvedValueOnce({ settled: Promise.resolve(), handledCommand: true });
      await f.runtime.prompt('/mode plan', BACKGROUND_CONTEXT);
      await vi.advanceTimersByTimeAsync(70_000);
      const pending = f.runtime.prompt('after command', BACKGROUND_CONTEXT);
      await vi.advanceTimersByTimeAsync(5);
      f.emit({ type: 'agent_start' });
      expect(telemetry.recordDebug).toHaveBeenCalledWith(
        'po_server.prompt_latency',
        expect.objectContaining({ phase: 'agent_started', duration_ms: 5 }),
      );
      f.emit({ type: 'agent_settled' });
      await pending;
    } finally {
      await f.runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('reports first_response only for visible text in the first assistant message', async () => {
    const telemetry = tracing();
    const f = fixture(telemetry);
    const phases = () =>
      vi
        .mocked(telemetry.recordDebug)
        .mock.calls.filter(([name]) => name === 'po_server.prompt_latency')
        .map(([, attributes]) => (attributes as { phase: string }).phase);
    try {
      const pending = f.runtime.prompt('quiet start', BACKGROUND_CONTEXT);
      await vi.waitFor(() => expect(f.direct.submitPrompt).toHaveBeenCalledOnce());
      f.emit({ type: 'agent_start' });
      f.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
      f.emit({
        type: 'message_update',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }] },
      });
      f.emit({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: '  ' }] } });
      f.emit({ type: 'message_end', message: { role: 'assistant', content: [] } });
      f.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
      f.emit({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'late' }] } });
      f.emit({ type: 'message_end', message: { role: 'assistant', content: [] } });
      f.emit({ type: 'agent_settled' });
      await pending;
      expect(phases()).not.toContain('first_response');
      expect(phases().filter((phase) => phase === 'response_completed')).toHaveLength(1);

      const next = f.runtime.prompt('speaks', BACKGROUND_CONTEXT);
      await vi.waitFor(() => expect(f.direct.submitPrompt).toHaveBeenCalledTimes(2));
      f.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
      f.emit({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });
      f.emit({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] } });
      f.emit({ type: 'message_end', message: { role: 'assistant', content: [] } });
      f.emit({ type: 'agent_settled' });
      await next;
      expect(phases().filter((phase) => phase === 'first_response')).toHaveLength(1);
    } finally {
      await f.runtime.dispose();
    }
  });

  it('does not abort the active turn when a selection command fails', async () => {
    const { direct, runtime, emit } = fixture();
    const active = runtime.prompt('active turn', BACKGROUND_CONTEXT);
    await vi.waitFor(() =>
      expect(direct.submitPrompt).toHaveBeenCalledWith('active turn', undefined, 'steer', undefined),
    );
    emit({ type: 'agent_start' });
    vi.mocked(direct.dispatchCommand).mockRejectedValueOnce(new Error('selection failed'));

    await expect(runtime.prompt('/preset value', BACKGROUND_CONTEXT)).rejects.toThrow('selection failed');
    expect(direct.abort).not.toHaveBeenCalled();
    emit({ type: 'agent_settled' });
    await active;
    await runtime.dispose();
  });

  it('releases command prompts without an agent settlement frame', async () => {
    const { direct, runtime } = fixture();
    vi.mocked(direct.submitPrompt).mockResolvedValue({ settled: Promise.resolve(), handledCommand: true });
    try {
      await runtime.prompt('/mode plan', BACKGROUND_CONTEXT);
      await runtime.prompt('/profile', BACKGROUND_CONTEXT);
      expect(direct.submitPrompt).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
  });

  it('releases accepted command prompts with telemetry enabled', async () => {
    const telemetry = tracing();
    const { direct, runtime } = fixture(telemetry);
    vi.mocked(direct.submitPrompt).mockResolvedValue({ settled: Promise.resolve(), handledCommand: true });
    try {
      await runtime.prompt({ text: '/mode plan', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
      await runtime.prompt({ text: '/profile', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
      expect(direct.submitPrompt).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
  });

  it('records prompt latency stages and spans without delaying presentation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const telemetry = tracing();
    const { runtime, emit } = fixture(telemetry);
    try {
      const pending = runtime.prompt('trace me', BACKGROUND_CONTEXT);
      await vi.advanceTimersByTimeAsync(10);
      emit({ type: 'agent_start' });
      await vi.advanceTimersByTimeAsync(20);
      emit({ type: 'message_start', message: { role: 'assistant' } });
      await vi.advanceTimersByTimeAsync(30);
      emit({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } });
      await vi.advanceTimersByTimeAsync(40);
      emit({ type: 'message_end', message: { role: 'assistant' } });
      await vi.advanceTimersByTimeAsync(50);
      emit({ type: 'agent_settled' });
      await pending;

      expect(telemetry.runInSpan).toHaveBeenCalledWith(
        'po_server.prompt_to_settled',
        { session_id: 's1' },
        expect.any(Function),
      );
      expect(telemetry.runInSpan).toHaveBeenCalledWith(
        'po_server.prompt_admission',
        { session_id: 's1' },
        expect.any(Function),
      );
      expect(telemetry.runInSpan).toHaveBeenCalledWith(
        'po_server.prompt_engine_settlement',
        { session_id: 's1' },
        expect.any(Function),
      );
      expect(telemetry.runInSpan).toHaveBeenCalledWith(
        'po_server.prompt_projection_settlement',
        { session_id: 's1' },
        expect.any(Function),
      );
      expect(telemetry.recordDebug).toHaveBeenCalledWith(
        'po_server.prompt_latency',
        expect.objectContaining({ phase: 'first_response', duration_ms: 60 }),
      );
      expect(telemetry.recordDebug).toHaveBeenCalledWith(
        'po_server.prompt_latency',
        expect.objectContaining({ phase: 'settled', duration_ms: 150, stage_duration_ms: 50 }),
      );
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('records accepted prompt latency through background settlement', async () => {
    const telemetry = tracing();
    const { runtime, emit } = fixture(telemetry);
    try {
      await runtime.prompt({ text: 'accepted trace', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
      expect(telemetry.recordDebug).toHaveBeenCalledWith(
        'po_server.prompt_latency',
        expect.objectContaining({ phase: 'accepted' }),
      );

      emit({ type: 'agent_settled' });
      await vi.waitFor(() => {
        expect(telemetry.runInSpan).toHaveBeenCalledWith(
          'po_server.prompt_to_settled',
          { session_id: 's1' },
          expect.any(Function),
        );
        expect(telemetry.recordDebug).toHaveBeenCalledWith(
          'po_server.prompt_latency',
          expect.objectContaining({ phase: 'settled' }),
        );
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('times assistant messages and the gap after a tool result', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const telemetry = tracing();
    const { runtime, emit } = fixture(telemetry);
    try {
      const pending = runtime.prompt('trace a tool', BACKGROUND_CONTEXT);
      await vi.advanceTimersByTimeAsync(10);
      emit({ type: 'message_start', message: { role: 'assistant' } });
      await vi.advanceTimersByTimeAsync(20);
      emit({ type: 'message_end', message: { role: 'assistant' } });
      emit({ type: 'message_end', message: { role: 'toolResult' } });
      await vi.advanceTimersByTimeAsync(50);
      emit({ type: 'message_start', message: { role: 'assistant' } });
      await vi.advanceTimersByTimeAsync(30);
      emit({ type: 'message_end', message: { role: 'assistant' } });
      emit({ type: 'agent_settled' });
      await pending;

      expect(telemetry.recordDebug).toHaveBeenCalledWith('po_server.tool_result_to_response', {
        session_id: 's1',
        duration_ms: 50,
      });
      expect(telemetry.recordDebug).toHaveBeenCalledWith('po_server.assistant_message', {
        session_id: 's1',
        duration_ms: 20,
      });
      expect(telemetry.recordDebug).toHaveBeenCalledWith('po_server.assistant_message', {
        session_id: 's1',
        duration_ms: 30,
      });
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('lets an accepted engine turn finish after caller cancellation without telemetry warnings', async () => {
    const warn = vi.spyOn(console, 'warn');
    const f = fixture(tracing());
    const controller = new AbortController();
    const engine = deferred<void>();
    vi.mocked(f.direct.submitPrompt).mockResolvedValueOnce({ settled: engine.promise });
    try {
      await f.runtime.prompt(
        { text: 'continue', waitFor: 'accepted' },
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
      );
      controller.abort();
      engine.resolve();
      f.emit({ type: 'agent_settled' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.direct.abort).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await f.runtime.dispose();
    }
  });

  it('reports a failed abort without replacing caller cancellation or exposing provider details', async () => {
    const telemetry = tracing();
    const f = fixture(telemetry);
    const controller = new AbortController();
    const cancel = vi.fn().mockRejectedValueOnce(new Error('private provider details'));
    vi.mocked(f.direct.submitPrompt).mockResolvedValueOnce({ settled: Promise.resolve(), cancel });
    try {
      const pending = f.runtime.prompt('cancel me', withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
      await Promise.resolve();
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'OperationCancelledError' });
      expect(telemetry.recordEvent).toHaveBeenCalledWith('po_server.prompt_abort_failed', { session_id: 's1' });
    } finally {
      await f.runtime.dispose();
    }
  });

  it('aborts the active direct turn when the caller cancels', async () => {
    const warn = vi.spyOn(console, 'warn');
    onTestFinished(() => {
      warn.mockRestore();
    });
    const { direct, runtime } = fixture(tracing());
    const controller = new AbortController();
    const cancel = vi.fn(async () => undefined);
    vi.mocked(direct.submitPrompt).mockResolvedValueOnce({ settled: Promise.resolve(), cancel });
    const pending = runtime.prompt('cancel me', withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
    await Promise.resolve();
    controller.abort(new Error('cancelled'));

    await expect(pending).rejects.toMatchObject({ name: 'OperationCancelledError' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(direct.abort).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(warn).not.toHaveBeenCalled();
    await runtime.dispose();
  });
  it('rejects malformed controls and prevents operations after disposal', async () => {
    const { direct, runtime, emit, respondToExtensionUi } = fixture();
    try {
      await expect(runtime.prompt({ text: 42 } as never, BACKGROUND_CONTEXT)).rejects.toThrow(
        'Prompt message must be a string',
      );
      await expect(
        runtime.prompt({ text: 'bad images', images: [{ type: 'text' }] } as never, BACKGROUND_CONTEXT),
      ).rejects.toThrow('Invalid message images');
      await expect(
        runtime.prompt({ text: 'bad acknowledgement', waitFor: 'queued' } as never, BACKGROUND_CONTEXT),
      ).rejects.toThrow('Invalid prompt acknowledgement mode');

      emit({ type: 'agent_start' });
      await runtime.prompt({ text: 'overlapping', waitFor: 'accepted' }, BACKGROUND_CONTEXT);
      await runtime.steer(
        { text: 'steer', images: [{ type: 'image', data: 'data', mimeType: 'image/png' }] },
        BACKGROUND_CONTEXT,
      );
      await runtime.abort(BACKGROUND_CONTEXT);
      expect(direct.steer).toHaveBeenCalledWith('steer', [{ type: 'image', data: 'data', mimeType: 'image/png' }]);
      expect(direct.abort).toHaveBeenCalledWith('op-1');
      emit({ type: 'agent_settled' });
      await runtime.steer('idle', BACKGROUND_CONTEXT);
      expect(direct.steer).toHaveBeenCalledWith('idle', undefined);
      expect(direct.enqueueAutomatic).not.toHaveBeenCalled();
      await expect(runtime.abort(BACKGROUND_CONTEXT)).resolves.toBeUndefined();

      await expect(runtime.setModel(null as never, BACKGROUND_CONTEXT)).rejects.toThrow('Invalid model');
      await expect(runtime.setThinking('invalid' as never, BACKGROUND_CONTEXT)).rejects.toThrow(
        'Invalid thinking level',
      );
      await expect(runtime.setName('x'.repeat(257), BACKGROUND_CONTEXT)).rejects.toThrow('Invalid session name');
      await expect(runtime.rewind(null as never, BACKGROUND_CONTEXT)).rejects.toThrow('Invalid rewind identity');
      await expect(runtime.rewind({ itemId: 'missing' }, BACKGROUND_CONTEXT)).rejects.toThrow(
        'selected message is not in the active session tree',
      );

      await expect(runtime.extensionUiResponse({ id: '', value: 'yes' }, BACKGROUND_CONTEXT)).rejects.toThrow(
        'Invalid extension UI response',
      );
      await expect(
        runtime.extensionUiResponse({ id: 'dialog', value: 42 } as never, BACKGROUND_CONTEXT),
      ).rejects.toThrow('Invalid extension UI response');
      await runtime.extensionUiResponse({ id: 'dialog', confirmed: true }, BACKGROUND_CONTEXT);
      vi.mocked(respondToExtensionUi).mockReturnValue(false);
      await expect(runtime.extensionUiResponse({ id: 'missing', cancelled: true }, BACKGROUND_CONTEXT)).rejects.toThrow(
        'No pending extension UI request',
      );

      await runtime.dispose();
      await expect(runtime.getState(BACKGROUND_CONTEXT)).rejects.toThrow('session runtime is disposed');
      await expect(runtime.prompt('after disposal', BACKGROUND_CONTEXT)).rejects.toThrow('session runtime is disposed');
    } finally {
      await runtime.dispose();
    }
  });
  it('initializes without loading history and propagates prompt admission failures', async () => {
    const { direct, runtime } = fixture();
    vi.mocked(direct.readEntries).mockResolvedValue({
      leafId: null,
      entries: [{ type: 'custom', customType: 'persisted', data: { value: true } } as never],
    });
    vi.mocked(direct.submitPrompt).mockRejectedValueOnce(new Error('prompt admission failed'));
    try {
      await runtime.initialize();
      await runtime.initialize();
      expect(direct.readEntries).not.toHaveBeenCalled();
      expect(direct.scanEntries).not.toHaveBeenCalled();
      await expect(runtime.prompt('will fail', BACKGROUND_CONTEXT)).rejects.toThrow('prompt admission failed');
    } finally {
      await runtime.dispose();
    }
  });
});

describe('deterministic prompt ownership regressions', () => {
  for (const waitFor of ['accepted', 'settled'] as const) {
    for (const telemetry of [false, true]) {
      for (const gate of ['lifecycle', 'admission'] as const) {
        for (const termination of ['exit', 'dispose'] as const) {
          it(`${waitFor}, telemetry ${telemetry}: ${termination} rejects before held ${gate}`, async () => {
            const f = fixture(telemetry ? tracing() : undefined);
            const lifecycle = deferred<Awaited<ReturnType<DirectHarnessRuntime['readLifecycle']>>>();
            const admission = deferred<Awaited<ReturnType<DirectHarnessRuntime['submitPrompt']>>>();
            const entered = deferred<void>();
            if (gate === 'lifecycle')
              vi.mocked(f.direct.readLifecycle).mockImplementationOnce(() => {
                entered.resolve();
                return lifecycle.promise;
              });
            else
              vi.mocked(f.direct.submitPrompt).mockImplementationOnce(() => {
                entered.resolve();
                return admission.promise;
              });
            const outcome = f.runtime.prompt({ text: 'held', waitFor }, BACKGROUND_CONTEXT).then(
              () => {
                throw new Error('prompt unexpectedly succeeded');
              },
              (error: unknown) => error,
            );
            try {
              await entered.promise;
              if (termination === 'exit') f.exit.resolve(0);
              else await f.runtime.dispose();
              expect(await bounded(outcome)).toBeInstanceOf(Error);
              expect(String(await outcome)).toContain(termination === 'exit' ? 'exited' : 'cancelled');
            } finally {
              lifecycle.resolve({ revision: 0, operation: null, paused: false, queue: [] });
              admission.reject(new Error('late admission rejection'));
              // The unused gate has no runtime owner, so the test observes its rejection itself.
              if (gate === 'lifecycle') await expect(admission.promise).rejects.toThrow('late admission rejection');
              await f.runtime.dispose();
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            expect(f.unsubscribe).toHaveBeenCalledOnce();
            expect(f.direct.abort).not.toHaveBeenCalled();
            if (gate === 'lifecycle') expect(f.direct.submitPrompt).not.toHaveBeenCalled();
          });
        }
      }
      it(`${waitFor}, telemetry ${telemetry}: owns engine returned by late admission`, async () => {
        const f = fixture(telemetry ? tracing() : undefined);
        const admission = deferred<Awaited<ReturnType<DirectHarnessRuntime['submitPrompt']>>>();
        const engine = deferred<void>();
        const entered = deferred<void>();
        vi.mocked(f.direct.submitPrompt).mockImplementationOnce(() => {
          entered.resolve();
          return admission.promise;
        });
        const outcome = f.runtime
          .prompt({ text: 'late engine', waitFor }, BACKGROUND_CONTEXT)
          .catch((error: unknown) => error);
        try {
          await entered.promise;
          f.exit.resolve(0);
          expect(String(await bounded(outcome))).toContain('exited');
        } finally {
          admission.resolve({ settled: engine.promise });
          await new Promise<void>((resolve) => setImmediate(resolve));
          engine.reject(new Error('engine from late admission'));
          await new Promise<void>((resolve) => setImmediate(resolve));
          await f.runtime.dispose();
        }
      });
      it(`${waitFor}, telemetry ${telemetry}: owns late engine rejection after exit`, async () => {
        const f = fixture(telemetry ? tracing() : undefined);
        const engine = deferred<void>();
        const entered = deferred<void>();
        vi.mocked(f.direct.submitPrompt).mockImplementationOnce(async () => {
          entered.resolve();
          return { settled: engine.promise };
        });
        const pending = f.runtime.prompt({ text: 'engine', waitFor }, BACKGROUND_CONTEXT);
        const outcome = pending.then(
          () => undefined,
          (error: unknown) => error,
        );
        await entered.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (waitFor === 'accepted') await pending;
        f.exit.resolve(0);
        if (waitFor === 'settled') expect(await bounded(outcome)).toBeInstanceOf(Error);
        engine.reject(new Error('late engine rejection'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        await f.runtime.dispose();
        expect(f.unsubscribe).toHaveBeenCalledOnce();
      });
    }
  }

  it.each([false, true])('preserves original engine error after projection, telemetry %s', async (telemetry) => {
    const f = fixture(telemetry ? tracing() : undefined);
    const engine = deferred<void>();
    const failure = new Error('engine failed after projection');
    const entered = deferred<void>();
    vi.mocked(f.direct.submitPrompt).mockImplementationOnce(async () => {
      entered.resolve();
      return { settled: engine.promise };
    });
    const outcome = f.runtime.prompt('project first', BACKGROUND_CONTEXT).catch((error: unknown) => error);
    await entered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.emit({ type: 'agent_settled' });
    engine.reject(failure);
    expect(await bounded(outcome)).toBe(failure);
    await f.runtime.dispose();
  });

  it.each(['accepted', 'settled'] as const)(
    'owns outer telemetry rejection before callback for %s',
    async (waitFor) => {
      const warn = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      onTestFinished(() => {
        warn.mockRestore();
      });
      const telemetry = tracing();
      const failure = new Error('outer span failed');
      vi.mocked(telemetry.runInSpan).mockRejectedValueOnce(failure);
      const f = fixture(telemetry);
      const outcome = f.runtime
        .prompt({ text: 'never admitted', waitFor }, BACKGROUND_CONTEXT)
        .catch((error: unknown) => error);
      expect(await bounded(outcome)).toBe(failure);
      expect(warn).toHaveBeenCalledWith(expect.any(String), 'telemetry failed: outer span failed');
      expect(f.direct.submitPrompt).not.toHaveBeenCalled();
      await f.runtime.dispose();
    },
  );

  it.each([
    { telemetry: false, late: 'reject' },
    { telemetry: true, late: 'reject' },
    { telemetry: false, late: 'resolve' },
    { telemetry: true, late: 'resolve' },
  ])('cancels held admission once, telemetry $telemetry, late $late', async ({ telemetry, late }) => {
    const f = fixture(telemetry ? tracing() : undefined);
    const admission = deferred<Awaited<ReturnType<DirectHarnessRuntime['submitPrompt']>>>();
    const entered = deferred<void>();
    vi.mocked(f.direct.submitPrompt).mockImplementationOnce(() => {
      entered.resolve();
      return admission.promise;
    });
    const controller = new AbortController();
    const outcome = f.runtime
      .prompt('cancel', withAbortSignal(controller.signal, BACKGROUND_CONTEXT))
      .catch((error: unknown) => error);
    await entered.promise;
    controller.abort(new Error('caller cancelled'));
    expect(String(await bounded(outcome))).toContain('cancel');
    expect(f.direct.abort).not.toHaveBeenCalled();
    const cancel = vi.fn(async () => undefined);
    if (late === 'resolve') {
      const engine = deferred<void>();
      admission.resolve({ settled: engine.promise, cancel });
      await new Promise<void>((resolve) => setImmediate(resolve));
      engine.reject(new Error('late cancellation engine'));
    } else admission.reject(new Error('late cancellation admission'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await f.runtime.dispose();
    expect(cancel).toHaveBeenCalledTimes(late === 'resolve' ? 1 : 0);
    expect(f.direct.abort).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'settled'] as const)('preserves rejected runtime exit for %s', async (waitFor) => {
    const f = fixture(waitFor === 'accepted' ? tracing() : undefined);
    const admission = deferred<Awaited<ReturnType<DirectHarnessRuntime['submitPrompt']>>>();
    const entered = deferred<void>();
    const failure = new Error('runtime exit failed');
    vi.mocked(f.direct.submitPrompt).mockImplementationOnce(() => {
      entered.resolve();
      return admission.promise;
    });
    const outcome = f.runtime.prompt({ text: 'held', waitFor }, BACKGROUND_CONTEXT).catch((error: unknown) => error);
    try {
      await entered.promise;
      f.exit.reject(failure);
      expect(await bounded(outcome)).toBe(failure);
      await expect(f.runtime.getState(BACKGROUND_CONTEXT)).rejects.toThrow('disposed');
    } finally {
      admission.resolve({ settled: Promise.reject(new Error('late rejected-exit engine')) });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await f.runtime.dispose();
    }
    expect(f.unsubscribe).toHaveBeenCalledOnce();
  });
  it.each(['exit-dispose', 'dispose-exit'] as const)('unsubscribes exactly once for %s', async (ordering) => {
    const f = fixture();
    if (ordering === 'dispose-exit') await f.runtime.dispose();
    f.exit.resolve(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await f.runtime.dispose();
    await f.runtime.dispose();
    expect(f.unsubscribe).toHaveBeenCalledOnce();
  });

  it('strict Node built child owns late failures and keeps a sibling usable', async () => {
    const server = new URL('../../../../../dist/server.mjs', import.meta.url).href;
    const script = `
import assert from 'node:assert/strict';
import { createAgentSessionRuntime } from ${JSON.stringify(server)};
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
const deferred = () => { let resolve, reject; const promise = new Promise((y,n) => {resolve=y;reject=n}); return {promise,resolve,reject}; };
const tick = () => new Promise(r => setImmediate(r));
const telemetry = { recordTrace: async()=>{}, recordDebug: async()=>{}, recordEvent: async()=>{}, isLevelEnabled: ()=>true, runInSpan: async(_n,_a,fn)=>fn() };
function fixture(trace) {
  const exit=deferred(), admission=deferred(), entered=deferred(); let listener, unsubscribed=0;
  const direct={exited:exit.promise, onPresentationFrame(fn){listener=fn;return ()=>{unsubscribed++;};},
    readState:async()=>({sessionId:'strict',fastMode:false}),
    readLifecycle:async()=>({revision:0,operation:null,paused:false,queue:[]}),
    submitPrompt:()=>{entered.resolve();return admission.promise;}, abort:async()=>{}};
  const runtime=createAgentSessionRuntime({runtime:direct,sessionId:'strict',sessionName:'strict',cwd:'/test',telemetry:trace});
  return {runtime,exit,admission,entered,emit:()=>listener({type:'agent_settled'}),count:()=>unsubscribed};
}
for (const mode of ['accepted','settled']) for (const trace of [undefined,telemetry]) {
  const f=fixture(trace), sibling=fixture();
  const outcome=f.runtime.prompt({text:'held',waitFor:mode},BACKGROUND_CONTEXT).then(()=>{throw Error('unexpected success');},e=>e);
  await f.entered.promise; f.exit.resolve(0);
  const error=await outcome; assert.match(error.message,/exited/);
  console.log('PUBLIC_REJECTION_BEFORE_RELEASE',mode,!!trace);
  f.admission.reject(Error('late admission')); await tick();
  const success=sibling.runtime.prompt('sibling',BACKGROUND_CONTEXT);
  await sibling.entered.promise; sibling.admission.resolve({settled:Promise.resolve()}); sibling.emit(); await success;
  await f.runtime.dispose(); await sibling.runtime.dispose(); assert.equal(f.count(),1);
  console.log('SIBLING_SUCCESS',mode,!!trace);
}
for (const mode of ['accepted','settled']) for (const trace of [undefined,telemetry]) {
 const f=fixture(trace), engine=deferred();
 const outcome=f.runtime.prompt({text:'engine',waitFor:mode},BACKGROUND_CONTEXT).catch(e=>e);
 await f.entered.promise; f.admission.resolve({settled:engine.promise}); await tick();
 if(mode==='accepted') await outcome;
 f.exit.resolve(0); if(mode==='settled') assert.match((await outcome).message,/exited/);
 engine.reject(Error('late engine')); await tick(); await f.runtime.dispose();
 console.log('LATE_ENGINE_OWNED',!!trace);
}
console.log('STRICT_COMPLETE');`;
    const child = spawn(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(code, stderr + stdout).toBe(0);
      expect(stdout.match(/PUBLIC_REJECTION_BEFORE_RELEASE/g)).toHaveLength(4);
      expect(stdout.match(/SIBLING_SUCCESS/g)).toHaveLength(4);
      expect(stdout.match(/LATE_ENGINE_OWNED/g)).toHaveLength(4);
      expect(stdout).toContain('STRICT_COMPLETE');
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 15_000);
});

/** A protocol server serving `po.session` from `resolve`, and one client connection to it per call of `connect`. */
function sessionServer(
  resolve: (sessionId: string, principal: { id: string }) => AgentSessionBinding | undefined,
  legacyOnly = false,
) {
  const server = createProtocolServer<{ id: string }>({ name: 'test' });
  const clear = serveAgentSessions(
    legacyOnly
      ? {
          ...server,
          serve(contract, factory, options) {
            if (contract.name === 'po.session') server.serve(contract, factory, options);
          },
        }
      : server,
    { resolve },
  );
  const clients: ProtocolClient[] = [];
  const connect = async (id: string): Promise<ProtocolClient> => {
    const client = createProtocolClient({
      openLink: async () => {
        const [down, up] = memoryLinkPair();
        server.accept(down, { id });
        return up;
      },
    });
    clients.push(client);
    await client.connect();
    return client;
  };
  const close = async () => {
    for (const client of clients) client.dispose();
    clear();
    await server.close();
  };
  return { connect, close };
}

describe('session cores', () => {
  it('transports named settlement work on attach and clears it without a queue change', async () => {
    const f = fixture();
    const lifecycle = {
      revision: 1,
      operation: { id: 'settling:previous', kind: 'run', status: 'open' },
      paused: false,
      queue: [],
    } as const;
    const settlementHook = 'story-review-settled';
    vi.mocked(f.direct.readLifecycle).mockResolvedValue({ ...lifecycle, queue: [], settlementHook });
    const sessions = sessionServer((sessionId) => ({
      generation: 1,
      permitted: () => true,
      options: { runtime: f.direct, sessionId, sessionName: 'test', cwd: '/test' },
    }));
    try {
      const session = await (await sessions.connect('owner')).get(PoSessionContract, { sessionId: 's1' });
      const current = () => session.state.value?.snapshot.lifecycle;
      await vi.waitFor(() => expect(current()).toMatchObject({ operation: null, settlementHook }));
      f.emit({ type: 'lifecycle_update', lifecycle });
      await vi.waitFor(() => expect(current()).toEqual({ ...lifecycle, operation: null }));
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });
  it('accepts another author’s live target and preserves media, revisions and receipt identity through Steer', async () => {
    const { direct } = fixture();
    const actor = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const ownsOperation = vi.fn(async () => false);
    Object.assign(direct, { ownsOperation });
    const sessions = sessionServer((sessionId) => ({
      generation: 1,
      permitted: () => true,
      humanActor: actor,
      isActorCurrent: () => true,
      options: { runtime: direct, sessionId, sessionName: 'test', cwd: '/test' },
    }));
    try {
      const client = await sessions.connect('alice');
      const ref = await client.get(PoSessionTargetedSteerContract, { sessionId: 's1' });
      const images = [{ type: 'image' as const, mimeType: 'image/png', data: 'AQ==' }];
      const request = {
        text: 'hello',
        requestId: 'id',
        images,
        displayedRevisions: { model: 3 },
        targetOperationId: 'first',
      };
      await expect(ref.steer(request)).rejects.toMatchObject({ code: 'conflict' });
      vi.mocked(direct.readLifecycle).mockResolvedValue({
        revision: 1,
        operation: { id: 'second', kind: 'run', status: 'open' },
        paused: false,
        queue: [],
      } as never);
      await expect(ref.steer(request)).rejects.toMatchObject({ code: 'conflict' });
      request.targetOperationId = 'second';
      expect(direct.submitPrompt).not.toHaveBeenCalled();
      vi.mocked(direct.submitPrompt).mockRejectedValueOnce(new Error('target_ended'));
      await expect(ref.steer({ ...request, requestId: 'race' })).rejects.toMatchObject({
        code: 'conflict',
        message: 'target_ended',
      });
      await ref.steer(request);
      expect(direct.submitPrompt).toHaveBeenCalledWith(
        'hello',
        images,
        'steer',
        undefined,
        actor,
        request.displayedRevisions,
        undefined,
        undefined,
        { actorKey: JSON.stringify(actor), clientRequestId: 'id', expectedRunId: 'second' },
      );
    } finally {
      await sessions.close();
    }
  });

  it('reconciles ordinary prompt acknowledgements without resubmitting or disclosing revoked receipts', async () => {
    const f = fixture(undefined, undefined, {
      current: () => undefined,
      subscribe: () => () => {},
      revisions: () => ({}),
      outcome: () => undefined,
    } as never);
    const actor = { kind: 'member' as const, issuer: 'issuer', subject: 'alice', orgIncarnation: 1 };
    const actorKey = JSON.stringify(actor);
    const clientRequestId = 'ordinary';
    const admitted = { clientRequestId, status: 'admitted', intent: 'ordinary_prompt', receiptId: 'receipt' };
    let current = true;
    let permitted = true;
    const lookupPromptReceipt = vi.fn(async () => admitted);
    Object.assign(f.direct, { lookupPromptReceipt });
    const sessions = sessionServer((sessionId, { id }) => ({
      generation: 1,
      permitted: () => permitted,
      humanActor: id === 'alice' ? actor : undefined,
      isActorCurrent: () => current,
      options: { runtime: f.direct, sessionId, sessionName: 'test', cwd: '/test' },
    }));
    try {
      const params = { sessionId: 's1' };
      const client = await sessions.connect('alice');
      const base = await client.get(PoSessionContract, params);
      const settings = await client.get(PoSessionSwitchContract, params);
      const receipts = await client.get(PoSessionPromptReceiptContract, params);
      const prompt = { text: 'hello', requestId: clientRequestId, waitFor: 'accepted' as const };
      await base.prompt(prompt);
      expect(f.direct.submitPrompt).toHaveBeenCalledWith(
        'hello',
        undefined,
        'steer',
        undefined,
        actor,
        undefined,
        undefined,
        undefined,
        { clientRequestId, actorKey },
      );
      await expect(receipts.lookupReceipt({ clientRequestId })).resolves.toEqual(admitted);
      expect(lookupPromptReceipt).toHaveBeenCalledWith(clientRequestId, actorKey);
      expect(f.direct.submitPrompt).toHaveBeenCalledOnce();
      await settings.prompt({ ...prompt, requestId: 'second', displayedRevisions: { model: 1 } });
      expect(f.direct.submitPrompt).toHaveBeenLastCalledWith(
        'hello',
        undefined,
        'steer',
        undefined,
        actor,
        { model: 1 },
        undefined,
        undefined,
        { clientRequestId: 'second', actorKey },
      );
      await base.prompt({ ...prompt, text: ' /run' });
      expect(f.direct.submitPrompt).toHaveBeenLastCalledWith(' /run', undefined, 'steer', undefined, actor);
      const unknown = await (await sessions.connect('anonymous')).get(PoSessionPromptReceiptContract, params);
      await expect(unknown.lookupReceipt({ clientRequestId })).rejects.toMatchObject({ code: 'forbidden' });
      permitted = false;
      await expect(receipts.lookupReceipt({ clientRequestId })).rejects.toMatchObject({ code: 'forbidden' });
      expect(lookupPromptReceipt).toHaveBeenCalledOnce();
      permitted = true;
      lookupPromptReceipt.mockImplementationOnce(async () => {
        current = false;
        return admitted;
      });
      await expect(receipts.lookupReceipt({ clientRequestId })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(base.prompt(prompt)).rejects.toMatchObject({ code: 'forbidden' });
      expect(f.direct.submitPrompt).toHaveBeenCalledTimes(3);
    } finally {
      await sessions.close();
    }
  });

  it('requires a current verified receipt actor at submit and lookup, including after a pending read', async () => {
    const f = fixture();
    let permitted = true;
    let incarnation = 1;
    const submitDelivery = vi.fn(async (_request: unknown, _key: string) => ({ status: 'expired' }));
    const lookupDeliveryReceipt = vi.fn(async () => ({ status: 'not_seen' }));
    Object.assign(f.direct, { submitDelivery, lookupDeliveryReceipt });
    const sessions = sessionServer((_, { id }) => ({
      generation: 1,
      permitted: () => permitted,
      humanActor:
        id === 'anonymous' || id === 'local'
          ? undefined
          : id === 'host'
            ? { kind: 'host' }
            : {
                kind: 'member',
                issuer: 'issuer',
                subject: 'alice',
                orgIncarnation: id === 'missing' ? undefined : incarnation,
              },
      receiptOwnerHostId: id === 'local' ? 'h1' : undefined,
      isActorCurrent:
        id === 'unverified'
          ? undefined
          : async (actor) => actor.kind === 'member' && actor.orgIncarnation === incarnation,
      options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
    }));
    const receipt = async (id: string) =>
      (await sessions.connect(id)).get(PoSessionDeliveryContract, { sessionId: 's1' });
    const key = { clientRequestId: 'request', expiresAt: Date.now() + 60000 };
    const input = { ...key, intent: 'next_run' as const, message: 'hello' };
    const denied = async (ref: Awaited<ReturnType<typeof receipt>>) => {
      await expect(ref.submit(input)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(ref.lookupReceipt(key)).rejects.toMatchObject({ code: 'forbidden' });
    };
    try {
      for (const id of ['anonymous', 'host', 'missing', 'unverified']) await denied(await receipt(id));
      expect(submitDelivery).not.toHaveBeenCalled();
      expect(lookupDeliveryReceipt).not.toHaveBeenCalled();
      const alice = await receipt('alice');
      await alice.submit(input);
      await alice.lookupReceipt(key);
      permitted = false;
      await denied(alice);
      permitted = true;
      lookupDeliveryReceipt.mockImplementationOnce(async () => {
        incarnation++;
        return { status: 'not_seen' };
      });
      await expect(alice.lookupReceipt(key)).rejects.toMatchObject({ code: 'forbidden' });
      await denied(alice);
      await (await receipt('rejoined')).submit(input);
      await (await receipt('local')).submit(input);
      expect(submitDelivery.mock.calls.map((args) => JSON.parse(args[1]))).toEqual([
        { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 1 },
        { kind: 'member', issuer: 'issuer', subject: 'alice', orgIncarnation: 2 },
        { kind: 'host_owner', hostId: 'h1' },
      ]);
    } finally {
      await sessions.close();
    }
  });

  it('binds legacy steering, stop and queue controls to the verified person, not host-owner authority', async () => {
    const confirmQueued = vi.fn(async () => {});
    const f = fixture(undefined, undefined, {
      current: () => undefined,
      subscribe: () => () => {},
      revisions: () => ({}),
      outcome: () => undefined,
    } as never);
    Object.assign(f.direct, {
      assistantParticipation: async () => 'on',
      ownsOperation: async ({ subject }: { subject: string }, id: string) => subject === 'alice' && id === 'op-1',
      ownsQueued: async ({ subject }: { subject: string }, id: string) => subject === id,
      confirmQueued,
    });
    f.emit({ type: 'agent_start' });
    vi.mocked(f.direct.readLifecycle).mockResolvedValue({
      revision: 1,
      paused: false,
      operation: { kind: 'run', status: 'open', id: 'op-1' },
      queue: ['alice', 'bob'].map((id) => ({
        id,
        text: id,
        delivery: 'nextRun',
        scheduling: 'held',
        disposition: 'pending',
      })),
    });
    const sessions = sessionServer((_sessionId, principal) => ({
      generation: 1,
      permitted: () => true,
      allowProfileHandoff: principal.id === 'alice',
      authorizeSessionOwner: () => ['starter', 'personal', 'team'].includes(principal.id),
      authorizeHostOwner: () => true,
      personalSession: async () => principal.id === 'personal',
      humanActor: ['personal', 'team'].includes(principal.id)
        ? { kind: 'host' }
        : { kind: 'member', issuer: 'issuer', subject: principal.id },
      options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
    }));
    try {
      const params = { sessionId: 's1' };
      const alice = await (await sessions.connect('alice')).get(PoSessionContract, params);
      const client = await sessions.connect('bob');
      const bob = await client.get(PoSessionContract, params);
      const side = await client.get(PoSessionSwitchContract, params);
      await bob.prompt({ text: 'next', waitFor: 'accepted' });
      expect(f.direct.submitPrompt).toHaveBeenCalledWith(
        'next',
        undefined,
        'steer',
        undefined,
        expect.objectContaining({ subject: 'bob' }),
      );
      await bob.steer('interrupt');
      expect(f.direct.steer).toHaveBeenCalledWith(
        'interrupt',
        undefined,
        'op-1',
        expect.objectContaining({ subject: 'bob' }),
      );
      await alice.steer('continue');
      expect(f.direct.steer).toHaveBeenCalledWith(
        'continue',
        undefined,
        'op-1',
        expect.objectContaining({ subject: 'alice' }),
      );
      await expect(bob.abort()).rejects.toThrow();
      await expect(alice.abortOperation({ operationId: 'po.stop_all' })).rejects.toThrow();
      await expect(bob.setAgentLock(true)).rejects.toThrow();
      await expect(alice.prompt({ text: '/profile private', waitFor: 'accepted' })).rejects.toThrow(
        'Session ownership required.',
      );
      await expect(bob.prompt({ text: '/profile private', waitFor: 'accepted' })).rejects.toThrow(
        'Private profile admission refused.',
      );
      await expect(
        side.prompt({ text: '/profile private', waitFor: 'accepted', displayedRevisions: {} }),
      ).rejects.toThrow('Private profile admission refused.');
      expect(f.direct.submitPrompt).toHaveBeenCalledTimes(1);
      await expect(bob.prompt({ text: '/preset other', waitFor: 'accepted' })).rejects.toThrow(
        'Session ownership required.',
      );
      await expect(bob.removeQueued({ id: 'alice' })).rejects.toThrow();
      await expect(bob.clearQueue()).rejects.toThrow();
      await expect(bob.promoteQueued({ id: 'bob', operationId: 'op-1' })).rejects.toThrow();
      const personal = await sessions.connect('personal');
      const settings = await personal.get(PoSessionSwitchContract, params);
      const shared = await (await sessions.connect('team')).get(PoSessionContract, params);
      Object.assign(f.direct, {
        ownsQueued: async (actor: { kind: string; subject?: string }, id: string) =>
          (actor.kind === 'host' ? 'mine' : actor.subject) === id,
      });
      const selected = { id: 'mine', operationId: 'op-1' };
      await expect(shared.promoteQueued(selected)).rejects.toThrow();
      await expect(settings.promoteQueued({ ...selected, id: 'alice', displayedRevisions: {} })).rejects.toThrow();
      await settings.promoteQueued({ ...selected, displayedRevisions: {} });
      expect(f.direct.promoteQueued).toHaveBeenCalledWith('mine', 'op-1', {});
      await expect(side.confirmQueued({ id: 'alice', displayedRevisions: {} })).rejects.toThrow();
      expect(confirmQueued).not.toHaveBeenCalled();
      expect(f.direct.removeQueued).not.toHaveBeenCalled();
      expect(f.direct.clearQueue).not.toHaveBeenCalled();
      await side.confirmQueued({ id: 'bob', displayedRevisions: {} });
      expect(confirmQueued).toHaveBeenCalledOnce();
      await bob.removeQueued({ id: 'bob' });
      await alice.abort();
      expect(f.direct.abort).toHaveBeenCalledWith('op-1');
      const starter = await (await sessions.connect('starter')).get(PoSessionContract, params);
      await starter.clearQueue();
      expect(f.direct.clearQueue).toHaveBeenCalledOnce();
    } finally {
      await sessions.close();
    }
  });
  it.each(['off', 'pending-off'])(
    'refuses legacy starts and switch retries while %s but permits discard and dismiss',
    async (state) => {
      const dismiss = vi.fn(async () => {});
      const retry = vi.fn();
      const f = fixture(undefined, undefined, {
        current: () => undefined,
        subscribe: () => () => {},
        revisions: () => ({}),
        outcome: () => undefined,
        dismiss,
        retry,
      } as never);
      Object.assign(f.direct, { assistantParticipation: async () => state });
      const sessions = sessionServer(() => ({
        generation: 1,
        permitted: () => true,
        options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
      }));
      try {
        const client = await sessions.connect('starter');
        const params = { sessionId: 's1' };
        const ref = await client.get(PoSessionContract, params);
        const side = await client.get(PoSessionSwitchContract, params);
        const reason = state === 'off' ? 'assistant_off' : 'assistant_turning_off';
        await expect(ref.prompt({ text: 'message', waitFor: 'accepted' })).rejects.toThrow(reason);
        await expect(ref.resumeQueue()).rejects.toThrow(reason);
        await expect(ref.rewind({ itemId: 'entry', summarize: true })).rejects.toThrow(reason);
        await expect(side.retry({ id: 'switch', requestId: 'request' })).rejects.toThrow(reason);
        await expect(side.confirmQueued({ id: 'waiting', displayedRevisions: {} })).rejects.toThrow(reason);
        expect(retry).not.toHaveBeenCalled();
        expect(f.direct.submitPrompt).not.toHaveBeenCalled();
        expect(f.direct.navigateTree).not.toHaveBeenCalled();
        await side.dismiss({ id: 'switch', requestId: 'dismiss' });
        await ref.removeQueued({ id: 'waiting' });
        expect(dismiss).toHaveBeenCalledOnce();
        expect(f.direct.removeQueued).toHaveBeenCalledOnce();
      } finally {
        await sessions.close();
      }
    },
  );
  it('passes each binding actor separately through one shared runtime, never client arguments', async () => {
    const f = fixture();
    const sessions = sessionServer((_sessionId, principal) => ({
      generation: 1,
      permitted: () => true,
      humanActor: { kind: 'member', issuer: 'issuer', subject: principal.id },
      options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
    }));
    try {
      const alice = await (await sessions.connect('alice')).get(PoSessionContract, { sessionId: 's1' });
      const bob = await (await sessions.connect('bob')).get(PoSessionContract, { sessionId: 's1' });
      await alice.prompt({ text: 'first', waitFor: 'accepted' });
      await bob.prompt({ text: 'second', waitFor: 'accepted' });
      f.emit({ type: 'agent_start' });
      Object.assign(f.direct, { ownsOperation: async ({ subject }: { subject: string }) => subject === 'alice' });
      await alice.steer('steer');
      await bob.followUp({ text: 'follow-up' });
      await alice.enqueueAutomatic({ text: 'queue' });
      expect(f.direct.submitPrompt).toHaveBeenNthCalledWith(1, 'first', undefined, 'steer', undefined, {
        kind: 'member',
        issuer: 'issuer',
        subject: 'alice',
      });
      expect(f.direct.submitPrompt).toHaveBeenNthCalledWith(2, 'second', undefined, 'steer', undefined, {
        kind: 'member',
        issuer: 'issuer',
        subject: 'bob',
      });
      expect(f.direct.steer).toHaveBeenCalledWith('steer', undefined, 'op-1', {
        kind: 'member',
        issuer: 'issuer',
        subject: 'alice',
      });
      expect(f.direct.followUp).toHaveBeenCalledWith('follow-up', undefined, {
        kind: 'member',
        issuer: 'issuer',
        subject: 'bob',
      });
      expect(f.direct.enqueueAutomatic).toHaveBeenCalledWith('queue', undefined, {
        kind: 'member',
        issuer: 'issuer',
        subject: 'alice',
      });
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });
  it('reports a valid device colour scheme and drops a bad one without refusing the message', async () => {
    const f = fixture();
    const schemes: string[] = [];
    const sessions = sessionServer(() => ({
      generation: 1,
      permitted: () => true,
      options: {
        runtime: f.direct,
        sessionId: 's1',
        sessionName: 'test',
        cwd: '/test',
        onDeviceColorScheme: (scheme) => schemes.push(scheme),
      },
    }));
    try {
      const client = await (await sessions.connect('alice')).get(PoSessionContract, { sessionId: 's1' });
      await client.followUp({ text: 'dark', colorScheme: 'dark' });
      await client.followUp({ text: 'blue', colorScheme: 'blue' });
      expect(schemes).toEqual(['dark']);
      expect(f.direct.followUp).toHaveBeenCalledTimes(2);
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });
  it('tells only the sending connection about the person message text, through one shared runtime', async () => {
    const f = fixture();
    const heard: string[] = [];
    const sessions = sessionServer((_sessionId, principal) => ({
      generation: 1,
      permitted: () => true,
      onPersonMessage: (text) => heard.push(`${principal.id}:${text}`),
      options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
    }));
    try {
      const alice = await (await sessions.connect('alice')).get(PoSessionContract, { sessionId: 's1' });
      const bob = await (await sessions.connect('bob')).get(PoSessionContract, { sessionId: 's1' });
      await alice.prompt({ text: 'see @session:jira', waitFor: 'accepted' });
      await bob.steer('steer');
      await bob.followUp({ text: 'follow-up' });
      await alice.enqueueAutomatic({ text: 'automatic' });
      expect(heard).toEqual(['alice:see @session:jira', 'bob:steer', 'bob:follow-up']);
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });
  it('shares one runtime per generation, reports its exit, and starts another for a new generation', async () => {
    const f = fixture();
    await f.runtime.dispose();
    const subscribe = vi.spyOn(f.direct, 'onPresentationFrame');
    const exits = new Map([
      [1, deferred<void>()],
      [2, deferred<void>()],
    ]);
    let generation = 1;
    const sessions = sessionServer(() => ({
      generation,
      exited: exits.get(generation)!.promise,
      permitted: () => true,
      options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
    }));
    try {
      const first = await (await sessions.connect('a')).get(PoSessionContract, { sessionId: 's1' });
      const second = await (await sessions.connect('b')).get(PoSessionContract, { sessionId: 's1' });
      expect(subscribe).toHaveBeenCalledOnce();
      expect(first.alive.value).toBe(true);
      exits.get(1)!.resolve();
      await vi.waitFor(() => expect([first.alive.value, second.alive.value]).toEqual([false, false]));
      generation = 2;
      const third = await (await sessions.connect('c')).get(PoSessionContract, { sessionId: 's1' });
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(third.alive.value).toBe(true);
    } finally {
      await sessions.close();
    }
  });

  it('records one runtime-open event per newly opened core, with its outcome', async () => {
    const f = fixture();
    await f.runtime.dispose();
    const telemetry = tracing();
    const opens = () =>
      vi.mocked(telemetry.recordEvent).mock.calls.filter(([name]) => name === 'po_server.session_runtime_open');
    const sessions = sessionServer(() => ({
      generation: 1,
      permitted: () => true,
      options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test', telemetry },
    }));
    try {
      await (await sessions.connect('a')).get(PoSessionContract, { sessionId: 's1' });
      await (await sessions.connect('b')).get(PoSessionContract, { sessionId: 's1' });
      expect(opens()).toEqual([
        ['po_server.session_runtime_open', { session_id: 's1', outcome: 'success', duration_ms: expect.any(Number) }],
      ]);
    } finally {
      await sessions.close();
    }

    const failing = tracing();
    vi.mocked(f.direct.readLifecycle).mockRejectedValueOnce(new Error('lifecycle unavailable'));
    const broken = sessionServer(() => ({
      generation: 1,
      permitted: () => true,
      options: { runtime: f.direct, sessionId: 's2', sessionName: 'test', cwd: '/test', telemetry: failing },
    }));
    // A connection failure fails the test here; only the session open is expected to fail.
    const client = await broken.connect('a');
    const opening = client.get(PoSessionContract, { sessionId: 's2' }).then(
      () => {
        throw new Error('the session open unexpectedly succeeded');
      },
      (error: unknown) => error,
    );
    try {
      // The client may keep retrying a failed open, so wait for the server-side event rather than the rejection.
      await vi.waitFor(() =>
        expect(failing.recordEvent).toHaveBeenCalledWith(
          'po_server.session_runtime_open',
          expect.objectContaining({ session_id: 's2', outcome: 'error' }),
        ),
      );
    } finally {
      await broken.close();
    }
    expect(await bounded(opening)).toBeInstanceOf(Error);
  });
  it('serves additive cost details to a client with the build 80 session contract', async () => {
    const legacy = structuredClone(PoSessionContract);
    const result = legacy.spec.methods.getSessionStats.result;
    if ('properties' in result && result.properties && typeof result.properties === 'object') {
      Reflect.deleteProperty(result.properties, 'costBreakdown');
    }
    expect(contractFingerprint(legacy)).toBe('400711f56bfc01ca');
    const f = fixture();
    const costBreakdown = { own: 0.3, agents: 0.04, total: 0.34 };
    vi.mocked(f.direct.getSessionStats).mockResolvedValue({ ...(await f.direct.getSessionStats()), costBreakdown });
    const sessions = sessionServer((sessionId) => ({
      generation: 1,
      permitted: () => true,
      options: { runtime: f.direct, sessionId, sessionName: 'test', cwd: '/test' },
    }));
    try {
      const client = await sessions.connect('owner');
      const ref = await client.get(legacy, { sessionId: 's1' });
      await expect(ref.getSessionStats()).resolves.toMatchObject({ cost: 0.34, costBreakdown });
      expect(client.updateRequired).toBe(false);
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });

  it.each([true, false])('keeps the pinned session and Cloud restrictions with legacyOnly=%s', async (legacyOnly) => {
    const f = fixture();
    const sessions = sessionServer(
      (sessionId, principal) => ({
        generation: 1,
        permitted: () => true,
        ...(principal.id === 'cloud' ? { methods: CLOUD_CHAT_METHODS } : {}),
        options: { runtime: f.direct, sessionId, sessionName: 'test', cwd: '/test' },
      }),
      legacyOnly,
    );
    try {
      const params = { sessionId: 's1' };
      const owner = await sessions.connect('owner');
      const base = await owner.get(PoSessionContract, params);
      const delivery = owner.get(PoSessionDeliveryContract, params);
      if (legacyOnly) await expect(delivery).rejects.toMatchObject({ code: 'not_found' });
      else await expect(delivery).resolves.toBeDefined();
      expect(contractFingerprint(PoSessionContract)).toBe('400711f56bfc01ca');
      await expect(base.getState()).resolves.toBeDefined();

      const cloud = await sessions.connect('cloud');
      const session = await cloud.get(PoSessionContract, params);
      await expect(cloud.get(PoSessionDeliveryContract, params)).rejects.toMatchObject({ code: 'not_found' });
      await expect(session.extensionUiResponse({ id: 'approval', confirmed: true })).rejects.toMatchObject({
        code: 'forbidden',
      });
      await expect(session.removeQueued({ id: 'queued' })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(session.getCommands()).resolves.toBeDefined();
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });

  it('serves only the named methods when the binding limits them, and no other', async () => {
    const f = fixture();
    const sessions = sessionServer(() => ({
      generation: 1,
      permitted: () => true,
      methods: new Set(['getState']),
      options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
    }));
    try {
      const ref = await (await sessions.connect('a')).get(PoSessionContract, { sessionId: 's1' });
      expect(ref.alive.value).toBe(true);
      await expect(ref.getState()).resolves.toBeDefined();
      await expect(ref.getCommands()).rejects.toThrow('may not make that call');
      await expect(ref.setModel({ provider: 'p', id: 'm' })).rejects.toThrow('may not make that call');
      await expect(ref.abort()).rejects.toThrow('may not make that call');
    } finally {
      await sessions.close();
    }
  });

  it('refuses a session the resolver does not name', async () => {
    const sessions = sessionServer(() => undefined);
    try {
      const client = await sessions.connect('a');
      await expect(client.get(PoSessionContract, { sessionId: 'missing' })).rejects.toThrow();
    } finally {
      await sessions.close();
    }
  });
});

it('exports last-reference linger disposal as cancelled while the admitted engine succeeds', async () => {
  const outcomes = new Map<string, unknown>();
  const handle = {
    backend: 'otel',
    enabled: true,
    endpointSource: 'env',
    getTraceContext: () => ({}),
    runInSpan: (async (name, _options, callback) =>
      callback({
        setAttribute: (key: string, value: unknown) => {
          if (key === 'outcome') outcomes.set(name, value);
        },
        spanContext: () => ({ traceId: '', spanId: '', traceFlags: 0 }),
      } as never)) as PoTelemetryHandle['runInSpan'],
    logger: { info: () => undefined },
    flush: async () => undefined,
    shutdown: async () => undefined,
  } as unknown as PoTelemetryHandle;
  const telemetry = createPoTelemetryService({
    serviceName: 'test',
    env: {},
    telemetryFactory: async () => handle,
    endpointResolver: async () => ({ endpointSource: 'env', endpoint: 'http://logsink.test' }),
  });
  const f = fixture(telemetry);
  await f.runtime.dispose();
  const sessions = sessionServer(() => ({
    generation: 1,
    exited: f.exit.promise,
    permitted: () => true,
    options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test', telemetry },
  }));
  const client = await sessions.connect('a');
  const ref = client.hold(PoSessionContract, { sessionId: 's1' });
  const engine = deferred<void>();
  vi.mocked(f.direct.submitPrompt).mockResolvedValueOnce({ settled: engine.promise });
  try {
    await ref.ready;
    await ref.prompt({ text: 'accepted', waitFor: 'accepted' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    ref.release();
    await vi.advanceTimersByTimeAsync(30_000);
    engine.resolve();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(outcomes.get('po_server.prompt_projection_settlement')).toBe('cancelled');
      expect(outcomes.get('po_server.prompt_engine_settlement')).toBe('success');
    });
    expect(f.direct.abort).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    engine.resolve();
    ref.release();
    await sessions.close();
    await telemetry.shutdown();
  }
});

describe('negotiated session switches', () => {
  it('validates the composite target, applies only surviving axes and rolls back to the live snapshot', async () => {
    const request = vi.fn(async (_change: SessionSwitchRequest) => ({ id: 'id', status: 'accepted' }));
    const f = fixture(undefined, undefined, {
      request,
      isApplying: () => true,
      current: () => undefined,
      subscribe: () => () => {},
    } as never);
    const model = { provider: 'openai-codex', id: 'm' };
    const old = { provider: 'test', id: 'live' };
    const state = { model: { ...old, id: 'initial' }, thinkingLevel: 'low', fastMode: false };
    const normal = await f.direct.availableModels();
    Object.assign(f.direct, {
      readAgentSelection: async () => ({ ...state }),
      readState: async () => ({ ...state }),
      availableModels: async () => [...normal, { ...model, api: 'openai-codex-responses', reasoning: true }],
      setModel: vi.fn(async (next) => {
        state.model = next;
      }),
      setFastMode: vi.fn(async (fast) => {
        state.fastMode = fast;
      }),
    });
    try {
      await switchModelSettings(
        f.direct,
        { model, fast: true, thinkingLevel: 'high' },
        'session.setModelSettings',
        undefined,
        false,
        'request',
      );
      const change = request.mock.calls[0]![0];
      await expect(change.validate({ ...change.to, model: ['test/m'] })).rejects.toThrow('Fast mode');
      await change.validate(change.to);
      state.model = old;
      const before = await change.snapshot!();
      await change.apply(undefined, { model: change.to.model, fast: change.to.fast });
      expect(f.direct.setThinkingLevel).not.toHaveBeenCalled();
      expect(state).toMatchObject({ model, fastMode: true });
      await change.rollback!(before);
      expect(state).toMatchObject({ model: old, fastMode: false });
    } finally {
      await f.runtime.dispose();
    }
  });

  it('keeps a legacy-only peer usable after the sidecar negotiation fails', async () => {
    const f = fixture();
    const sessions = sessionServer(
      (sessionId) => ({
        generation: 1,
        permitted: () => true,
        options: { runtime: f.direct, sessionId, sessionName: 'test', cwd: '/test' },
      }),
      true,
    );
    try {
      const client = await sessions.connect('owner');
      const params = { sessionId: 's1' };
      const legacy = await client.get(PoSessionContract, params);
      await expect(client.get(PoSessionSwitchContract, params)).rejects.toMatchObject({ code: 'not_found' });
      await legacy.setThinking('high');
      expect(f.direct.setThinkingLevel).toHaveBeenCalledWith('high');
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });
  it('negotiates switch operations independently and transports the displayed revisions', async () => {
    const revisions = { model: 3 };
    const retry = vi.fn(async () => ({ id: 'next', status: 'accepted', disposition: 'started' }));
    const dismiss = vi.fn(async () => {});
    const confirmQueued = vi.fn(async () => {});
    const request = vi.fn(async () => ({ status: 'accepted', disposition: 'queued', id: 's' }));
    const f = fixture(undefined, undefined, {
      current: () => undefined,
      subscribe: () => () => {},
      isApplying: () => true,
      request,
      revisions: () => revisions,
      retry,
      dismiss,
      outcome: (requestId: string) => (requestId === 'a' ? { id: 's', status: 'queued', requestId } : undefined),
    } as never);
    Object.assign(f.direct, { confirmQueued, readAgentSelection: async () => ({ thinkingLevel: 'off' }) });
    const sessions = sessionServer((sessionId, principal) => ({
      generation: 1,
      permitted: () => true,
      interactive: () => principal.id !== 'viewer',
      options: { runtime: f.direct, sessionId, sessionName: 'test', cwd: '/test' },
    }));
    try {
      const client = await sessions.connect('owner');
      const params = { sessionId: 's1' };
      const legacy = await client.get(PoSessionContract, params);
      await legacy.setModel({ provider: 'test', id: 'm' });
      expect(request).toHaveBeenCalledTimes(1);
      const ref = await client.get(PoSessionSwitchContract, params);
      const model = { provider: 'test', id: 'm' };
      expect(await ref.modelCapabilities(model)).toMatchObject({
        fast: false,
        thinkingLevels: expect.arrayContaining(['low']),
      });
      await expect(ref.modelCapabilities({ ...model, id: 'gone' })).rejects.toThrow();
      expect(f.direct.availableThinkingLevels).not.toHaveBeenCalled();
      expect(await ref.setModelSettings({ model, fast: false, requestId: 'a' })).toMatchObject({
        id: 's',
        disposition: 'queued',
        revisions,
      });
      expect(request).toHaveBeenLastCalledWith(
        expect.objectContaining({ requestId: 'a', to: { model: ['test/m'], fast: ['false'] } }),
      );
      expect(await ref.outcome({ requestId: 'missing' })).toBeNull();
      expect(await ref.outcome({ requestId: 'a' })).toMatchObject({ id: 's', status: 'queued' });
      expect(await ref.retry({ id: 's', requestId: 'b' })).toMatchObject({ id: 'next', status: 'accepted' });
      expect(retry).toHaveBeenCalledWith('s', 'b');
      await expect(
        ref.retry({ id: 's', requestId: 'invalid', withoutCompaction: 'true' as unknown as boolean }),
      ).rejects.toThrow();
      expect(retry).toHaveBeenCalledTimes(1);
      await ref.retry({ id: 's', requestId: 'skip', withoutCompaction: true });
      expect(retry).toHaveBeenLastCalledWith('s', 'skip', true);
      expect(await ref.dismiss({ id: 'next', requestId: 'c' })).toMatchObject({ id: 'next', status: 'accepted' });
      expect(dismiss).toHaveBeenCalledWith('next', 'c');
      await ref.confirmQueued({ id: 'queue-1', displayedRevisions: revisions });
      expect(confirmQueued).toHaveBeenCalledWith('queue-1', revisions);
      await ref.prompt({ text: 'hello', waitFor: 'accepted', displayedRevisions: revisions });
      expect(f.direct.submitPrompt).toHaveBeenCalledWith('hello', undefined, 'steer', undefined, undefined, revisions);
      await ref.followUp({ text: 'later', displayedRevisions: revisions });
      await ref.steer({ text: 'now', displayedRevisions: revisions });
      await ref.enqueueAutomatic({ text: 'queue', displayedRevisions: revisions });
      await ref.promoteQueued({ id: 'queue-1', displayedRevisions: revisions });
      expect(f.direct.followUp).toHaveBeenCalledWith('later', undefined, undefined, revisions);
      expect(f.direct.steer).toHaveBeenCalledWith('now', undefined, undefined, undefined, revisions);
      expect(f.direct.enqueueAutomatic).toHaveBeenCalledWith('queue', undefined, undefined, revisions);
      expect(f.direct.promoteQueued).toHaveBeenCalledWith('queue-1', undefined, revisions);
      const viewer = await (await sessions.connect('viewer')).get(PoSessionSwitchContract, params);
      await expect(viewer.setModelSettings({ model, requestId: 'bad' })).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      await sessions.close();
      await f.runtime.dispose();
    }
  });
});

describe('grouped transcript protocol contract and composite live cursors', () => {
  it('serves PoSessionTranscriptContract with shared cores, authorization, allowlist, and mirror fallback', async () => {
    const f = fixture();
    await f.runtime.dispose();
    vi.mocked(f.direct.readState).mockClear();
    const records: EntryRecord[] = [
      {
        id: 1 as EntryId,
        conversationId: 1 as ConversationId,
        kind: 'pi.user',
        model: [{ role: 'user', content: 'hi', timestamp: 1 }],
      },
      {
        id: 2 as EntryId,
        conversationId: 1 as ConversationId,
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 't1', name: 'read', arguments: {} }],
            timestamp: 2,
          } as NonNullable<EntryRecord['model']>[number],
        ],
      },
      {
        id: 3 as EntryId,
        conversationId: 1 as ConversationId,
        kind: 'pi.toolResult',
        model: [
          {
            role: 'toolResult',
            toolCallId: 't1',
            toolName: 'read',
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            timestamp: 3,
          } as NonNullable<EntryRecord['model']>[number],
        ],
      },
    ];
    vi.mocked(f.direct.scanEntries).mockImplementation(async (query, limit) => {
      const ordered = query.order === 'ascending' ? records : records.toReversed();
      return { items: ordered.slice(0, limit) };
    });

    let permitted = true;
    let allowedMethods: ReadonlySet<string> | undefined;
    const sessions = sessionServer((sessionId, principal) => {
      if (sessionId === 'old-mirror') {
        return {
          generation: 1,
          permitted: () => permitted,
          forward: {
            session: { status: 'live' } as never,
            connected: () => true,
          },
        };
      }
      return {
        generation: 1,
        permitted: () => permitted,
        interactive: () => principal.id !== 'viewer',
        ...(allowedMethods ? { methods: allowedMethods } : {}),
        options: { runtime: f.direct, sessionId: 's1', sessionName: 'test', cwd: '/test' },
      };
    });
    try {
      const viewerClient = await sessions.connect('viewer');
      const session = await viewerClient.get(PoSessionContract, { sessionId: 's1' });
      const transcript = await viewerClient.get(PoSessionTranscriptContract, { sessionId: 's1' });
      const page = await transcript.readGroupedTranscriptPage({ limit: 10 });
      expect(page.items.map((item) => item.kind)).toEqual(['entry', 'activity']);
      const history = await viewerClient.get(PoSessionHistoryContract, { sessionId: 's1' });
      const items = await history.readTranscriptItems({ items: 5 });
      expect(items).toMatchObject({ turnAligned: true, revision: expect.any(Number) });
      expect(items.items.map((item) => item.kind)).toEqual(['entry', 'activity']);
      await expect(history.readActivityRun({ groupCursor: 'bad' })).rejects.toThrow();
      expect(session.status).toBe('live');
      expect(f.direct.readState).toHaveBeenCalledTimes(1);

      // Desktop claim revocation blocks existing grouped transcript handle immediately.
      permitted = false;
      await expect(transcript.readGroupedTranscriptPage({ limit: 10 })).rejects.toMatchObject({
        code: 'forbidden',
      });
      await expect(history.readTranscriptItems({})).rejects.toMatchObject({ code: 'forbidden' });
      permitted = true;

      // Restricted methods allowlist without readTranscriptPage blocks grouped reads.
      allowedMethods = new Set(['getState']);
      const restrictedClient = await sessions.connect('restricted');
      const restricted = await restrictedClient.get(PoSessionTranscriptContract, { sessionId: 's1' });
      await expect(restricted.readGroupedTranscriptPage({ limit: 10 })).rejects.toMatchObject({
        code: 'forbidden',
      });
      const restrictedHistory = await restrictedClient.get(PoSessionHistoryContract, { sessionId: 's1' });
      await expect(restrictedHistory.readTranscriptItems({})).rejects.toMatchObject({ code: 'forbidden' });
      allowedMethods = undefined;

      // Older container mirror without readGroupedTranscriptPage fails with explicit not_found.
      const mirrorClient = await sessions.connect('mirror');
      const oldMirror = await mirrorClient.get(PoSessionTranscriptContract, { sessionId: 'old-mirror' });
      await expect(oldMirror.readGroupedTranscriptPage({ limit: 10 })).rejects.toSatisfy(
        (error: unknown) => error instanceof PoProtocolError && error.code === 'not_found',
      );
      const oldHistory = await mirrorClient.get(PoSessionHistoryContract, { sessionId: 'old-mirror' });
      await expect(oldHistory.readTranscriptItems({})).rejects.toSatisfy(
        (error: unknown) => error instanceof PoProtocolError && error.code === 'not_found',
      );
    } finally {
      await sessions.close();
    }
  });

  it('encodes composite entry position in live entry_appended.transcriptCursor', async () => {
    const f = fixture();
    try {
      f.emit({
        type: 'entry_appended',
        entry: { id: '10:2', seq: 10, type: 'message', message: { role: 'user', content: 'part 2', timestamp: 2 } },
      });
      const events = f.runtime.state.value.presentation?.events ?? [];
      const appended = events.find((event) => event.frame.type === 'entry_appended');
      expect(appended).toBeDefined();
      const cursor = appended?.frame.transcriptCursor;
      expect(typeof cursor).toBe('string');
      const decoded = JSON.parse(Buffer.from(cursor as string, 'base64url').toString('utf8')) as unknown[];
      expect(decoded).toEqual(['s1', 'main', 0, 10, 2]);
    } finally {
      await f.runtime.dispose();
    }
  });
});
