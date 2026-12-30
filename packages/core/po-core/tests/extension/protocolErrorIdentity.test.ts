import { isPoProtocolError, PoProtocolError as ContractPoProtocolError } from '@agimon-ai/po-contract';
import { ModelGatewayError } from '@agimon-ai/po-core/modelGateway';
import {
  createProtocolRuntime,
  defineRequestReply,
  type EventBusLike,
  PoProtocolError,
  PoProtocolValidationError,
} from '@agimon-ai/po-core/protocol';
import { Type } from 'typebox';
import { describe, expect, it } from 'vitest';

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
}

const Echo = defineRequestReply({
  channels: {
    request: 'po:test:echo:v1:request',
    response: 'po:test:echo:v1:response',
    error: 'po:test:echo:v1:error',
  },
  kinds: { request: 'echo.request', response: 'echo.response' },
  request: Type.Object({ text: Type.String() }, { additionalProperties: false }),
  response: Type.Object({ text: Type.String() }, { additionalProperties: false }),
});

describe('po-core protocol error identity and wire round-trip', () => {
  it('preserves PoProtocolError and PoProtocolValidationError hierarchy, tags, and fields', () => {
    const base = new PoProtocolError({ code: 'DENIED', message: 'not allowed' });
    expect(base).toBeInstanceOf(Error);
    expect(base).toBeInstanceOf(PoProtocolError);
    expect(base._tag).toBe('PoProtocolError');
    expect(base.name).toBe('PoProtocolError');
    expect(base.code).toBe('DENIED');
    expect(base.message).toBe('not allowed');
    expect(base.retryable).toBe(false);

    const retryable = new PoProtocolError({ code: 'BUSY', message: 'try later', retryable: true });
    expect(retryable.retryable).toBe(true);

    const validation = new PoProtocolValidationError({ channel: 'po:test:echo:v1:request', details: '/text required' });
    expect(validation).toBeInstanceOf(Error);
    expect(validation).toBeInstanceOf(PoProtocolError);
    expect(validation).toBeInstanceOf(PoProtocolValidationError);
    expect(validation._tag).toBe('PoProtocolValidationError');
    expect(validation.name).toBe('PoProtocolValidationError');
    expect(validation.code).toBe('INVALID_MESSAGE');
    expect(validation.retryable).toBe(false);
    expect(validation.message).toBe('Invalid message on po:test:echo:v1:request: /text required');

    const parsed = JSON.parse(JSON.stringify(validation)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'PoProtocolValidationError',
      code: 'INVALID_MESSAGE',
      message: 'Invalid message on po:test:echo:v1:request: /text required',
      retryable: false,
    });
  });

  it('preserves ModelGatewayError identity as a branded po-contract PoProtocolError subclass', () => {
    const err = new ModelGatewayError({ message: 'The host cancelled the model call.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ContractPoProtocolError);
    expect(err).toBeInstanceOf(ModelGatewayError);
    expect(isPoProtocolError(err, 'failed')).toBe(true);
    expect(err._tag).toBe('ModelGatewayError');
    expect(err.name).toBe('ModelGatewayError');
    expect(err.code).toBe('failed');
    expect(err.message).toBe('The host cancelled the model call.');

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'ModelGatewayError',
      code: 'failed',
      message: 'The host cancelled the model call.',
    });
  });

  it('round-trips PoProtocolError wire payloads across createProtocolRuntime', async () => {
    const bus = new TestBus();
    const provider = createProtocolRuntime({ bus, source: 'provider', sessionId: 's1', defaultTimeoutMs: 50 });
    const client = createProtocolRuntime({ bus, source: 'client', sessionId: 's1', defaultTimeoutMs: 50 });
    const dispose = provider.provide(Echo, () => {
      throw new PoProtocolError({ code: 'RATE_LIMITED', message: 'Slow down', retryable: true });
    });
    try {
      const err = await client.request(Echo, { text: 'hi' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PoProtocolError);
      const proto = err as PoProtocolError;
      expect(proto._tag).toBe('PoProtocolError');
      expect(proto.name).toBe('PoProtocolError');
      expect(proto.code).toBe('RATE_LIMITED');
      expect(proto.message).toBe('Slow down');
      expect(proto.retryable).toBe(true);
    } finally {
      dispose();
    }
  });
});
