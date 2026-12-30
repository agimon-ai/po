import { parentPort, workerData } from 'node:worker_threads';

parentPort.on('message', (message) => {
  parentPort.postMessage([workerData, message, process.env.PO_WORKER_TEST_SECRET ?? null]);
});
