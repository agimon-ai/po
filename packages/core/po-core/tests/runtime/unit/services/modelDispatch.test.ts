import { BACKGROUND_CONTEXT, withSpan } from '@agimon-ai/po-contract/context';
import { createAssistantMessageEventStream, type AssistantMessageEvent, type Models } from '@earendil-works/pi-ai';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  buildContextEntryIndexRows,
  collectContextEntryIndexRows,
  formatContextEntryIndex,
} from '../../../../src/server/contextEntryIndex';
import { createModelDispatch } from '../../../../src/services/modelDispatch';
import type { ModelDispatchState } from '../../../../src/services/modelDispatch/type';

const model = { api: 'openai-codex-responses', provider: 'openai-codex', id: 'gpt' };

function setup(
  context = BACKGROUND_CONTEXT,
  observePayload?: import('../../../../src/services/modelDispatch/type').ModelDispatchOptions['observePayload'],
  onModelOutcome?: import('../../../../src/services/modelDispatch/type').ModelDispatchOptions['onModelOutcome'],
) {
  const state: ModelDispatchState = {
    disposed: false,
    quarantined: false,
    preparationFailure: undefined,
    fastMode: false,
    activeNames: new Set(['read']),
    requests: new WeakMap(),
    sessionId: 'main',
    providerSessionToken: {},
  };
  const source = createAssistantMessageEventStream();
  const sent: Record<string, unknown>[] = [];
  const lane = {
    state: { requests: new WeakMap(), preparationFailure: undefined as unknown },
    requestToken: {},
    retiring: false,
    release: async () => {},
  };
  const laneProviderSessions = new Map<string, typeof lane | null>([['lane', lane]]);
  const models = createModelDispatch(
    {
      complete: (_model: unknown, _request: unknown, options: Record<string, unknown>) => (sent.push(options), 'done'),
      stream: (_model: unknown, _request: unknown, options: Record<string, unknown>) => (sent.push(options), source),
      completeSimple: (_model: unknown, _request: unknown, options: Record<string, unknown>) => (
        sent.push(options),
        'done'
      ),
      fetchDeferred: async () => ({ stopReason: 'deferred' }),
    } as unknown as Models,
    { state, laneProviderSessions, context, observePayload, ...(onModelOutcome ? { onModelOutcome } : {}) },
  );
  const call = (
    key: 'complete' | 'completeSimple' | 'stream' | 'fetchDeferred',
    request: unknown,
    options?: Record<string, unknown>,
  ): unknown => (models[key] as (...args: unknown[]) => unknown)(model, request, options);
  return { state, source, sent, call, lane, laneProviderSessions };
}

