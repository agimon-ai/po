import { jsonBytes, MODEL_GATEWAY_ERROR_EVENT, modelGatewayOptions } from '@agimon-ai/po-provider';
import { createModelGatewayEncoder } from '@agimon-ai/po-provider/wire';
import type { AssistantMessageEvent, Context } from '@earendil-works/pi-ai';
import { Effect, Option, Semaphore } from 'effect';
import { Check } from 'typebox/value';

import {
  MODEL_GATEWAY_DEFAULT_CAPS,
  MODEL_GATEWAY_HOST_UPSTREAM,
  MODEL_GATEWAY_ITERATOR_CLEANUP_MS,
} from '../../constants/modelGateway';
import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import { ModelGatewayRequestSchema, type ModelGatewayCatalog } from '../../schemas/modelGateway';
import { codexTransport } from '../modelDispatch/codexTransport';
import type {
  ModelGatewayAdmission,
  ModelGatewayExecutionOptions,
  ModelGatewayExecutorCaps,
  ModelGatewayExecutorOptions,
  ModelGatewayUpstreamLimit,
  ModelGatewayUpstreamLimitOptions,
  ModelGatewayUpstreamPermit,
} from './type';

const CANCELLED = 'The model call was cancelled.';

/**
 * The host process's cap on upstream model calls: one semaphore every container's gateway shares, a bounded number
 * of waiters and an acquisition deadline, so a burst is refused clearly instead of queueing without end.
 */
export function createModelGatewayUpstreamLimit(
  options: ModelGatewayUpstreamLimitOptions = MODEL_GATEWAY_HOST_UPSTREAM,
): ModelGatewayUpstreamLimit {
  const semaphore = Semaphore.makeUnsafe(options.permits);
  const busy = `The host is already running its limit of ${options.permits} model calls. Try again shortly.`;
  let waiting = 0;
  return {
    async acquire(signal) {
      if (signal.aborted) return { refusal: CANCELLED };
      if (waiting >= options.maxWaiters) return { refusal: busy };
      waiting += 1;
      let took: Option.Option<number>;
      try {
        took = await runPoBoundaryPromise(semaphore.take(1).pipe(Effect.timeoutOption(options.acquireTimeoutMs)), {
          signal,
        }).catch(() => Option.none());
      } finally {
        waiting -= 1;
      }
      if (Option.isNone(took)) return { refusal: signal.aborted ? CANCELLED : busy };
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          void runPoBoundaryPromise(semaphore.release(1));
        },
      };
    },
  };
}

let hostLimit: ModelGatewayUpstreamLimit | undefined;

/** The one upstream limit of this host process, shared by every container gateway and lender running in it. */
export function hostModelGatewayUpstreamLimit(): ModelGatewayUpstreamLimit {
  return (hostLimit ??= createModelGatewayUpstreamLimit());
}

/** A catalogue entry without headers or URL credentials. */
function catalogueModel(model: object): ModelGatewayCatalog['models'][number] {
  const { headers: _headers, baseUrl, ...rest } = model as Record<string, unknown>;
  let safeBaseUrl = '';
  if (typeof baseUrl === 'string' && baseUrl !== '') {
    try {
      const url = new URL(baseUrl);
      safeBaseUrl = `${url.origin}${url.pathname}`;
    } catch {
      // A non-URL could hide credentials, so omit it.
      safeBaseUrl = '';
    }
  }
  return JSON.parse(JSON.stringify({ ...rest, baseUrl: safeBaseUrl })) as ModelGatewayCatalog['models'][number];
}

