import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';

import type { ShellTitleCommand, ShellTitleController, WriteTitle } from '../../types/notifications';
import { BRAILLE_FRAMES, TITLE_FRAME_INTERVAL_MS, createMainThreadTitleController } from './mainThread';

export { createMainThreadTitleController } from './mainThread';

type ShellTitleWorkerHandle = NonNullable<ReturnType<NonNullable<PoWorkerThreadsService['startShellTitle']>>>;

/**
 * Animates from a host-provided worker thread, replaying the last command on
 * the main thread if no worker service is bound or if the worker failed or
 * exited unexpectedly. The worker is unreferenced so a pending frame never
 * holds the process open.
 */
export function createWorkerTitleController(
  workerThreads?: Pick<PoWorkerThreadsService, 'startShellTitle'>,
): ShellTitleController {
  const fallback = createMainThreadTitleController();
  let lastCommand: ShellTitleCommand | undefined;
  let lastWrite: WriteTitle | undefined;
  let worker: ShellTitleWorkerHandle | undefined;

  const fallBack = () => {
    worker = undefined;
    if (!lastCommand || !lastWrite) return;
    fallback[lastCommand.action](lastCommand.title, lastWrite);
  };

  if (workerThreads?.startShellTitle) {
    try {
      const titleWorker = workerThreads.startShellTitle({
        frames: BRAILLE_FRAMES,
        intervalMs: TITLE_FRAME_INTERVAL_MS,
        onError: fallBack,
        onExit: (code) => {
          if (code !== 0 && worker === titleWorker) fallBack();
        },
      });
      titleWorker.unref();
      worker = titleWorker;
    } catch {
      // Workers are unavailable on this host, which the main-thread animator covers.
      worker = undefined;
    }
  }

  const dispatch = (command: ShellTitleCommand, write: WriteTitle) => {
    lastCommand = command;
    lastWrite = write;
    if (!worker) {
      fallback[command.action](command.title, write);
      return;
    }
    try {
      worker.postMessage(command);
    } catch {
      // The worker closed between the last frame and this command.
      fallBack();
    }
  };

  return {
    set: (title, write) => dispatch({ action: 'set', title }, write),
    start: (title, write) => dispatch({ action: 'start', title }, write),
    stop: (title, write) => dispatch({ action: 'stop', title }, write),
    dispose: (title, write) => dispatch({ action: 'dispose', title }, write),
  };
}
