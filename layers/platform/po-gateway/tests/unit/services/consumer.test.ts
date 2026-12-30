import {
  createModelGatewayEncoder,
  failedAssistantMessage,
  registerSharedModelProviders,
  type HostRequests,
} from '@agimon-ai/po-core/modelGateway';
import type { PoModelRuntime } from '@agimon-ai/po-core/server';
import { InMemoryCredentialStore, normalizeContext } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGatewayConsumer } from '../../../src/services/consumer';

const model = {
  id: 'm',
  name: 'Model',
  reasoning: false,
  input: ['text'],
  contextWindow: 100,
  maxTokens: 10,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const catalog = { machineName: 'Laptop', providers: [{ id: 'local', name: 'Local', models: [model] }] };
function setup(call: () => Promise<Response | undefined> = async () => new Response('', { status: 503 })) {
  const fetch = vi.fn<HostRequests['fetch']>(async (_, request) =>
    request.method === 'GET' ? Response.json(catalog) : call(),
  );
  const hostRequests: HostRequests = {
    machineName: 'here',
    hosts: () => [{ hostId: 'h', https: true }],
    fetch,
    verify: async () => undefined,
  };
  const registerProvider = vi.fn<PoModelRuntime['registerProvider']>();
  const runtime = {
    getAllModels: vi.fn(() => []),
    getRegisteredNativeProvider: vi.fn(),
    registerProvider,
  } as unknown as PoModelRuntime;
  const abort = new AbortController();
  const consumer = Effect.runSync(
    createGatewayConsumer({
      invocation: { runExit: Effect.runPromiseExit },
      hostRequests,
      signal: abort.signal,
      onNotice: vi.fn(),
    }),
  );
  return { consumer, abort, runtime, registerProvider, fetch, hostRequests };
}
async function register(s: ReturnType<typeof setup>, runtime: PoModelRuntime): Promise<void> {
  registerSharedModelProviders(runtime, await s.consumer.register());
}
function registered(s: ReturnType<typeof setup>) {
  const [id, config] = s.registerProvider.mock.calls[0]!;
  return {
    id,
    config,
    model: { ...model, provider: id, api: 'openai-completions', baseUrl: '', type: 'chat' } as Parameters<
      NonNullable<typeof config.streamSimple>
    >[0],
  };
}
afterEach(() => vi.useRealTimers());
describe('gateway consumer', () => {
  it('registers available text models under host/provider tuple ids, caching catalogs', async () => {
    const s = setup();
    await register(s, s.runtime);
    const { id, config } = registered(s);
    expect(id).toBe('shared-["h","local"]');
    expect(config.name).toBe('Local (Laptop)');
    expect(config.models).toEqual([
      expect.objectContaining({ ...model, name: 'Laptop · Local · Model', type: 'chat' }),
    ]);
    expect(await s.consumer.peers()).toEqual([{ hostId: 'h', machineName: 'Laptop', status: 'ok' }]);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    s.consumer.close();
  });
  it('makes shared models available in the real runtime without changing local models', async () => {
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    runtime.registerProvider('local', {
      api: 'openai-completions',
      apiKey: 'local-key',
      baseUrl: 'https://local.invalid',
      models: [{ ...model, input: ['text'] }],
    });
    const before = runtime.getAllModels('local');
    const s = setup();
    await register(s, runtime);
    const available = await runtime.getAvailable('shared-["h","local"]');
    expect(available.map((value) => value.id)).toEqual(['m']);
    expect(runtime.getAllModels('local')).toEqual(before);
    const message = {
      ...failedAssistantMessage({ api: 'openai-completions', provider: 'local', model: 'm' }, 'error', ''),
      stopReason: 'stop' as const,
    };
    s.fetch.mockResolvedValue(new Response(`${JSON.stringify({ type: 'done', reason: 'stop', message })}\n`));
    const reply = await runtime.streamSimple(available[0]!, { messages: [] }).result();
    expect(reply.stopReason).toBe('stop');
    expect(s.fetch.mock.calls.at(-1)?.[1].path).toBe('/api/plugins/gateway/calls');
    s.consumer.close();
  });
  it('does not replace existing providers', async () => {
    const s = setup();
    vi.mocked(s.runtime.getRegisteredNativeProvider).mockReturnValue({} as never);
    await register(s, s.runtime);
    expect(s.registerProvider).not.toHaveBeenCalled();
    s.consumer.close();
  });
  it('keeps ambiguous host and provider strings separate', async () => {
    const s = setup();
    s.hostRequests.hosts = () => [
      { hostId: 'a:b', https: true },
      { hostId: 'a', https: true },
    ];
    s.fetch.mockImplementation(async (host) =>
      Response.json({ ...catalog, providers: [{ ...catalog.providers[0], id: host === 'a' ? 'b:c' : 'c' }] }),
    );
    await register(s, s.runtime);
    expect(new Set(s.registerProvider.mock.calls.map(([id]) => id)).size).toBe(2);
    s.consumer.close();
  });
  it('reports no-https and unreachable without blocking registration', async () => {
    const s = setup();
    s.hostRequests.hosts = () => [
      { hostId: 'plain', https: false },
      { hostId: 'down', https: true },
    ];
    s.fetch.mockResolvedValue(undefined);
    await register(s, s.runtime);
    expect(await s.consumer.peers()).toEqual([
      { hostId: 'plain', status: 'no-https' },
      { hostId: 'down', status: 'unreachable' },
    ]);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    s.consumer.close();
  });
  it('rejects catalogs carrying remote secrets or transport configuration', async () => {
    const s = setup();
    s.fetch.mockResolvedValue(Response.json({ ...catalog, baseUrl: 'https://secret', apiKey: 'secret' }));
    await register(s, s.runtime);
    expect(s.registerProvider).not.toHaveBeenCalled();
    s.consumer.close();
  });
  it('bounds session registration wait and expires cached catalogs', async () => {
    vi.useFakeTimers();
    const s = setup();
    s.fetch.mockImplementation(() => new Promise(() => {}));
    const registration = register(s, s.runtime);
    await vi.advanceTimersByTimeAsync(2000);
    await registration;
    expect(s.registerProvider).not.toHaveBeenCalled();
    s.fetch.mockResolvedValue(Response.json(catalog));
    await vi.advanceTimersByTimeAsync(60001);
    await register(s, s.runtime);
    expect(s.registerProvider).toHaveBeenCalledOnce();
    s.consumer.close();
  });
  it.each(['http', 'eof', 'gateway', 'malformed'])('turns %s failures into provider errors', async (kind) => {
    const s = setup(async () =>
      kind === 'http'
        ? new Response('', { status: 403 })
        : new Response(
            kind === 'eof' ? '' : kind === 'gateway' ? '{"type":"gateway_error","message":"refused"}\n' : 'invalid\n',
          ),
    );
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    const result = await config.streamSimple!(m, normalizeContext({ messages: [] })).result();
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toMatch(/^Laptop:/);
    s.consumer.close();
  });
  it('sends only simple call fields and allowed options and decodes a terminal message', async () => {
    const message = failedAssistantMessage(
      { api: 'openai-completions', provider: 'remote', model: 'm' },
      'error',
      'provider failed',
    );
    const s = setup(
      async () => new Response(JSON.stringify({ type: 'error', reason: 'error', error: message }) + '\n'),
    );
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    expect(
      await config.streamSimple!(m, normalizeContext({ messages: [] }), {
        apiKey: 'secret',
        temperature: 0.3,
      }).result(),
    ).toEqual(expect.objectContaining(message));
    const request = JSON.parse(s.fetch.mock.calls[1]![1].body!);
    expect(request).toEqual({
      provider: 'local',
      model: 'm',
      context: { messages: [] },
      options: { temperature: 0.3 },
    });
    expect(s.fetch.mock.calls[1]![1].path).toBe('/api/plugins/gateway/calls');
    s.consumer.close();
  });
  it('decodes split NDJSON patches and cancels after a successful terminal event', async () => {
    const message = {
      ...failedAssistantMessage({ api: 'openai-completions', provider: 'local', model: 'm' }, 'error', ''),
      stopReason: 'stop' as const,
      content: [{ type: 'text' as const, text: 'hello' }],
    };
    const encode = createModelGatewayEncoder();
    const wire = [encode({ type: 'start', partial: message }), encode({ type: 'done', reason: 'stop', message })]
      .map((event) => JSON.stringify(event) + '\n')
      .join('');
    const cancel = vi.fn();
    const s = setup(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const bytes = new TextEncoder().encode(wire);
              controller.enqueue(bytes.slice(0, 11));
              controller.enqueue(bytes.slice(11));
            },
            cancel,
          }),
        ),
    );
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    const events = [];
    for await (const event of config.streamSimple!(m, normalizeContext({ messages: [] }))) events.push(event);
    expect(events.map((event) => event.type)).toEqual(['start', 'done']);
    expect(events[0]).toMatchObject({ partial: { content: [{ type: 'text', text: 'hello' }] } });
    expect(cancel).toHaveBeenCalledOnce();
    s.consumer.close();
  });
  it.each(['request', 'response', 'line'])('bounds %s bytes', async (kind) => {
    const s = setup(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              if (kind === 'response') controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1));
              else controller.enqueue(new TextEncoder().encode('x'.repeat(1024 * 1024 + 1)));
            },
          }),
        ),
    );
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    const context = kind === 'request' ? { messages: [], systemPrompt: 'x'.repeat(8 * 1024 * 1024) } : { messages: [] };
    const result = await config.streamSimple!(m, normalizeContext(context)).result();
    expect(result.errorMessage).toMatch(/too large/);
    s.consumer.close();
  });
  it('rejects redirect responses and cancels their bodies', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    Object.defineProperty(response, 'redirected', { value: true });
    const s = setup(async () => response);
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    expect((await config.streamSimple!(m, normalizeContext({ messages: [] })).result()).stopReason).toBe('error');
    expect(cancel).toHaveBeenCalledOnce();
    s.consumer.close();
  });
  it('cancels a response arriving after caller cancellation', async () => {
    let resolve!: (response: Response) => void;
    const s = setup(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    const caller = new AbortController();
    const output = config.streamSimple!(m, normalizeContext({ messages: [] }), { signal: caller.signal });
    caller.abort();
    expect((await output.result()).stopReason).toBe('aborted');
    const cancel = vi.fn();
    resolve(new Response(new ReadableStream({ cancel })));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    s.consumer.close();
  });
  it('cancels open streams on close', async () => {
    const cancel = vi.fn();
    const s = setup(async () => new Response(new ReadableStream({ cancel })));
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    const output = config.streamSimple!(m, normalizeContext({ messages: [] }));
    await vi.waitFor(() => expect(s.fetch).toHaveBeenCalledTimes(2));
    s.consumer.close();
    expect((await output.result()).stopReason).toBe('aborted');
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });
  it('cancels an open response on caller abort', async () => {
    const cancel = vi.fn();
    const s = setup(async () => new Response(new ReadableStream({ cancel })));
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    const caller = new AbortController();
    const stream = config.streamSimple!(m, normalizeContext({ messages: [] }), { signal: caller.signal });
    await vi.waitFor(() => expect(s.fetch).toHaveBeenCalledTimes(2));
    caller.abort();
    expect((await stream.result()).stopReason).toBe('aborted');
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    s.consumer.close();
  });
  it.each(['connect', 'idle', 'total'])('enforces the %s deadline', async (kind) => {
    vi.useFakeTimers();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const s = setup(
      kind === 'connect'
        ? () => new Promise(() => {})
        : async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  if (kind === 'total')
                    heartbeat = setInterval(() => controller.enqueue(new TextEncoder().encode('\n')), 60000);
                },
                cancel() {
                  clearInterval(heartbeat);
                },
              }),
            ),
    );
    await register(s, s.runtime);
    const { config, model: m } = registered(s);
    const stream = config.streamSimple!(m, normalizeContext({ messages: [] }));
    const duration = kind === 'connect' ? 10000 : kind === 'idle' ? 120000 : 15 * 60000;
    await vi.advanceTimersByTimeAsync(duration - 1);
    const done = vi.fn();
    void stream.result().then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await stream.result()).stopReason).toBe('aborted');
    s.consumer.close();
  });
});

