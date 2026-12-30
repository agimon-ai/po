import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import type { FileChange } from '@agimon-ai/po-contract/env';
import type { PoFileWatchService } from '@agimon-ai/po-core/serverPlugin';
import type { ProxyFileSystem, ProxyFileWatchEvent } from '@agimon-ai/po-mcp-proxy';
import type { Path } from 'effect';

export function createProxyWatch(
  resolve: () => PoFileWatchService | undefined,
  path: Pick<Path.Path, 'relative'>,
): ProxyFileSystem['watch'] {
  return (directory, options) => ({
    [Symbol.asyncIterator]() {
      const controller = new AbortController();
      const signal = controller.signal;
      const pending: FileChange[] = [];
      let wake: (() => void) | undefined;
      function stop() {
        controller.abort();
        wake?.();
      }
      async function* events(): AsyncGenerator<ProxyFileWatchEvent, void> {
        if (options?.signal?.aborted || signal.aborted) return;
        const service = resolve();
        if (!service) throw new Error('File watch service unavailable');
        options?.signal?.addEventListener('abort', abort, { once: true });
        try {
          const result = await service.watch(
            [{ path: directory, recursive: options?.recursive ?? false }],
            (change) => {
              pending.push(change);
              wake?.();
            },
            withAbortSignal(signal, BACKGROUND_CONTEXT),
          );
          if (!result.ok) {
            if (signal.aborted) return;
            throw result.error;
          }
          try {
            while (!signal.aborted) {
              const change = pending.shift();
              if (!change) {
                await new Promise<void>((resume) => {
                  wake = resume;
                });
                wake = undefined;
              } else if (change.kind === 'failed') throw change.error;
              else if (change.kind === 'overflow') yield { eventType: 'rename', filename: null };
              else
                for (const file of change.paths) {
                  if (signal.aborted) return;
                  yield { eventType: 'change', filename: path.relative(directory, file) || null };
                }
            }
          } finally {
            await result.value.release();
          }
        } finally {
          options?.signal?.removeEventListener('abort', abort);
        }
      }
      const iterator = events();
      function abort() {
        stop();
        void iterator.return();
      }
      return {
        next: () => iterator.next(),
        return: () => {
          stop();
          return iterator.return();
        },
      };
    },
  });
}
