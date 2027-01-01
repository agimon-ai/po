import type { Context } from '@agimon-ai/po-contract/context';
import { CODEX_PROVIDER_ID } from '@agimon-ai/po-provider';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type Models,
  type Message,
} from '@earendil-works/pi-ai';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';

import { reportTelemetryFailure } from '../serverTelemetry/observe';
import { codexTransport } from './codexTransport';
import type { ModelDispatchOptions } from './type';

export const CODEX_API = 'openai-codex-responses';
const ANTHROPIC_API = 'anthropic-messages';
/** The Models calls that reach a provider. Every other member passes through unchanged. */
const DISPATCH_METHODS: readonly string[] = Object.freeze([
  'stream',
  'complete',
  'streamSimple',
  'completeSimple',
  'streamDeferred',
  'fetchDeferred',
]);
/** Dispatch calls that send no tool declarations of their own. */
const COMPLETION_METHODS: readonly string[] = Object.freeze(['complete', 'completeSimple']);
/** Dispatch calls that return an event stream, which an abort must end. */
const STREAM_METHODS: readonly string[] = Object.freeze(['stream', 'streamSimple', 'streamDeferred']);
/** Anthropic content blocks that cannot carry a cache marker. */
const UNCACHEABLE_BLOCKS: readonly string[] = Object.freeze(['thinking', 'redacted_thinking']);

/** pi-ai's trailing effort marker: an empty system message that only carries `output_config`. */
function isEffortMarker(message: { role?: unknown; content?: unknown; output_config?: unknown }): boolean {
  return (
    message?.role === 'system' &&
    Array.isArray(message.content) &&
    message.content.length === 0 &&
    message.output_config !== undefined
  );
}

/**
 * Anthropic caches the conversation at a marker on the last message. When that message is the uncommitted tail, the
 * marker moves to the message before it, so the history is cached and the tail, which the next request drops, is not.
 * Effort markers pi-ai appends after the tail are skipped. A payload of any other shape is returned unchanged.
 */
export function cacheBeforeTail(payload: unknown, suffixCount = 1): unknown {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('messages' in payload) ||
    !Array.isArray(payload.messages) ||
    'anthropic_version' in payload ||
    !Number.isSafeInteger(suffixCount) ||
    suffixCount < 1
  )
    return payload;
  const messages = payload.messages as { role?: unknown; content?: unknown; output_config?: unknown }[];
  let end = messages.length;
  while (end && isEffortMarker(messages[end - 1]!)) end--;
  const start = end - suffixCount;
  if (
    start < 1 ||
    messages.slice(start, end).some((m) => m?.role !== 'system' || !Array.isArray(m.content) || !m.content.length)
  )
    return payload;
  const tail = messages[end - 1]!;
  const content = tail.content as Record<string, unknown>[];
  const marked = content.at(-1);
  if (
    marked?.type !== 'text' ||
    !marked.cache_control ||
    typeof marked.cache_control !== 'object' ||
    !('type' in marked.cache_control) ||
    marked.cache_control.type !== 'ephemeral'
  )
    return payload;
  const { cache_control: marker, ...unmarked } = marked;
  for (let i = start - 1; i >= 0; i--) {
    const previous = messages[i];
    if (!previous || !['assistant', 'user', 'system'].includes(String(previous.role))) return payload;
    if (isEffortMarker(previous)) continue;
    const blocks = typeof previous.content === 'string' ? [{ type: 'text', text: previous.content }] : previous.content;
    if (!Array.isArray(blocks) || !blocks.length) return payload;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j] as Record<string, unknown>;
      if (!block || block.cache_control) return payload;
      if (UNCACHEABLE_BLOCKS.includes(String(block.type))) continue;
      if (
        !['text', 'tool_use', 'tool_result', 'image', 'document'].includes(String(block.type)) ||
        (block.type === 'text' && (typeof block.text !== 'string' || !block.text.trim()))
      )
        return payload;
      const updated = messages.slice();
      const target = blocks.slice();
      target[j] = { ...block, cache_control: marker };
      updated[i] = { ...previous, content: target };
      updated[end - 1] = { ...tail, content: [...content.slice(0, -1), unmarked] };
      return { ...payload, messages: updated };
    }
  }
  return payload;
}

