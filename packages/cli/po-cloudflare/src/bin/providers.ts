import type { AssistantMessageEvent, ProviderStreams, StreamOptions } from '@earendil-works/pi-ai';
import type { AnthropicMessagesSettings } from '@earendil-works/pi-ai/api/anthropic-messages';
import { WorkerEntrypoint } from 'cloudflare:workers';

const adapters = {
  'anthropic-messages': async (settings?: AnthropicMessagesSettings) => {
    const api = await import('@earendil-works/pi-ai/api/anthropic-messages');
    return settings ? api.anthropicMessagesStreams(settings) : api;
  },
  'azure-openai-responses': () => import('@earendil-works/pi-ai/api/azure-openai-responses'),
  'google-generative-ai': () => import('@earendil-works/pi-ai/api/google-generative-ai'),
  'google-interactions': () => import('@earendil-works/pi-ai/api/google-interactions'),
  'google-vertex': () => import('@earendil-works/pi-ai/api/google-vertex'),
  'openai-completions': () => import('@earendil-works/pi-ai/api/openai-completions'),
  'openai-responses': () => import('@earendil-works/pi-ai/api/openai-responses'),
};

export interface ProviderCall {
  adapter: keyof typeof adapters;
  settings?: AnthropicMessagesSettings;
  method: 'stream' | 'streamSimple';
  model: Parameters<ProviderStreams['stream']>[0];
  context: Parameters<ProviderStreams['stream']>[1];
  options: Omit<StreamOptions, 'signal' | 'telemetry' | 'fetch'>;
  transport?: (request: Request) => Promise<Response>;
  cancelled: () => Promise<boolean>;
  emit: (event: AssistantMessageEvent) => Promise<void>;
}

/** Private RPC only. Auth has already been resolved for this request by the owner. */
export default class ProviderWorker extends WorkerEntrypoint {
  // Cloudflare requires an event handler even for private RPC deployments.
  fetch(): Response {
    return new Response(null, { status: 404 });
  }

  async run(call: ProviderCall): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    void call.cancelled().then(
      (aborted) => {
        if (aborted) controller.abort();
      },
      () => controller.abort(),
    );
    try {
      const api: ProviderStreams = await adapters[call.adapter](call.settings);
      signal.throwIfAborted();
      const options: StreamOptions = { ...call.options, signal };
      const { transport } = call;
      if (transport) options.fetch = (input, init) => transport(new Request(input, { ...init, signal: null }));
      // Google puts a non-serializable signal inside its payload. Keep it local across the hook.
      const { onPayload } = call.options;
      if (onPayload && (call.adapter === 'google-generative-ai' || call.adapter === 'google-vertex')) {
        options.onPayload = async (payload, model) => {
          const params = payload as { config: { abortSignal?: AbortSignal } };
          delete params.config.abortSignal;
          const next = (await onPayload(params, model)) as typeof params | undefined;
          const result = next ?? params;
          result.config.abortSignal = signal;
          return result;
        };
      }
      for await (const event of api[call.method](call.model, call.context, options)) {
        await call.emit(event);
        if (event.type === 'done' || event.type === 'error') return;
      }
      throw new Error('Provider stream ended without a result');
    } finally {
      controller.abort();
    }
  }
}
