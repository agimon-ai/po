import { jsonBytes, MODEL_GATEWAY_ERROR_EVENT, modelGatewayOptions } from '@agimon-ai/po-provider';
import { createModelGatewayDecoder, failedAssistantMessage } from '@agimon-ai/po-provider/wire';
import {
  createAssistantMessageEventStream,
  type AnyModel,
  type Api,
  type AssistantImages,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type ClassifierResult,
  type Context,
  type Model,
  type ModelType,
  type ModelTypeMap,
  type Provider,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';

import { MODEL_GATEWAY_CATALOG_TIMEOUT_MS, MODEL_GATEWAY_FRAME_TYPE } from '../../constants/modelGateway';
import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { PoSessionSetupError } from '../../dataTypes/headlessErrors';
import { ModelGatewayError } from '../../dataTypes/ModelGatewayError';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import type { PoHubChannelHost } from '../../schemas/hubChannel';
import {
  MODEL_GATEWAY_METHODS,
  type ModelGatewayCatalog,
  type ModelGatewayChannelPayload,
  type ModelGatewayOp,
  type ModelGatewayPending,
  type ModelGatewayRequest,
  type ModelGatewayWireEvent,
} from '../../schemas/modelGateway';
import type { PoPluginCaller } from '../../schemas/pluginProtocol';
import type { PoModelRuntime } from '../../systems/main/types/headlessSessionHost';
import { createNodeModelDependencies } from '../nodeModelDependencies';
import { take, takeChunk } from './chunks';
import { snapshot } from './snapshot';
import type { ModelGatewayContainer, ModelGatewayContainerOptions } from './type';

const CREDENTIALS_ON_HOST =
  'Credentials stay on the host in a contained workspace, so this server cannot read or change them.';
const PROVIDER_REFUSED =
  'Provider registration is refused in a contained workspace: model calls run on the host, through its providers.';
const NOT_ATTACHED = 'The host model gateway is not connected, so this model call cannot run.';
const LINK_CLOSED = 'The link to the host closed, so this model call was cancelled.';
const REATTACHED = 'The host model gateway attached again, so this model call was cancelled.';
const NOT_GATEWAY = 'This connection is not the attached model gateway.';
const UNKNOWN_STREAM = 'unknown stream';
const ABORTED = 'The model call was aborted.';

interface GatewayStream {
  readonly id: string;
  readonly pending: ModelGatewayPending;
  /** The request until the host takes it; dropped then, so a stream holds it once. */
  request: ModelGatewayRequest | undefined;
  transfer?: { source: Generator<string>; seq: number; remaining: number };
  readonly output: AssistantMessageEventStream;
  readonly decode: (event: ModelGatewayWireEvent) => AssistantMessageEvent;
  readonly model: Model<Api>;
  next: number;
  partial?: AssistantMessage;
  failure?: ModelGatewayError;
  release?: () => void;
}

interface OpenedCall {
  readonly stream: AssistantMessageEventStream;
  failure(): ModelGatewayError | undefined;
}

const key = (provider: string, id: string): string => `${provider}/${id}`;
const isChat = (model: AnyModel): model is Model<Api> => model.type === undefined || model.type === 'chat';
const ofType = (model: AnyModel, type: ModelType): boolean => (type === 'chat' ? isChat(model) : model.type === type);

/**
 * Installs the container side of the model gateway on a contained server's hub.
 *
 * Calls are published on the global `model_gateway` channel as metadata; the attached host takes each request once,
 * runs it through its own model runtime, with its own credentials, and pushes the events back in sequenced batches. `before_provider_request`
 * hooks (`onPayload`) and other request callbacks cannot cross the link, so they do not run for a contained session.
 */
export function createModelGatewayContainer(options: ModelGatewayContainerOptions): ModelGatewayContainer {
  const timeoutMs = options.catalogTimeoutMs ?? MODEL_GATEWAY_CATALOG_TIMEOUT_MS;
  const streams = new Map<string, GatewayStream>();
  const catalogWaiters = new Set<() => void>();
  let catalog: ModelGatewayCatalog | undefined;
  let attached: string | undefined;
  let channelHost: PoHubChannelHost | undefined;
  let disposed = false;

  const payload = (): ModelGatewayChannelPayload => ({ pending: [...streams.values()].map(({ pending }) => pending) });
  const publish = (): void => {
    if (channelHost === undefined) return;
    const current = payload();
    for (const scope of channelHost.sessions()) channelHost.publish(scope.sessionId, current);
  };

  const remove = (stream: GatewayStream): void => {
    if (streams.get(stream.id) !== stream) return;
    streams.delete(stream.id);
    stream.request = undefined;
    stream.transfer = undefined;
    stream.release?.();
    publish();
  };
  const fail = (stream: GatewayStream, stopReason: 'error' | 'aborted', message: string): void => {
    if (streams.get(stream.id) !== stream) return;
    // A caller's own abort ends like a Pi call it aborted: an `aborted` message, not a gateway failure.
    if (stopReason === 'error') stream.failure = new ModelGatewayError({ message });
    stream.output.push({
      type: 'error',
      reason: stopReason,
      error: failedAssistantMessage(
        {
          ...stream.partial,
          api: stream.model.api,
          provider: stream.model.provider,
          model: stream.model.id,
        },
        stopReason,
        message,
      ),
    });
    stream.output.end();
    remove(stream);
  };
  const failAll = (message: string): void => {
    for (const stream of streams.values()) fail(stream, 'error', message);
  };

  const refused = (model: Model<Api>, message: string): OpenedCall => {
    const stream = createAssistantMessageEventStream();
    const failure = new ModelGatewayError({ message });
    stream.push({
      type: 'error',
      reason: 'error',
      error: failedAssistantMessage({ api: model.api, provider: model.provider, model: model.id }, 'error', message),
    });
    stream.end();
    return { stream, failure: () => failure };
  };

  const open = (op: ModelGatewayOp, model: Model<Api>, context: Context, requestOptions: unknown): OpenedCall => {
    if (disposed) return refused(model, 'The model gateway is closed.');
    if (catalog === undefined) return refused(model, 'The host has not sent its model catalogue yet.');
    if (attached === undefined) return refused(model, NOT_ATTACHED);
    if (!catalog.models.some((item) => item.provider === model.provider && item.id === model.id))
      return refused(model, `The host has no model ${key(model.provider, model.id)}.`);
    const signal = (requestOptions as { signal?: unknown } | undefined)?.signal;
    if (signal instanceof AbortSignal && signal.aborted) {
      const stream = createAssistantMessageEventStream();
      stream.push({
        type: 'error',
        reason: 'aborted',
        error: failedAssistantMessage(
          { api: model.api, provider: model.provider, model: model.id },
          'aborted',
          ABORTED,
        ),
      });
      stream.end();
      return { stream, failure: () => undefined };
    }
    const request: ModelGatewayRequest = {
      op,
      model: { provider: model.provider, id: model.id },
      context: snapshot(context) as ModelGatewayRequest['context'],
      options: modelGatewayOptions(requestOptions),
    };
    const bytes = jsonBytes(request);
    if (bytes > catalog.limits.maxRequestBytes)
      return refused(
        model,
        `This model request is ${bytes} bytes; the host takes at most ${catalog.limits.maxRequestBytes}.`,
      );
    if (streams.size >= catalog.limits.maxConcurrentStreams)
      return refused(
        model,
        `This workspace already has ${streams.size} model calls running, the most the host allows at once.`,
      );
    const id = crypto.randomUUID();
    const sessionId = request.options.sessionId;
    const stream: GatewayStream = {
      id,
      pending: { streamId: id, ...(typeof sessionId === 'string' ? { sessionId } : {}), bytes },
      request,
      output: createAssistantMessageEventStream(),
      decode: createModelGatewayDecoder(),
      model,
      next: 0,
    };
    streams.set(id, stream);
    if (signal instanceof AbortSignal) {
      const abort = (): void => fail(stream, 'aborted', ABORTED);
      signal.addEventListener('abort', abort, { once: true });
      stream.release = () => signal.removeEventListener('abort', abort);
    }
    publish();
    return { stream: stream.output, failure: () => stream.failure };
  };

  const complete = async (call: OpenedCall): Promise<AssistantMessage> => {
    const message = await call.stream.result();
    const failure = call.failure();
    if (failure !== undefined) throw failure;
    return message;
  };

  const requireGateway = (caller: PoPluginCaller): void => {
    if (caller.connectionId === undefined || caller.connectionId !== attached)
      throw new ModelGatewayError({ message: NOT_GATEWAY });
  };

  const pendingStream = (input: { streamId: string }, caller: PoPluginCaller) => {
    requireGateway(caller);
    const stream = streams.get(input.streamId);
    if (stream === undefined)
      throw new ModelGatewayError({ message: `The model gateway has no stream ${input.streamId}.` });
    return stream;
  };

  const push = (
    input: { streamId: string; seq: number; events: ModelGatewayWireEvent[] },
    caller: PoPluginCaller,
  ): { next: number; cancelled?: string } => {
    if (caller.connectionId === undefined || caller.connectionId !== attached)
      return { next: 0, cancelled: NOT_GATEWAY };
    const stream = streams.get(input.streamId);
    if (stream === undefined) return { next: 0, cancelled: UNKNOWN_STREAM };
    // A gap: a batch was lost on the way. The host resends from what this side has.
    if (input.seq > stream.next) return { next: stream.next };
    for (const wire of input.events.slice(stream.next - input.seq)) {
      stream.next += 1;
      if (wire.type === MODEL_GATEWAY_ERROR_EVENT) {
        fail(stream, 'error', typeof wire.message === 'string' ? wire.message : 'The host refused the model call.');
        return { next: stream.next };
      }
      let event: AssistantMessageEvent;
      try {
        event = stream.decode(wire);
      } catch (error) {
        fail(stream, 'error', `The host sent an unreadable model event: ${(error as Error).message}`);
        return { next: stream.next, cancelled: 'unreadable event' };
      }
      if ('partial' in event) stream.partial = event.partial;
      stream.output.push(event);
      if (event.type === 'done' || event.type === 'error') {
        stream.output.end();
        remove(stream);
        return { next: stream.next };
      }
    }
    return { next: stream.next };
  };

  const unregister = [
    options.hub.registerChannel(
      {
        frameType: MODEL_GATEWAY_FRAME_TYPE,
        start(host) {
          channelHost = host;
          return {
            payloadFor: () => payload(),
            close: () => {
              if (channelHost === host) channelHost = undefined;
            },
          };
        },
        disconnected({ connectionId }) {
          if (connectionId !== attached) return;
          attached = undefined;
          failAll(LINK_CLOSED);
        },
      },
      { scope: 'host' },
    ),
    options.hub.pluginRegistry.register({ scope: 'host' }, MODEL_GATEWAY_METHODS.attach, (_input, caller) => {
      if (caller.connectionId === undefined)
        throw new ModelGatewayError({ message: 'The model gateway needs a connection.' });
      // Every call in flight belonged to the connection that attached before, or to a host that restarted.
      failAll(REATTACHED);
      attached = caller.connectionId;
      return { ok: true, requestChunks: 1 as const };
    }),
    options.hub.pluginRegistry.register({ scope: 'host' }, MODEL_GATEWAY_METHODS.take, (input, caller) =>
      take(pendingStream(input, caller)),
    ),
    options.hub.pluginRegistry.register({ scope: 'host' }, MODEL_GATEWAY_METHODS.takeChunk, (input, caller) =>
      takeChunk(pendingStream(input, caller), input.seq),
    ),
    options.hub.pluginRegistry.register({ scope: 'host' }, MODEL_GATEWAY_METHODS.push, (input, caller) =>
      push(input as { streamId: string; seq: number; events: ModelGatewayWireEvent[] }, caller),
    ),
    options.hub.pluginRegistry.register({ scope: 'host' }, MODEL_GATEWAY_METHODS.cancel, (input, caller) => {
      requireGateway(caller);
      const stream = streams.get(input.streamId);
      if (stream === undefined) return { ok: false };
      fail(stream, 'error', `The host cancelled the model call: ${input.reason}`);
      return { ok: true };
    }),
    options.hub.pluginRegistry.register({ scope: 'host' }, MODEL_GATEWAY_METHODS.setCatalog, (input, caller) => {
      requireGateway(caller);
      if (catalog !== undefined && input.revision < catalog.revision) return { ok: false };
      catalog = input;
      for (const wake of catalogWaiters) wake();
      return { ok: true };
    }),
  ];

  const models = (): readonly AnyModel[] => (catalog?.models ?? []) as unknown as readonly AnyModel[];
  const provider = (id: string) => catalog?.providers.find((item) => item.id === id);
  const available = (): readonly Model<Api>[] => {
    const keys = new Set(catalog?.available ?? []);
    return models().filter((model): model is Model<Api> => isChat(model) && keys.has(key(model.provider, model.id)));
  };
  const byProvider = <T extends AnyModel>(list: readonly T[], providerId?: string): readonly T[] =>
    providerId === undefined ? list : list.filter((model) => model.provider === providerId);
  const refuse = (message: string): never => {
    throw new ModelGatewayError({ message });
  };
  const syntheticProvider = (id: string): Provider | undefined => {
    const entry = provider(id);
    if (entry === undefined) return undefined;
    return {
      id: entry.id,
      name: entry.name,
      auth: {},
      getModels: () => byProvider(models(), id).filter(isChat),
      getAllModels: () => byProvider(models(), id),
      stream: (model: Model<Api>, context: Context, requestOptions?: unknown) =>
        open('stream', model, context, requestOptions).stream,
      streamSimple: (model: Model<Api>, context: Context, requestOptions?: unknown) =>
        open('streamSimple', model, context, requestOptions).stream,
    } as unknown as Provider;
  };
  const deferredRefused = (model: Model<Api>): AssistantMessageEventStream =>
    refused(model, 'Deferred model responses are not available in a contained workspace.').stream;

  const modelRuntime = {
    getProviders: () =>
      (catalog?.providers ?? []).map(({ id }) => syntheticProvider(id)).filter((item) => item !== undefined),
    getProvider: (id: string) => syntheticProvider(id),
    getModels: (providerId?: string) => byProvider(models(), providerId).filter(isChat),
    getModel: (providerId: string, modelId: string) =>
      models().find(
        (model): model is Model<Api> => isChat(model) && model.provider === providerId && model.id === modelId,
      ),
    getModelsOfType: <TType extends ModelType>(type: TType, providerId?: string) =>
      byProvider(models(), providerId).filter((model) =>
        ofType(model, type),
      ) as unknown as readonly ModelTypeMap[TType][],
    getModelOfType: <TType extends ModelType>(type: TType, providerId: string, modelId: string) =>
      models().find(
        (model) => ofType(model, type) && model.provider === providerId && model.id === modelId,
      ) as unknown as ModelTypeMap[TType] | undefined,
    getAllModels: (providerId?: string) => byProvider(models(), providerId),
    // The host refreshes its own catalogues and publishes the result.
    refresh: async () => ({ aborted: false, errors: new Map<string, Error>() }),
    checkAuth: async (providerId: string) => {
      const entry = provider(providerId);
      return entry?.configured
        ? { type: entry.oauth ? ('oauth' as const) : ('api_key' as const), source: 'host' }
        : undefined;
    },
    getAvailable: async (providerId?: string) => byProvider(available(), providerId),
    getAvailableOfType: async <TType extends ModelType>(type: TType, providerId?: string) =>
      (type === 'chat'
        ? byProvider(available(), providerId)
        : byProvider(models(), providerId).filter(
            (model) => model.type === type && provider(model.provider)?.configured === true,
          )) as unknown as readonly ModelTypeMap[TType][],
    getAllAvailable: async (providerId?: string) =>
      byProvider(models(), providerId).filter((model) =>
        isChat(model)
          ? (catalog?.available ?? []).includes(key(model.provider, model.id))
          : provider(model.provider)?.configured === true,
      ),
    getAvailableSnapshot: () => available(),
    getError: () => catalog?.error,
    getAuth: async () => refuse(CREDENTIALS_ON_HOST),
    login: async () => refuse(CREDENTIALS_ON_HOST),
    logout: async () => refuse(CREDENTIALS_ON_HOST),
    setRuntimeApiKey: async () => refuse(CREDENTIALS_ON_HOST),
    removeRuntimeApiKey: async () => refuse(CREDENTIALS_ON_HOST),
    listCredentials: async () => [],
    hasConfiguredAuth: (providerId: string) => provider(providerId)?.configured === true,
    // A subscription gates features that read the credential in process (ChatGPT image generation and web search
    // ask `isUsingSubscription('openai-codex')`). The credential stays on the host, so none of them can run here.
    isUsingSubscription: () => false,
    isUsingOAuth: (providerId: string) => provider(providerId)?.oauth === true,
    getProviderAuthStatus: (providerId: string) =>
      provider(providerId)?.configured === true ? { configured: true, label: 'host' } : { configured: false },
    getRegisteredNativeProvider: () => undefined,
    getRegisteredProviderConfig: () => undefined,
    getRegisteredProviderIds: () => [],
    getCompatibilityRequestConfig: () => refuse(CREDENTIALS_ON_HOST),
    registerProvider: () => refuse(PROVIDER_REFUSED),
    registerNativeProvider: () => refuse(PROVIDER_REFUSED),
    unregisterProvider: () => refuse(PROVIDER_REFUSED),
    registerVirtualModel: () => refuse(PROVIDER_REFUSED),
    unregisterVirtualModel: () => refuse(PROVIDER_REFUSED),
    stream: (model: Model<Api>, context: Context, requestOptions?: unknown) =>
      open('stream', model, context, requestOptions).stream,
    streamSimple: (model: Model<Api>, context: Context, requestOptions?: unknown) =>
      open('streamSimple', model, context, requestOptions).stream,
    complete: async (model: Model<Api>, context: Context, requestOptions?: unknown) =>
      complete(open('stream', model, context, requestOptions)),
    completeSimple: async (model: Model<Api>, context: Context, requestOptions?: unknown) =>
      complete(open('streamSimple', model, context, requestOptions)),
    streamDeferred: (model: Model<Api>) => deferredRefused(model),
    fetchDeferred: async (model: Model<Api>) => deferredRefused(model).result(),
    cancelDeferred: async () => refuse('Deferred model responses are not available in a contained workspace.'),
    generateImages: async (model: AnyModel): Promise<AssistantImages> => ({
      api: model.api,
      provider: model.provider,
      model: model.id,
      output: [],
      stopReason: 'error',
      errorMessage: 'Image models are not available in a contained workspace.',
      timestamp: Date.now(),
    }),
    classify: async (model: AnyModel): Promise<ClassifierResult> => ({
      api: model.api,
      provider: model.provider,
      model: model.id,
      answers: {},
      stopReason: 'error',
      errorMessage: 'Classifier models are not available in a contained workspace.',
      timestamp: Date.now(),
    }),
  } as unknown as PoModelRuntime;

  const ready = (): Promise<void> => {
    if (catalog !== undefined) return Promise.resolve();
    if (disposed) return Promise.reject(new PoSessionSetupError({ message: 'The model gateway is closed.' }));
    return runPoBoundaryPromise(
      Effect.callback<void, PoBoundaryFailure>((resume) => {
        const fail = (message: string): void =>
          resume(Effect.fail(poBoundaryFailure(new PoSessionSetupError({ message }))));
        const wake = (): void => {
          clearTimeout(timer);
          catalogWaiters.delete(wake);
          if (catalog === undefined) fail('The model gateway closed before the host sent its model catalogue.');
          else resume(Effect.void);
        };
        const timer = setTimeout(() => {
          catalogWaiters.delete(wake);
          fail(
            `The host did not send its model catalogue within ${Math.round(timeoutMs / 1000)} seconds, so this ` +
              'contained session cannot start. Check that the host is connected to this workspace, then try again.',
          );
        }, timeoutMs);
        catalogWaiters.add(wake);
        return Effect.sync(() => {
          clearTimeout(timer);
          catalogWaiters.delete(wake);
        });
      }),
    );
  };

  return {
    modelRuntime,
    get catalog() {
      return catalog;
    },
    get attached() {
      return attached !== undefined;
    },
    pending: () => [...streams.keys()],
    ready,
    async modelDependencies(sessionOptions, piExtensionSupport) {
      await ready();
      // The stand-in answers every ModelRuntime member Pi's resolver and extension registry call. A fresh container
      // home has no settings, so the host's default model applies when the container's own settings resolve none.
      return createNodeModelDependencies(sessionOptions, {
        modelRuntime: modelRuntime as unknown as ModelRuntime,
        defaultModel: () => catalog?.defaultModel,
        ...(piExtensionSupport ? { piExtensionSupport } : {}),
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const release of unregister) release();
      failAll('The model gateway is closed.');
      for (const wake of catalogWaiters) wake();
      attached = undefined;
    },
  };
}
