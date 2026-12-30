import * as gateway from '@agimon-ai/po-core/modelGateway';
import {
  failedAssistantMessage,
  type HostRequests,
  type ModelGatewayHostRuntime,
} from '@agimon-ai/po-core/modelGateway';
import { PO_API_CALLER_LOCALITY_HEADER, PO_API_CALLER_STEP_UP_HEADER } from '@agimon-ai/po-core/packageApi';
import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { Effect, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGatewayLender } from '../../../src/services/lender';

function setup(invocation?: Parameters<typeof createGatewayLender>[0]['invocation']) {
  const model = {
    id: 'm',
    provider: 'p',
    name: 'Model',
    api: 'openai-completions',
    baseUrl: 'https://secret',
    headers: { authorization: 'secret' },
    reasoning: false,
    input: ['text'],
    contextWindow: 100,
    maxTokens: 10,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const message = {
    ...failedAssistantMessage({ api: 'openai-completions', provider: 'p', model: 'm' }, 'error', ''),
    stopReason: 'stop',
    content: [{ type: 'text', text: 'hello' }],
  };
  const streamSimple = vi.fn(() =>
    (async function* () {
      yield { type: 'start', partial: message };
      yield { type: 'done', reason: 'stop', message };
    })(),
  );
  const getAvailable = vi.fn(async () => [model]);
  const runtime = {
    getAvailable,
    getProviders: () => [
      { id: 'p', name: 'Provider', apiKey: 'secret' },
      { id: 'private', name: 'Private' },
    ],
    hasConfiguredAuth: () => true,
    getModel: () => model,
    streamSimple,
  } as unknown as ModelGatewayHostRuntime;
  const shared = vi.fn((id: string) => id === 'p');
  const set = vi.fn(async (_id: string, _shared: boolean) => {});
  const verify = vi.fn<HostRequests['verify']>(async (request) => ({
    hostId: request.headers.get('x-consumer') ?? 'consumer',
  }));
  const hostRequests = { machineName: 'Laptop', verify } as unknown as HostRequests;
  const controller = new AbortController();
  const lender = createGatewayLender({
    runtime,
    hostRequests,
    homeDirectory: '/trusted',
    consent: { shared, set, drain: async () => {} },
    signal: controller.signal,
    peers: async () => [],
    onNotice: vi.fn(),
    invocation: invocation ?? { runExit: Effect.runPromiseExit },
  });
  const call = (options = {}, signal?: AbortSignal, host = 'consumer') =>
    lender.handler.fetch(
      new Request('https://host/calls', {
        method: 'POST',
        headers: { 'x-consumer': host },
        body: JSON.stringify({ provider: 'p', model: 'm', context: { messages: [] }, options }),
        signal,
      }),
    );
  return { lender, call, verify, shared, set, streamSimple, controller, getAvailable };
}
afterEach(() => vi.useRealTimers());
describe('gateway lender', () => {
  it('publishes only consented safe catalog fields with canonical proof paths', async () => {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const s = setup({
      runExit: (program, options) => Effect.runPromiseExit(Effect.withTracer(program, tracer), options),
    });
    const mounted = mountPackageApi({ basePath: 'gateway', start: () => s.lender.handler });
    const response = await mounted.fetch('/api/plugins/gateway/catalog?x=1');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const catalog = (await response.json()) as { providers: { id: string }[] };
    expect(catalog.providers.map((p: { id: string }) => p.id)).toEqual(['p']);
    expect(JSON.stringify(catalog)).not.toMatch(/secret|headers|baseUrl|apiKey|default/);
    expect(s.verify.mock.calls[0]![0].url).toBe('http://host/api/plugins/gateway/catalog?x=1');
    expect(s.verify.mock.calls[0]![1]).toBe('/api/plugins/gateway/');
    s.verify.mockResolvedValueOnce(undefined);
    expect((await mounted.fetch('/api/plugins/gateway/catalog')).status).toBe(401);
    expect(spans.map((span) => [span.name, [...span.attributes]])).toEqual([['po_gateway.read_catalog', []]]);
    s.lender.close();
  });
  it('preserves the catalog failure and interrupts a held read without publishing it', async () => {
    const s = setup({ runExit: Effect.runPromiseExit });
    const url = 'https://host/catalog';
    try {
      const providerFailure = new Error('provider refresh failed');
      s.getAvailable.mockRejectedValueOnce(providerFailure).mockRejectedValueOnce('foreign rejection');
      await expect(s.lender.handler.fetch(new Request(url))).rejects.toBe(providerFailure);
      await expect(s.lender.handler.fetch(new Request(url))).rejects.toMatchObject({
        message: 'The shared model catalog could not be read.',
        cause: 'foreign rejection',
      });
      s.getAvailable.mockImplementationOnce(() => new Promise(() => {}));
      const pending = s.lender.handler.fetch(new Request(url));
      await vi.waitFor(() => expect(s.getAvailable).toHaveBeenCalledTimes(3));
      s.controller.abort();
      expect((await pending).status).toBe(503);
    } finally {
      s.lender.close();
    }
  });
  it('refuses missing proof and unconsented calls before provider execution', async () => {
    const s = setup();
    s.verify.mockResolvedValueOnce(undefined);
    expect((await s.call()).status).toBe(401);
    s.shared.mockReturnValue(false);
    expect((await s.call()).status).toBe(403);
    expect(s.streamSimple).not.toHaveBeenCalled();
    s.lender.close();
  });
  it('refuses host capability fields smuggled through context', async () => {
    const s = setup();
    for (const field of ['cwd', 'env', 'headers']) {
      const response = await s.lender.handler.fetch(
        new Request('https://host/calls', {
          method: 'POST',
          body: JSON.stringify({
            provider: 'p',
            model: 'm',
            context: { messages: [], [field]: 'untrusted' },
            options: {},
          }),
        }),
      );
      expect(response.status).toBe(400);
    }
    expect(s.streamSimple).not.toHaveBeenCalled();
    s.lender.close();
  });
  it('makes settings read-only without admitted locality and refuses mutations', async () => {
    const s = setup();
    expect(await (await s.lender.handler.fetch(new Request('https://host/settings'))).json()).toMatchObject({
      editable: false,
    });
    expect(
      (
        await s.lender.handler.fetch(
          new Request('https://host/providers/p', { method: 'PUT', body: '{"shared":true}' }),
        )
      ).status,
    ).toBe(403);
    expect(s.set).not.toHaveBeenCalled();
    const headers = { [PO_API_CALLER_LOCALITY_HEADER]: 'local', [PO_API_CALLER_STEP_UP_HEADER]: 'not-required' };
    expect(
      await (await s.lender.handler.fetch(new Request('https://host/settings', { headers }))).json(),
    ).toMatchObject({ editable: true });
    expect(
      (
        await s.lender.handler.fetch(
          new Request('https://host/providers/p', { method: 'PUT', headers, body: '{"shared":true}' }),
        )
      ).status,
    ).toBe(200);
    expect(s.set).toHaveBeenCalledWith('p', true);
    s.lender.close();
  });
  it('reports consent_not_saved when unsharing fails to persist', async () => {
    const s = setup();
    s.set.mockRejectedValueOnce(new Error('Disk unavailable'));
    const headers = { [PO_API_CALLER_LOCALITY_HEADER]: 'local', [PO_API_CALLER_STEP_UP_HEADER]: 'not-required' };
    const response = await s.lender.handler.fetch(
      new Request('https://host/providers/p', { method: 'PUT', headers, body: '{"shared":false}' }),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'Could not save sharing. Sharing remains off.',
      code: 'consent_not_saved',
    });
    expect(s.set).toHaveBeenCalledWith('p', false);
    s.lender.close();
  });
  it('streams wire success and terminal events with trusted execution scope', async () => {
    const s = setup();
    const response = await s.call({ cwd: '/untrusted', sessionId: 'session' });
    expect(response.headers.get('content-type')).toBe('application/x-ndjson');
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events.map((e) => e.type)).toEqual(['start', 'done']);
    expect(s.streamSimple.mock.calls[0]).toBeDefined();
    expect((s.streamSimple.mock.calls as unknown as unknown[][])[0]![2]).toMatchObject({
      cwd: '/trusted',
      sessionId: '["consumer","session"]',
    });
    expect(s.verify.mock.calls[0]![0].url).toBe('https://host/api/plugins/gateway/calls');
    s.lender.close();
  });
  it.each(['disable', 'disconnect', 'close', 'idle'])('aborts provider execution on %s', async (kind) => {
    vi.useFakeTimers();
    const s = setup();
    let signal!: AbortSignal;
    s.streamSimple.mockImplementation((...args: unknown[]) => {
      signal = (args[2] as { signal: AbortSignal }).signal;
      return (async function* () {
        yield await new Promise<never>(() => {});
      })() as never;
    });
    const response = await s.call();
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(false);
    const result = response.text();
    const rejected = expect(result).rejects.toThrow();
    if (kind === 'disable') s.lender.abortProvider('p');
    else if (kind === 'disconnect') s.controller.abort(new Error('disconnected'));
    else if (kind === 'close') s.lender.close();
    else {
      await vi.advanceTimersByTimeAsync(119999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    }
    await rejected;
    expect(signal.aborted).toBe(true);
    s.lender.close();
  });
  it('limits total lifetime to fifteen minutes despite active provider events', async () => {
    vi.useFakeTimers();
    const s = setup();
    let signal!: AbortSignal;
    s.streamSimple.mockImplementation((...args: unknown[]) => {
      signal = (args[2] as { signal: AbortSignal }).signal;
      return (async function* () {
        while (!signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 60000));
          yield {
            type: 'start',
            partial: failedAssistantMessage({ api: 'openai-completions', provider: 'p', model: 'm' }, 'error', ''),
          };
        }
      })() as never;
    });
    const response = await s.call();
    const result = response.text();
    await vi.advanceTimersByTimeAsync(15 * 60000 - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(await result).toContain('lifetime limit');
    s.lender.close();
  });
  it('rejects a wire event exceeding the one MiB response buffer', async () => {
    const s = setup();
    const message = {
      ...failedAssistantMessage({ api: 'openai-completions', provider: 'p', model: 'm' }, 'error', ''),
      content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }],
    };
    s.streamSimple.mockImplementation(
      () =>
        (async function* () {
          yield { type: 'start', partial: message };
        })() as never,
    );
    const response = await s.call();
    const text = await response.text();
    expect(text).toContain('consumer is too slow');
    s.lender.close();
  });
  it('caps aggregate wire response bytes at 32 MiB while the consumer keeps reading', async () => {
    const s = setup();
    let produced = 0;
    s.streamSimple.mockImplementation(
      () =>
        (async function* () {
          for (let i = 0; i < 70; i++) {
            produced++;
            yield {
              type: 'start',
              partial: {
                ...failedAssistantMessage({ api: 'openai-completions', provider: 'p', model: 'm' }, 'error', ''),
                content: [{ type: 'text', text: (i % 2 ? 'x' : 'y').repeat(512 * 1024) }],
              },
            };
          }
        })() as never,
    );
    const response = await s.call();
    const text = await response.text();
    expect(text).toContain('response limit (33554432 bytes)');
    expect(produced).toBeLessThan(70);
    expect(text).not.toContain('consumer is too slow');
    s.lender.close();
  });
  it('bounds request bodies even without content-length before verifying proof', async () => {
    const s = setup();
    const response = await s.lender.handler.fetch(
      new Request('https://host/calls', { method: 'POST', body: 'x'.repeat(8 * 1024 * 1024 + 1) }),
    );
    expect(response.status).toBe(413);
    expect(s.verify).not.toHaveBeenCalled();
    s.lender.close();
  });
  it('shares the eight-call concurrency budget across consumers', async () => {
    const s = setup();
    s.streamSimple.mockImplementation(
      () =>
        (async function* () {
          yield await new Promise<never>(() => {});
        })() as never,
    );
    const responses = [];
    for (let i = 0; i < 8; i++) responses.push(await s.call({}, undefined, String(i)));
    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect((await s.call({}, undefined, 'ninth')).status).toBe(429);
    for (const response of responses) await response.body!.cancel();
    s.lender.close();
  });
  it('shares 120 starts per minute across consumers and releases completed slots', async () => {
    vi.useFakeTimers();
    const s = setup();
    for (let i = 0; i < 120; i++) {
      const response = await s.call({}, undefined, String(i));
      expect(response.status).toBe(200);
      await response.text();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect((await s.call()).status).toBe(429);
    await vi.advanceTimersByTimeAsync(60000);
    expect((await s.call()).status).toBe(200);
    s.lender.close();
  });
});

