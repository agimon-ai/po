import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeLogSinkConfigHost } from '../../src/bin/nodeHost.js';
import { createNodeTelemetryHost } from '../../src/bin/telemetryHost.js';
import {
  createNodeTelemetry,
  resolveNodeTelemetryEndpoints,
  resolveSignalExporterConfig,
} from '../../src/telemetry/node.js';
import { fingerprint } from '../../src/utils/collectorRegistry.js';
import {
  clearLogSinkPortCache,
  LOG_SINK_PORT_CACHE_TTL_MS,
  resolveGlobalLogSinkPort,
  resolveLogSinkOtelEndpoint,
  resolveLogSinkPort,
} from '../../src/utils/resolveLogSinkPort.js';

const configHost = createNodeLogSinkConfigHost();
const getPortMock = vi.fn();

vi.mock('@agimon-ai/po-registry-client/node', () => ({
  createNodeRegistryClient: () => ({
    request: async (op: string, body: unknown) => {
      if (op !== 'lease/lookup') throw new Error(op);
      const result = await getPortMock(body);
      return { lease: result.success ? { port: result.port, processLeaseId: 'daemon', pid: 100 } : null };
    },
  }),
}));

describe('resolveLogSinkOtelEndpoint', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'logsink-port-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    clearLogSinkPortCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('derives workflow enrichment headers and lets explicit headers override them', () => {
    const result = resolveSignalExporterConfig(
      {
        WORKFLOW_RUN_ID: 'run-1',
        WORKFLOW_JOB_NAME: 'implement',
        AGENT_SESSION_ID: 'session-1',
        OTEL_EXPORTER_OTLP_HEADERS: 'x-workflow-run-id=explicit-run',
      } as NodeJS.ProcessEnv,
      'logs',
    );

    expect(result.headers).toMatchObject({
      'x-workflow-run-id': 'explicit-run',
      'x-workflow-job-name': 'implement',
      'x-agent-session-id': 'session-1',
    });
  });

  it('returns the base endpoint when registry lookup succeeds without health check', async () => {
    getPortMock.mockResolvedValue({
      success: true,
      port: 3100,
      record: { host: '127.0.0.1' },
    });

    const result = await resolveLogSinkOtelEndpoint({
      workspaceRoot: '/repo',
      env: { NODE_ENV: 'development' } as NodeJS.ProcessEnv,
      host: configHost,
      healthCheck: false,
    });

    expect(result).toBe('http://127.0.0.1:3100');
  });

  it('prefers explicit OTLP environment endpoints over registry discovery', async () => {
    const result = await resolveNodeTelemetryEndpoints({
      workspaceRoot: '/repo',
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        NODE_ENV: 'development',
      } as NodeJS.ProcessEnv,
      healthCheck: false,
    });

    expect(result).toEqual({
      endpointSource: 'env',
      endpoint: 'http://collector:4318',
      tracesEndpoint: 'http://collector:4318/v1/traces',
      logsEndpoint: 'http://collector:4318/v1/logs',
    });
    expect(getPortMock).not.toHaveBeenCalled();
  });

  it('skips endpoint discovery when createNodeTelemetry receives resolved endpoints', async () => {
    const telemetry = await createNodeTelemetry({
      serviceName: 'pre-resolved-test',
      workspaceRoot: tempDir,
      env: { NODE_ENV: 'development' },
      enableLogs: false,
      enableTraces: false,
      resolvedEndpoints: { endpointSource: 'none' },
      host: createNodeTelemetryHost(),
    });

    expect(getPortMock).not.toHaveBeenCalled();
    await telemetry.shutdown();
  });

  it('deduplicates concurrent scope discovery and refreshes it after the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-08-20T00:00:00.000Z'));
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'healthy', serviceName: 'log-sink-mcp-http' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    getPortMock.mockResolvedValue({
      success: true,
      port: 3100,
      record: { host: '127.0.0.1' },
    });
    const options = {
      workspaceRoot: tempDir,
      env: { NODE_ENV: 'development' } as NodeJS.ProcessEnv,
      host: configHost,
      healthCheck: true,
    };

    const concurrent = await Promise.all([resolveLogSinkPort(options), resolveLogSinkPort(options)]);
    expect(concurrent[0]?.endpoint).toBe('http://127.0.0.1:3100');
    expect(concurrent[1]).toEqual(concurrent[0]);
    expect(getPortMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.setSystemTime(new Date(Date.now() + LOG_SINK_PORT_CACHE_TTL_MS - 1));
    await resolveLogSinkPort(options);
    expect(getPortMock).toHaveBeenCalledOnce();

    vi.setSystemTime(new Date(Date.now() + 2));
    await resolveLogSinkPort(options);
    expect(getPortMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds a stalled health body and retries immediately after the timeout', async () => {
    let attempts = 0;
    const server = createServer((_request, response) => {
      attempts++;
      response.writeHead(200, { 'content-type': 'application/json' });
      if (attempts === 1) response.write('{"status":');
      else response.end(JSON.stringify({ status: 'healthy', serviceName: 'log-sink-mcp-http' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    getPortMock.mockResolvedValue({ success: true, port: address.port, record: { host: '127.0.0.1' } });
    const options = { workspaceRoot: tempDir, env: { NODE_ENV: 'development' }, host: configHost };
    try {
      const started = Date.now();
      expect(await resolveLogSinkPort(options)).toBeUndefined();
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
      expect(Date.now() - started).toBeLessThan(3_500);
      expect(await resolveLogSinkPort(options)).toMatchObject({ port: address.port });
      expect(attempts).toBe(2);
      expect(getPortMock).toHaveBeenCalledTimes(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not cache an empty registry lookup', async () => {
    getPortMock.mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true, port: 3100 });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              status: 'healthy',
              serviceName: 'log-sink-mcp-http',
            }),
          ),
      ),
    );
    const options = { workspaceRoot: tempDir, env: { NODE_ENV: 'development' }, host: configHost };
    expect(await resolveLogSinkPort(options)).toBeUndefined();
    expect(await resolveLogSinkPort(options)).toMatchObject({ port: 3100 });
    expect(getPortMock).toHaveBeenCalledTimes(2);
  });

  it('keeps local and global registry scopes isolated in the discovery cache', async () => {
    const configPath = path.join(tempDir, '.logsink.yaml');
    await writeFile(configPath, ['global:', '  services:', '    - "@test/global"', ''].join('\n'));
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'healthy', serviceName: 'log-sink-mcp-http' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    getPortMock.mockResolvedValue({
      success: true,
      port: 3100,
      record: { host: '127.0.0.1' },
    });

    await Promise.all([
      resolveLogSinkPort({
        configPath,
        packageName: '@test/global',
        workspaceRoot: tempDir,
        env: { NODE_ENV: 'development' },
        host: configHost,
        healthCheck: true,
      }),
      resolveLogSinkPort({
        configPath,
        packageName: '@test/local',
        workspaceRoot: tempDir,
        env: { NODE_ENV: 'development' },
        host: configHost,
        healthCheck: true,
      }),
    ]);

    expect(getPortMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getPortMock.mock.calls.map(([request]) => request.resourceKey)).toEqual(
      expect.arrayContaining(['global', expect.stringMatching(/^local:/)]),
    );
  });

  it('falls back to registered log-sink OTLP endpoints when no explicit endpoint is set', async () => {
    getPortMock.mockResolvedValue({
      success: true,
      port: 3100,
      record: { host: '127.0.0.1' },
    });

    const result = await resolveNodeTelemetryEndpoints({
      workspaceRoot: '/repo',
      env: { NODE_ENV: 'development' } as NodeJS.ProcessEnv,
      healthCheck: false,
    });

    expect(result).toEqual({
      endpointSource: 'logsink',
      endpoint: 'http://127.0.0.1:3100',
      tracesEndpoint: 'http://127.0.0.1:3100/v1/traces',
      logsEndpoint: 'http://127.0.0.1:3100/v1/logs',
    });
  });

  it('uses the global registry identity for services listed in .logsink.yaml', async () => {
    const configPath = path.join(tempDir, '.logsink.yaml');
    await writeFile(
      configPath,
      ['global:', '  port: 4318', '  services:', '    - "@agimon-ai/po-workflow"', ''].join('\n'),
    );
    getPortMock.mockResolvedValue({
      success: true,
      port: 4318,
      record: { host: '127.0.0.1' },
    });

    const result = await resolveNodeTelemetryEndpoints({
      configPath,
      packageName: '@agimon-ai/po-workflow',
      workspaceRoot: tempDir,
      env: { NODE_ENV: 'development' } as NodeJS.ProcessEnv,
      healthCheck: false,
    });

    expect(result.endpoint).toBe('http://127.0.0.1:4318');
    expect(getPortMock).toHaveBeenCalledWith({ tool: 'po-logsink', resourceKey: 'global' });
  });

  it.each(['production', 'test'])('finds the global development registration under NODE_ENV=%s', async (nodeEnv) => {
    const configPath = path.join(tempDir, '.logsink.yaml');
    await writeFile(configPath, 'global:\n  services: []\n');
    getPortMock.mockImplementation(async (request: { resourceKey: string }) =>
      request.resourceKey === 'global'
        ? { success: true, port: 4318, record: { host: '127.0.0.1' } }
        : { success: false },
    );

    const result = await resolveLogSinkPort({
      configPath,
      workspaceRoot: tempDir,
      env: {
        LOG_SINK_INSTANCE: 'global',
        NODE_ENV: nodeEnv,
      },
      host: configHost,
      healthCheck: false,
    });

    expect(result?.endpoint).toBe('http://127.0.0.1:4318');
    expect(getPortMock).toHaveBeenCalledWith({ tool: 'po-logsink', resourceKey: 'global' });
  });

  it('uses LOG_SINK_ENDPOINT without registry discovery', async () => {
    const result = await resolveNodeTelemetryEndpoints({
      workspaceRoot: '/repo',
      env: {
        LOG_SINK_ENDPOINT: 'http://logsink.local:4318',
        NODE_ENV: 'development',
      } as NodeJS.ProcessEnv,
      healthCheck: false,
    });

    expect(result).toEqual({
      endpointSource: 'logsink',
      endpoint: 'http://logsink.local:4318',
      tracesEndpoint: 'http://logsink.local:4318/v1/traces',
      logsEndpoint: 'http://logsink.local:4318/v1/logs',
    });
    expect(getPortMock).not.toHaveBeenCalled();
  });

  it('returns undefined when registry lookup fails', async () => {
    getPortMock.mockResolvedValue({
      success: false,
      port: undefined,
    });

    const result = await resolveLogSinkOtelEndpoint({
      workspaceRoot: '/repo',
      env: { NODE_ENV: 'development' } as NodeJS.ProcessEnv,
      host: configHost,
      healthCheck: false,
    });

    expect(result).toBeUndefined();
  });
});

