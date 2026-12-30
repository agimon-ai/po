import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { ProviderError } from '../src/dataTypes/ProviderError';
import { definePoProvider, type SharedModelEvent, type SharedModelProvider } from '../src/exports';
import { registerCodexOAuth } from '../src/exports/codex';
import {
  createModelGatewayEncoder,
  registerBuiltinModelAdditions,
  registerSharedModelProviders,
} from '../src/exports/piRuntime';

type Registered = { streamSimple: (...args: unknown[]) => AsyncIterable<{ type: string; reason?: string }> };

function register(provider: SharedModelProvider): Registered {
  let config: Registered | undefined;
  registerSharedModelProviders(
    {
      getAllModels: () => [],
      getRegisteredNativeProvider: () => undefined,
      registerProvider: (_id: string, value: unknown) => {
        config = value as Registered;
      },
    } as never,
    [provider],
  );
  return config!;
}

const model = { id: 'm', api: 'openai-completions', provider: 'p' };
const done = createModelGatewayEncoder()({
  type: 'done',
  reason: 'stop',
  message: { role: 'assistant', content: [], stopReason: 'stop' },
} as never) as unknown as SharedModelEvent;

async function run(provider: SharedModelProvider, context: unknown = { messages: [] }, signal?: AbortSignal) {
  const events: { type: string; reason?: string }[] = [];
  for await (const event of register(provider).streamSimple(model, context, signal ? { signal } : {}))
    events.push(event);
  return events;
}

const fromEvents = (events: SharedModelEvent[], tail?: () => never): SharedModelProvider => ({
  id: 'p',
  name: 'P',
  models: [],
  async *stream() {
    yield* events;
    tail?.();
  },
});

describe('registerSharedModelProviders', () => {
  it('checks each gateway dispatch locally and keeps the guard out of wire options', async () => {
    const stream = vi.fn(fromEvents([done]).stream);
    const runtime = register({ ...fromEvents([]), stream });
    const check = vi.fn(() => {});
    const poBeforeSend = vi.fn(async () => check);
    const attempt = async () => {
      for await (const event of runtime.streamSimple(model, {}, { poBeforeSend })) return event.type;
      return undefined;
    };
    expect(await attempt()).toBe('done');
    expect(check).toHaveBeenCalledBefore(stream);
    expect(stream.mock.calls[0]?.[0].options).toEqual({});
    poBeforeSend.mockRejectedValueOnce(new Error('revoked'));
    expect(await attempt()).toBe('error');
    check.mockImplementationOnce(() => {
      throw new Error('stale');
    });
    expect(await attempt()).toBe('error');
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it('ends with exactly one terminal event when a provider keeps going after done', async () => {
    const events = await run(fromEvents([done, done, { type: 'error' }]));
    expect(events.map((event) => event.type)).toEqual(['done']);
  });

  it('turns a throw into one error event', async () => {
    const events = await run(
      fromEvents([], () => {
        throw new Error('boom');
      }),
    );
    expect(events).toEqual([expect.objectContaining({ type: 'error', reason: 'error' })]);
  });

  it('turns a stream that ends without a terminal event into one error event', async () => {
    const events = await run(fromEvents([]));
    expect(events).toEqual([expect.objectContaining({ type: 'error', reason: 'error' })]);
  });

  it('reports a throw after abort as aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const events = await run(
      fromEvents([], () => {
        throw new Error('cancelled');
      }),
      { messages: [] },
      controller.signal,
    );
    expect(events).toEqual([expect.objectContaining({ type: 'error', reason: 'aborted' })]);
  });

  it('hands the provider a detached copy of the context', async () => {
    const context = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
    let seen: unknown;
    await run(
      {
        id: 'p',
        name: 'P',
        models: [],
        async *stream(call) {
          seen = call.context;
          yield done;
        },
      },
      context,
    );
    expect(seen).toEqual(context);
    expect(seen).not.toBe(context);
    expect((seen as typeof context).messages[0]).not.toBe(context.messages[0]);
    (seen as typeof context).messages[0]!.content[0]!.text = 'mutated';
    expect(context.messages[0]!.content[0]!.text).toBe('hi');
  });
});

describe('definePoProvider', () => {
  it('yields nothing after the first terminal event', async () => {
    const provider = definePoProvider({ id: 'p', name: 'P', models: [], stream: () => Stream.make(done, done, done) });
    const events: SharedModelEvent[] = [];
    for await (const event of provider.stream({ model: 'm', context: null, options: {} })) events.push(event);
    expect(events).toEqual([done]);
  });

  it('ends a failed stream as one error event carrying the provider message', async () => {
    const provider = definePoProvider({
      id: 'p',
      name: 'P',
      models: [],
      stream: () => Stream.fail(new ProviderError({ message: 'quota' })),
    });
    const events = await run(provider);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', reason: 'error', error: { errorMessage: 'quota' } });
  });

  it('interrupts a stream that never ends once the call aborts', async () => {
    const controller = new AbortController();
    const provider = definePoProvider({ id: 'p', name: 'P', models: [], stream: () => Stream.never });
    setTimeout(() => controller.abort(), 10);
    const events = await run(provider, { messages: [] }, controller.signal);
    expect(events).toEqual([expect.objectContaining({ type: 'error', reason: 'aborted' })]);
  });
});

describe('registerBuiltinModelAdditions', () => {
  it('registers gpt-6.3-astra on openai and openai-codex without dropping built-in models or codex oauth', async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    const openaiBefore = runtime.getAllModels('openai').length;
    const codexBefore = runtime.getAllModels('openai-codex').length;

    registerBuiltinModelAdditions(runtime);
    registerCodexOAuth(runtime);
    // Idempotent when called again.
    registerBuiltinModelAdditions(runtime);

    const openai62 = runtime.getModel('openai', 'gpt-6.2-astra');
    const openai63 = runtime.getModel('openai', 'gpt-6.3-astra');
    const codex62 = runtime.getModel('openai-codex', 'gpt-6.2-astra');
    const codex63 = runtime.getModel('openai-codex', 'gpt-6.3-astra');

    expect(openai63).toMatchObject({
      ...openai62,
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
    });
    expect(codex63).toMatchObject({
      ...codex62,
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
    });
    expect(runtime.getAllModels('openai').length).toBeGreaterThanOrEqual(openaiBefore);
    expect(runtime.getAllModels('openai-codex').length).toBeGreaterThanOrEqual(codexBefore);
    expect(runtime.getProvider('openai-codex')?.auth.oauth).toBeDefined();
  });
});