describe('createModelDispatch', () => {
  it.each(['stop', 'dispose', 'quarantine', 'tool', 'preparation', 'detach'])(
    'fences late %s on HTTP and bridge',
    async (change) => {
      const { state, call, lane, sent } = setup();
      const controller = new AbortController();
      let release!: () => void;
      let enter!: () => void;
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const observed = vi.fn();
      const last = { role: 'user', content: 'request' };
      state.requests.set(last, { suffixCount: 0, onDispatch: observed });
      call(
        'stream',
        { messages: [last], tools: [{ name: 'read' }] },
        {
          signal: controller.signal,
          sessionId: change === 'detach' ? 'lane' : 'main',
          onPayload: async () => {
            enter();
            await paused;
          },
        },
      );
      const options = sent[0] as {
        poBeforeSend: () => Promise<() => void>;
        onPayload: (body: unknown, target: unknown) => Promise<unknown>;
      };
      const send = await options.poBeforeSend();
      const http = options.onPayload({}, model);
      await started;
      if (change === 'stop') controller.abort();
      if (change === 'dispose') state.disposed = true;
      if (change === 'quarantine') state.quarantined = true;
      if (change === 'tool') state.activeNames = new Set();
      if (change === 'preparation') state.preparationFailure = new Error('failed');
      if (change === 'detach') lane.retiring = true;
      release();
      expect(send).toThrow();
      await expect(http).rejects.toThrow();
      await expect(options.poBeforeSend()).rejects.toThrow();
      expect(observed).not.toHaveBeenCalled();
    },
  );

  it('reauthorizes each transport attempt even when dispatch was committed already', async () => {
    const { state } = setup();
    const authorize = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('revoked'));
    const transport = vi.fn();
    const wrapped = createModelDispatch({ streamSimple: transport } as unknown as Models, {
      state,
      laneProviderSessions: new Map(),
      context: BACKGROUND_CONTEXT,
      authorizeRequest: () => authorize,
    });
    wrapped.streamSimple(model as never, { messages: [] });
    const opts = transport.mock.calls[0]![2];
    (await opts.poBeforeSend())();
    await expect(opts.onPayload({}, model)).rejects.toThrow('revoked');
    await expect(opts.poBeforeSend()).rejects.toThrow('revoked');
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it('blocks a failed child preparation without blocking its parent', () => {
    const { call, lane } = setup();
    lane.state.preparationFailure = new Error('failed read');
    expect(() => call('stream', {}, { sessionId: 'lane' })).toThrow('Model dispatch unavailable');
    expect(() => call('stream', {})).not.toThrow();
  });

  it('admits historical removals but rejects effective disabled declarations', () => {
    const { call } = setup();
    const added = { role: 'system', toolsAdded: [{ name: 'bash' }] };
    expect(() => call('stream', { messages: [added] })).toThrow('disabled tools');
    expect(() =>
      call('stream', { messages: [added, { role: 'system', toolsRemoved: [{ name: 'bash' }] }] }),
    ).not.toThrow();
  });

  it('observes priority after dispatch shaping without admitting observer mutations or failures', async () => {
    let tier: unknown;
    const observe = vi.fn(({ payload }) => {
      tier = payload.service_tier;
      payload.service_tier = 'changed';
      throw new Error('offline');
    });
    const { call, sent, state } = setup(BACKGROUND_CONTEXT, observe);
    state.fastMode = true;
    call('stream', {});
    const send = sent[0]!.onPayload as (payload: unknown, model: unknown) => Promise<unknown>;
    expect(await send({}, model)).toEqual({ service_tier: 'priority' });
    expect(tier).toBe('priority');
    expect(observe).toHaveBeenCalledOnce();
    (sent[0]!.onCacheObservation as (payload: unknown, reason: string) => void)({}, 'tools');
    expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ placement: 'bridge', resetReason: 'tools' }));
  });

  it('reports rejected diagnostics without exposing payloads or rejecting dispatch', async () => {
    const warn = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const { call, sent } = setup(BACKGROUND_CONTEXT, async () => {
        throw new Error('private payload');
      });
      call('stream', {});
      const send = sent[0]!.onPayload as (payload: unknown, model: unknown) => Promise<unknown>;
      expect(await send({}, model)).toEqual({});
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(expect.any(String), 'telemetry failed: model payload observation'),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private payload');
    } finally {
      warn.mockRestore();
    }
  });

  it.each([1, 2])('moves the lane-local marker before %i ephemeral messages and thinking', async (count) => {
    const { call, sent, lane } = setup();
    const persona = { role: 'system', content: 'persona' };
    lane.state.requests.set(persona, { suffixCount: count });
    call('stream', { messages: [persona] }, { sessionId: 'lane' });
    const marker = { type: 'ephemeral', ttl: '1h' };
    const payload = {
      messages: [
        { role: 'user', content: 'stable' },
        { role: 'assistant', content: [{ type: 'thinking' }, { type: 'redacted_thinking' }] },
        ...(count === 2 ? [{ role: 'system', content: [{ type: 'text', text: 'mode' }] }] : []),
        { role: 'system', content: [{ type: 'text', text: 'persona', cache_control: marker }] },
        { role: 'system', content: [], output_config: { effort: 'high' } },
      ],
    };
    const send = sent[0]!.onPayload as (body: unknown, model: unknown) => Promise<typeof payload>;
    const anthropic = { api: 'anthropic-messages' };
    expect(await send(payload, anthropic)).toBe(payload);
    const wire = await send(payload, { ...anthropic, compat: { supportsMidConvoSystemMessages: true } });
    expect(wire.messages[0]!.content).toEqual([{ type: 'text', text: 'stable', cache_control: marker }]);
    expect(JSON.stringify(wire.messages.slice(1))).not.toContain('cache_control');
    expect(JSON.stringify(payload)).toContain('cache_control');
  });

  it('reads lane state live, refusing the main lane while lanes keep their own identity', () => {
    const { state, sent, call } = setup();
    state.preparationFailure = new Error('prompt broke');
    expect(() => call('complete', {})).toThrow('Model dispatch unavailable');
    expect(call('completeSimple', {}, { sessionId: 'lane' })).toBe('done');
    state.preparationFailure = undefined;
    state.fastMode = true;
    call('complete', {});
    expect(sent).toMatchObject([{ sessionId: 'lane' }, { sessionId: 'main', serviceTier: 'priority' }]);
    state.quarantined = true;
    expect(() => call('completeSimple', {}, { sessionId: 'lane' })).toThrow('Model dispatch unavailable');
  });

  it('supplies the trusted launch token to main and lane calls, but not auxiliary or detached calls', () => {
    const { state, sent, call, lane, laneProviderSessions } = setup();
    call('completeSimple', {}, { poProviderSessionToken: 'forged' });
    call('completeSimple', {}, { sessionId: 'lane', poProviderSessionToken: 'forged' });
    call('complete', {}, { sessionId: 'lane', poProviderSessionToken: lane.requestToken });
    expect(sent.map((options) => options.poProviderSessionToken)).toEqual([
      state.providerSessionToken,
      lane.requestToken,
      undefined,
    ]);
    expect(sent[0]?.poProviderSessionToken).toBe(state.providerSessionToken);
    expect(sent[1]?.poProviderSessionToken).toBe(lane.requestToken);
    lane.retiring = true;
    expect(() => call('stream', {}, { sessionId: 'lane' })).toThrow('detached lane');
    laneProviderSessions.set('lane', null);
    expect(() => call('stream', {}, { sessionId: 'lane' })).toThrow('detached lane');
    expect(sent).toHaveLength(3);
  });

  it('refuses disabled tools and dispatch before the session has an identity', () => {
    const { state, call } = setup();
    expect(() => call('stream', { tools: [{ name: 'bash' }] })).toThrow('Model request contains disabled tools');
    expect(call('complete', { tools: [{ name: 'bash' }] })).toBe('done');
    state.sessionId = undefined;
    expect(() => call('stream', {})).toThrow('Model dispatch unavailable before the session opens');
  });

  it('ends a provider stream as aborted when its request is aborted', async () => {
    const { source, call } = setup();
    const abort = new AbortController();
    const output = call('stream', {}, { signal: abort.signal }) as AsyncIterable<AssistantMessageEvent>;
    abort.abort();
    source.end();
    const events: AssistantMessageEvent[] = [];
    for await (const event of output) events.push(event);
    expect(events).toMatchObject([{ type: 'error', reason: 'aborted', error: { stopReason: 'aborted' } }]);
  });

  it('ends a provider stream with an error when its final result rejects', async () => {
    const { source, call } = setup();
    source.result = () => Promise.reject(new Error('result unavailable'));
    const output = call('stream', {}) as AsyncIterable<AssistantMessageEvent>;
    source.end();
    const events: AssistantMessageEvent[] = [];
    for await (const event of output) events.push(event);
    expect(events).toMatchObject([{ type: 'error', reason: 'error', error: { stopReason: 'error' } }]);
  });

  it('reports each finished stream to model health without changing it', async () => {
    const outcomes: unknown[] = [];
    const { source, call } = setup(BACKGROUND_CONTEXT, undefined, (model, outcome) => {
      outcomes.push([model, outcome]);
      throw new Error('health must never break the stream');
    });
    source.result = () => Promise.reject(new Error('Your credit balance is too low'));
    const output = call('stream', {}) as AsyncIterable<AssistantMessageEvent>;
    source.end();
    const events: AssistantMessageEvent[] = [];
    for await (const event of output) events.push(event);
    expect(events).toMatchObject([{ type: 'error', reason: 'error' }]);
    expect(outcomes).toEqual([[expect.stringContaining('/'), { error: 'Error: Your credit balance is too low' }]]);
  });

  it('preserves the deferred poll Promise instead of wrapping it as an event stream', async () => {
    await expect(setup().call('fetchDeferred', {})).resolves.toEqual({ stopReason: 'deferred' });
  });

  it('records a provider failure that arrives after the request was aborted', async () => {
    const addEvent = vi.fn();
    const span = Effect.runSync(Effect.makeSpan('test.model_dispatch'));
    const { source, call } = setup(withSpan({ ...span, event: addEvent }, BACKGROUND_CONTEXT));
    let fail!: () => void;
    const failed = new Promise<void>((resolve) => (fail = resolve));
    // The provider keeps the stream open past the abort, then fails it.
    source[Symbol.asyncIterator] = () => ({
      next: async (): Promise<IteratorResult<AssistantMessageEvent>> => {
        await failed;
        throw new Error('late provider failure');
      },
    });
    const abort = new AbortController();
    const output = call('stream', {}, { signal: abort.signal }) as AsyncIterable<AssistantMessageEvent>;
    abort.abort();
    const events: AssistantMessageEvent[] = [];
    for await (const event of output) events.push(event);
    fail();
    await vi.waitFor(() => expect(addEvent).toHaveBeenCalledWith('po_model_dispatch.late_failure', expect.any(BigInt)));
    expect(events).toMatchObject([{ type: 'error', reason: 'aborted' }]);
  });

  it('forwards poEntryIndex only from prepared requests and strips caller-supplied values', () => {
    const { state, sent, call } = setup();
    const last = { role: 'user', content: 'hi', timestamp: 1 };
    const poEntryIndex = [{ id: '423', text: '423 u "hi"' }];
    state.requests.set(last, { suffixCount: 0, poEntryIndex });
    call('stream', { messages: [last] }, { metadata: { poEntryIndex: [{ id: '1', text: 'forged' }], keep: true } });
    call('complete', {}, { metadata: { poEntryIndex: [{ id: '2', text: 'stale' }], keep: true } });
    expect(sent[0]?.metadata).toEqual({ keep: true, poEntryIndex });
    expect(sent[1]?.metadata).toEqual({ keep: true });
  });
});

