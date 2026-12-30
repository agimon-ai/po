import { type Context, withSpan } from '@agimon-ai/po-contract/context';
import type { Api, AssistantMessage, Model, Models } from '@earendil-works/pi-ai';
import type { Tracer } from 'effect';

import { harnessTracer, inSpan, spanAttributes, spanEvent } from './telemetry';

// The installed pi-ai public option is the only upstream boundary; no Po package imports pi-telemetry.
type ProviderTelemetry = NonNullable<NonNullable<Parameters<Models['streamSimple']>[2]>['telemetry']>;

function providerTelemetry(tracer: Tracer.Tracer, context: Context): ProviderTelemetry {
  return {
    startSpan(options, callback) {
      // Reflect only the normalized spans and events that pi-ai actually emits.
      const name = options.name === 'pi.ai.poll' ? 'pi.ai.poll' : 'pi.ai.request';
      const { provider, model, api, reasoning } = options.attributes ?? {};
      return inSpan(
        tracer,
        name,
        { parent: context.span, attributes: { provider, model, api, reasoning } },
        (span, fail) => {
          const child = span === undefined ? context : withSpan(span, context);
          return callback({
            ...providerTelemetry(tracer, child),
            addLink: () => undefined,
            addEvent(name, attributes) {
              if (span === undefined) return;
              if (name === 'pi.ai.first_chunk') spanEvent(child, name);
              if (name === 'pi.ai.block') {
                const { type, index, chars, tool } = attributes ?? {};
                spanEvent(child, name, { type, index, chars, tool });
              }
            },
            setAttributes(attributes) {
              const {
                stop,
                'usage.input': input,
                'usage.output': output,
                'usage.cache_read': read,
                'usage.cache_write': write,
                'cost.total': cost,
              } = attributes;
              spanAttributes(span, {
                stop_reason: stop,
                'usage.input': input,
                'usage.output': output,
                'usage.cache_read': read,
                'usage.cache_write': write,
                'cost.total': cost,
              });
            },
            setStatus(status) {
              if (status.status === 'error') fail('provider_error');
            },
          });
        },
      );
    },
    addLink: () => undefined,
    addEvent: () => undefined,
    setAttributes: () => undefined,
    setStatus: () => undefined,
  };
}

type Operation = 'stream' | 'poll' | 'cancel' | 'compact';

/** The Po-owned span covers consumption, including models that never call the upstream telemetry option. */
export function providerCall<A extends AssistantMessage | void>(
  operation: Operation,
  model: Model<Api>,
  context: Context,
  call: (telemetry?: ProviderTelemetry) => Promise<A>,
): Promise<A> {
  const tracer = context.value(harnessTracer);
  return inSpan(
    tracer,
    `po.provider.${operation}`,
    {
      parent: context.span,
      attributes: { provider: model.provider, model: model.id, api: model.api },
    },
    async (span, fail) => {
      const result = await call(
        span === undefined || tracer === undefined ? undefined : providerTelemetry(tracer, withSpan(span, context)),
      );
      if (result !== undefined) {
        const { usage, stopReason } = result;
        spanAttributes(span, {
          stop_reason: stopReason,
          'gen_ai.usage.input_tokens': usage?.input,
          'gen_ai.usage.output_tokens': usage?.output,
          'gen_ai.usage.cache_read_tokens': usage?.cacheRead,
          'gen_ai.usage.cache_write_tokens': usage?.cacheWrite,
          'cost.total': usage?.cost?.total,
        });
        if (stopReason === 'error') fail('provider_error');
      }
      return result;
    },
  );
}
