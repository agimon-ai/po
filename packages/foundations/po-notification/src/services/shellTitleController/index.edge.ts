import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';

import type { ShellTitleController } from '../../types/notifications';
import { createMainThreadTitleController } from './mainThread';

export { createMainThreadTitleController } from './mainThread';

/** The edge has no worker threads, so the title animates on the main thread, as on any host without workers. */
export function createWorkerTitleController(
  _workerThreads?: Pick<PoWorkerThreadsService, 'startShellTitle'>,
): ShellTitleController {
  return createMainThreadTitleController();
}