describe('contextEntryIndex', () => {
  it('formats canonical IDs, tool links, media descriptors, and collision hints without thinking metadata', () => {
    const rows = buildContextEntryIndexRows([
      {
        id: '420',
        kind: 'pi.compaction',
        message: { role: 'user', content: 'Summary of earlier setup', timestamp: 1 },
      },
      {
        id: '423',
        message: { role: 'user', content: 'Keep the existing API', timestamp: 2 },
      },
      {
        id: '426',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'secret thought', thinkingSignature: 'sig_123' },
            { type: 'text', text: 'Checking harness compaction' },
            { type: 'toolCall', id: 'call_7', name: 'exec', arguments: {} },
          ],
          api: 'anthropic-messages',
          provider: 'anthropic',
          model: 'claude',
          stopReason: 'toolUse',
          timestamp: 3,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      },
      {
        id: '429',
        message: {
          role: 'toolResult',
          toolCallId: 'call_7',
          toolName: 'exec',
          content: [{ type: 'text', text: '3 tests passed' }],
          isError: false,
          timestamp: 4,
        },
      },
      {
        id: '431:1',
        message: {
          role: 'user',
          content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
          timestamp: 5,
        },
      },
      {
        id: '435',
        message: { role: 'user', content: 'Keep the existing API', timestamp: 6 },
      },
    ]);
    const formatted = formatContextEntryIndex(rows);
    expect(formatted).toContain('420 s "Summary of earlier setup"');
    expect(formatted).toContain('426 a exec(call_7) "Checking harness compaction"');
    expect(formatted).toContain('429 r exec(call_7) "3 tests passed"');
    expect(formatted).toContain('431:1 u [image]');
    expect(formatted).not.toContain('secret thought');
    expect(formatted).not.toContain('sig_123');
    // Colliding visible prefixes receive deterministic disambiguation hints.
    expect(rows.find((row) => row.id === '423')?.text).toMatch(/423 u "Keep the existing API" ~[0-9a-f]{4}/);
    expect(rows.find((row) => row.id === '435')?.text).toMatch(/435 u "Keep the existing API" ~[0-9a-f]{4}/);
  });

  it('omits system messages and unmapped synthetic placeholders when collecting provenance', () => {
    const userMsg = { role: 'user' as const, content: 'hello', timestamp: 1 };
    const synthetic = {
      role: 'toolResult' as const,
      toolCallId: 'missing',
      toolName: 'exec',
      content: [{ type: 'text' as const, text: 'synthetic' }],
      isError: true,
      timestamp: 2,
    };
    const provenance = new Map([[userMsg, [{ id: '12' }]]]);
    const rows = collectContextEntryIndexRows(
      [{ role: 'system', content: 'sys', timestamp: 0 }, userMsg, synthetic],
      provenance,
    );
    expect(rows).toEqual([{ id: '12', text: '12 u "hello"' }]);
  });

  it('invokes onDispatch at most once on onPayload and does not fire before dispatch', async () => {
    const { state } = setup();
    const last = { role: 'user', content: 'hi' } as never;
    const onDispatch = vi.fn();
    state.requests.set(last, { suffixCount: 1, onDispatch });
    let capturedOptions: { onPayload?: (payload: unknown, model: unknown) => Promise<unknown> } | undefined;
    const source = {
      streamSimple: vi.fn((_m: unknown, _r: unknown, opts: typeof capturedOptions) => {
        capturedOptions = opts;
        return {} as never;
      }),
    };
    const wrapped = createModelDispatch(source as never, {
      state,
      laneProviderSessions: new Map(),
      context: {} as never,
    });
    wrapped.streamSimple(
      { api: 'anthropic-messages', provider: 'anthropic', id: 'm' } as never,
      { messages: [last] } as never,
    );
    expect(onDispatch).not.toHaveBeenCalled();
    await capturedOptions!.onPayload!({ messages: [] }, { api: 'anthropic-messages' });
    await capturedOptions!.onPayload!({ messages: [] }, { api: 'anthropic-messages' });
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it('requires a real bridge send, never an observation, to commit dispatch', async () => {
    const { state } = setup();
    const last = { role: 'user', content: 'hi' } as never;
    const onDispatch = vi.fn();
    state.requests.set(last, { suffixCount: 0, onDispatch });
    let capturedOptions:
      | {
          onCacheObservation?: (payload: unknown, reason?: string) => void;
          poBeforeSend: () => Promise<() => void>;
        }
      | undefined;
    const source = {
      streamSimple: vi.fn((_m: unknown, _r: unknown, opts: typeof capturedOptions) => {
        capturedOptions = opts;
        return {} as never;
      }),
    };
    const wrapped = createModelDispatch(source as never, {
      state,
      laneProviderSessions: new Map(),
      context: {} as never,
    });
    wrapped.streamSimple(
      { api: 'claude-bridge', provider: 'claude-bridge', id: 'm' } as never,
      { messages: [last] } as never,
    );
    expect(onDispatch).not.toHaveBeenCalled();
    capturedOptions!.onCacheObservation!({ messages: [] });
    capturedOptions!.onCacheObservation!({ messages: [] }, 'retry');
    expect(onDispatch).not.toHaveBeenCalled();
    (await capturedOptions!.poBeforeSend())();
    (await capturedOptions!.poBeforeSend())();
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });
});
