import { CODEX_PROVIDER_ID, jsonBytes } from '@agimon-ai/po-provider';
import type { Api, Model } from '@earendil-works/pi-ai';

import { jsonChunks } from '../modelGatewayContainer/chunks';
import { snapshot } from '../modelGatewayContainer/snapshot';

const STREAM_THRESHOLD = 256 * 1024;

function upload(payload: unknown, signal?: AbortSignal | null) {
  const source = jsonChunks(payload);
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        signal?.throwIfAborted();
        const part = source.next();
        if (part.done) controller.close();
        else controller.enqueue(encoder.encode(part.value));
      },
      cancel() {
        source.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

// Pi owns prompt shaping, authentication, retry policy and response parsing.
// Pair its per-call payload and fetch hooks so it only compresses a small
// placeholder. Never install this on a WebSocket or a different provider.
export function codexTransport(
  model: Model<Api>,
  context: unknown,
  options: Record<string, unknown>,
  onCleanup?: (release: () => void) => void,
) {
  if (
    model.provider !== CODEX_PROVIDER_ID ||
    model.api !== 'openai-codex-responses' ||
    (options.transport !== undefined && options.transport !== 'auto' && options.transport !== 'sse') ||
    jsonBytes(context) < STREAM_THRESHOLD
  )
    return options;
  const send = (options.fetch as typeof fetch | undefined) ?? globalThis.fetch;
  const prepare = options.onPayload as ((body: unknown, model: Model<Api>) => unknown) | undefined;
  const authorize = options.poBeforeSend as (() => Promise<() => void>) | undefined;
  const signal = options.signal as AbortSignal | undefined;
  let pending: unknown;
  let closed = false;
  const release = () => {
    closed = true;
    pending = undefined;
    signal?.removeEventListener('abort', release);
  };
  onCleanup?.(release);
  return {
    ...options,
    transport: 'sse' as const,
    async onPayload(body: unknown, target: Model<Api>) {
      const changed = await prepare?.(body, target);
      signal?.throwIfAborted();
      if (closed) throw new Error('Codex request closed');
      pending = snapshot(changed === undefined ? body : changed);
      if (pending === undefined) throw new TypeError('Invalid Codex request payload');
      signal?.addEventListener('abort', release, { once: true });
      return {};
    },
    async fetch(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) {
      if (pending === undefined || init?.method !== 'POST') throw new Error('Missing Codex request payload');
      const check = await authorize?.();
      signal?.throwIfAborted();
      init.signal?.throwIfAborted();
      if (closed) throw new Error('Codex request closed');
      const headers = new Headers(init.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      const request: RequestInit & { duplex: 'half' } = {
        ...init,
        headers,
        body: upload(pending, init.signal),
        duplex: 'half',
      };
      check?.();
      const response = await send(input, request);
      // Non-success responses may be retried. Each retry gets a fresh reader.
      if (response.ok) release();
      return response;
    },
  };
}