/**
 * Wraps Models so every provider call carries the lane's identity and Fast mode, and is refused while the lane cannot
 * dispatch. A lane conversation's call, told by its own provider identity, skips the main lane's guards and hooks.
 */
export function createModelDispatch(source: Models, options: ModelDispatchOptions): Models {
  const { state, laneProviderSessions, guardModelRequest, beforePayload, authorizeRequest, context, onModelOutcome } =
    options;
  return new Proxy(source, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (!DISPATCH_METHODS.includes(String(key))) return value.bind(target);
      return (...args: unknown[]) => {
        const requestOptions = args[2] as Record<string, unknown> | undefined;
        // A lane's generation sends its own conversation's provider identity; the main lane's guards are not its.
        const lane =
          key !== 'complete' && typeof requestOptions?.sessionId === 'string'
            ? laneProviderSessions.get(requestOptions.sessionId)
            : undefined;
        if (lane === null || lane?.retiring) throw new Error('Model dispatch unavailable for a detached lane');
        const { preparationFailure: failure, requests } = lane?.state ?? state;
        if (state.disposed || state.quarantined || failure)
          throw new Error('Model dispatch unavailable', { cause: failure });
        if (!lane) guardModelRequest?.(args[1]);
        const request = args[1] as { tools?: { name: string }[]; messages?: Message[] };
        if (
          !lane &&
          !COMPLETION_METHODS.includes(String(key)) &&
          (request?.tools?.some((t) => !state.activeNames.has(t.name)) ||
            getCurrentTools(request?.messages ?? []).some((t) => !state.activeNames.has(t.name)))
        )
          throw new Error('Model request contains disabled tools');
        // Only the public auxiliary completion API may override Po's persisted identity.
        const sessionId = lane
          ? requestOptions!.sessionId
          : key === 'complete'
            ? (requestOptions?.sessionId ?? state.sessionId)
            : state.sessionId;
        if (sessionId === undefined) throw new Error('Model dispatch unavailable before the session opens');
        const usePriority =
          state.fastMode &&
          (args[0] as Model<Api>).api === CODEX_API &&
          (args[0] as Model<Api>).provider === CODEX_PROVIDER_ID;
        const authorizePayload = authorizeRequest?.(String(key), request);
        const originalOnPayload = requestOptions?.onPayload;
        const binding = options.bindDispatch?.();
        const signal = requestOptions?.signal as AbortSignal | undefined;
        const session = state.sessionId;
        const activeNames = lane ? lane.state.activeNames : state.activeNames;
        const assertCurrent = () => {
          signal?.throwIfAborted();
          context.abortSignal?.throwIfAborted();
          const current = lane?.state ?? state;
          if (
            state.disposed ||
            state.quarantined ||
            state.sessionId !== session ||
            current.disposed ||
            current.quarantined ||
            current.preparationFailure ||
            (lane && (lane.retiring || typeof sessionId !== 'string' || laneProviderSessions.get(sessionId) !== lane))
          )
            throw new Error('Model dispatch unavailable');
          if (
            current.activeNames !== activeNames ||
            (activeNames &&
              !COMPLETION_METHODS.includes(String(key)) &&
              (request?.tools?.some((t) => !activeNames.has(t.name)) ||
                getCurrentTools(request?.messages ?? []).some((t) => !activeNames.has(t.name))))
          )
            throw new Error('Model request contains disabled tools');
          if (!lane) guardModelRequest?.(args[1]);
          binding?.verify();
          metadata?.verify?.();
        };
        const last = request?.messages?.at(-1);
        const metadata = last && requests.get(last);
        if (last && metadata) requests.delete(last);
        // Fail closed before even invoking an adapter. The wire boundary checks again after asynchronous work.
        metadata?.verify?.();
        const suffixCount = metadata?.suffixCount ?? 0;
        const observer = lane?.observePayload ?? options.observePayload;
        // Report only the failed operation: observer errors can contain private payloads.
        const observe = (payload: unknown, placement: string, resetReason?: string) => {
          if (!observer || typeof sessionId !== 'string') return;
          const retention = requestOptions?.cacheRetention;
          try {
            const { provider, id, api } = args[0] as Model<Api>;
            const result = observer({
              payload: structuredClone(payload),
              model: { provider, id, api },
              laneKind: lane ? 'child' : COMPLETION_METHODS.includes(String(key)) ? 'auxiliary' : 'main',
              conversationId: sessionId,
              cacheRetention:
                retention === 'none' || retention === 'short' || retention === 'long' ? retention : 'default',
              suffixCount:
                placement === 'bridge' ||
                !(args[0] as Model<'anthropic-messages'>).compat?.supportsMidConvoSystemMessages
                  ? 0
                  : suffixCount,
              placement,
              resetReason,
              contextFallback: metadata?.contextFallback,
            });
            void result?.catch(() => reportTelemetryFailure('model payload observation'));
          } catch {
            reportTelemetryFailure('model payload observation');
          }
        };
        // The caller's stream defaults also reach summaries. Only a prepared generation owns these fields.
        const defaults = requestOptions?.metadata as Record<string, unknown> | undefined;
        const { poUnstablePrompt: supplied, poEntryIndex: suppliedIndex, ...forwarded } = defaults ?? {};
        if (metadata?.poUnstablePrompt) forwarded.poUnstablePrompt = metadata.poUnstablePrompt;
        if (metadata?.poEntryIndex) forwarded.poEntryIndex = metadata.poEntryIndex;
        const hasMetadata =
          Boolean(metadata?.poUnstablePrompt || metadata?.poEntryIndex) ||
          supplied !== undefined ||
          suppliedIndex !== undefined;
        let dispatchCommitted = false;
        const commitDispatch = () => {
          if (dispatchCommitted) return;
          dispatchCommitted = true;
          binding?.onSend();
          if (!metadata?.onDispatch) return;
          try {
            metadata.onDispatch();
          } catch {
            reportTelemetryFailure('model dispatch commit');
          }
        };
        // Neither payload observation nor a previous attempt grants permission to send.
        // The transport runs the returned final check synchronously at its wire boundary.
        const poBeforeSend = async () => {
          assertCurrent();
          if (authorizePayload) await authorizePayload();
          if (binding) await binding.authorize();
          assertCurrent();
          return () => {
            assertCurrent();
            commitDispatch();
          };
        };
        let authorizeAtFetch = false;
        const dispatchOptions = {
          ...requestOptions,
          ...(hasMetadata ? { metadata: forwarded } : {}),
          sessionId,
          // Only this dispatch can attest the identity; never forward a caller-supplied token.
          poProviderSessionToken: lane
            ? lane.requestToken
            : sessionId === state.sessionId
              ? state.providerSessionToken
              : undefined,
          // Provider retries can reuse the payload without calling onPayload. Let the Harness retry with fresh admission.
          ...(authorizePayload || binding || metadata?.verify ? { maxRetries: 0, transport: 'sse' } : {}),
          poBeforeSend,
          ...(usePriority ? { serviceTier: 'priority' } : {}),
          onCacheObservation: (payload: unknown, reason?: string) => {
            observe(payload, 'bridge', reason);
          },
          onPayload: async (payload: unknown, model: Model<Api>) => {
            if (!lane) guardModelRequest?.(args[1]);
            const original =
              typeof originalOnPayload === 'function' ? await originalOnPayload(payload, model) : undefined;
            const transformed = original === undefined ? payload : original;
            const shaped =
              suffixCount &&
              model.api === ANTHROPIC_API &&
              (model as Model<'anthropic-messages'>).compat?.supportsMidConvoSystemMessages === true
                ? cacheBeforeTail(transformed, suffixCount)
                : transformed;
            const patch = lane ? undefined : await beforePayload?.({ payload: shaped, model }, context);
            const finalPayload = patch === undefined ? shaped : patch.payload;
            let wire = finalPayload;
            if (usePriority) {
              if (typeof finalPayload !== 'object' || finalPayload === null || Array.isArray(finalPayload))
                throw new Error('Invalid Codex request payload');
              wire = { ...finalPayload, service_tier: 'priority' };
            }
            if (!authorizeAtFetch) {
              const send = await poBeforeSend();
              send();
            } else assertCurrent();
            observe(wire, !suffixCount ? 'no_suffix' : shaped !== transformed ? 'before_suffix' : 'unsupported');
            return wire;
          },
        };
        let releasePayload: (() => void) | undefined;
        args[2] =
          key === 'fetchDeferred' || key === 'streamDeferred'
            ? dispatchOptions
            : codexTransport(args[0] as Model<Api>, args[1], dispatchOptions, (release) => {
                releasePayload = release;
              });
        authorizeAtFetch = args[2] !== dispatchOptions;
        let dispatched: unknown;
        try {
          dispatched = Reflect.apply(value, target, args);
        } catch (error) {
          releasePayload?.();
          throw error;
        }
        if (!STREAM_METHODS.includes(String(key))) {
          if (!releasePayload) return dispatched;
          if (dispatched instanceof Promise) return dispatched.finally(releasePayload);
          releasePayload();
          return dispatched;
        }
        return abortable(
          dispatched as AssistantMessageEventStream,
          args[0] as Model<Api>,
          args[2] as { signal?: AbortSignal },
          context,
          onModelOutcome,
          releasePayload,
        );
      };
    },
  }) as Models;
}

