/**
 * Worker entry for non-blocking programmatic metrics reads.
 *
 * Keep this transport-only. Metrics behavior belongs to LogMetricsService and
 * lifecycle behavior belongs to createLogMetricsReader.
 */
import { parsePoLogLevel } from '@agimon-ai/po-contract/logging';

import { createNodeLogStorageHost } from '../bin/nodeHost.js';
import { getNodeWorkerThread } from '../bin/workerHost.js';
import {
  createLogMetricsReader,
  type LogMetricsWorkerOptions,
  type LogMetricsWorkerRequest,
  type LogMetricsWorkerResponse,
} from './metrics.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMetricsWorkerOptions(value: unknown): value is LogMetricsWorkerOptions {
  if (!isPlainObject(value)) return false;
  if (typeof value.dbPath !== 'string' || value.dbPath.length === 0 || typeof value.inMemory !== 'boolean') {
    return false;
  }
  if (value.minimumLogLevel !== undefined && parsePoLogLevel(value.minimumLogLevel) === undefined) {
    return false;
  }
  return true;
}

function isMetricsWorkerRequest(value: unknown): value is LogMetricsWorkerRequest {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== 'number' || !Number.isSafeInteger(value.id)) return false;
  if (value.kind === 'close') return true;
  if (value.kind === 'metrics') {
    return (
      (value.filters === undefined || isPlainObject(value.filters)) &&
      (value.options === undefined || isPlainObject(value.options))
    );
  }
  return false;
}

const { parentPort, workerData } = getNodeWorkerThread();
const port = parentPort;
if (!port) throw new Error('Log metrics worker requires a parent port.');
if (!isMetricsWorkerOptions(workerData))
  throw new Error('Log metrics worker requires valid dbPath and inMemory options.');

const reader = createLogMetricsReader({
  dbPath: workerData.dbPath,
  inMemory: workerData.inMemory,
  minimumLogLevel: parsePoLogLevel(workerData.minimumLogLevel) ?? 'info',
  storageHost: createNodeLogStorageHost(),
});
let queue = Promise.resolve();

const handleRequest = async (request: LogMetricsWorkerRequest): Promise<void> => {
  let response: LogMetricsWorkerResponse;
  if (request.kind === 'close') {
    try {
      await reader.close();
      response = { id: request.id, kind: 'closed', ok: true };
    } catch (error) {
      response = {
        id: request.id,
        kind: 'closed',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  } else {
    try {
      const report = await reader.getMetrics(request.filters, request.options);
      response = { id: request.id, kind: 'metrics', ok: true, report };
    } catch (error) {
      response = {
        id: request.id,
        kind: 'metrics',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  port.postMessage(response);
};

port.on('message', (rawRequest: unknown) => {
  if (!isMetricsWorkerRequest(rawRequest)) {
    if (isPlainObject(rawRequest) && typeof rawRequest.id === 'number' && Number.isSafeInteger(rawRequest.id)) {
      port.postMessage({
        id: rawRequest.id,
        kind: rawRequest.kind === 'close' ? 'closed' : 'metrics',
        ok: false,
        error: 'Invalid log metrics worker request.',
      } satisfies LogMetricsWorkerResponse);
    }
    return;
  }
  queue = queue.then(() => handleRequest(rawRequest));
});

port.once('close', () => {
  void reader.close();
});
