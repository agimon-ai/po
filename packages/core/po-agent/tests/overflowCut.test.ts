import { BACKGROUND_CONTEXT as ctx } from '@agimon-ai/po-contract/context';
import { createAssistantMessageEventStream, type AssistantMessage, type Models } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';

import { Harness, LiveDoc, MemoryStorage, createRegistry } from '../src/exports';
import { canRecoverTools, selectCut } from '../src/services/harness/compaction';

it('compacts a rejected oversized turn without losing the short follow-up', () => {
  const messages = ['older', 'x'.repeat(195_000), 'retry'].map((content, timestamp) => ({
    role: 'user' as const,
    content,
    timestamp,
  }));
  const view = { head: undefined, entries: [], messages, contributions: messages.map((message) => [message]) };
  expect(selectCut(view, 16_000, 'threshold')).toBe(1);
  expect(selectCut(view, 16_000, 'overflow')).toBe(2);
  expect(selectCut(view, 0, 'manual')).toBe(2);
});

const overflow = 'Antigravity prompt is too long.';
const provider = 'antigravity-bridge';
function response(errorMessage?: string): AssistantMessage {
  return {
    role: 'assistant',
    content: errorMessage ? [] : [{ type: 'text', text: 'summary' }],
    api: provider,
    provider,
    model: 'fixture',
    timestamp: Date.now(),
    usage: {
      input: 7,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 7,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...(errorMessage ? { stopReason: 'error', errorMessage } : { stopReason: 'stop' }),
  };
}

it('distinguishes a missing switch hook from no safe prefix without native fallback', async () => {
  const completeSimple = vi.fn<Models['completeSimple']>(async () => response());
  const models = {
    getAuth: vi.fn(),
    getModel: () => ({ id: 'fixture', provider, api: provider, contextWindow: 1000000, maxTokens: 256 }),
    completeSimple,
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message: response() });
      return stream;
    },
  } as unknown as Models;
  const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
  try {
    const lane = await harness.root(ctx, {
      agent: { model: { provider, modelId: 'fixture' }, compaction: { enabled: true, keepRecentTokens: 0 } },
    });
    const compact = async () =>
      (await harness.waitForTask(await lane.compact('[po-settings-switch]', ctx), ctx)).state.outcome;
    expect(await compact()).toEqual({ status: 'completed', result: { noSafePrefix: true } });
    const input = await lane.submit({ type: 'input', content: 'first' }, ctx);
    expect((await input.wait(ctx)).status).toBe('done');
    expect(await compact()).toEqual({ status: 'completed', result: {} });
    expect(completeSimple).not.toHaveBeenCalled();
    await harness.waitForTask(await lane.compact('Review tests', ctx), ctx);
    const [system, user] = completeSimple.mock.calls[0]![1].messages;
    expect(JSON.stringify(system)).toContain('## Goal');
    expect(JSON.stringify(user)).not.toContain('## Goal');
    expect(JSON.stringify(user)).toContain('Additional focus: Review tests');
  } finally {
    await harness.close(ctx);
  }
});

