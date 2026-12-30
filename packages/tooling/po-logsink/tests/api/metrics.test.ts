import { EventEmitter } from 'node:events';
import type { Worker, WorkerOptions } from 'node:worker_threads';

import { describe, expect, it, vi } from 'vitest';

import {
  createAsyncLogMetricsReader,
  type LogMetricsWorkerRequest,
  type LogMetricsWorkerResponse,
} from '../../src/api/metrics.js';
import type { LogMetricsReport } from '../../src/types/log.types.js';

class FakeWorker extends EventEmitter {
  readonly posted: LogMetricsWorkerRequest[] = [];
  readonly terminate = vi.fn(async () => 0);

  postMessage(message: LogMetricsWorkerRequest): void {
    this.posted.push(message);
  }
}

const report = { generatedAt: new Date('2026-01-01T00:00:00.000Z') } as LogMetricsReport;

describe('createAsyncLogMetricsReader', () => {
  it('reuses one worker and routes metrics responses by request ID', async () => {
    const worker = new FakeWorker();
    const factory = vi.fn((_url: URL, _options: WorkerOptions) => worker as unknown as Worker);
    const reader = createAsyncLogMetricsReader({ dbPath: '/tmp/session.db', workerFactory: factory });

    const first = reader.getMetrics({ sessionId: 'one' }, { period: 'day' });
    const second = reader.getMetrics({ sessionId: 'two' });

    expect(factory).toHaveBeenCalledOnce();
    expect(factory.mock.calls[0]?.[1].workerData).toEqual({
      dbPath: '/tmp/session.db',
      inMemory: false,
      minimumLogLevel: 'info',
    });
    expect(worker.posted).toMatchObject([
      { id: 1, kind: 'metrics', filters: { sessionId: 'one' }, options: { period: 'day' } },
      { id: 2, kind: 'metrics', filters: { sessionId: 'two' }, options: {} },
    ]);

    worker.emit('message', {
      id: 2,
      kind: 'metrics',
      ok: true,
      report,
    } satisfies LogMetricsWorkerResponse);
    worker.emit('message', {
      id: 1,
      kind: 'metrics',
      ok: false,
      error: 'query failed',
    } satisfies LogMetricsWorkerResponse);

    await expect(second).resolves.toBe(report);
    await expect(first).rejects.toThrow('query failed');

    const closing = reader.close();
    expect(worker.posted.at(-1)).toEqual({ id: 3, kind: 'close' });
    worker.emit('message', { id: 3, kind: 'closed', ok: true } satisfies LogMetricsWorkerResponse);
    await closing;
    expect(worker.terminate).toHaveBeenCalledOnce();
    await reader.close();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('rejects pending work when the worker fails', async () => {
    const worker = new FakeWorker();
    const reader = createAsyncLogMetricsReader({
      dbPath: '/tmp/session.db',
      workerFactory: () => worker as unknown as Worker,
    });
    const pending = reader.getMetrics();

    worker.emit('error', new Error('worker failed'));

    await expect(pending).rejects.toThrow('worker failed');
    await expect(reader.getMetrics()).rejects.toThrow('worker failed');
    await reader.close();
  });
});
