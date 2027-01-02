import { jsonBytes, MODEL_GATEWAY_ERROR_EVENT } from '@agimon-ai/po-provider';
import { Effect, Latch, Schedule } from 'effect';
import { Check } from 'typebox/value';

import {
  MODEL_GATEWAY_BATCH_EVENTS,
  MODEL_GATEWAY_BUFFER,
  MODEL_GATEWAY_CATALOG_POLL_MS,
  MODEL_GATEWAY_CHUNK_UNITS,
  MODEL_GATEWAY_CHUNK_LIMIT,
  MODEL_GATEWAY_DEFAULT_CAPS,
  MODEL_GATEWAY_FRAME_TYPE,
  MODEL_GATEWAY_METHOD,
  MODEL_GATEWAY_PUSH_BACKOFF_MS,
  MODEL_GATEWAY_PUSH_RETRIES,
  MODEL_GATEWAY_PUSH_TIMEOUT_MS,
  MODEL_GATEWAY_SERVICE,
} from '../../constants/modelGateway';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import {
  MODEL_GATEWAY_METHODS,
  ModelGatewayPendingSchema,
  ModelGatewayPushResultSchema,
  type ModelGatewayPending,
  type ModelGatewayPushResult,
  type ModelGatewayWireEvent,
} from '../../schemas/modelGateway';
import { poPluginCallToWire } from '../../schemas/pluginProtocol';
import type { JsonValue } from '../../schemas/sessionProtocol';
import { createModelGatewayExecutor } from '../modelGatewayExecutor';
import type { ModelGatewayAdmission } from '../modelGatewayExecutor/type';
import { utf8Length } from '../toolOutput';
import { requestDecoder } from './requestDecoder';
import type { ModelGatewayCaps, ModelGatewayRunner, RunModelGatewayOptions } from './type';

function isTerminal(type: string) {
  return type === 'done' || type === 'error' || type === MODEL_GATEWAY_ERROR_EVENT;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return runPoBoundaryPromise(
    Effect.tryPromise({ try: () => promise, catch: poBoundaryFailure }).pipe(
      Effect.raceFirst(
        Effect.callback<never, ReturnType<typeof poBoundaryFailure>>((resume) => {
          const timer = setTimeout(
            () => resume(Effect.fail(poBoundaryFailure(new Error(`No answer within ${ms} ms.`)))),
            ms,
          );
          return Effect.sync(() => clearTimeout(timer));
        }),
      ),
    ),
  );
}

/**
 * One call's unacknowledged events. `base` is the stream position of `events[0]`; acknowledged events are dropped,
 * and `append` waits while either cap is full so a slow container holds the provider back instead of host memory.
 */
interface CallBuffer {
  readonly events: ModelGatewayWireEvent[];
  base: number;
  bytes: number;
}

/**
 * The host side of one container's model gateway.
 *
 * Attaches to the container, publishes the catalogue, then takes the request of every call the container names as
 * pending (once per stream), runs it through the host's model runtime and pushes the events back from the last
 * acknowledgement. A call the container drops from pending, or answers `cancelled` for, is aborted upstream. When the link drops every call stops (the
 * container fails its side); when the ref is live again the runner attaches and publishes the catalogue again.
 */
