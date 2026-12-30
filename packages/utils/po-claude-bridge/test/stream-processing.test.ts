import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Api, AssistantMessageEventStream, Model } from '@earendil-works/pi-ai';
import { describe, expect, test, vi } from 'vitest';

import { QueryContext } from '../query-state.js';
import {
  claimCurrentPiStream,
  consumeQuery,
  finalizeCurrentStream,
  logServedContextWindow,
  mapStopReason,
  markStreamComplete,
  parsePartialJson,
  processAssistantMessage,
  processStreamEvent,
  updateUsage,
} from '../stream-processing.js';

const MODEL = {
  id: 'claude-test',
  name: 'Test',
  api: 'anthropic-messages',
  provider: 'claude-bridge',
  reasoning: true,
  input: ['text'],
  cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  contextWindow: 200_000,
  maxTokens: 64_000,
} as unknown as Model<Api>;

test('uses only a valid window for the requested model without changing its registration', () => {
  const output = { usage: {} } as import('@earendil-works/pi-ai').AssistantMessage;
  for (const limit of [-1, 2.5, undefined, 512_000]) {
    const modelUsage = { other: { contextWindow: 900_000 }, [MODEL.id]: { contextWindow: limit } };
    logServedContextWindow('result', { modelUsage } as unknown as SDKMessage, MODEL, output);
    expect(output.usage).toEqual(limit === 512_000 ? { contextWindow: limit } : {});
  }
  expect(MODEL.contextWindow).toBe(200_000);
});

interface CollectedEvent {
  type: string;
  [key: string]: unknown;
}

function fakeStream(): {
  stream: AssistantMessageEventStream;
  events: CollectedEvent[];
  ended: () => boolean;
} {
  const events: CollectedEvent[] = [];
  let done = false;
  const stream = {
    push: (e: CollectedEvent) => events.push(e),
    end: () => {
      done = true;
    },
  } as unknown as AssistantMessageEventStream;
  return { stream, events, ended: () => done };
}

function newContext() {
  const c = new QueryContext();
  const { stream, events, ended } = fakeStream();
  c.resetTurnState(MODEL);
  c.currentPiStream = stream;
  return { c, events, ended };
}

const sdk = (event: Record<string, unknown>): SDKMessage => ({ type: 'stream_event', event }) as unknown as SDKMessage;

describe('completed tool inputs', () => {
  function start(input: unknown, deltas: string[] = []) {
    const { c, events } = newContext();
    const send = (event: Record<string, unknown>) =>
      processStreamEvent(sdk({ index: 0, ...event }), new Map(), MODEL, c);
    send({ type: 'content_block_start', content_block: { type: 'tool_use', id: 't', name: 'custom', input } });
    for (const partial_json of deltas)
      send({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } });
    return { events, stop: () => send({ type: 'content_block_stop' }) };
  }

  test.each([{}, { x: 1 }])('preserves initial object %j with absent or empty deltas', (input) => {
    for (const deltas of [[], [''], ['', '']]) {
      const { events, stop } = start(input, deltas);
      stop();
      expect(events.at(-1)).toMatchObject({ type: 'toolcall_end', toolCall: { arguments: input } });
    }
  });

  test.each([' ', '{"x":', '[]', '"x"', '123', 'null'])('rejects completed delta %j', (json) => {
    const { events, stop } = start({}, [json]);
    expect(stop).toThrow('Invalid tool input');
    expect(events.map((e) => e.type)).not.toContain('toolcall_end');
  });

  test('does not publish stale preview after malformed continuation', () => {
    const { events, stop } = start({}, ['{"x":1}', '{']);
    expect(events.at(-1)).toMatchObject({ type: 'toolcall_delta', partial: { content: [{ arguments: { x: 1 } }] } });
    expect(stop).toThrow('Invalid tool input');
    expect(events.map((e) => e.type)).not.toContain('toolcall_end');
  });

  test.each([null, 123, 'x', []].map((input) => ({ input })))(
    'rejects invalid initial and assistant input $input',
    ({ input }) => {
      expect(start(input).stop).toThrow('Invalid tool input');
      const { c, events } = newContext();
      const message = {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'custom', id: 't', input }] },
      } as unknown as SDKMessage;
      expect(() => processAssistantMessage(message, MODEL, new Map(), c)).toThrow('Invalid tool input');
      expect(events.map((e) => e.type)).not.toContain('toolcall_end');
    },
  );
});

