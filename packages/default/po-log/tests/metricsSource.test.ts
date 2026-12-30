import path from 'node:path';

import type { LogMetricsReport } from '@agimon-ai/po-logsink';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMetricsSource, resolveMetricsEndpoint } from '../src/services/metricsSource';

const {
  resolveLogSinkPort,
  resolveGlobalLogSinkPort,
  resolveLogSinkInstance,
  createAsyncLogMetricsReader,
  workerReader,
} = vi.hoisted(() => ({
  resolveLogSinkPort: vi.fn(),
  resolveGlobalLogSinkPort: vi.fn(),
  resolveLogSinkInstance: vi.fn(),
  createAsyncLogMetricsReader: vi.fn(),
  workerReader: { getMetrics: vi.fn(), close: vi.fn() },
}));

vi.mock('@agimon-ai/po-logsink', () => ({
  createAsyncLogMetricsReader,
  resolveGlobalLogQueryDbPath: (homeDirectory: string) => `${homeDirectory}/.po/log-sink/global.db`,
  resolveGlobalLogSinkPort,
  resolveLogSinkPort,
  resolveLogSinkInstance,
}));

const REPORT = { timeline: [] } as unknown as LogMetricsReport;
const QUERY = { groupBy: 'session', period: 'day', limit: 6 } as const;
const ENVIRONMENT = { AGENT_OTEL_SERVICE_NAME: 'standalone-log' };
/** Mirrors the identity the Pi telemetry extension writes under. */
const IDENTITY = { packageName: '@agimon-ai/po-log', serviceName: 'pi' } as const;
const LOCAL_INSTANCE = {
  scope: 'local',
  dbPath: '/tmp/log-sink-mcp/standalone/session.db',
  registeredName: '@agimon-ai/po-log',
};

beforeEach(() => {
  vi.clearAllMocks();
  resolveLogSinkInstance.mockReturnValue(LOCAL_INSTANCE);
  createAsyncLogMetricsReader.mockReturnValue(workerReader);
  workerReader.getMetrics.mockResolvedValue(REPORT);
  workerReader.close.mockResolvedValue(undefined);
});

describe('resolving the relay endpoint', () => {
  it('relays an admitted caller only to the daemon serving its own database, never one found from cwd', async () => {
    resolveGlobalLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4320' });
    expect(await resolveMetricsEndpoint({ homeDirectory: '/home/ada', cwd: '/repo' })).toBe('http://127.0.0.1:4320');
    expect(resolveGlobalLogSinkPort).toHaveBeenCalledWith(
      expect.objectContaining({ homeDirectory: '/home/ada', expectedDbPath: '/home/ada/.po/log-sink/global.db' }),
    );
    // A mismatched daemon resolves nothing, and the relay is refused rather than sent elsewhere.
    resolveGlobalLogSinkPort.mockResolvedValue(undefined);
    expect(await resolveMetricsEndpoint({ homeDirectory: '/home/ada', dbPath: '/admitted.db' })).toBeUndefined();
    expect(resolveGlobalLogSinkPort).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedDbPath: '/admitted.db' }),
    );
    expect(await resolveMetricsEndpoint({ dbPath: '/admitted.db' })).toBeUndefined();
    expect(resolveLogSinkPort).not.toHaveBeenCalled();
  });

  it('forwards an injected path implementation to resolveGlobalLogSinkPort', async () => {
    resolveGlobalLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4320' });
    expect(
      await resolveMetricsEndpoint({ homeDirectory: 'C:\\Users\\ada', dbPath: 'C:\\admitted.db', path: path.win32 }),
    ).toBe('http://127.0.0.1:4320');
    expect(resolveGlobalLogSinkPort).toHaveBeenCalledWith({
      homeDirectory: 'C:\\Users\\ada',
      env: undefined,
      healthCheck: true,
      expectedDbPath: 'C:\\admitted.db',
      path: path.win32,
    });
  });

  it('keeps legacy cwd discovery for a caller that names no admitted database', async () => {
    resolveLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4318' });
    expect(await resolveMetricsEndpoint({ cwd: '/repo' })).toBe('http://127.0.0.1:4318');
    expect(resolveGlobalLogSinkPort).not.toHaveBeenCalled();
  });
});

