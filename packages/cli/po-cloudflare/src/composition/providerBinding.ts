import type { AssistantMessageEvent, ProviderStreams } from '@earendil-works/pi-ai';
import { lazyStream } from '@earendil-works/pi-ai/api/lazy';
import { env } from 'cloudflare:workers';

import type ProviderWorker from '../bin/providers';
import type { ProviderCall } from '../bin/providers';

function remote(adapter: ProviderCall['adapter'], settings?: ProviderCall['settings']): ProviderStreams {
  const dispatch =
    (method: ProviderCall['method']): ProviderStreams['stream'] =>
    (model, context, options) => {
      // Pi observes telemetry locally. Keep dispatch authority inside Po's onPayload closure.
      const { signal, telemetry: _span, fetch, onPayload, ...rest } = options ?? {};
      for (const key of ['poBeforeSend', 'poProviderSessionToken', 'onCacheObservation'])
        Reflect.deleteProperty(rest, key);
      return lazyStream(
        model,
        async () => {
          signal?.throwIfAborted();
          const { PO_PROVIDERS } = env as { PO_PROVIDERS: Pick<ProviderWorker, 'run'> };
          return new ReadableStream<AssistantMessageEvent>({
            start(events) {
              const cancellation = Promise.withResolvers<boolean>();
              const abort = () => cancellation.resolve(true);
              signal?.addEventListener('abort', abort, { once: true });
              const run = async () => {
                try {
                  await PO_PROVIDERS.run({
                    adapter,
                    settings,
                    method,
                    model,
                    context,
                    options: {
                      ...rest,
                      onPayload:
                        onPayload &&
                        (async (payload, target) => {
                          const replacement = await onPayload(payload, target);
                          return replacement === undefined ? payload : replacement;
                        }),
                    },
                    transport: fetch && ((request) => fetch(request, { signal })),
                    cancelled: () => cancellation.promise,
                    emit: async (event) => events.enqueue(event),
                  });
                  events.close();
                } catch (error) {
                  events.error(error);
                } finally {
                  signal?.removeEventListener('abort', abort);
                  cancellation.resolve(false);
                }
              };
              void run();
            },
          });
        },
        undefined,
        signal,
      );
    };
  return { stream: dispatch('stream'), streamSimple: dispatch('streamSimple') };
}

export const anthropicMessagesApi = (settings?: ProviderCall['settings']) => remote('anthropic-messages', settings);
export const azureOpenAIResponsesApi = () => remote('azure-openai-responses');
export const googleGenerativeAIApi = () => remote('google-generative-ai');
export const googleInteractionsApi = () => remote('google-interactions');
export const googleVertexApi = () => remote('google-vertex');
export const openAICompletionsApi = () => remote('openai-completions');
export const openAIResponsesApi = () => remote('openai-responses');