it('measures gateway discovery', { timeout: 30000 }, async () => {
  for (const kind of ['cold', 'warm', 'concurrent', 'cancelled']) {
    const samples: number[] = [];
    let active = 0,
      peak = 0,
      requests = 0,
      cancelled = 0;
    for (let i = 0; i < 41; i++) {
      const s = setup();
      s.hostRequests.hosts = () => Array.from({ length: 16 }, (_, n) => ({ hostId: String(n), https: true }));
      s.fetch.mockImplementation(async (_, { signal }) => {
        requests++;
        peak = Math.max(peak, ++active);
        if (kind === 'cancelled') {
          await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
          cancelled++;
        } else await Promise.resolve();
        active--;
        return Response.json(catalog);
      });
      if (kind === 'warm') await s.consumer.register();
      const start = performance.now();
      const run = s.consumer.register();
      if (kind === 'cancelled') s.consumer.close();
      if (kind === 'concurrent') await Promise.all([run, s.consumer.peers(), s.consumer.register()]);
      const providers = await run;
      samples.push(performance.now() - start);
      expect(providers).toHaveLength(kind === 'cancelled' ? 0 : 16);
      s.consumer.close();
    }
    samples.sort((a, b) => a - b);
    expect(peak).toBe(8);
    expect(active).toBe(0);
    expect(requests).toBe(kind === 'cancelled' ? cancelled : 41 * 16);
    console.info({ kind, median: samples[20], p95: samples[38], peak, requests, cancelled, active });
  }
});

it('bounds overlapping discovery to one deadline and shares a miss per host', async () => {
  vi.useFakeTimers();
  const s = setup();
  s.hostRequests.hosts = () => Array.from({ length: 24 }, (_, i) => ({ hostId: String(i), https: true }));
  s.fetch.mockImplementation(() => new Promise(() => {}));
  const registration = s.consumer.register();
  const peers = s.consumer.peers();
  await vi.advanceTimersByTimeAsync(1999);
  expect(s.fetch).toHaveBeenCalledTimes(8);
  expect(new Set(s.fetch.mock.calls.map(([id]) => id)).size).toBe(8);
  await vi.advanceTimersByTimeAsync(1);
  expect(await registration).toEqual([]);
  expect(await peers).toHaveLength(24);
  expect(s.fetch).toHaveBeenCalledTimes(8);
  expect(s.fetch.mock.calls.every(([, request]) => request.signal?.aborted)).toBe(true);
  s.hostRequests.hosts = () => [{ hostId: '0', https: true }];
  expect(await s.consumer.peers()).toEqual([{ hostId: '0', status: 'unreachable' }]);
  expect(s.fetch).toHaveBeenCalledTimes(8);
  s.consumer.close();
});