it('holds the reservation through cancellation until execute settles, then releases exactly once', async () => {
  const create = gateway.createModelGatewayExecutor;
  let settle!: () => void;
  const held = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let start!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    start = resolve;
  });
  const release = vi.fn();
  const spy = vi.spyOn(gateway, 'createModelGatewayExecutor').mockImplementationOnce((options) => ({
    ...create(options),
    reserve: () => ({ release }),
    execute: (_, execution) => {
      start(execution.signal);
      return held;
    },
  }));
  try {
    const s = setup();
    const response = await s.call();
    const signal = await started;
    await response.body!.cancel();
    s.lender.abortProvider('p');
    s.lender.close();
    expect(signal.aborted).toBe(true);
    expect(release).not.toHaveBeenCalled();
    settle();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  } finally {
    settle();
    spy.mockRestore();
  }
});

it('expires a stalled body before proof and releases the reader even if cancel stalls', async () => {
  vi.useFakeTimers();
  const s = setup();
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const body = new ReadableStream<Uint8Array>({ cancel });
  const request = new Request('https://host/calls', { method: 'POST', body, duplex: 'half' } as RequestInit);
  const pending = s.lender.handler.fetch(request);
  await vi.advanceTimersByTimeAsync(10000);
  expect((await pending).status).toBe(413);
  expect(s.verify).not.toHaveBeenCalled();
  expect(body.locked).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
  s.lender.close();
});
