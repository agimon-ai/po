import {
  failedAssistantMessage,
  MODEL_GATEWAY_ERROR_EVENT,
  type SharedModelEvent,
  type SharedModelProvider,
} from '@agimon-ai/po-core/modelGateway';
import { Cache, Cause, Effect, Semaphore } from 'effect';
import { Value } from 'typebox/value';

import { asGatewayError } from '../../dataTypes/gatewayErrors';
import { GatewayCatalogSchema, type GatewayCatalog } from '../../schemas/gateway';
import { invoke } from '../gatewayIO';
import type { GatewayConsumer, GatewayConsumerOptions } from './type';

const MiB = 1024 * 1024;
const prefix = '/api/plugins/gateway';

const concurrency = 8;
export const createGatewayConsumer = Effect.fnUntraced(function* ({
  hostRequests,
  signal,
  onNotice,
  invocation,
}: GatewayConsumerOptions) {
  const lifetime = new AbortController();
  const root = AbortSignal.any([signal, lifetime.signal]);
  const cache = new Map<
    string,
    { expires: number; catalog?: GatewayCatalog; status: 'ok' | 'unreachable' | 'no-https' }
  >();
  const permits = yield* Semaphore.make(concurrency);
  async function fetch(
    hostId: string,
    request: Parameters<typeof hostRequests.fetch>[1],
  ): Promise<Response | undefined> {
    const response = await hostRequests.fetch(hostId, request);
    if (request.signal?.aborted) {
      await response?.body?.cancel();
      return undefined;
    }
    return response;
  }
  // Only live misses are shared by Cache. Completed statuses use the separate 60s fast path.
  const pending = yield* Cache.make({
    capacity: Infinity,
    timeToLive: 0,
    lookup: (hostId: string) =>
      permits.withPermit(
        Effect.gen(function* () {
          // One interruptible Web Stream adapter covers the fetch and bounded read.
          const value: unknown = yield* Effect.tryPromise({
            catch: (error) => asGatewayError(error, 'Gateway unreachable.'),
            try: async (signal) => {
              const response = await fetch(hostId, { method: 'GET', path: prefix + '/catalog', signal });
              if (signal.aborted || !response?.ok || !response.body || response.redirected) {
                void response?.body
                  ?.cancel()
                  .catch((error: unknown) => onNotice('Gateway body cancellation failed: ' + String(error)));
                throw new Error('Gateway catalog unavailable.');
              }
              const body = response.body;
              const reader = body.getReader();
              const cancel = () => {
                void reader
                  .cancel()
                  .catch((error: unknown) => onNotice('Gateway body cancellation failed: ' + String(error)));
              };
              signal.addEventListener('abort', cancel, { once: true });
              try {
                const decoder = new TextDecoder();
                let text = '';
                let bytes = 0;
                for (;;) {
                  const chunk = await reader.read();
                  signal.throwIfAborted();
                  if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown;
                  bytes += chunk.value.byteLength;
                  if (bytes > 32 * MiB) {
                    cancel();
                    throw new Error('Gateway catalog too large.');
                  }
                  text += decoder.decode(chunk.value, { stream: true });
                }
              } finally {
                signal.removeEventListener('abort', cancel);
                reader.releaseLock();
              }
            },
          });
          if (!Value.Check(GatewayCatalogSchema, value))
            return yield* Effect.fail(asGatewayError(new Error('Invalid gateway catalog.')));
          cache.set(hostId, { expires: Date.now() + 60000, status: 'ok', catalog: value });
        }).pipe(
          Effect.onError((cause) =>
            Effect.sync(() => {
              if (!root.aborted) {
                cache.set(hostId, { expires: Date.now() + 60000, status: 'unreachable' });
                const error = Cause.squash(cause);
                onNotice(
                  Cause.hasInterruptsOnly(cause)
                    ? 'Gateway request cancelled or timed out.'
                    : error instanceof Error
                      ? error.message
                      : 'Gateway unreachable.',
                );
              }
            }),
          ),
          Effect.ignore,
        ),
      ),
  });
  async function discover() {
    const hosts = hostRequests.hosts();
    const now = Date.now();
    const missing = hosts.filter(({ hostId, https }) => {
      if ((cache.get(hostId)?.expires ?? 0) > now) return false;
      cache.delete(hostId);
      if (!https) cache.set(hostId, { expires: now + 60000, status: 'no-https' });
      return https;
    });
    if (missing.length && !root.aborted) {
      const program = Effect.forEach(
        missing,
        ({ hostId }) => (cache.has(hostId) ? Effect.void : Cache.get(pending, hostId)),
        { concurrency, discard: true },
      ).pipe(Effect.timeoutOption(Math.max(0, now + 2000 - Date.now())));
      try {
        await invoke(invocation, program, root);
      } catch (error) {
        if (!root.aborted) throw error;
      }
    }
    return hosts;
  }
  const consumer: GatewayConsumer = {
    async peers() {
      const hosts = await discover();
      return hosts.map(({ hostId }) => {
        const status = cache.get(hostId);
        return {
          hostId,
          status: status?.status ?? 'unreachable',
          ...(status?.catalog ? { machineName: status.catalog.machineName } : {}),
        };
      });
    },
    async register() {
      const hosts = await discover();
      if (root.aborted) return [];
      const providers: SharedModelProvider[] = [];
      for (const { hostId } of hosts) {
        const remote = cache.get(hostId)?.catalog;
        if (!remote) continue;
        for (const provider of remote.providers) {
          const id = `shared-${JSON.stringify([hostId, provider.id])}`;
          providers.push({
            id,
            name: `${provider.name} (${remote.machineName})`,
            models: provider.models.map((model) => ({
              ...model,
              name: `${remote.machineName} · ${provider.name} · ${model.name}`,
            })),
            async *stream(call): AsyncGenerator<SharedModelEvent> {
              const controller = new AbortController();
              const callSignal = AbortSignal.any([root, controller.signal, ...(call.signal ? [call.signal] : [])]);
              const endTime = Date.now() + 15 * 60000;
              async function timed<A, E>(work: Effect.Effect<A, E>, limit: number) {
                const remaining = endTime - Date.now();
                if (remaining <= 0) controller.abort();
                callSignal.throwIfAborted();
                try {
                  return await invoke(invocation, Effect.timeout(work, Math.min(limit, remaining)), callSignal);
                } catch (error) {
                  if (Cause.isTimeoutError(error)) controller.abort();
                  throw error;
                }
              }
              let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
              let terminal = false;
              try {
                callSignal.throwIfAborted();
                const body = JSON.stringify({
                  provider: provider.id,
                  model: call.model,
                  context: call.context,
                  options: call.options,
                });
                if (new TextEncoder().encode(body).length > 8 * MiB) throw new Error('Gateway request too large.');
                const response = await timed(
                  Effect.tryPromise({
                    try: (signal) =>
                      fetch(hostId, {
                        method: 'POST',
                        path: prefix + '/calls',
                        body,
                        signal: AbortSignal.any([signal, callSignal]),
                      }),
                    catch: (error) => asGatewayError(error),
                  }),
                  10000,
                );
                if (!response?.ok || !response.body || response.redirected) {
                  void response?.body
                    ?.cancel()
                    .catch((error: unknown) => onNotice(`Gateway body cancellation failed: ${String(error)}`));
                  throw new Error(`Gateway HTTP ${response?.status ?? 'unreachable'}.`);
                }
                reader = response.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';
                let bytes = 0;
                const line = (text: string): SharedModelEvent | undefined => {
                  if (new TextEncoder().encode(text).length > MiB) throw new Error('Gateway line too large.');
                  if (!text.trim()) return undefined;
                  const wire = JSON.parse(text) as SharedModelEvent;
                  if (wire.type === MODEL_GATEWAY_ERROR_EVENT)
                    throw new Error(typeof wire.message === 'string' ? wire.message : 'Gateway error.');
                  terminal = wire.type === 'done' || wire.type === 'error';
                  return wire;
                };
                while (!terminal) {
                  const chunk = await timed(
                    Effect.tryPromise({ try: () => reader!.read(), catch: (error) => asGatewayError(error) }),
                    120000,
                  );
                  if (chunk.done) {
                    buffer += decoder.decode();
                    const last = buffer ? line(buffer) : undefined;
                    if (last) yield last;
                    break;
                  }
                  bytes += chunk.value.byteLength;
                  if (bytes > 32 * MiB) throw new Error('Gateway response too large.');
                  buffer += decoder.decode(chunk.value, { stream: true });
                  let end: number;
                  while (!terminal && (end = buffer.indexOf('\n')) >= 0) {
                    const event = line(buffer.slice(0, end));
                    buffer = buffer.slice(end + 1);
                    if (event) yield event;
                  }
                  if (!terminal && new TextEncoder().encode(buffer).length > MiB)
                    throw new Error('Gateway line too large.');
                }
                if (!terminal) throw new Error('Gateway stream ended before a terminal event.');
              } catch (error) {
                // Our own terminal event, so timeouts and gateway shutdown end the call as aborted.
                const reason = callSignal.aborted ? 'aborted' : 'error';
                yield JSON.parse(
                  JSON.stringify({
                    type: 'error',
                    reason,
                    error: failedAssistantMessage(
                      { api: 'openai-completions', provider: id, model: call.model },
                      reason,
                      `${remote.machineName}: ${error instanceof Error ? error.message : 'Gateway failed.'}`,
                    ),
                  }),
                ) as SharedModelEvent;
              } finally {
                controller.abort();
                if (reader) {
                  void reader
                    .cancel()
                    .catch((error: unknown) => onNotice(`Gateway body cancellation failed: ${String(error)}`));
                  reader.releaseLock();
                }
              }
            },
          });
        }
      }
      return providers;
    },
    close() {
      lifetime.abort();
    },
  };
  return consumer;
});