it.each(['resume', 'abort'])('isolates competing oversized prepares when the first must %s', async (action) => {
  const storage = new MemoryStorage();
  const scans = vi.spyOn(storage, 'scanEntries');
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let blocked = false;
  const requests: string[][] = [];
  const streamSimple: Models['streamSimple'] = (_model, request) => {
    requests.push(
      request.messages.flatMap((m) => (m.role === 'user' && typeof m.content === 'string' ? [m.content] : [])),
    );
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message: response() });
    return stream;
  };
  const models = {
    getAuth: vi.fn(),
    getModel: () => ({ id: 'fixture', provider, api: provider, contextWindow: 1000000, maxTokens: 256 }),
    streamSimple,
  } as unknown as Models;
  const harness = await Harness.open(
    storage,
    {
      models,
      registry: createRegistry(),
      // The environment is requested after prepare reads the context and before it commits the cutoff.
      env: async (_target, context) => {
        if (!blocked) {
          blocked = true;
          context.abortSignal?.addEventListener('abort', () => release.resolve(), { once: true });
          paused.resolve();
          await release.promise;
        }
        return undefined;
      },
    },
    ctx,
  );
  const agent = { model: { provider, modelId: 'fixture' }, compaction: { enabled: false } };
  try {
    const first = await harness.root(ctx, { agent });
    const other = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent }, ctx);
    const a = 'a'.repeat(1100000);
    const b = 'b'.repeat(1100000);
    const one = await first.submit({ type: 'input', content: a }, ctx);
    await paused.promise;
    const two = await other.submit({ type: 'input', content: b }, ctx);
    expect((await two.wait(ctx)).status).toBe('done');
    if (action === 'abort') await first.abort(ctx);
    else release.resolve();
    expect(await one.wait(ctx)).toMatchObject(
      action === 'abort' ? { status: 'unanswered', reason: 'aborted' } : { status: 'done' },
    );
    expect(requests).toEqual(action === 'abort' ? [[b]] : [[b], [a]]);
    const fullScans = scans.mock.calls
      .filter(([q]) => q.projection === 'context' && q.minEntryId === undefined)
      .map(([q]) => q.conversationId);
    expect(fullScans).toEqual(action === 'abort' ? [first.id, other.id] : [first.id, other.id, first.id]);
  } finally {
    release.resolve();
    await harness.close(ctx);
    scans.mockRestore();
  }
});
it.each([
  'disabled',
  'no history',
  'failed summary',
  'oversized summary',
  'growing summary',
  'cancelled',
  'second overflow',
])('bounds native recovery: %s', async (scenario) => {
  const streamSimple = vi.fn(() => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'error', reason: 'error', error: response(overflow) });
    return stream;
  });
  const completeSimple = vi.fn<Models['completeSimple']>(async (_model, _request, options) => {
    if (scenario === 'cancelled') {
      await new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => resolve(), { once: true }));
    }
    if (scenario === 'oversized summary') return response(overflow);
    return response(scenario === 'failed summary' ? 'summary rejected' : undefined);
  });
  const models = {
    getAuth: vi.fn(),
    getModel: () => ({ id: 'fixture', provider, api: provider, contextWindow: 1000000, maxTokens: 256 }),
    streamSimple,
    completeSimple,
  } as unknown as Models;
  const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
  try {
    const conversation = await harness.root(ctx, {
      agent: { model: { provider, modelId: 'fixture' }, compaction: { enabled: scenario !== 'disabled' } },
    });
    if (scenario !== 'no history')
      await conversation.submit(
        {
          type: 'write',
          entry: {
            kind: 'test.history',
            model: [
              {
                role: 'user',
                content: scenario === 'growing summary' ? 'old' : 'prior history'.repeat(100),
                timestamp: 1,
              },
            ],
          },
        },
        ctx,
      );
    const submission = await conversation.submit({ type: 'input', content: 'latest' }, ctx);
    if (scenario === 'cancelled') {
      await vi.waitFor(() => expect(completeSimple).toHaveBeenCalledOnce());
      await conversation.abort(ctx);
    }
    const outcome = await submission.wait(ctx);
    expect(outcome).toMatchObject({
      status: 'unanswered',
      reason: scenario === 'cancelled' ? 'aborted' : 'model_error',
    });
    if (scenario === 'growing summary')
      expect(outcome).toMatchObject({ detail: overflow + ' Summary did not reduce the request.' });
    const summaries = scenario === 'disabled' || scenario === 'no history' ? 0 : 1;
    const generations = scenario === 'second overflow' ? 2 : 1;
    expect(completeSimple).toHaveBeenCalledTimes(summaries);
    if (summaries) expect(JSON.stringify(completeSimple.mock.calls[0]![1])).not.toContain('Additional focus:');
    expect(streamSimple).toHaveBeenCalledTimes(generations);
    const history = await conversation.entries({}, 20, undefined, ctx);
    const answers = history.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === 'assistant');
    expect(answers).toHaveLength(scenario === 'cancelled' ? 0 : 1);
    if (scenario !== 'cancelled') expect(answers[0]).toMatchObject({ stopReason: 'error', errorMessage: overflow });
    const usage = await harness.usage(ctx);
    expect(usage.models[`${provider}/fixture`]?.input).toBe(
      7 * (generations + (scenario === 'cancelled' ? 0 : summaries)),
    );
  } finally {
    await harness.close(ctx);
  }
});

it('keeps steering and the whole tool exchange or declines an unsafe cut', () => {
  const call: AssistantMessage = {
    ...response(),
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'fixture', id: 'one', arguments: {} }],
  };
  const steer = { role: 'user', content: 'latest instruction', timestamp: 2 } as const;
  const result = {
    role: 'toolResult' as const,
    toolCallId: 'one',
    toolName: 'fixture',
    isError: false,
    content: [{ type: 'text' as const, text: 'receipt' }],
    timestamp: 3,
  };
  const messages = [call, steer, result, response()];
  const view = { head: undefined, entries: [], messages, contributions: messages.map((message) => [message]) };
  const eligible = (...parts: typeof messages) =>
    canRecoverTools({ ...view, messages: parts, contributions: parts.map((message) => [message]) });
  expect(eligible(call, steer, result)).toBe(true);
  expect(eligible(call, steer)).toBe(false);
  expect(eligible(call, result, call)).toBe(false);
  expect(eligible(call, result, result)).toBe(false);
  expect(eligible(result, call)).toBe(false);
  expect(eligible(call, { ...result, toolName: 'other' })).toBe(false);
  expect(eligible(call, { ...result, toolCallId: 'other' })).toBe(false);
  expect(eligible({ ...call, content: [...call.content, ...call.content] }, result)).toBe(false);
  const pair: AssistantMessage = {
    ...call,
    content: [...call.content, { type: 'toolCall', name: 'fixture', id: 'two', arguments: {} }],
  };
  expect(eligible(pair, result, steer)).toBe(false);
  expect(eligible(pair, { ...result, toolCallId: 'two' }, steer, result)).toBe(true);
  expect(canRecoverTools({ ...view, contributions: [[call, steer], [result]] })).toBe(false);
  expect(selectCut(view, 0, 'overflow', true)).toBeUndefined();
  expect(selectCut(view, 0, 'overflow')).toBe(3);
  const prior = { role: 'user' as const, content: 'older', timestamp: 0 };
  expect(
    selectCut(
      { ...view, messages: [prior, ...messages], contributions: [[prior], ...view.contributions] },
      0,
      'overflow',
      true,
    ),
  ).toBe(1);
});