describe('processStreamEvent', () => {
  test('text block lifecycle emits start/delta/end and accumulates text', () => {
    const { c, events } = newContext();
    const noMap = new Map<string, string>();
    processStreamEvent(sdk({ type: 'message_start', message: {} }), noMap, MODEL, c);
    processStreamEvent(
      sdk({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(
      sdk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(
      sdk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(sdk({ type: 'content_block_stop', index: 0 }), noMap, MODEL, c);
    processStreamEvent(sdk({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }), noMap, MODEL, c);

    expect(events.map((e) => e.type)).toEqual(['start', 'text_start', 'text_delta', 'text_delta', 'text_end']);
    expect(c.turnBlocks).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(c.turnOutput?.stopReason).toBe('stop');
    expect(c.turnSawStreamEvent).toBe(true);
  });

  test('tool_use lifecycle maps names/args and finishes the stream on message_stop', () => {
    const { c, events, ended } = newContext();
    const noMap = new Map<string, string>();
    processStreamEvent(sdk({ type: 'message_start', message: {} }), noMap, MODEL, c);
    processStreamEvent(
      sdk({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'tc1', name: 'Edit', input: {} },
      }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(
      sdk({
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"file_path":"a.ts","old_string":"x","new_string":"y"}',
        },
      }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(sdk({ type: 'content_block_stop', index: 0 }), noMap, MODEL, c);
    processStreamEvent(sdk({ type: 'message_stop' }), noMap, MODEL, c);

    expect(c.turnToolCallIds).toEqual(['tc1']);
    expect(c.turnBlocks[0]).toEqual({
      type: 'toolCall',
      id: 'tc1',
      name: 'edit',
      arguments: { path: 'a.ts', oldText: 'x', newText: 'y' },
    });
    expect(c.turnOutput?.stopReason).toBe('toolUse');
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'toolUse' });
    expect(ended()).toBe(true);
    expect(c.currentPiStream).toBeNull();
  });

  test('thinking blocks collect deltas and signature', () => {
    const { c } = newContext();
    const noMap = new Map<string, string>();
    processStreamEvent(
      sdk({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(
      sdk({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'mull' } }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(
      sdk({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's1' } }),
      noMap,
      MODEL,
      c,
    );
    processStreamEvent(sdk({ type: 'content_block_stop', index: 0 }), noMap, MODEL, c);
    expect(c.turnBlocks[0]).toEqual({
      type: 'thinking',
      thinking: 'mull',
      thinkingSignature: 's1',
    });
  });

  test('does nothing without an active stream', () => {
    const c = new QueryContext();
    c.resetTurnState(MODEL);
    c.currentPiStream = null;
    processStreamEvent(sdk({ type: 'message_start' }), new Map(), MODEL, c);
    expect(c.turnSawStreamEvent).toBe(false);
  });
});

describe('processAssistantMessage', () => {
  const assistantSdk = (content: unknown[], usage?: Record<string, number>) =>
    ({ type: 'assistant', message: { content, usage } }) as unknown as SDKMessage;

  test('is skipped when stream events were already processed', () => {
    const { c, events } = newContext();
    c.turnSawStreamEvent = true;
    processAssistantMessage(assistantSdk([{ type: 'text', text: 'x' }]), MODEL, new Map(), c);
    expect(events).toEqual([]);
  });

  test('replays text and tool_use blocks as full event sequences', () => {
    const { c, events, ended } = newContext();
    processAssistantMessage(
      assistantSdk([
        { type: 'text', text: 'answer' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'f.ts' } },
      ]),
      MODEL,
      new Map(),
      c,
    );
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'text_start',
      'text_delta',
      'text_end',
      'toolcall_start',
      'toolcall_end',
      'done',
    ]);
    expect(c.turnBlocks[1]).toEqual({
      type: 'toolCall',
      id: 't1',
      name: 'read',
      arguments: { path: 'f.ts' },
    });
    expect(c.turnOutput?.stopReason).toBe('toolUse');
    expect(ended()).toBe(true);
  });

  test('text-only message leaves the stream open for the result', () => {
    const { c, ended } = newContext();
    processAssistantMessage(assistantSdk([{ type: 'text', text: 'plain answer' }]), MODEL, new Map(), c);
    expect(ended()).toBe(false);
    expect(c.currentPiStream).not.toBeNull();
  });
});

describe('finalizeCurrentStream', () => {
  test('emits done with stop/length and clears the stream', () => {
    const { c, events, ended } = newContext();
    finalizeCurrentStream(c, 'length');
    expect(events.map((e) => e.type)).toEqual(['start', 'done']);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'length' });
    expect(ended()).toBe(true);
    expect(c.currentPiStream).toBeNull();
  });
});

describe('claimCurrentPiStream / markStreamComplete', () => {
  test('claims replace the stream reference', () => {
    const { c } = newContext();
    const { stream: replacement } = fakeStream();
    markStreamComplete(c.currentPiStream);
    claimCurrentPiStream(replacement, 'test', c);
    expect(c.currentPiStream).toBe(replacement);
  });
});

describe('updateUsage', () => {
  test('maps token fields, sums totals, and computes cost', () => {
    const c = new QueryContext();
    c.resetTurnState(MODEL);
    updateUsage(
      c.turnOutput!,
      {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 10,
      },
      MODEL,
    );
    const usage = c.turnOutput!.usage;
    expect(usage.input).toBe(100);
    expect(usage.output).toBe(50);
    expect(usage.cacheRead).toBe(1000);
    expect(usage.cacheWrite).toBe(10);
    expect(usage.totalTokens).toBe(1160);
    expect(usage.cost.total).toBeGreaterThan(0);
  });

  test('keeps previous values when fields are absent', () => {
    const c = new QueryContext();
    c.resetTurnState(MODEL);
    updateUsage(c.turnOutput!, { input_tokens: 7 }, MODEL);
    updateUsage(c.turnOutput!, { output_tokens: 3 }, MODEL);
    expect(c.turnOutput!.usage.input).toBe(7);
    expect(c.turnOutput!.usage.output).toBe(3);
  });
  test.each([
    [1000000, 0, 6.25],
    [0, 1000000, 10],
    [500000, 500000, 8.125],
  ])('prices %i short and %i long cache writes', (short, long, expected) => {
    const { c } = newContext();
    updateUsage(
      c.turnOutput!,
      {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: short + long,
        cache_creation: { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long },
      },
      MODEL,
    );
    const usage = c.turnOutput!.usage;
    expect(usage.cost.cacheWrite).toBeCloseTo(expected);
    const total = usage.cost.total;
    updateUsage(c.turnOutput!, { output_tokens: 20 }, MODEL);
    expect(usage.cost.cacheWrite).toBeCloseTo(expected);
    expect(usage.cost.total).toBeCloseTo(total);
    expect(usage.cost.total).toBeCloseTo(usage.cost.input + usage.cost.output + usage.cost.cacheRead + expected);
  });
});

test('malformed rate limits do not mask explicit SDK failures', async () => {
  const { c } = newContext();
  const query = (async function* () {
    yield { type: 'rate_limit_event' };
    yield {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', resetsAt: 1n, rateLimitType: { toString: null } },
    };
    yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', utilization: 1n } };
    yield { type: 'result', subtype: 'error_during_execution', errors: ['SDK failure'] };
  })() as unknown as Query;
  await expect(consumeQuery(query, new Map(), MODEL, () => false, c)).rejects.toThrow(
    'Claude query error_during_execution: SDK failure',
  );
});

test.each(['claude-opus-5-5', 'claude-opus-5'])(
  'reports a safe failure category for %s instead of provider text',
  async (id) => {
    const { c } = newContext();
    const query = (async function* () {
      yield {
        type: 'assistant',
        error: 'model_not_found',
        message: { content: [{ type: 'text', text: 'account acct_secret cannot use ' + id }] },
      };
      yield { type: 'result', subtype: 'success', is_error: true, result: 'account acct_secret cannot use ' + id };
    })() as unknown as Query;
    const failure = consumeQuery(query, new Map(), { ...MODEL, id }, () => false, c);
    await expect(failure).rejects.toThrow('Claude query success (model_not_found): This Claude model is not available');
    await expect(failure).rejects.not.toThrow('acct_secret');
  },
);

test('ignores an unrecognized assistant error value and keeps the SDK detail', async () => {
  const { c } = newContext();
  const query = (async function* () {
    yield { type: 'assistant', error: 'toString', message: { content: [] } };
    yield { type: 'result', subtype: 'error_during_execution', errors: ['SDK failure'] };
  })() as unknown as Query;
  await expect(consumeQuery(query, new Map(), MODEL, () => false, c)).rejects.toThrow(
    'Claude query error_during_execution: SDK failure',
  );
});

describe('consumeQuery cache accounting', () => {
  const result = (usage: Record<string, unknown>) =>
    ({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      usage,
    }) as unknown as SDKMessage;

  test('preserves result-only usage and emits numeric query totals without debugging', async () => {
    const { c } = newContext();
    const diagnostic = vi.fn();
    c.logger = { debug() {}, diagDump: diagnostic };
    const usage = {
      input_tokens: 2,
      output_tokens: 50,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 100,
    };
    await consumeQuery(
      (async function* () {
        yield result(usage);
      })() as unknown as Query,
      new Map(),
      MODEL,
      () => false,
      c,
    );
    expect(c.turnOutput!.usage).toMatchObject({
      input: 2,
      output: 50,
      cacheRead: 1000,
      cacheWrite: 100,
      totalTokens: 1152,
    });
    expect(diagnostic).toHaveBeenCalledWith(
      'cache_usage',
      expect.objectContaining({
        'gen_ai.usage.input_tokens': 2,
        'gen_ai.usage.output_tokens': 50,
        'gen_ai.usage.cache_read_tokens': 1000,
        'gen_ai.usage.cache_write_tokens': 100,
        'gen_ai.usage.total_tokens': 1152,
      }),
    );
  });

  test.each([false, true])(
    'does not count an aggregate result twice after a tool turn (streamed final=%s)',
    async (streamedFinal) => {
      const { c } = newContext();
      const previous = c.turnOutput!;
      const query = (async function* () {
        yield sdk({
          type: 'message_start',
          message: {
            usage: {
              input_tokens: 2,
              output_tokens: 10,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 100,
              cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 },
            },
          },
        });
        yield sdk({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tc', name: 'Read', input: {} },
        });
        yield sdk({ type: 'message_stop' });
        c.resetTurnState(MODEL);
        c.currentPiStream = fakeStream().stream;
        if (streamedFinal)
          yield sdk({
            type: 'message_start',
            message: {
              usage: {
                input_tokens: 3,
                output_tokens: 20,
                cache_read_input_tokens: 2000,
                cache_creation_input_tokens: 200,
                cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 0 },
              },
            },
          });
        yield result({
          input_tokens: 5,
          output_tokens: 30,
          cache_read_input_tokens: 3000,
          cache_creation_input_tokens: 300,
          cache_creation: { ephemeral_1h_input_tokens: 300, ephemeral_5m_input_tokens: 0 },
        });
      })() as unknown as Query;
      await consumeQuery(query, new Map(), MODEL, () => false, c);
      expect(previous.usage.cacheRead).toBe(1000);
      expect(c.turnOutput!.usage).toMatchObject({ input: 3, output: 20, cacheRead: 2000, cacheWrite: 200 });
      expect(c.turnOutput!.usage.cost.cacheWrite).toBeCloseTo(0.002);
    },
  );

  test('keeps assistant usage and text instead of duplicating the result', async () => {
    const { c } = newContext();
    const query = (async function* () {
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input_tokens: 2,
            output_tokens: 10,
            cache_read_input_tokens: 100,
          },
        },
      } as unknown as SDKMessage;
      yield result({ input_tokens: 20, output_tokens: 100, cache_read_input_tokens: 1000 });
    })() as unknown as Query;
    await consumeQuery(query, new Map(), MODEL, () => false, c);
    expect(c.turnOutput!.usage.cacheRead).toBe(100);
    expect(c.turnOutput!.content).toEqual([{ type: 'text', text: 'ok' }]);
  });

  test('records query usage even when no Pi stream is attached', async () => {
    const { c } = newContext();
    c.currentPiStream = null;
    const diagnostic = vi.fn();
    c.logger = { debug() {}, diagDump: diagnostic };
    await consumeQuery(
      (async function* () {
        yield result({ cache_read_input_tokens: 1000 });
      })() as unknown as Query,
      new Map(),
      MODEL,
      () => false,
      c,
    );
    expect(diagnostic).toHaveBeenCalledWith(
      'cache_usage',
      expect.objectContaining({ 'gen_ai.usage.cache_read_tokens': 1000 }),
    );
  });
});

describe('mapStopReason', () => {
  test('maps SDK reasons to pi reasons', () => {
    expect(mapStopReason('tool_use')).toBe('toolUse');
    expect(mapStopReason('max_tokens')).toBe('length');
    expect(mapStopReason('end_turn')).toBe('stop');
    expect(mapStopReason(undefined)).toBe('stop');
  });
});

describe('parsePartialJson', () => {
  test('parses complete JSON and falls back otherwise', () => {
    expect(parsePartialJson('{"a":1}', {})).toEqual({ a: 1 });
    expect(parsePartialJson('{"a":', { keep: true })).toEqual({ keep: true });
    expect(parsePartialJson('', { keep: true })).toEqual({ keep: true });
  });
});
