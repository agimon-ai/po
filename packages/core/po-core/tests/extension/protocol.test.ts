import {
  createProtocolRuntime,
  PoProtocolError,
  PoProtocolValidationError,
  defineNotification,
  defineRequestReply,
  type EventBusLike,
} from '@agimon-ai/po-core/protocol';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

class TestBus implements EventBusLike {
  private readonly handlers = new Map<string, Set<(data: unknown) => void>>();

  emit(event: string, data: unknown): void {
    for (const handler of this.handlers.get(event) ?? []) handler(data);
  }

  on(event: string, handler: (data: unknown) => void): () => void {
    const handlers = this.handlers.get(event) ?? new Set();
    handlers.add(handler);
    this.handlers.set(event, handlers);
    return () => handlers.delete(handler);
  }

  listenerCount(event: string): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}

const Ping = defineRequestReply({
  channels: {
    request: 'po:test:ping:v1:request',
    response: 'po:test:ping:v1:response',
    error: 'po:test:ping:v1:error',
  },
  kinds: { request: 'ping.request', response: 'ping.response' },
  request: Type.Object({ value: Type.String() }, { additionalProperties: false }),
  response: Type.Object({ value: Type.String() }, { additionalProperties: false }),
});

function runtime(bus: TestBus, source: string) {
  return createProtocolRuntime({ bus, source, sessionId: 'session-1', defaultTimeoutMs: 20 });
}

