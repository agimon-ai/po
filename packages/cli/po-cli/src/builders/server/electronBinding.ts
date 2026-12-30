import type { PoElectronService } from '@agimon-ai/po-core/platform';
import { Data, Effect, Result } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';

class ElectronBindingFailure extends Data.TaggedError('ElectronBindingFailure')<{ readonly cause: unknown }> {}

const VERSION = 1;
const CAPTURE_TIMEOUT_MS = 90_000;
const REVEAL_TIMEOUT_MS = 10_000;
/** Renders already queue behind the style-system slots; more than this in flight means a leak. */
const MAX_PENDING = 8;
type Transport = Pick<typeof process, 'send' | 'connected' | 'on' | 'off' | 'versions'>;

/** The capability is discovered over the inherited Desktop IPC channel, never from environment flags. */
export async function createElectronBinding(transport: Transport): Promise<PoElectronService | undefined> {
  // Only Desktop runs its server on the Electron binary; any other IPC parent (vitest, po-runner) would stall startup on the hello timeout.
  if (!transport.send || !transport.connected || !transport.versions.electron) return undefined;
  let closed = false;
  const pending = new Map<string, (message?: Record<string, unknown>, error?: Error) => void>();
  const close = (): void => {
    if (closed) return;
    closed = true;
    transport.off('message', onMessage);
    transport.off('disconnect', close);
    for (const finish of pending.values()) finish(undefined, new Error('Po Desktop is disconnected.'));
    pending.clear();
  };
  const onMessage = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (message.version !== VERSION || typeof message.requestId !== 'string') return;
    if (message.type !== 'po:electron:ready' && message.type !== 'po:electron:response') return;
    pending.get(message.requestId)?.(message);
  };
  transport.on('message', onMessage);
  transport.on('disconnect', close);

  const exchange = async (
    value: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    signal?.throwIfAborted();
    if (closed || !transport.connected) throw new Error('Po Desktop is disconnected.');
    if (pending.size >= MAX_PENDING) throw new Error('Po Desktop is busy rendering pages.');
    const outcome = await cliHost.run(
      Effect.callback<Record<string, unknown>, ElectronBindingFailure>((resume) => {
        const requestId = crypto.randomUUID();
        const finish = (message?: Record<string, unknown>, error?: unknown): void => {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (error !== undefined) resume(Effect.fail(new ElectronBindingFailure({ cause: error })));
          else resume(Effect.succeed(message!));
        };
        const cancel = (reason: string): void => {
          if (!closed && transport.connected)
            transport.send!({ type: 'po:electron:cancel', version: VERSION, requestId });
          finish(undefined, new Error(reason));
        };
        const onAbort = (): void => cancel('Po Desktop page capture was cancelled.');
        const timer = setTimeout(() => cancel('Po Desktop page capture timed out.'), timeoutMs);
        pending.set(requestId, finish);
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          transport.send!({ ...value, version: VERSION, requestId }, (error: Error | null) => {
            if (error) finish(undefined, error);
          });
        } catch (error) {
          finish(undefined, error);
        }
        return Effect.sync(() => {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
    return outcome.success;
  };

  let ready: Record<string, unknown>;
  try {
    ready = await exchange({ type: 'po:electron:hello' }, 1_500);
  } catch {
    // No Desktop on the other end (or an older one): packages fall back to their own browser.
    close();
    return undefined;
  }

  const capabilities =
    ready.capabilities && typeof ready.capabilities === 'object' && !Array.isArray(ready.capabilities)
      ? (ready.capabilities as Record<string, unknown>)
      : undefined;
  const canReveal = capabilities?.reveal === true;

  return {
    abiVersion: 1,
    async capturePage(request, signal) {
      const response = await exchange({ type: 'po:electron:capture', request }, CAPTURE_TIMEOUT_MS, signal);
      if (response.ok !== true || typeof response.png !== 'string')
        throw new Error(typeof response.error === 'string' ? response.error : 'Po Desktop page capture failed.');
      return { png: response.png };
    },
    ...(canReveal
      ? {
          async revealFile(absolutePath: string, signal?: AbortSignal) {
            const response = await exchange(
              { type: 'po:electron:reveal', path: absolutePath },
              REVEAL_TIMEOUT_MS,
              signal,
            );
            if (response.ok !== true)
              throw new Error(typeof response.error === 'string' ? response.error : 'Po Desktop reveal failed.');
          },
        }
      : {}),
  };
}
