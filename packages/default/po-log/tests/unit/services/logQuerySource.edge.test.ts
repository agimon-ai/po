import type { LogQueryReader } from '@agimon-ai/po-logsink';
import { describe, expect, it, vi } from 'vitest';

import { createLogsinkOperations } from '../../../src/services/logsink';

vi.mock('../../../src/services/logQuerySource', () => import('../../../src/services/logQuerySource/index.edge'));

function harness(history = false) {
  const reader = {
    status: vi.fn().mockResolvedValue({ available: true }),
    search: vi.fn().mockResolvedValue({ results: [] }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const binding = {
    sessionId: 'current',
    history,
    retentionMs: 60000,
    open: vi.fn(() => reader as unknown as LogQueryReader),
  };
  const retained = vi.fn((): typeof binding | undefined => binding);
  const operations = createLogsinkOperations({
    sessionId: 'current',
    retained,
    authorize: () => new AbortController().signal,
  });
  return { reader, binding, retained, operations };
}

const historyQuery = { scope: 'history', startTime: '2000-01-01T00:00:00Z', endTime: '2099-01-01T00:00:00Z' };

describe('Worker retained logs', () => {
  it('limits status and filters to the bound session and retention window', async () => {
    const { reader, binding, operations } = harness();
    const status = await operations.read('status');
    expect(status.data.available).toBe(true);
    expect(binding.open).toHaveBeenCalledWith(status.scope);
    const { scope } = await operations.read('search');
    expect(scope.sessionId).toBe(status.scope.sessionId);
    expect(Date.parse(scope.endTime!) - Date.parse(scope.startTime!)).toBe(60000);
    expect(reader.search).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: scope.sessionId, startTime: scope.startTime, endTime: scope.endTime }),
      expect.any(AbortSignal),
    );
    expect(reader.close).toHaveBeenCalledTimes(2);
  });
  it('requires explicit history permission and valid retention before opening', async () => {
    const { binding, operations } = harness();
    await expect(operations.read('search', { sessionId: 'other' })).rejects.toThrow('history');
    await expect(operations.read('search', historyQuery)).rejects.toThrow('not authorized');
    await expect(operations.read('search', { scope: 'history', endTime: historyQuery.startTime })).rejects.toThrow(
      'explicit',
    );
    binding.retentionMs = 0;
    await expect(operations.read('status')).rejects.toThrow('retention');
    binding.sessionId = 'other';
    await expect(operations.read('status')).rejects.toThrow('not authorized');
    expect(binding.open).not.toHaveBeenCalled();
  });
  it('returns empty disjoint pages without opening a binding', async () => {
    const { binding, operations } = harness(true);
    const old = await operations.read('search', { endTime: historyQuery.startTime, offset: 20 });
    expect(old.data).toEqual({
      mode: 'filter',
      count: 0,
      truncated: false,
      results: [],
      window: { startTime: '1999-12-31T00:00:00.000Z', endTime: '2000-01-01T00:00:00.000Z' },
      pagination: { offset: 20, limit: 100, hasMore: false, nextOffset: null },
    });
    const future = await operations.read('search', {
      ...historyQuery,
      startTime: historyQuery.endTime,
      query: 'test',
      includeTotal: true,
    });
    expect(future.data).toMatchObject({ mode: 'fts', count: 0, total: 0, results: [] });
    expect(binding.open).not.toHaveBeenCalled();
  });
  it('defaults to one day before the explicit end even when more history is retained', async () => {
    const { binding, operations } = harness();
    binding.retentionMs = 7 * 86400000;
    const endTime = new Date(Date.now() - 3600000).toISOString();
    const startTime = new Date(Date.parse(endTime) - 86400000).toISOString();
    const { scope } = await operations.read('search', { endTime });
    expect(scope).toMatchObject({ startTime, endTime });
  });
  it('cancels in-flight reads and closes the retained reader', async () => {
    const { reader, operations } = harness();
    const caller = new AbortController();
    reader.search.mockImplementation(
      (_input, signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    );
    const pending = operations.read('search', {}, caller.signal);
    caller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    expect(reader.close).toHaveBeenCalledOnce();
  });
  it('narrows permitted history and discards results on revocation', async () => {
    const { reader, binding, retained, operations } = harness(true);
    const { scope } = await operations.read('search', historyQuery);
    expect(scope.kind).toBe('history');
    expect(Date.parse(scope.endTime!) - Date.parse(scope.startTime!)).toBe(60000);
    expect(binding.open).toHaveBeenCalledWith(scope);
    reader.close.mockImplementationOnce(async () => {
      retained.mockReturnValue(undefined);
    });
    await expect(operations.read('status')).rejects.toThrow('binding changed');
    await expect(operations.read('status')).rejects.toThrow('session binding');
  });
});