describe('historical log metrics source', () => {
  it('retries admitted discovery immediately after startup without switching databases', async () => {
    resolveGlobalLogSinkPort
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ endpoint: 'http://127.0.0.1:4320' });
    const close = vi.fn(async () => {});
    const queryReaderFactory = vi.fn(() => ({ metrics: vi.fn().mockResolvedValue(REPORT), close }));
    const source = createMetricsSource({
      homeDirectory: '/home/ada',
      dbPath: '/admitted.db',
      queryReaderFactory,
      fetchImpl: async () => Response.json(REPORT),
    });
    await source.query(QUERY);
    expect(queryReaderFactory).toHaveBeenCalledWith('/admitted.db');
    expect(close).toHaveBeenCalledOnce();
    await source.query(QUERY);
    expect(source.lastTransport()).toBe('http');
    expect(resolveGlobalLogSinkPort).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedDbPath: '/admitted.db', healthCheck: true }),
    );
    expect(resolveLogSinkPort).not.toHaveBeenCalled();
  });

  it('discovers a collector started after a worker fallback', async () => {
    resolveLogSinkPort.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ endpoint: 'http://127.0.0.1:4320' });
    const source = createMetricsSource({ ...IDENTITY, fetchImpl: async () => Response.json(REPORT) });
    await source.query(QUERY);
    expect(source.lastTransport()).toBe('worker');
    await source.query(QUERY);
    expect(source.lastTransport()).toBe('http');
    await source.close?.();
  });

  it('queries the healthy HTTP sink with the bounded historical parameters', async () => {
    resolveLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4318' });
    const fetchMock = vi.fn(async (_input: unknown) => new Response(JSON.stringify(REPORT), { status: 200 }));
    const source = createMetricsSource({
      cwd: '/standalone/package',
      env: ENVIRONMENT,
      ...IDENTITY,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(source.query(QUERY)).resolves.toEqual(REPORT);
    const request = fetchMock.mock.calls[0]?.[0];
    expect(request).toBeDefined();
    const url = new URL(String(request));
    expect(url.pathname).toBe('/api/metrics');
    expect(url.searchParams.get('groupBy')).toBe('session');
    expect(url.searchParams.get('period')).toBe('day');
    expect(url.searchParams.get('sort')).toBe('total-tokens');
    expect(url.searchParams.get('limit')).toBe('6');
    expect(url.searchParams.get('toolLimit')).toBe('1');
    expect(url.pathname).not.toContain('atlas');
    // The reader must ask for the same instance the telemetry writer registers
    // under, or it queries a different database than the session wrote to.
    expect(resolveLogSinkPort).toHaveBeenCalledWith({
      cwd: '/standalone/package',
      env: ENVIRONMENT,
      ...IDENTITY,
      healthCheck: true,
    });
    expect(resolveLogSinkInstance).toHaveBeenCalledWith({
      cwd: '/standalone/package',
      env: ENVIRONMENT,
      ...IDENTITY,
    });
    expect(source.lastTransport()).toBe('http');
  });

  it('forwards an injected path implementation to resolveLogSinkPort in legacy mode', async () => {
    resolveLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4321' });
    const fetchMock = vi.fn(async (_input: unknown) => new Response(JSON.stringify(REPORT), { status: 200 }));
    const source = createMetricsSource({
      cwd: 'C:\\standalone\\package',
      env: ENVIRONMENT,
      ...IDENTITY,
      path: path.win32,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(source.query(QUERY)).resolves.toEqual(REPORT);
    expect(resolveLogSinkPort).toHaveBeenCalledWith(expect.objectContaining({ path: path.win32, healthCheck: true }));
  });

  it('falls back to the worker when sink discovery is unavailable', async () => {
    resolveLogSinkPort.mockRejectedValue(new Error('sink discovery unavailable'));
    const source = createMetricsSource({ cwd: '/standalone/package' });

    await expect(source.query(QUERY)).resolves.toEqual(REPORT);

    expect(workerReader.getMetrics).toHaveBeenCalledWith(undefined, {
      groupBy: 'session',
      period: 'day',
      sort: 'total-tokens',
      limit: 6,
      toolLimit: 1,
    });
    expect(source.lastTransport()).toBe('worker');
  });

  it('falls back to the worker when the historical HTTP response is stale', async () => {
    resolveLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4318' });
    const fetchMock = vi.fn(
      async (_input: unknown) => new Response(JSON.stringify({ error: 'older sink' }), { status: 200 }),
    );
    const source = createMetricsSource({
      cwd: '/standalone/package',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(source.query(QUERY)).resolves.toEqual(REPORT);

    expect(workerReader.getMetrics).toHaveBeenCalledOnce();
    expect(source.lastTransport()).toBe('worker');
  });

  it('reports the resolved instance so an empty history names the database it read', () => {
    const source = createMetricsSource({ cwd: '/standalone/package', ...IDENTITY });

    expect(source.instance?.()).toEqual(LOCAL_INSTANCE);
  });

  it('keeps querying when the instance cannot be resolved', async () => {
    resolveLogSinkInstance.mockImplementation(() => {
      throw new Error('Invalid .logsink.yaml');
    });
    resolveLogSinkPort.mockResolvedValue(undefined);
    const source = createMetricsSource({ cwd: '/standalone/package', ...IDENTITY });

    await expect(source.query(QUERY)).resolves.toEqual(REPORT);
    expect(source.instance?.()).toBeUndefined();
    expect(createAsyncLogMetricsReader).toHaveBeenCalledWith({ cwd: '/standalone/package' });
  });

  it('pins the worker reader to the resolved database', async () => {
    resolveLogSinkPort.mockResolvedValue(undefined);
    const source = createMetricsSource({ cwd: '/standalone/package', ...IDENTITY });

    await expect(source.query(QUERY)).resolves.toEqual(REPORT);

    expect(createAsyncLogMetricsReader).toHaveBeenCalledWith({ dbPath: LOCAL_INSTANCE.dbPath });
    expect(source.lastTransport()).toBe('worker');
  });

  it('does not retry a cancelled HTTP query on the worker or discard the endpoint', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    resolveLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4320' });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        controller.abort(reason);
        throw reason;
      })
      .mockResolvedValueOnce(Response.json(REPORT));
    const source = createMetricsSource({ ...IDENTITY, fetchImpl });
    await expect(source.query(QUERY, controller.signal)).rejects.toBe(reason);
    await expect(source.query(QUERY)).resolves.toEqual(REPORT);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(workerReader.getMetrics).not.toHaveBeenCalled();
  });
  it('propagates a worker failure after both transports are unavailable', async () => {
    resolveLogSinkPort.mockResolvedValue(undefined);
    const failure = new Error('metrics worker failed');
    workerReader.getMetrics.mockRejectedValue(failure);
    const source = createMetricsSource();

    await expect(source.query(QUERY)).rejects.toBe(failure);
    expect(source.lastTransport()).toBeUndefined();
  });

  it('closes a worker reader created by a fallback query', async () => {
    resolveLogSinkPort.mockResolvedValue(undefined);
    const source = createMetricsSource();
    await source.query(QUERY);

    await source.close?.();

    expect(workerReader.close).toHaveBeenCalledOnce();
  });
});

describe('narrowing one query to a single group', () => {
  it('sends each filter the sink names on the query string', async () => {
    resolveLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4318' });
    const fetchMock = vi.fn(async (_input: unknown) => new Response(JSON.stringify(REPORT), { status: 200 }));
    const source = createMetricsSource({
      ...IDENTITY,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await source.query({
      ...QUERY,
      filter: { model: 'claude-opus-5', provider: 'anthropic', sessionId: 'id_abc', agentName: 'reviewer' },
    });

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get('model')).toBe('claude-opus-5');
    expect(url.searchParams.get('provider')).toBe('anthropic');
    expect(url.searchParams.get('sessionId')).toBe('id_abc');
    expect(url.searchParams.get('agentName')).toBe('reviewer');
  });

  it('omits an empty filter value rather than narrowing to nothing', async () => {
    resolveLogSinkPort.mockResolvedValue({ endpoint: 'http://127.0.0.1:4318' });
    const fetchMock = vi.fn(async (_input: unknown) => new Response(JSON.stringify(REPORT), { status: 200 }));
    const source = createMetricsSource({ ...IDENTITY, fetchImpl: fetchMock as unknown as typeof fetch });

    await source.query({ ...QUERY, filter: { model: '' } });

    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.has('model')).toBe(false);
  });

  it('sends the same filters when it falls back to the worker', async () => {
    resolveLogSinkPort.mockResolvedValue(undefined);
    const source = createMetricsSource({ ...IDENTITY });

    const filter = { model: 'claude-opus-5', sessionId: 'id_abc' };
    await source.query({ ...QUERY, filter });

    expect(workerReader.getMetrics).toHaveBeenCalledWith(filter, expect.any(Object));
  });

  it('passes no filters when the caller narrowed nothing', async () => {
    resolveLogSinkPort.mockResolvedValue(undefined);

    await createMetricsSource({ ...IDENTITY }).query(QUERY);

    expect(workerReader.getMetrics).toHaveBeenCalledWith(undefined, expect.any(Object));
  });
});