it('closes a committed partial before the rebuilt answer without charging the rejection twice', async () => {
  const first = createAssistantMessageEventStream();
  const second = createAssistantMessageEventStream();
  const streamSimple = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  const models = {
    getAuth: vi.fn(),
    getModel: () => ({ id: 'fixture', provider, api: provider, contextWindow: 1000000, maxTokens: 256 }),
    streamSimple,
    completeSimple: async () => response(),
  } as unknown as Models;
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry: createRegistry(), settings: { progress: { partialIntervalMs: 1 } } },
    ctx,
  );
  try {
    const conversation = await harness.root(ctx, {
      agent: { model: { provider, modelId: 'fixture' }, compaction: { enabled: true } },
    });
    await conversation.submit(
      {
        type: 'write',
        entry: { kind: 'test.history', model: [{ role: 'user', content: 'old'.repeat(100), timestamp: 1 }] },
      },
      ctx,
    );
    const submission = await conversation.submit({ type: 'input', content: 'latest' }, ctx);
    first.push({ type: 'start', partial: { ...response(), content: [{ type: 'text', text: 'partial' }] } });
    await vi.waitFor(async () =>
      expect((await harness.snapshot(LiveDoc, conversation.id, ctx))?.generation?.message).toBeDefined(),
    );
    first.push({ type: 'error', reason: 'error', error: response(overflow) });
    second.push({
      type: 'done',
      reason: 'stop',
      message: { ...response(), content: [{ type: 'text', text: 'answer' }] },
    });
    expect(await submission.wait(ctx)).toMatchObject({ status: 'done' });
    const history = await conversation.entries({ order: 'ascending' }, 20, undefined, ctx);
    const answers = history.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === 'assistant');
    expect(answers).toMatchObject([
      { stopReason: 'aborted', content: [{ text: 'partial' }] },
      { stopReason: 'stop', content: [{ text: 'answer' }] },
    ]);
    expect((await harness.usage(ctx)).models[`${provider}/fixture`]?.input).toBe(21);
  } finally {
    first.end();
    second.end();
    await harness.close(ctx);
  }
});

it('resumes a committed reduction once after reopening with the original submission and budget', async () => {
  const storage = new MemoryStorage();
  // Treat this in-memory backing store like a database shared by successive host lifetimes.
  const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
  const completeSimple = vi.fn(async () => response());
  const streamSimple = vi.fn(() => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'error', reason: 'error', error: response(overflow) });
    return stream;
  });
  const models = {
    getAuth: vi.fn(),
    getModel: () => ({ id: 'fixture', provider, api: provider, contextWindow: 1000000, maxTokens: 256 }),
    streamSimple,
    completeSimple,
  } as unknown as Models;
  const paused = Promise.withResolvers<void>();
  let harness = await Harness.open(
    storage,
    {
      models,
      registry: createRegistry(),
      env: async (_target, context) => {
        if (completeSimple.mock.calls.length > 0) {
          paused.resolve();
          await new Promise<void>((resolve) =>
            context.abortSignal?.addEventListener('abort', () => resolve(), { once: true }),
          );
        }
        return undefined;
      },
    },
    ctx,
  );
  try {
    const conversation = await harness.root(ctx, {
      agent: { model: { provider, modelId: 'fixture' }, compaction: { enabled: true } },
    });
    await conversation.submit(
      {
        type: 'write',
        entry: { kind: 'test.history', model: [{ role: 'user', content: 'prior'.repeat(1000), timestamp: 1 }] },
      },
      ctx,
    );
    const submission = await conversation.submit({ type: 'input', content: 'latest' }, ctx);
    await paused.promise;
    expect(streamSimple).toHaveBeenCalledOnce();
    await harness.close(ctx);
    harness = await Harness.open(storage, { models, registry: createRegistry() }, ctx);
    const resumed = await harness.submission(submission.id, ctx);
    expect(await resumed?.wait(ctx)).toMatchObject({
      status: 'unanswered',
      reason: 'model_error',
      detail: overflow + ' Replay still too large.',
    });
    expect(streamSimple).toHaveBeenCalledTimes(2);
    expect(completeSimple).toHaveBeenCalledOnce();
  } finally {
    close.mockRestore();
    await harness.close(ctx);
  }
});
