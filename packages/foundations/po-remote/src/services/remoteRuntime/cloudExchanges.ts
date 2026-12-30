import type { AccountRelayPrincipal } from '@agimon-ai/po-core/protocol';

export interface CloudExchange {
  signal: AbortSignal;
  track(close: (code?: number, reason?: string) => void): () => void;
}

/** Keep ownership until the response body ends, not just until the handler returns headers. */
export function cloudExchanges() {
  let sequence = 0;
  const pending = new Map<string, { device: string; cancel(reason: string): void }>();
  function revoke(reason: string, device?: string) {
    for (const entry of pending.values()) if (device === undefined || entry.device === device) entry.cancel(reason);
  }
  async function run(
    request: Request,
    caller: AccountRelayPrincipal,
    requestId: string | undefined,
    serve: (exchange: CloudExchange) => Promise<Response>,
  ): Promise<Response> {
    const device = caller.deviceAdmissionId;
    const key = JSON.stringify([caller.linkBinding, caller.grantEpoch, device, requestId ?? ++sequence]);
    if (pending.has(key)) return new Response(null, { status: 409 });
    request.signal.throwIfAborted();
    const abort = new AbortController();
    const { signal } = abort;
    let socket: ((code?: number, reason?: string) => void) | undefined;
    const finish = () => {
      request.signal.removeEventListener('abort', disconnect);
      if (pending.get(key) === entry) pending.delete(key);
    };
    const entry = {
      device,
      cancel(reason: string) {
        finish();
        socket?.(4403, reason);
        abort.abort(new DOMException(reason, 'AbortError'));
      },
    };
    const disconnect = () => entry.cancel('client closed');
    request.signal.addEventListener('abort', disconnect, { once: true });
    pending.set(key, entry);
    try {
      const response = await serve({
        signal,
        track(close) {
          socket = close;
          return () => {
            socket = undefined;
            finish();
          };
        },
      });
      if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        signal.throwIfAborted();
      }
      if (!response.body) {
        finish();
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            signal.addEventListener(
              'abort',
              () => {
                controller.error(signal.reason);
                void reader.cancel(signal.reason).catch(() => undefined);
              },
              { once: true },
            );
          },
          async pull(controller) {
            try {
              const part = await reader.read();
              if (signal.aborted) return;
              if (part.done) {
                finish();
                controller.close();
              } else controller.enqueue(part.value);
            } catch (error) {
              finish();
              controller.error(error);
            }
          },
          cancel(reason) {
            finish();
            abort.abort(reason);
            return reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, response);
    } catch (error) {
      finish();
      throw error;
    }
  }
  return { run, revoke };
}
