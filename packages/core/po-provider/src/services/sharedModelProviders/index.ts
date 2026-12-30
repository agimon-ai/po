import { createAssistantMessageEventStream, type Models } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

import { BUILTIN_MODEL_ADDITIONS, type BuiltinModelAddition } from '../../schemas/modelSettings';
import type { SharedModelCall, SharedModelProvider } from '../../schemas/sharedModels';
import { modelGatewayOptions } from '../modelGatewayJson';
import { createModelGatewayDecoder, failedAssistantMessage } from '../modelGatewayPi';

/** The part of a Pi model runtime that registering shared providers needs. */
export type SharedProviderRuntime = Pick<Models, 'getAllModels'> &
  Pick<ModelRuntime, 'getRegisteredNativeProvider' | 'registerProvider'>;

type ProviderModels = NonNullable<Parameters<ModelRuntime['registerProvider']>[1]['models']>;

// Only containers need isolation across the provider boundary. A structured clone
// also copies the multi-megabyte immutable strings inside the wire JSON.
function detachContext(value: SharedModelCall['context']): SharedModelCall['context'] {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(detachContext);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, detachContext(item)]));
}

/** Registers shared providers as Pi providers that decode their wire events, skipping ids already taken. */
export function registerSharedModelProviders(
  runtime: SharedProviderRuntime,
  providers: readonly SharedModelProvider[],
): void {
  for (const provider of providers) {
    if (runtime.getAllModels(provider.id).length || runtime.getRegisteredNativeProvider(provider.id)) continue;
    runtime.registerProvider(provider.id, {
      name: provider.name,
      api: 'openai-completions',
      apiKey: 'po-gateway',
      // Pi requires a base URL for custom model metadata. Calls only go through `provider.stream`.
      baseUrl: 'https://po-gateway.invalid',
      // Catalog JSON is validated by its source; Pi checks the model fields when it registers them.
      models: provider.models.map(
        (model) => ({ ...model, type: 'chat', api: 'openai-completions' }) as unknown as ProviderModels[number],
      ),
      streamSimple(model, context, options) {
        const output = createAssistantMessageEventStream();
        const decode = createModelGatewayDecoder();
        let ended = false;
        // One terminal event per call, whatever the provider does after it.
        const push = (event: Parameters<typeof output.push>[0]) => {
          if (ended) return;
          output.push(event);
          if (event.type === 'done' || event.type === 'error') ended = true;
        };
        void (async () => {
          try {
            const call: SharedModelCall = {
              model: model.id,
              // A detached copy, so the provider never shares the session's live context.
              context: detachContext(context as unknown as SharedModelCall['context']),
              options: modelGatewayOptions(options),
              ...(options?.signal ? { signal: options.signal } : {}),
            };
            const guard = (options as { poBeforeSend?: () => Promise<() => void> } | undefined)?.poBeforeSend;
            if (guard) {
              const check = await guard();
              options?.signal?.throwIfAborted();
              check();
            }
            for await (const wire of provider.stream(call)) {
              push(decode(wire));
              if (ended) return;
            }
            throw new Error(`${provider.name} ended before a terminal event.`);
          } catch (error) {
            const reason = options?.signal?.aborted ? 'aborted' : 'error';
            push({
              type: 'error',
              reason,
              error: failedAssistantMessage(
                { api: model.api, provider: model.provider, model: model.id },
                reason,
                error instanceof Error ? error.message : String(error),
              ),
            });
          } finally {
            output.end();
          }
        })();
        return output;
      },
    });
  }
}

type BuiltinAdditionRuntime = Pick<Models, 'getAllModels'> & Pick<ModelRuntime, 'registerProvider'>;

/** Registers newly released built-in models by cloning their predecessor when pi-ai does not list them yet. */
export function registerBuiltinModelAdditions(
  runtime: BuiltinAdditionRuntime,
  additions: readonly BuiltinModelAddition[] = BUILTIN_MODEL_ADDITIONS,
): void {
  if (typeof runtime.getAllModels !== 'function' || typeof runtime.registerProvider !== 'function') return;
  const byProvider = new Map<string, BuiltinModelAddition[]>();
  for (const addition of additions) {
    const list = byProvider.get(addition.providerId) ?? [];
    list.push(addition);
    byProvider.set(addition.providerId, list);
  }
  for (const [providerId, entries] of byProvider) {
    const existing = runtime.getAllModels(providerId);
    if (existing.length === 0) continue;
    const added: ProviderModels[number][] = [];
    for (const entry of entries) {
      if (existing.some((model) => model.id === entry.id)) continue;
      const base = existing.find((model) => model.id === entry.baseModelId);
      if (!base) continue;
      added.push({ ...base, id: entry.id, name: entry.name } as unknown as ProviderModels[number]);
    }
    if (added.length === 0) continue;
    runtime.registerProvider(providerId, {
      models: [...(existing as unknown as ProviderModels), ...added],
    });
  }
}

export interface HostProviderRuntimeOptions {
  readonly authPath: string;
  readonly modelsPath: string;
  /** Adds auth providers and extension providers once the runtime exists, before anyone reads it. */
  readonly register?: (runtime: ModelRuntime) => void | Promise<void>;
}

/** Machine-owned credentials and providers from injected paths and loaders. */
export async function createHostProviderRuntime(options: HostProviderRuntimeOptions): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({ authPath: options.authPath, modelsPath: options.modelsPath });
  registerBuiltinModelAdditions(runtime);
  await options.register?.(runtime);
  return runtime;
}