/** Shared host-side catalogue, admission budget and provider execution, independent of transport. */
export function createModelGatewayExecutor(options: ModelGatewayExecutorOptions) {
  const { modelRuntime, upstreamLimit } = options;
  const caps: ModelGatewayExecutorCaps = { ...MODEL_GATEWAY_DEFAULT_CAPS, ...options.caps };
  const notice = options.onNotice ?? (() => undefined);
  const starts: object[] = [];
  const times = new Map<object, number>();
  let running = 0;
  const tooLarge = `The model request is larger than the host allows (${caps.maxRequestBytes} bytes).`;

  const buildCatalog = async (): Promise<Omit<ModelGatewayCatalog, 'revision'>> => {
    const available = await modelRuntime.getAvailable();
    const all = modelRuntime.getAllModels();
    const named = new Map(modelRuntime.getProviders().map((provider) => [provider.id, provider.name]));
    const ids = [...new Set([...named.keys(), ...all.map((model) => model.provider)])].sort();
    const error = modelRuntime.getError?.();
    const defaultModel = await options.defaultModel?.();
    return {
      models: all.map(catalogueModel),
      available: available
        .filter((model) => modelRuntime.hasConfiguredAuth(model.provider))
        .map((model) => `${model.provider}/${model.id}`),
      providers: ids.map((id) => ({
        id,
        name: named.get(id) ?? id,
        configured: modelRuntime.hasConfiguredAuth(id),
        subscription: modelRuntime.isUsingSubscription(id),
        oauth: modelRuntime.isUsingOAuth?.(id) ?? false,
      })),
      ...(defaultModel === undefined ? {} : { defaultModel }),
      limits: { maxRequestBytes: caps.maxRequestBytes, maxConcurrentStreams: caps.maxConcurrentStreams },
      ...(error === undefined ? {} : { error }),
    };
  };

  const reserve = (bytes: number): { refusal: string } | { release: (refused?: boolean) => void } => {
    if (bytes > caps.maxRequestBytes) return { refusal: tooLarge };
    if (running >= caps.maxConcurrentStreams)
      return { refusal: `The host runs at most ${caps.maxConcurrentStreams} model calls at once for this workspace.` };
    const now = Date.now();
    while (starts.length > 0 && times.get(starts[0]!)! <= now - caps.rateLimit.windowMs) times.delete(starts.shift()!);
    if (starts.length >= caps.rateLimit.calls)
      return {
        refusal: `This workspace started more than ${caps.rateLimit.calls} model calls in ${Math.round(caps.rateLimit.windowMs / 1000)} seconds. Wait, then try again.`,
      };
    const token = {};
    starts.push(token);
    times.set(token, now);
    running += 1;
    let released = false;
    return {
      release(refused = false) {
        if (released) return;
        released = true;
        running -= 1;
        if (refused) {
          const index = starts.indexOf(token);
          if (index >= 0) starts.splice(index, 1);
          times.delete(token);
        }
      },
    };
  };

  const admit = (request: unknown): ModelGatewayAdmission => {
    if (!Check(ModelGatewayRequestSchema, request)) return { refusal: 'The model request is malformed.' };
    if (jsonBytes(request) > caps.maxRequestBytes) return { refusal: tooLarge };
    const { provider, id } = request.model;
    const model = modelRuntime.getModel(provider, id);
    if (model === undefined) return { refusal: `The host has no model ${provider}/${id}.` };
    if (!modelRuntime.hasConfiguredAuth(provider)) return { refusal: `The host is not signed in to ${provider}.` };
    return { model, request };
  };

  /**
   * Stops the provider's iterator once and gives the upstream permit back when it settles. A provider that ignores
   * the abort and never settles keeps its permit (quarantined) so the host never runs more upstream calls than its
   * cap; the caller has already been answered.
   */
  const closeUpstream = async (
    iterator: AsyncIterator<AssistantMessageEvent> | undefined,
    permit: ModelGatewayUpstreamPermit | undefined,
  ): Promise<void> => {
    if (iterator?.return === undefined) {
      permit?.release();
      return;
    }
    const closing = Promise.resolve()
      .then(() => iterator.return?.())
      .then(
        () => true,
        () => true,
      );
    const settled = await runPoBoundaryPromise(
      Effect.promise(() => closing).pipe(
        Effect.raceFirst(
          Effect.callback<false>((resume) => {
            const timer = setTimeout(
              () => resume(Effect.succeed(false)),
              caps.iteratorCleanupMs ?? MODEL_GATEWAY_ITERATOR_CLEANUP_MS,
            );
            return Effect.sync(() => clearTimeout(timer));
          }),
        ),
      ),
    );
    if (settled) {
      permit?.release();
      return;
    }
    notice('A model provider did not stop after its call was aborted; its upstream slot stays held until it does.');
    void closing.then(() => permit?.release());
  };

  type Accepted = Exclude<ModelGatewayAdmission, { refusal: string }>;
  const start = ({ request, model }: Accepted, execution: ModelGatewayExecutionOptions, signal: AbortSignal) => {
    const requestOptions = codexTransport(model, request.context, {
      ...modelGatewayOptions(request.options),
      ...execution.trustedOptions,
      signal,
    });
    const context = request.context as unknown as Context;
    const source =
      request.op === 'stream'
        ? modelRuntime.stream(model, context, requestOptions)
        : modelRuntime.streamSimple(model, context, requestOptions);
    return source[Symbol.asyncIterator]();
  };

  const execute: (admitted: Accepted, execution: ModelGatewayExecutionOptions) => Promise<void> = async (
    admitted: Accepted | undefined,
    execution: ModelGatewayExecutionOptions,
  ): Promise<void> => {
    const controller = new AbortController();
    const abort = () => controller.abort(execution.signal.reason);
    execution.signal.addEventListener('abort', abort, { once: true });
    if (execution.signal.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const aborted = Effect.callback<never, PoBoundaryFailure>((resume) => {
      const onAbort = () => resume(Effect.fail(poBoundaryFailure(controller.signal.reason)));
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener('abort', onAbort, { once: true });
      return Effect.sync(() => controller.signal.removeEventListener('abort', onAbort));
    });
    const raceAbort = <T>(work: () => Promise<T>): Promise<T> =>
      runPoBoundaryPromise(Effect.tryPromise({ try: work, catch: poBoundaryFailure }).pipe(Effect.raceFirst(aborted)));
    let bytes = 0;
    let terminal = false;
    let permit: ModelGatewayUpstreamPermit | undefined;
    // Unset once the provider ended the iteration itself: nothing is left to close.
    let iterator: AsyncIterator<AssistantMessageEvent> | undefined;

    try {
      if (!admitted || controller.signal.aborted) return;
      if (caps.maxLifetimeMs !== undefined)
        timer = setTimeout(
          () => controller.abort(new Error(`The model call exceeded its lifetime limit (${caps.maxLifetimeMs} ms).`)),
          caps.maxLifetimeMs,
        );
      await raceAbort(() => Promise.resolve(execution.authorize?.(admitted!.request)));
      if (controller.signal.aborted) return;
      if (upstreamLimit !== undefined) {
        const acquired = await upstreamLimit.acquire(controller.signal);
        if ('refusal' in acquired) {
          if (controller.signal.aborted) return;
          throw new Error(acquired.refusal);
        }
        permit = acquired;
        if (controller.signal.aborted) return;
      }
      // Keep only the iterator during backpressure, not the full admitted prompt.
      iterator = start(admitted, execution, controller.signal);
      admitted = undefined;
      const encode = createModelGatewayEncoder();
      while (!controller.signal.aborted) {
        const next = await raceAbort(() => iterator!.next());
        if (next.done) {
          iterator = undefined;
          break;
        }
        const event = encode(next.value);
        bytes += jsonBytes(event);
        if (caps.maxResponseBytes !== undefined && bytes > caps.maxResponseBytes)
          throw new Error(`The model answer exceeded its response limit (${caps.maxResponseBytes} bytes).`);
        await raceAbort(() => Promise.resolve(execution.emit(event)));
        if (next.value.type === 'done' || next.value.type === 'error') {
          terminal = true;
          break;
        }
      }
      if (!terminal && !controller.signal.aborted)
        await execution.emit({
          type: MODEL_GATEWAY_ERROR_EVENT,
          message: 'The provider ended the answer without a result.',
        });
    } catch (error) {
      admitted = undefined;
      controller.abort(error instanceof Error ? error : new Error(String(error)));
      if (!execution.signal.aborted)
        await execution.emit({
          type: MODEL_GATEWAY_ERROR_EVENT,
          message: error instanceof Error ? error.message : String(error),
        });
    } finally {
      clearTimeout(timer);
      controller.abort(new Error('delivered'));
      execution.signal.removeEventListener('abort', abort);
      // The caller is answered; a provider slow to stop must not hold its answer open.
      void closeUpstream(iterator, permit);
    }
  };
  return { buildCatalog, reserve, admit, execute };
}