export function runModelGateway(options: RunModelGatewayOptions): ModelGatewayRunner {
  const caps: ModelGatewayCaps = {
    maxRequestBytes: MODEL_GATEWAY_DEFAULT_CAPS.maxRequestBytes,
    maxConcurrentStreams: MODEL_GATEWAY_DEFAULT_CAPS.maxConcurrentStreams,
    rateLimit: MODEL_GATEWAY_DEFAULT_CAPS.rateLimit,
    batchEvents: MODEL_GATEWAY_BATCH_EVENTS,
    pushTimeoutMs: MODEL_GATEWAY_PUSH_TIMEOUT_MS,
    pushRetries: MODEL_GATEWAY_PUSH_RETRIES,
    catalogPollMs: MODEL_GATEWAY_CATALOG_POLL_MS,
    bufferEvents: MODEL_GATEWAY_BUFFER.events,
    bufferBytes: MODEL_GATEWAY_BUFFER.bytes,
    pushBackoffMs: MODEL_GATEWAY_PUSH_BACKOFF_MS,
    ...options.caps,
  };
  const { hub, modelRuntime, signal } = options;
  const notice = options.onNotice ?? (() => undefined);
  /** Calls running upstream, by stream id. */
  const runs = new Map<string, AbortController>();
  /** Calls this runner has started (and takes or took), kept until the container's pending list no longer names them. */
  const taken = new Set<string>();
  /** Calls whose terminal event the container acknowledged; their absence from pending is not a cancel. */
  const finished = new Set<string>();
  const executor = createModelGatewayExecutor({
    modelRuntime,
    caps,
    defaultModel: options.defaultModel,
    upstreamLimit: options.upstreamLimit,
    onNotice: notice,
  });
  let channels = options.channels;
  let unsubscribe: (() => void) | undefined;
  let live = false;
  let requestChunks = false;
  let stopped = false;
  let revision = 0;
  let lastCatalog: string | undefined;
  let attaching: Promise<void> | undefined;
  let publishing: Promise<void> | undefined;
  // Jittered doubling from base, each delay capped at max; `times` in `deliver` bounds the attempts.
  const pushRetry = Schedule.min([
    Schedule.exponential(caps.pushBackoffMs.base),
    Schedule.spaced(caps.pushBackoffMs.max),
  ]).pipe(Schedule.jittered);

  const invoke = (method: string, input: JsonValue): Promise<unknown> =>
    withTimeout(
      hub.invoke(poPluginCallToWire({ mount: { scope: 'host' }, service: MODEL_GATEWAY_SERVICE, method, input })),
      caps.pushTimeoutMs,
    );

  /**
   * One publish at a time: a poll joins the one in flight, a forced publish runs after it. A failed publish is
   * forgotten so the next call tries again.
   */
  const publishCatalog = (force: boolean): Promise<void> => {
    if (publishing !== undefined && !force) return publishing;
    const previous = publishing;
    const current = (async () => {
      // Only orders this publish after the last; that publish's failure already went to its own caller.
      await previous?.catch(() => undefined);
      const next = await executor.buildCatalog();
      const text = JSON.stringify(next);
      if (!force && text === lastCatalog) return;
      revision += 1;
      await invoke(MODEL_GATEWAY_METHOD.setCatalog, { ...next, revision } as unknown as JsonValue);
      lastCatalog = text;
    })().finally(() => {
      if (publishing === current) publishing = undefined;
    });
    publishing = current;
    return current;
  };

  const abortAll = (reason: string): void => {
    for (const [, controller] of runs) controller.abort(new Error(reason));
    runs.clear();
  };

  const pushEvents = async (
    streamId: string,
    seq: number,
    events: readonly ModelGatewayWireEvent[],
  ): Promise<ModelGatewayPushResult> => {
    const result = await invoke(MODEL_GATEWAY_METHOD.push, { streamId, seq, events } as unknown as JsonValue);
    if (!Check(ModelGatewayPushResultSchema, result))
      throw new Error('The container answered a push with no position.');
    return result;
  };

  /**
   * Sends `buffer` from the container's acknowledged position until the terminal event is acknowledged, the call
   * is cancelled, or pushes keep failing. A failed push is retried on `pushRetry` from the last acknowledgement:
   * duplicates are skipped by the container, so a lost reply costs a resend and never a lost or repeated event.
   */
  const deliver = async (
    streamId: string,
    controller: AbortController,
    buffer: CallBuffer,
    acknowledge: (next: number) => void,
    produced: () => boolean,
    waitForMore: () => Promise<void>,
  ): Promise<void> => {
    while (!controller.signal.aborted) {
      if (buffer.events.length === 0) {
        if (produced()) return;
        await waitForMore();
        continue;
      }
      let result: ModelGatewayPushResult;
      try {
        result = await runPoBoundaryPromise(
          Effect.tryPromise({
            try: async () => {
              const answer = await pushEvents(streamId, buffer.base, buffer.events.slice(0, caps.batchEvents));
              // Accepting nothing is a failed push, so it backs off instead of resending at once.
              if (answer.cancelled === undefined && answer.next === buffer.base)
                throw new Error('The container accepted none of the pushed events.');
              return answer;
            },
            catch: poBoundaryFailure,
          }).pipe(
            Effect.retry({
              schedule: pushRetry,
              times: caps.pushRetries,
              while: () => live && !controller.signal.aborted,
            }),
          ),
          { signal: controller.signal },
        );
      } catch (error) {
        if (controller.signal.aborted || !live) return;
        notice(
          `Model gateway gave up stream ${streamId} after ${caps.pushRetries + 1} failed pushes: ${String(error)}`,
        );
        controller.abort(new Error('push failed'));
        void invoke(MODEL_GATEWAY_METHOD.cancel, {
          streamId,
          reason: 'The host could not deliver the answer.',
        }).catch((cancelError: unknown) => notice(`Model gateway cancel failed: ${String(cancelError)}`));
        return;
      }
      if (result.cancelled !== undefined) {
        controller.abort(new Error(result.cancelled));
        return;
      }
      const end = buffer.base + buffer.events.length;
      if (result.next > end || result.next < buffer.base) {
        controller.abort(new Error('The container acknowledged a position the host never sent from.'));
        return;
      }
      const last = result.next > buffer.base ? buffer.events[result.next - buffer.base - 1] : undefined;
      acknowledge(result.next);
      if (last !== undefined && isTerminal(last.type)) {
        finished.add(streamId);
        return;
      }
    }
  };

  const refusal = (message: string): ModelGatewayWireEvent => ({ type: MODEL_GATEWAY_ERROR_EVENT, message });

  /** The call's request, taken from the container, or why it could not be. */
  const takeRequest = async (
    { streamId, bytes }: ModelGatewayPending,
    signal: AbortSignal,
  ): Promise<{ request: unknown } | { refusal: string }> => {
    try {
      if (!requestChunks || bytes <= MODEL_GATEWAY_CHUNK_UNITS)
        return { request: await invoke(MODEL_GATEWAY_METHOD.take, { streamId }) };
      // Never retry a partial transfer as a legacy take. Bound both traffic and round trips before admission.
      const decode = requestDecoder();
      let remaining = bytes;
      for (let seq = 0; remaining > 0; seq++) {
        signal.throwIfAborted();
        const chunk = await invoke(MODEL_GATEWAY_METHOD.takeChunk, { streamId, seq });
        signal.throwIfAborted();
        if (
          !Check(MODEL_GATEWAY_METHODS.takeChunk.output, chunk) ||
          chunk.seq !== seq ||
          chunk.text.length > MODEL_GATEWAY_CHUNK_LIMIT ||
          (!chunk.done && chunk.text.length < MODEL_GATEWAY_CHUNK_UNITS)
        )
          return { refusal: 'Invalid model request chunk.' };
        remaining -= utf8Length(chunk.text);
        if (remaining < 0 || chunk.done !== (remaining === 0)) return { refusal: 'Invalid model request size.' };
        const request = decode(chunk.text, chunk.done);
        if (chunk.done) return { request };
      }
      return { refusal: 'Incomplete model request.' };
    } catch (error) {
      return {
        refusal: `The host could not take the model request: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  const run = async (entry: ModelGatewayPending): Promise<void> => {
    const controller = new AbortController();
    const buffer: CallBuffer = { events: [], base: 0, bytes: 0 };
    let produced = false;
    /** Set while `deliver` waits for events, and while the provider waits for room. */
    let wake: (() => void) | undefined;
    let roomed: (() => void) | undefined;
    controller.signal.addEventListener(
      'abort',
      () => {
        wake?.();
        roomed?.();
      },
      { once: true },
    );
    const full = () => buffer.events.length >= caps.bufferEvents || buffer.bytes >= caps.bufferBytes;
    const append = async (event: ModelGatewayWireEvent): Promise<void> => {
      while (full() && !controller.signal.aborted)
        await runPoBoundaryPromise(
          Effect.callback<void>((resume) => {
            roomed = () => resume(Effect.void);
            return Effect.sync(() => {
              roomed = undefined;
            });
          }),
        );
      roomed = undefined;
      if (controller.signal.aborted) return;
      buffer.events.push(event);
      buffer.bytes += jsonBytes(event);
      wake?.();
    };
    const acknowledge = (next: number): void => {
      for (const event of buffer.events.splice(0, next - buffer.base)) buffer.bytes -= jsonBytes(event);
      buffer.base = next;
      roomed?.();
    };
    const waitForMore = () =>
      runPoBoundaryPromise(
        Effect.callback<void>((resume) => {
          wake = () => resume(Effect.void);
          if (controller.signal.aborted) resume(Effect.void);
          return Effect.sync(() => {
            wake = undefined;
          });
        }),
      );
    // Only calls taken to run upstream count against the caps; a refusal is one push.
    const reserved = executor.reserve(entry.bytes);
    let admitted: ModelGatewayAdmission | undefined;
    if ('refusal' in reserved) admitted = reserved;
    else {
      runs.set(entry.streamId, controller);
      const took = await takeRequest(entry, controller.signal);
      // Cancelled, or the link dropped, while the request was on its way: nothing ran, nothing to deliver.
      if (controller.signal.aborted) {
        if (runs.get(entry.streamId) === controller) runs.delete(entry.streamId);
        reserved.release(true);
        return;
      }
      admitted = 'refusal' in took ? took : executor.admit(took.request);
      if ('refusal' in admitted) {
        // Refused before any upstream call: neither a running call nor a start.
        runs.delete(entry.streamId);
        reserved.release(true);
      }
    }
    if ('refusal' in admitted) {
      await append(refusal(admitted.refusal));
      produced = true;
    } else {
      void executor.execute(admitted, { signal: controller.signal, emit: append }).finally(() => {
        produced = true;
        wake?.();
      });
    }
    // Delivery can stall long after the provider has consumed its input.
    admitted = undefined;
    try {
      await deliver(entry.streamId, controller, buffer, acknowledge, () => produced, waitForMore);
    } finally {
      controller.abort(new Error('delivered'));
      if (!('refusal' in reserved)) reserved.release();
      if (runs.get(entry.streamId) === controller) runs.delete(entry.streamId);
    }
  };

  const sync = (value: unknown): void => {
    if (stopped || !live || attaching !== undefined) return;
    const frame = (value as Record<string, unknown> | undefined)?.[MODEL_GATEWAY_FRAME_TYPE] as
      | { pending?: unknown }
      | undefined;
    const pending = (Array.isArray(frame?.pending) ? frame.pending : []).filter((entry): entry is ModelGatewayPending =>
      Check(ModelGatewayPendingSchema, entry),
    );
    const ids = new Set(pending.map(({ streamId }) => streamId));
    for (const entry of pending) {
      if (taken.has(entry.streamId)) continue;
      taken.add(entry.streamId);
      void run(entry).catch((error: unknown) =>
        notice(`Model gateway stream ${entry.streamId} failed: ${String(error)}`),
      );
    }
    // Gone from pending without an acknowledged end: the container cancelled it (its caller aborted).
    for (const [streamId, controller] of runs)
      if (!ids.has(streamId) && !finished.has(streamId))
        controller.abort(new Error('The container cancelled the call.'));
    for (const streamId of taken) if (!ids.has(streamId) && !runs.has(streamId)) taken.delete(streamId);
    for (const streamId of finished) if (!ids.has(streamId)) finished.delete(streamId);
  };

  const watch = (): void => {
    unsubscribe?.();
    unsubscribe = channels.latest.subscribe(sync);
  };

  const attachedLatch = Latch.makeUnsafe();
  const attached = runPoBoundaryPromise(attachedLatch.await);
  const attach = (): Promise<void> => {
    attaching ??= (async () => {
      try {
        const peer = await invoke(MODEL_GATEWAY_METHOD.attach, {});
        requestChunks = Check(MODEL_GATEWAY_METHODS.attach.output, peer) && peer.ok && peer.requestChunks === 1;
        await publishCatalog(true);
        attachedLatch.openUnsafe();
      } finally {
        attaching = undefined;
      }
      sync(channels.latest.value);
    })().catch((error: unknown) => {
      notice(`Model gateway attach failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return attaching;
  };

  const timer = setInterval(() => {
    if (live && attaching === undefined)
      void publishCatalog(false).catch((error: unknown) => notice(`Model gateway catalogue failed: ${String(error)}`));
  }, caps.catalogPollMs);
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    unsubscribeStatus();
    unsubscribe?.();
    abortAll('The model gateway stopped.');
  };
  const unsubscribeStatus = hub.onStatus((status) => {
    if (status === 'live') {
      if (live) return;
      live = true;
      void attach();
      return;
    }
    if (live) {
      // The link dropped: every call stops. The container fails its side from its own disconnect.
      live = false;
      abortAll('The link to the container closed.');
    }
    if (status === 'gone') stop();
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  else {
    watch();
    if (hub.status === 'live') {
      live = true;
      void attach();
    }
  }

  return {
    attached,
    refreshCatalog: () => publishCatalog(false),
    async cancel(streamId, reason) {
      runs.get(streamId)?.abort(new Error(reason));
      await invoke(MODEL_GATEWAY_METHOD.cancel, { streamId, reason });
    },
    useChannels(next) {
      channels = next;
      if (!stopped) watch();
    },
    running: () => [...runs.keys()],
  };
}
