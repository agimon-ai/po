import { parsePoLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/logging';

import { createNodeLogStorageHost } from '../bin/nodeHost.js';
import {
  checkRotationFile,
  rotatedRawPaths,
  createQueryAbortBuffer,
  getNodeWorkerThread,
  queryAbortCheck,
} from '../bin/workerHost.js';
import { LogQueryError } from '../dataTypes/LogQueryError.js';
import { LogStorageService } from '../services/LogStorageService.js';
import { createLogSinkLogger } from '../utils/logger.js';
import { createLogQueryReader, type LogQueryWorkerRequest, type LogQueryWorkerResponse } from './queries.js';
import { parseLogQueryInput, type LogQueryMethod, type LogQueryResults } from './queryContracts.js';

function isQueryWorkerData(value: unknown): value is {
  rotation?: { shardDirectory: string; metricsPath: string };
  readRollups?: boolean;
  dbPath: string;
  minimumLogLevel?: PoLogLevel;
} {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.dbPath !== 'string' || record.dbPath.length === 0) return false;
  if (record.minimumLogLevel !== undefined && parsePoLogLevel(record.minimumLogLevel) === undefined) return false;
  return true;
}

function isQueryWorkerRequest(value: unknown): value is LogQueryWorkerRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Record<string, unknown>;
  return (
    typeof request.id === 'number' &&
    Number.isSafeInteger(request.id) &&
    typeof request.method === 'string' &&
    request.abortBuffer instanceof SharedArrayBuffer &&
    request.abortBuffer.byteLength === Int32Array.BYTES_PER_ELEMENT &&
    Number.isFinite(request.deadlineAt)
  );
}

const { parentPort, workerData } = getNodeWorkerThread();
const port = parentPort;
if (!port) throw new Error('Log query worker requires a parent port.');
if (!isQueryWorkerData(workerData)) throw new Error('Log query worker requires a valid dbPath.');
const minimumLogLevel: PoLogLevel = parsePoLogLevel(workerData.minimumLogLevel) ?? 'info';
const control: { check(): void; reset?: () => void } = { check() {} };
const fixedReader = createLogQueryReader({
  dbPath: workerData.dbPath,
  storageHost: {
    ...createNodeLogStorageHost(control),
    ...(workerData.readRollups === true ? { rollups: { read: true } } : {}),
    logger: createLogSinkLogger({ minimumLogLevel }),
  },
});
const rotation = workerData.rotation;
async function requestReader(method: LogQueryMethod) {
  if (!rotation) return fixedReader;
  const paths = await rotatedRawPaths(rotation.shardDirectory);
  const head = paths[0];
  if (!head) throw new LogQueryError({ code: 'missing-database', message: 'No retained log database is available.' });
  await checkRotationFile(head);
  const report = ['metrics', 'usage', 'services', 'stats'].includes(method);
  if (report) await checkRotationFile(rotation.metricsPath);
  const host = createNodeLogStorageHost(control);
  return createLogQueryReader({
    dbPath: head,
    storageHost: {
      ...host,
      rollups: report ? { read: true, metricsPath: rotation.metricsPath } : undefined,
      async withHistory(fn) {
        const readers: LogStorageService[] = [];
        try {
          for (const path of paths) {
            control.check();
            await checkRotationFile(path);
            const reader = new LogStorageService(host);
            await reader.openReadOnlyDatabase(path);
            readers.push(reader);
          }
          return await fn(readers);
        } finally {
          await Promise.all(readers.map((r) => r.disconnect()));
        }
      },
    },
  });
}
let queue = Promise.resolve();

const handle = async (request: LogQueryWorkerRequest): Promise<void> => {
  let response: LogQueryWorkerResponse;
  try {
    control.check = queryAbortCheck(request.abortBuffer, request.deadlineAt);
    const reader = await requestReader(request.method);
    try {
      control.check();
      let result: LogQueryResults[LogQueryMethod];
      switch (request.method) {
        case 'status':
          result = await reader.status();
          break;
        case 'search':
          result = await reader.search(parseLogQueryInput('search', request.input));
          break;
        case 'agentIssues':
          result = await reader.agentIssues(parseLogQueryInput('agentIssues', request.input));
          break;
        case 'trace':
          result = await reader.trace(parseLogQueryInput('trace', request.input));
          break;
        case 'stats':
          result = await reader.stats(parseLogQueryInput('stats', request.input));
          break;
        case 'services':
          result = await reader.services(parseLogQueryInput('services', request.input));
          break;
        case 'metrics':
          result = await reader.metrics(parseLogQueryInput('metrics', request.input));
          break;
        case 'usage':
          result = await reader.usage(parseLogQueryInput('usage', request.input));
          break;
        default:
          throw new Error('Unknown log query method.');
      }
      control.check();
      response = { id: request.id, ok: true, result };
    } finally {
      if (rotation) await reader.close();
      control.check = () => {};
      control.reset?.();
    }
  } catch (error) {
    response = {
      id: request.id,
      ok: false,
      code: error instanceof LogQueryError ? error.code : 'query-error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
  port.postMessage(response);
};

port.on('message', (message: unknown) => {
  // Older parents send neither control. Start their timeout before queueing.
  const rawRequest =
    typeof message === 'object' && message !== null && !('abortBuffer' in message) && !('deadlineAt' in message)
      ? { ...message, abortBuffer: createQueryAbortBuffer(), deadlineAt: Date.now() + 25_000 }
      : message;
  if (!isQueryWorkerRequest(rawRequest)) {
    if (
      typeof rawRequest === 'object' &&
      rawRequest !== null &&
      typeof (rawRequest as Record<string, unknown>).id === 'number' &&
      Number.isSafeInteger((rawRequest as Record<string, unknown>).id)
    ) {
      port.postMessage({
        id: (rawRequest as Record<string, unknown>).id as number,
        ok: false,
        code: 'query-error',
        error: 'Invalid log query worker request.',
      } satisfies LogQueryWorkerResponse);
    }
    return;
  }
  queue = queue.then(() => handle(rawRequest));
});
port.once('close', () => {
  void fixedReader.close();
});