/** Forwards a provider stream, ending it with an aborted or failed message as soon as the request stops. */
function abortable(
  source: AssistantMessageEventStream,
  requestedModel: Model<Api>,
  { signal }: { signal?: AbortSignal },
  context: Context,
  onModelOutcome?: ModelDispatchOptions['onModelOutcome'],
  releasePayload?: () => void,
): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  const reference = `${requestedModel.provider}/${requestedModel.id}`;
  // Health reporting must never break the stream it observes.
  const report = (outcome: { ok: true } | { error: string }) => {
    try {
      onModelOutcome?.(reference, outcome);
    } catch {
      reportTelemetryFailure('model health report');
    }
  };
  let ended = false;
  let current: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: requestedModel.api,
    provider: requestedModel.provider,
    model: requestedModel.id,
    timestamp: Date.now(),
    stopReason: 'pending',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const cancel = () => {
    if (ended) return;
    ended = true;
    const cancelled = { ...current, stopReason: 'aborted' as const, errorMessage: 'Agent request aborted' };
    output.push({ type: 'error', reason: 'aborted', error: cancelled });
    output.end();
  };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  void (async () => {
    try {
      for await (const event of source) {
        if (ended) break;
        if ('partial' in event) current = event.partial;
        output.push(event);
      }
      if (!ended) {
        // Read the result before claiming the end, so a rejected result reaches the error branch below.
        const result = await source.result();
        if (!ended) {
          ended = true;
          if (result.stopReason === 'error') report({ error: result.errorMessage ?? 'error' });
          else if (result.stopReason !== 'aborted') report({ ok: true });
          output.end(result);
        }
      }
    } catch (error) {
      if (ended) {
        // The output already ended as aborted; record the provider's late failure instead of ending it twice.
        try {
          if (context.span?._tag === 'Span') {
            context.span.event('po_model_dispatch.late_failure', BigInt(Date.now()) * 1_000_000n);
          }
        } catch {
          reportTelemetryFailure('late provider failure tracing');
        }
        return;
      }
      ended = true;
      report({ error: String(error) });
      const failed = { ...current, stopReason: 'error' as const, errorMessage: String(error) };
      output.push({ type: 'error', reason: 'error', error: failed });
      output.end();
    } finally {
      releasePayload?.();
      signal?.removeEventListener('abort', cancel);
    }
  })();
  return output;
}