describe('protocol runtime', () => {
  it('subscribes before emitting and correlates a synchronous response', async () => {
    const bus = new TestBus();
    const dispose = runtime(bus, 'provider').provide(Ping, ({ value }) => ({ value: value.toUpperCase() }));
    await expect(runtime(bus, 'client').request(Ping, { value: 'hello' })).resolves.toEqual({ value: 'HELLO' });
    dispose();
  });

  it('rejects request and response channels from different protocols', () => {
    expect(() =>
      defineRequestReply({
        channels: {
          request: 'po:test:alpha:v1:request',
          response: 'po:test:beta:v1:response',
          error: 'po:test:alpha:v1:error',
        },
        kinds: { request: 'alpha.request', response: 'alpha.response' },
        request: Type.Object({}),
        response: Type.Object({}),
      }),
    ).toThrow('Request/reply channels must share one protocol');
  });

  it('rejects invalid outbound payloads', () => {
    const bus = new TestBus();
    const Changed = defineNotification({
      channel: 'po:test:state:v1:changed',
      kind: 'state.changed',
      payload: Type.Object({ ready: Type.Boolean() }, { additionalProperties: false }),
    });
    expect(() => runtime(bus, 'client').notify(Changed, { ready: 'yes' } as never)).toThrow(PoProtocolValidationError);
    expect(() => runtime(bus, 'client').notify(Changed, null as never)).toThrow(PoProtocolValidationError);
  });

  it('ignores correlated replies from an unexpected provider source', async () => {
    const bus = new TestBus();
    runtime(bus, 'rogue-provider').provide(Ping, () => ({ value: 'ROGUE' }));
    runtime(bus, 'trusted-provider').provide(Ping, () => ({ value: 'TRUSTED' }));

    await expect(
      runtime(bus, 'client').request(Ping, { value: 'hello' }, { expectedSource: 'trusted-provider' }),
    ).resolves.toEqual({ value: 'TRUSTED' });
  });

  it('ignores responses until session, correlation, and source all match', async () => {
    const bus = new TestBus();
    let requestId = '';
    bus.on(Ping.requestChannel, (message) => {
      requestId = (message as { messageId: string }).messageId;
    });
    const pending = runtime(bus, 'client').request(Ping, { value: 'hello' }, { expectedSource: 'trusted' });
    const response = (sessionId: string, correlationId: string, source: string) => ({
      protocol: 'po:test:ping',
      version: 1,
      kind: Ping.responseKind,
      messageId: `response-${sessionId}-${source}`,
      correlationId,
      source,
      sessionId,
      payload: { value: 'done' },
    });
    bus.emit(Ping.responseChannel, response('other', requestId, 'trusted'));
    bus.emit(Ping.responseChannel, response('session-1', 'other', 'trusted'));
    bus.emit(Ping.responseChannel, response('session-1', requestId, 'rogue'));
    bus.emit(Ping.responseChannel, response('session-1', requestId, 'trusted'));
    await expect(pending).resolves.toEqual({ value: 'done' });
  });

  it('ignores error replies until session, correlation, and source all match', async () => {
    const bus = new TestBus();
    let requestId = '';
    bus.on(Ping.requestChannel, (message) => {
      requestId = (message as { messageId: string }).messageId;
    });
    const pending = runtime(bus, 'client').request(Ping, { value: 'hello' }, { expectedSource: 'trusted' });
    const error = (sessionId: string, correlationId: string, source: string) => ({
      protocol: 'po:test:ping',
      version: 1,
      kind: 'error',
      messageId: `error-${sessionId}-${source}`,
      correlationId,
      source,
      sessionId,
      payload: { code: 'DENIED', message: 'no' },
    });
    bus.emit(Ping.errorChannel, error('other', requestId, 'trusted'));
    bus.emit(Ping.errorChannel, error('session-1', 'other', 'trusted'));
    bus.emit(Ping.errorChannel, error('session-1', requestId, 'rogue'));
    bus.emit(Ping.errorChannel, error('session-1', requestId, 'trusted'));
    await expect(pending).rejects.toMatchObject({ code: 'DENIED' });
  });

  it('validates protocol names and both reply channels', () => {
    expect(() =>
      defineNotification({ channel: 'invalid' as never, kind: 'invalid', payload: Type.Object({}) }),
    ).toThrow('Invalid Po protocol channel');
    expect(() =>
      defineRequestReply({
        channels: {
          request: 'po:test:alpha:v1:request',
          response: 'po:test:alpha:v1:response',
          error: 'po:test:beta:v1:error',
        },
        kinds: { request: 'alpha.request', response: 'alpha.response' },
        request: Type.Object({}),
        response: Type.Object({}),
      }),
    ).toThrow('Request/reply channels must share one protocol');
  });

  it('preserves typed provider errors', async () => {
    const bus = new TestBus();
    runtime(bus, 'provider').provide(Ping, () => {
      throw new PoProtocolError({ code: 'DENIED', message: 'not allowed', retryable: true });
    });
    await expect(runtime(bus, 'client').request(Ping, { value: 'hello' })).rejects.toMatchObject({
      code: 'DENIED',
      message: 'not allowed',
      retryable: true,
    });
  });

  it('maps provider failures to a fixed PROVIDER_ERROR and reports the cause only to the provider', async () => {
    const bus = new TestBus();
    const reported: unknown[] = [];
    const failure = new Error('unavailable at /Users/secret/path');
    createProtocolRuntime({
      bus,
      source: 'provider',
      sessionId: 'session-1',
      onError: (error) => reported.push(error),
    }).provide(Ping, () => {
      throw failure;
    });
    const rejection = await runtime(bus, 'client')
      .request(Ping, { value: 'hello' })
      .then(
        () => {
          throw new Error('the request unexpectedly succeeded');
        },
        (error: unknown) => error,
      );
    expect(rejection).toMatchObject({
      name: 'PoProtocolError',
      code: 'PROVIDER_ERROR',
      message: 'The provider could not complete the request.',
    });
    expect(JSON.stringify(rejection)).not.toContain('/Users/secret/path');
    expect(reported).toEqual([failure]);
  });

  it('times out and removes response listeners', async () => {
    vi.useFakeTimers();
    const bus = new TestBus();
    const pending = runtime(bus, 'client').request(Ping, { value: 'hello' });
    const assertion = expect(pending).rejects.toBeInstanceOf(PoProtocolError);
    await vi.advanceTimersByTimeAsync(21);
    await assertion;
    expect(bus.listenerCount(Ping.responseChannel)).toBe(0);
    expect(bus.listenerCount(Ping.errorChannel)).toBe(0);
    vi.useRealTimers();
  });

  it('supports AbortSignal cancellation and cleanup', async () => {
    const bus = new TestBus();
    const controller = new AbortController();
    const pending = runtime(bus, 'client').request(Ping, { value: 'hello' }, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(bus.listenerCount(Ping.responseChannel)).toBe(0);
  });

  it('does not emit a request when its signal was already aborted', async () => {
    const bus = new TestBus();
    const emitted = vi.fn();
    bus.on(Ping.requestChannel, emitted);
    const controller = new AbortController();
    controller.abort('before request');
    await expect(
      runtime(bus, 'client').request(Ping, { value: 'hello' }, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: 'ABORTED',
    });
    expect(emitted).not.toHaveBeenCalled();
  });

  it('evicts old notification ids from a bounded duplicate window', async () => {
    const bus = new TestBus();
    const Changed = defineNotification({
      channel: 'po:test:window:v1:changed',
      kind: 'window.changed',
      payload: Type.Object({ ready: Type.Boolean() }),
    });
    const handler = vi.fn();
    createProtocolRuntime({ bus, source: 'client', sessionId: 'session-1', duplicateWindow: 1 }).onNotification(
      Changed,
      handler,
    );
    const emit = (messageId: string) =>
      bus.emit(Changed.channel, {
        protocol: 'po:test:window',
        version: 1,
        kind: 'window.changed',
        messageId,
        source: 'provider',
        sessionId: 'session-1',
        payload: { ready: true },
      });
    emit('one');
    emit('two');
    emit('one');
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('providers ignore other sessions and duplicate request ids', async () => {
    const bus = new TestBus();
    const handler = vi.fn(({ value }: { value: string }) => ({ value }));
    runtime(bus, 'provider').provide(Ping, handler);
    const request = (sessionId: string) => ({
      protocol: 'po:test:ping',
      version: 1,
      kind: Ping.requestKind,
      messageId: 'same-request',
      source: 'client',
      sessionId,
      payload: { value: 'hello' },
    });
    bus.emit(Ping.requestChannel, request('other'));
    bus.emit(Ping.requestChannel, request('session-1'));
    bus.emit(Ping.requestChannel, request('session-1'));
    await Promise.resolve();
    await Promise.resolve();
    expect(handler).toHaveBeenCalledOnce();
  });

  it('deduplicates notification message ids within a bounded window', async () => {
    const bus = new TestBus();
    const Changed = defineNotification({
      channel: 'po:test:state:v1:changed',
      kind: 'state.changed',
      payload: Type.Object({ ready: Type.Boolean() }),
    });
    const handler = vi.fn();
    runtime(bus, 'client').onNotification(Changed, handler);
    const message = {
      protocol: 'po:test:state',
      version: 1,
      kind: 'state.changed',
      messageId: 'same',
      source: 'provider',
      sessionId: 'session-1',
      payload: { ready: true },
    };
    bus.emit(Changed.channel, message);
    bus.emit(Changed.channel, message);
    await Promise.resolve();
    expect(handler).toHaveBeenCalledOnce();
  });

  it('delivers the same notification to every independent subscriber', async () => {
    const bus = new TestBus();
    const Changed = defineNotification({
      channel: 'po:test:subscribers:v1:changed',
      kind: 'subscribers.changed',
      payload: Type.Object({ ready: Type.Boolean() }),
    });
    const first = vi.fn();
    const second = vi.fn();
    const consumer = runtime(bus, 'client');
    consumer.onNotification(Changed, first);
    consumer.onNotification(Changed, second);

    runtime(bus, 'provider').notify(Changed, { ready: true });
    await Promise.resolve();

    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it('isolates notifications by Pi session', async () => {
    const bus = new TestBus();
    const Changed = defineNotification({
      channel: 'po:test:session:v1:changed',
      kind: 'session.changed',
      payload: Type.Object({ ready: Type.Boolean() }),
    });
    const handler = vi.fn();
    runtime(bus, 'session-1-consumer').onNotification(Changed, handler);
    createProtocolRuntime({ bus, source: 'session-2-provider', sessionId: 'session-2' }).notify(Changed, {
      ready: true,
    });
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();
  });
});
