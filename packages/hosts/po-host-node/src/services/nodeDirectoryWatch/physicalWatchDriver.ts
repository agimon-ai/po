/// <reference lib="es2024.promise" />
import { watch } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import type { PoLogLevel } from '@agimon-ai/po-contract/observability';

export interface PhysicalWatchRequest {
  readonly path: string;
  readonly recursive: boolean;
}
export interface PhysicalEvent {
  readonly eventType: string;
  readonly filename: string | null;
}
export interface PhysicalWatchSink {
  onEvent(event: PhysicalEvent): void;
  onError(error: NodeJS.ErrnoException): void;
}
export interface PhysicalWatchHandle {
  close(): Promise<void>;
}
export interface PhysicalWatchDriver {
  open(request: PhysicalWatchRequest, sink: PhysicalWatchSink): Promise<PhysicalWatchHandle>;
  shutdown(): Promise<void>;
}
export function createNativeDriver(): PhysicalWatchDriver {
  return {
    async open({ path, recursive }, sink) {
      const watcher = watch(path, { recursive, persistent: false }, (eventType, filename) =>
        sink.onEvent({ eventType, filename }),
      );
      watcher.on('error', (error) => sink.onError(error));
      const closed = new Promise<void>((resolve) => watcher.once('close', resolve));
      return {
        close() {
          watcher.close();
          return closed;
        },
      };
    },
    async shutdown() {},
  };
}

interface Envelope {
  watchId: number;
  workerGeneration: number;
}
export type Command = Envelope & ({ type: 'open'; request: PhysicalWatchRequest } | { type: 'close' });
export type Response = Envelope &
  (
    | { type: 'ready' | 'closed' }
    | { type: 'event'; event: PhysicalEvent }
    | { type: 'error' | 'open_error'; message: string; code: string | undefined }
  );

function watchThreadUrl(): URL {
  return new URL(
    import.meta.url.endsWith('.ts') ? '../../../dist/directoryWatchWorker.mjs' : '../../../directoryWatchWorker.mjs',
    import.meta.url,
  );
}
interface Channel {
  sink: PhysicalWatchSink;
  opening: PromiseWithResolvers<PhysicalWatchHandle> | undefined;
  closing?: PromiseWithResolvers<void>;
}
/** On Darwin even closing fs.watch can block on fseventsd for tens of seconds. */
export function createDarwinDriver(
  minimumLogLevel: PoLogLevel = 'info',
  onRestart = () => {},
  spawn = (workerGeneration: number) =>
    new Worker(watchThreadUrl(), {
      name: 'po-directory-watch',
      workerData: { workerGeneration, minimumLogLevel },
      env: {},
      execArgv: [],
      argv: [],
    }),
): PhysicalWatchDriver {
  let worker: Worker | undefined;
  let generation = 0;
  let pending = 0;
  let nextId = 0;
  let stopped = false;
  let retryAt = 0;
  let backoff = 25;
  const channels = new Map<number, Channel>();
  function start() {
    const workerGeneration = ++generation;
    const thread = spawn(workerGeneration);
    if (workerGeneration > 1) onRestart();
    worker = thread;
    function lost(error: Error) {
      if (worker !== thread) return;
      worker = undefined;
      pending = 0;
      retryAt = Date.now() + backoff;
      backoff = Math.min(1000, backoff * 2);
      const lostChannels = [...channels.values()];
      channels.clear();
      for (const channel of lostChannels) {
        if (channel.opening) channel.opening.reject(error);
        else if (channel.closing) channel.closing.reject(error);
        else channel.sink.onError(error);
      }
    }
    thread.once('error', lost);
    thread.once('exit', (code) => lost(new Error('Directory watch worker exited: ' + code)));
    thread.on('message', (msg: Response) => {
      if (thread !== worker || msg.workerGeneration !== workerGeneration) return;
      const { watchId } = msg;
      const channel = channels.get(watchId);
      if (!channel) return;
      switch (msg.type) {
        case 'ready': {
          pending--;
          backoff = 25;
          channel.opening?.resolve({
            close() {
              if (channel.closing) return channel.closing.promise;
              if (!channels.has(watchId)) return Promise.resolve();
              channel.closing = Promise.withResolvers<void>();
              pending++;
              thread.ref();
              thread.postMessage({ type: 'close', workerGeneration, watchId } satisfies Command);
              return channel.closing.promise;
            },
          });
          channel.opening = undefined;
          break;
        }
        case 'closed':
          pending--;
          channels.delete(watchId);
          channel.closing?.resolve();
          break;
        case 'event':
          if (!channel.closing) channel.sink.onEvent(msg.event);
          break;
        case 'error':
        case 'open_error': {
          const error = Object.assign(new Error(msg.message), { code: msg.code });
          if (channel.opening) {
            pending--;
            channels.delete(watchId);
            channel.opening.reject(error);
          } else if (!channel.closing) channel.sink.onError(error);
          break;
        }
      }
      if (msg.type !== 'event' && pending === 0) thread.unref();
    });
    return thread;
  }
  return {
    async open(request, sink) {
      if (!worker && retryAt > Date.now()) await delay(retryAt - Date.now());
      if (stopped) throw new Error('Directory watch worker stopped');
      const thread = worker ?? start();
      const watchId = ++nextId;
      const opening = Promise.withResolvers<PhysicalWatchHandle>();
      channels.set(watchId, { sink, opening });
      pending++;
      thread.ref();
      thread.postMessage({ type: 'open', workerGeneration: generation, watchId, request } satisfies Command);
      return opening.promise;
    },
    async shutdown() {
      stopped = true;
      await worker?.terminate();
    },
  };
}
