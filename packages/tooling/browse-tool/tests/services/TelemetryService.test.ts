import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as logSinkTelemetry from '@agimon-ai/po-logsink/telemetry/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { nodeTelemetryHost } from '../../src/container/index';
import {
  resolveBrowserSignalEndpoint,
  resolveBrowserTelemetryConfig,
  resolveSignalEndpoint,
  TelemetryService,
} from '../../src/services/TelemetryService';

describe('TelemetryService', () => {
  const shutdownCallbacks: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (shutdownCallbacks.length > 0) {
      const shutdown = shutdownCallbacks.pop();
      if (shutdown) {
        await shutdown();
      }
    }

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('borrows embedded telemetry without shutting down its owner', async () => {
    const borrowed = {
      isEnabled: () => true,
      getActiveTraceContext: () => ({ traceId: 'borrowed' }),
      runInSpan: async <T>(_name: string, _options: unknown, callback: (span: undefined) => T | Promise<T>) =>
        callback(undefined),
      log: vi.fn(),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const service = new TelemetryService({ borrowed, own: true }, path);
    expect(service.getActiveTraceContext()).toEqual({ traceId: 'borrowed' });
    expect(await service.runInSpan('test.span', {}, () => 'ok')).toBe('ok');
    service.log('info', 'test.event');
    await service.forceFlush();
    await service.shutdown();
    expect(borrowed.log).toHaveBeenCalledOnce();
    expect(borrowed.forceFlush).toHaveBeenCalledOnce();
    expect(borrowed.shutdown).not.toHaveBeenCalled();
  });

  it('drops debug and trace logs at default info level and honors PO_LOG_LEVEL=debug', () => {
    const borrowed = {
      isEnabled: () => true,
      getActiveTraceContext: () => ({}),
      runInSpan: async <T>(_name: string, _options: unknown, callback: (span: undefined) => T | Promise<T>) =>
        callback(undefined),
      log: vi.fn(),
      forceFlush: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const defaultService = new TelemetryService({ borrowed }, path);
    defaultService.log('trace', 'dropped.trace');
    defaultService.log('debug', 'dropped.debug');
    defaultService.log('info', 'emitted.info');
    expect(borrowed.log).toHaveBeenCalledTimes(1);
    expect(borrowed.log).toHaveBeenCalledWith('info', 'emitted.info', expect.any(Object));

    borrowed.log.mockClear();
    const debugService = new TelemetryService({ borrowed, env: { PO_LOG_LEVEL: 'debug' } }, path);
    debugService.log('trace', 'still.dropped');
    debugService.log('debug', 'emitted.debug');
    expect(borrowed.log).toHaveBeenCalledTimes(1);
    expect(borrowed.log).toHaveBeenCalledWith('debug', 'emitted.debug', expect.any(Object));
  });

  it('does not own telemetry for embedded use by default', async () => {
    const service = new TelemetryService({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' } }, path);
    expect(service.isEnabled()).toBe(false);
    expect(await service.runInSpan('test.span', {}, (span) => span)).toBeUndefined();
  });

  it('falls back to file logging for an unconfigured standalone owner', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browse-tool-telemetry-'));
    tempDirs.push(dir);
    const env = { PORT_REGISTRY_PATH: path.join(dir, 'missing.json') };
    const service = new TelemetryService(
      {
        own: true,
        workspaceRoot: dir,
        env,
        host: nodeTelemetryHost(env),
      },
      path,
    );
    shutdownCallbacks.push(() => service.shutdown());
    service.log('info', 'browse.test');
    const closing = service.shutdown();
    expect(service.shutdown()).toBe(closing);
    await closing;
    expect(await fs.readFile(path.join(dir, 'logs/telemetry/browse-tool-http.jsonl'), 'utf8')).toContain('browse.test');
  });

  it('requires a telemetry host from composition when own is true', () => {
    expect(() => new TelemetryService({ own: true, env: {} }, path)).toThrow(/telemetry host/i);
  });

  it('emits a sanitized diagnostic via host writeStderr when owned initialization fails', async () => {
    const spy = vi
      .spyOn(logSinkTelemetry, 'createStandaloneTelemetry')
      .mockRejectedValueOnce(new Error('secret-token-leak'));
    const writeStderr = vi.fn();
    const host = { ...nodeTelemetryHost({}), writeStderr };
    try {
      const service = new TelemetryService({ own: true, workspaceRoot: '/tmp', env: {}, host }, path);
      expect(await service.runInSpan('test.span', {}, () => 'ok')).toBe('ok');
      expect(writeStderr).toHaveBeenCalledOnce();
      expect(writeStderr.mock.calls[0]?.[0]).toContain(
        'Browser telemetry initialization failed (Error); continuing without telemetry.',
      );
      expect(writeStderr.mock.calls[0]?.[0]).not.toContain('secret-token-leak');
    } finally {
      spy.mockRestore();
    }
  });

  it('resolves OTLP endpoints from the port registry when explicit endpoints are absent', async () => {
    const tempDirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'browse-tool-telemetry-'));
    tempDirs.push(tempDirPath);
    const tempDir = await fs.realpath(tempDirPath);
    await fs.writeFile(path.join(tempDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');

    const registryPath = path.join(tempDir, '.port-registry', 'ports.json');
    const assignedPort = 3555;
    await fs.mkdir(path.dirname(registryPath), { recursive: true });
    await fs.writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        entries: [
          {
            repositoryPath: tempDir,
            serviceName: 'log-sink-mcp-http',
            serviceType: 'tool',
            environment: 'development',
            host: '127.0.0.1',
            port: assignedPort,
            metadata: {
              healthCheckUrl: `http://localhost:${assignedPort}/health`,
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
    );

    const originalCwd = process.cwd();
    process.chdir(tempDir);

    try {
      expect(
        await resolveSignalEndpoint(
          {
            BROWSE_TOOL_OTEL_ENABLED: '1',
            PORT_REGISTRY_PATH: registryPath,
            NODE_ENV: 'development',
          },
          'traces',
          { healthCheck: false },
          path,
        ),
      ).toBe(`http://127.0.0.1:${assignedPort}/v1/traces`);
      expect(
        await resolveSignalEndpoint(
          {
            BROWSE_TOOL_OTEL_ENABLED: '1',
            PORT_REGISTRY_PATH: registryPath,
            NODE_ENV: 'development',
          },
          'logs',
          { healthCheck: false },
          path,
        ),
      ).toBe(`http://127.0.0.1:${assignedPort}/v1/logs`);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('rewrites browser OTLP endpoint host for docker-reachable extension clients', async () => {
    const tempDirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'browse-tool-browser-telemetry-'));
    tempDirs.push(tempDirPath);
    const tempDir = await fs.realpath(tempDirPath);
    await fs.writeFile(path.join(tempDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');

    const registryPath = path.join(tempDir, '.port-registry', 'ports.json');
    await fs.mkdir(path.dirname(registryPath), { recursive: true });
    await fs.writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        entries: [
          {
            repositoryPath: tempDir,
            serviceName: 'log-sink-mcp-http',
            serviceType: 'tool',
            environment: 'development',
            host: '127.0.0.1',
            port: 3001,
            metadata: {
              healthCheckUrl: 'http://localhost:3001/health',
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
    );

    const originalCwd = process.cwd();
    process.chdir(tempDir);

    try {
      expect(
        await resolveBrowserSignalEndpoint(
          {
            PORT_REGISTRY_PATH: registryPath,
            NODE_ENV: 'development',
          },
          'logs',
          'http://host.docker.internal:3010',
          { healthCheck: false },
          path,
        ),
      ).toBe('http://host.docker.internal:3001/v1/logs');

      expect(
        await resolveBrowserTelemetryConfig(
          {
            PORT_REGISTRY_PATH: registryPath,
            NODE_ENV: 'development',
            OTEL_SERVICE_NAME: 'browse-tool-http',
          },
          'http://host.docker.internal:3010',
          { healthCheck: false },
          path,
        ),
      ).toMatchObject({
        enabled: true,
        serviceName: 'browse-tool-extension',
        logsEndpoint: 'http://host.docker.internal:3001/v1/logs',
        tracesEndpoint: 'http://host.docker.internal:3001/v1/traces',
      });
    } finally {
      process.chdir(originalCwd);
    }
  });
});