describe('resolveLogSinkPort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('only resolves loopback', async () => {
    getPortMock.mockResolvedValue({
      success: true,
      port: 4318,
      record: { host: '127.0.0.1' },
    });

    const result = await resolveLogSinkPort({
      workspaceRoot: '/repo',
      env: { NODE_ENV: 'test' } as NodeJS.ProcessEnv,
      host: configHost,
      healthCheck: false,
    });

    expect(result).toEqual({
      port: 4318,
      host: '127.0.0.1',
      endpoint: 'http://127.0.0.1:4318',
    });
    expect(getPortMock).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKey: expect.stringMatching(/^local:/) }),
    );
  });
});

describe('resolveGlobalLogSinkPort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearLogSinkPortCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects relative homes', async () => {
    await expect(resolveGlobalLogSinkPort({ homeDirectory: 'relative', path })).rejects.toThrow('absolute path');
  });
  it.each([
    [path, '/home/test'],
    [path.win32, 'C:/Users/example'],
    [path.win32, '//server/share'],
  ])('checks normalized database hashes on health, including after cache warmup', async (ops, homeDirectory) => {
    const expectedDbPath = ops.join(homeDirectory, 'session.db');
    getPortMock.mockResolvedValue({ success: true, port: 4321 });
    const health = { serviceName: 'log-sink-mcp-http', status: 'healthy' };
    const probe = vi
      .fn()
      .mockResolvedValueOnce(Response.json(health))
      .mockResolvedValueOnce(Response.json(health))
      .mockResolvedValueOnce(Response.json({ ...health, dbPathHash: await fingerprint('different') }))
      .mockResolvedValueOnce(Response.json({ ...health, dbPathHash: await fingerprint(ops.resolve(expectedDbPath)) }));
    vi.stubGlobal('fetch', probe);
    const options = { homeDirectory, path: ops };
    expect(await resolveGlobalLogSinkPort(options)).toBeDefined();
    const checked = { ...options, expectedDbPath };
    expect(await resolveGlobalLogSinkPort(checked)).toBeUndefined();
    expect(await resolveGlobalLogSinkPort(checked)).toBeUndefined();
    expect((await resolveGlobalLogSinkPort(checked))?.port).toBe(4321);
  });
  it('requires an injected path implementation instead of falling back to node:path', async () => {
    await expect(resolveGlobalLogSinkPort({ homeDirectory: '/Users/example', healthCheck: false })).rejects.toThrow(
      'options.path',
    );
  });
});
