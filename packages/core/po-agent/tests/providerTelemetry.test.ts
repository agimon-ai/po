import { BACKGROUND_CONTEXT, withAbortSignal, withContextValue, withSpan } from '@agimon-ai/po-contract/context';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { Effect, Exit, Option, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { providerCall } from '../src/services/harness/providerTelemetry';
import { harnessTracer } from '../src/services/harness/telemetry';

const model = { id: 'model', provider: 'provider', api: 'api' } as Model<Api>;

function capture() {
  const native = Effect.runSync(Effect.tracer);
  const spans: { span: Tracer.Span; end: ReturnType<typeof vi.fn<Tracer.Span['end']>> }[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = native.span(options);
      const end = vi.fn(span.end.bind(span));
      span.end = end;
      spans.push({ span, end });
      return span;
    },
  });
  const parent = Tracer.externalSpan({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true });
  const context = withContextValue(harnessTracer, tracer, withSpan(parent, BACKGROUND_CONTEXT));
  return { context, parent, spans };
}

it('keeps the Po stream span open until consumption settles and records only normalized result metadata', async () => {
  const { context, parent, spans } = capture();
  const consume = Promise.withResolvers<AssistantMessage>();
  const call = providerCall('stream', model, context, (telemetry) => {
    void telemetry?.startSpan({ name: 'pi.ai.request' }, (span) => {
      span.addEvent('pi.ai.first_chunk', { secret: 'must-not-be-recorded' });
      return consume.promise;
    });
    return consume.promise;
  });
  expect(spans.map(({ span }) => span.name)).toEqual(['po.provider.stream', 'pi.ai.request']);
  expect(Option.getOrUndefined(spans[0]?.span.parent ?? Option.none())).toBe(parent);
  expect(Option.getOrUndefined(spans[1]?.span.parent ?? Option.none())).toBe(spans[0]?.span);
  expect(spans[0]?.end).not.toHaveBeenCalled();
  const response = { stopReason: 'error', errorMessage: 'private', usage: { input: 4 } } as AssistantMessage;
  consume.resolve(response);
  await expect(call).resolves.toBe(response);
  expect(spans[0]?.span.attributes.get('stop_reason')).toBe('error');
  expect(spans[0]?.span.attributes.get('gen_ai.usage.input_tokens')).toBe(4);
  expect(spans[0]?.span.attributes.has('errorMessage')).toBe(false);
  expect(Exit.isFailure(spans[0]!.end.mock.calls[0]![1])).toBe(true);
  expect(spans.map(({ end }) => end.mock.calls.length)).toEqual([1, 1]);
});

it('preserves the exact stream rejection on cancellation and still closes the native span', async () => {
  const { context, spans } = capture();
  const aborter = new AbortController();
  const reason = new DOMException('caller cancelled', 'AbortError');
  const work = vi.fn(
    () =>
      new Promise<never>((_, reject) => {
        aborter.signal.addEventListener('abort', () => reject(aborter.signal.reason), { once: true });
      }),
  );
  const call = providerCall('stream', model, withAbortSignal(aborter.signal, context), work);
  expect(spans[0]?.end).not.toHaveBeenCalled();
  aborter.abort(reason);
  await expect(call).rejects.toBe(reason);
  expect(work).toHaveBeenCalledOnce();
  expect(spans[0]?.end).toHaveBeenCalledOnce();
});

it.each(['open', 'end'] as const)('does not change business work when a span fails to %s', async (failure) => {
  const native = Effect.runSync(Effect.tracer);
  const tracer = Tracer.make({
    span(options) {
      if (failure === 'open') throw new Error('open failed');
      const span = native.span(options);
      span.end = () => {
        throw new Error('end failed');
      };
      return span;
    },
  });
  const context = withContextValue(harnessTracer, tracer, BACKGROUND_CONTEXT);
  const reason = { message: 'opaque failure' };
  const work = vi.fn(() => Promise.reject(reason));
  await expect(providerCall('poll', model, context, work)).rejects.toBe(reason);
  expect(work).toHaveBeenCalledOnce();
});
