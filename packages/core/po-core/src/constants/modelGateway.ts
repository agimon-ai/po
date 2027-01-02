/**
 * The hub channel a contained server publishes its pending model calls on. A host that merges a container's
 * channels into its own hub leaves this frame type out: it is the gateway's transport, never UI state.
 */
export const MODEL_GATEWAY_FRAME_TYPE = 'model_gateway';

/** The global plugin service a contained server mounts the gateway methods under. */
export const MODEL_GATEWAY_SERVICE = 'model-gateway';

export const MODEL_GATEWAY_METHOD = {
  attach: 'attach',
  take: 'take',
  takeChunk: 'takeChunk',
  push: 'push',
  cancel: 'cancel',
  setCatalog: 'setCatalog',
} as const;

// v1 splits only between escaped JSON slices. Allow room for a final 4096-unit slice.
export const MODEL_GATEWAY_CHUNK_UNITS = 64 * 1024;
export const MODEL_GATEWAY_CHUNK_LIMIT = 96 * 1024;
/**
 * Host-side defaults for one container's gateway. The host cannot tell a code mode `llm` call from a summary or a
 * turn, so these bound the whole container. Code mode's per-exec `llm` limits (calls, concurrency, input bytes and
 * tokens, in po-codemode's llm namespace) still apply where code mode runs, in the container, before a call reaches
 * the stand-in; `maxTokens` crosses the gateway unchanged.
 */
export const MODEL_GATEWAY_DEFAULT_CAPS = {
  /** Serialized request (model reference, context and options). A larger request is refused before any call. */
  maxRequestBytes: 8 * 1024 * 1024,
  /** Model calls running at once for one container; a call beyond it is refused, not queued. */
  maxConcurrentStreams: 8,
  /** Model calls one container may start per window. */
  rateLimit: { calls: 120, windowMs: 60_000 },
} as const;

/** How long a contained server waits for the host's first model catalogue before refusing a session. */
export const MODEL_GATEWAY_CATALOG_TIMEOUT_MS = 30_000;
/** Events per pushed batch. */
export const MODEL_GATEWAY_BATCH_EVENTS = 64;
/** A push with no answer in this time is treated as lost and resent from the last acknowledgement. */
export const MODEL_GATEWAY_PUSH_TIMEOUT_MS = 10_000;
/** Consecutive failed pushes before the host gives a stream up. */
export const MODEL_GATEWAY_PUSH_RETRIES = 5;
/** How often the host compares its catalogue with the last one it published. */
export const MODEL_GATEWAY_CATALOG_POLL_MS = 15_000;
/** First delay before resending a failed push; it grows, jittered, up to the max. */
export const MODEL_GATEWAY_PUSH_BACKOFF_MS = { base: 50, max: 2_000 } as const;
/**
 * Unacknowledged events the host holds for one call. The host stops reading the provider once either cap is full,
 * so a slow container holds back the upstream answer instead of filling host memory.
 */
export const MODEL_GATEWAY_BUFFER = { events: 256, bytes: 4 * 1024 * 1024 } as const;
/** How long a provider gets to settle `iterator.return()` after an abort before its permit is quarantined. */
export const MODEL_GATEWAY_ITERATOR_CLEANUP_MS = 5_000;
/**
 * One host process's upstream model calls across every container it lends to. Waiters beyond `maxWaiters`, or
 * still waiting after `acquireTimeoutMs`, are refused rather than queued without bound.
 */
export const MODEL_GATEWAY_HOST_UPSTREAM = { permits: 32, maxWaiters: 64, acquireTimeoutMs: 30_000 } as const;
