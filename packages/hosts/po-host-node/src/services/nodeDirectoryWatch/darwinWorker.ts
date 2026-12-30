import { parentPort, workerData } from 'node:worker_threads';

import { createNativeDriver, type Command, type Response, type PhysicalWatchHandle } from './physicalWatchDriver';

const port = parentPort;
if (!port) throw new Error('Directory watch requires a worker thread');
const driver = createNativeDriver();
const watches = new Map<number, PhysicalWatchHandle>();
port.on('message', async (command: Command) => {
  const { watchId, workerGeneration } = command;
  if (workerGeneration !== workerData.workerGeneration) return;
  const envelope = { watchId, workerGeneration };
  function fail(type: 'error' | 'open_error', error: NodeJS.ErrnoException) {
    port?.postMessage({ ...envelope, type, message: error.message, code: error.code } satisfies Response);
  }
  if (command.type === 'close') {
    await watches.get(watchId)?.close();
    watches.delete(watchId);
    port.postMessage({ ...envelope, type: 'closed' } satisfies Response);
    return;
  }
  try {
    const handle = await driver.open(command.request, {
      onEvent: (event) => port.postMessage({ ...envelope, type: 'event', event } satisfies Response),
      onError: (error) => fail('error', error),
    });
    watches.set(watchId, handle);
    port.postMessage({ ...envelope, type: 'ready' } satisfies Response);
  } catch (error) {
    fail('open_error', error instanceof Error ? error : new Error(String(error)));
  }
});
