import { existsSync } from 'node:fs';
import path from 'node:path';

import * as logSinkTelemetry from '@agimon-ai/po-logsink/telemetry/node';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RecordingAdmissionError } from '../../src/dataTypes/browserServiceErrors.js';
import { createExtensionRoutes } from '../../src/server/extension-routes.js';
import type { ITelemetryService } from '../../src/services/TelemetryService.js';
import { bindWorkspaceRootFs } from '../../src/utils/workspaceRoot.js';

describe('createExtensionRoutes extension telemetry routes', () => {
  let telemetry: ITelemetryService;
  const originalEnv = { ...process.env };

  function mountExtensionRoutes(container: never): Hono {
    const app = new Hono();
    app.route('/extension', createExtensionRoutes(container));
    return app;
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
    bindWorkspaceRootFs({ existsSync });
    telemetry = {
      isEnabled: vi.fn().mockReturnValue(true),
      runInSpan: vi.fn(async (_name, _options, callback) => await callback(undefined)),
      log: vi.fn(),
      forceFlush: vi.fn(),
      shutdown: vi.fn(),
      getActiveTraceContext: vi.fn().mockReturnValue({}),
    };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  function createContainer() {
    const pageRegistry = {
      get: vi.fn(),
      touchPage: vi.fn(),
    };

    const browserService = {
      listBrowsers: vi.fn().mockReturnValue([]),
      touchBrowser: vi.fn(),
      recordBrowserActivity: vi.fn(),
      persistExtensionRecordingArtifact: vi.fn().mockResolvedValue(true),
      persistExtensionRecordingChunk: vi.fn().mockResolvedValue({
        chunkBytes: 5,
        totalBytes: 5,
        chunkCount: 1,
      }),
    };

    const extensionTaskQueue = {
      getNextTask: vi.fn(),
      submitResult: vi.fn(),
      getConnectionStatus: vi.fn().mockReturnValue({
        connected: false,
        pendingTasks: 0,
      }),
      queueSize: 0,
      queueTask: vi.fn(),
    };
    const sessionRegistry = {
      register: vi.fn(),
      heartbeat: vi.fn(),
    };

    const container = {
      pageRegistry,
      browserService,
      extensionTaskQueue,
      extensionSessionRegistry: sessionRegistry,
      telemetry,
      paths: path,
      env: process.env,
      tools: {},
    } as never;

    return {
      container,
      pageRegistry,
      browserService,
      extensionTaskQueue,
      sessionRegistry,
    };
  }

  it('returns browser telemetry config using the request origin host', async () => {
    process.env.BROWSE_TOOL_OTEL_ENABLED = '1';
    process.env.OTEL_SERVICE_NAME = 'browse-tool-http';
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:3110';

    const { container } = createContainer();
    const app = mountExtensionRoutes(container);
    const response = await app.request('http://host.docker.internal:3010/extension/telemetry-config');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      enabled: true,
      logsEndpoint: 'http://host.docker.internal:3110/v1/logs',
      tracesEndpoint: 'http://host.docker.internal:3110/v1/traces',
      serviceName: 'browse-tool-extension',
    });
  });

  it('returns disabled config when OTEL endpoints are unavailable', async () => {
    vi.spyOn(logSinkTelemetry, 'resolveNodeTelemetryEndpoints').mockResolvedValue({ endpointSource: 'none' });
    delete process.env.BROWSE_TOOL_OTEL_ENABLED;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    delete process.env.BROWSE_TOOL_OTEL_BROWSER_ENDPOINT;
    delete process.env.BROWSE_TOOL_OTEL_BROWSER_SERVICE_NAME;
    delete process.env.OTEL_SERVICE_NAME;

    const { container } = createContainer();
    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/telemetry-config');
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      enabled: false,
      logsEndpoint: undefined,
      tracesEndpoint: undefined,
      serviceName: 'browse-tool-extension',
    });
  });

  it('records browser activity when extension submits a task result', async () => {
    const { container, extensionTaskQueue, browserService } = createContainer();
    vi.mocked(extensionTaskQueue.submitResult).mockReturnValue({
      id: 'task-1',
      tool: 'browser_click',
      arguments: {},
      createdAt: new Date(),
      timeoutMs: 1000,
      browserId: 'browser-1',
      pageId: 'page-1',
    });

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/result', {
      method: 'POST',
      body: JSON.stringify({
        taskId: 'task-1',
        success: true,
        result: { content: [{ type: 'text', text: 'ok' }] },
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(200);
    expect(browserService.recordBrowserActivity).toHaveBeenCalledWith('browser-1', 'page-1');
  });

  it('records browser activity when a tab is mapped', async () => {
    const { container, pageRegistry, browserService } = createContainer();
    const pageEntry = {
      id: 'page-1',
      browserId: 'browser-1',
      extensionTabId: undefined,
    };
    vi.mocked(pageRegistry.get).mockReturnValue(pageEntry);

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/tab-mapped', {
      method: 'POST',
      body: JSON.stringify({
        pageId: 'page-1',
        tabId: 42,
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(200);
    expect(pageEntry.extensionTabId).toBe(42);
    expect(browserService.recordBrowserActivity).toHaveBeenCalledWith('browser-1', 'page-1');
  });

  it('does not record browser activity for extension heartbeats', async () => {
    const { container, browserService, sessionRegistry } = createContainer();
    vi.mocked(sessionRegistry.heartbeat).mockReturnValue({
      id: 'session-1',
      browserId: 'browser-1',
      controlMode: 'ai',
      handoffRequested: false,
      createdAt: new Date('2026-03-07T00:00:00.000Z'),
      lastHeartbeatAt: new Date('2026-03-07T00:00:30.000Z'),
    });

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: 'session-1',
        tabId: 42,
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(200);
    expect(browserService.recordBrowserActivity).not.toHaveBeenCalled();
  });

  it('returns 404 for unknown tab mappings without recording activity', async () => {
    const { container, browserService, pageRegistry } = createContainer();
    vi.mocked(pageRegistry.get).mockReturnValue(undefined);

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/tab-mapped', {
      method: 'POST',
      body: JSON.stringify({
        pageId: 'page-missing',
        tabId: 42,
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(404);
    expect(browserService.recordBrowserActivity).not.toHaveBeenCalled();
  });

  it('persists uploaded recording artifacts and records browser activity', async () => {
    const { container, browserService } = createContainer();

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/recording', {
      method: 'POST',
      body: JSON.stringify({
        browserId: 'browser-1',
        videoBase64: 'dmhkZW8=',
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(200);
    expect(browserService.persistExtensionRecordingArtifact).toHaveBeenCalledWith('browser-1', 'dmhkZW8=');
    expect(browserService.recordBrowserActivity).toHaveBeenCalledWith('browser-1');
  });

  it('persists streamed recording chunks, logs receipt, and records browser activity', async () => {
    const { container, browserService } = createContainer();

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/recording/chunk', {
      method: 'POST',
      body: JSON.stringify({
        browserId: 'browser-1',
        chunkBase64: 'dmhkZW8=',
        mimeType: 'video/webm',
        chunkIndex: 0,
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(200);
    expect(browserService.persistExtensionRecordingChunk).toHaveBeenCalledWith('browser-1', 'dmhkZW8=');
    expect(telemetry.log).toHaveBeenCalledWith(
      'debug',
      'extension recording chunk received',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'browse_tool.extension.recording.chunk_received': true,
          'browse_tool.browser.id': 'browser-1',
          'browse_tool.recording.chunk_bytes': 5,
          'browse_tool.recording.total_bytes': 5,
          'browse_tool.recording.chunk_count': 1,
          'browse_tool.recording.chunk_index': 0,
          'browse_tool.recording.mime_type': 'video/webm',
        }),
      }),
    );
    expect(browserService.recordBrowserActivity).toHaveBeenCalledWith('browser-1');
  });

  it.each([
    [429, 'in-flight-chunks-exceeded', 'In-flight recording chunk limit exceeded (max 4).'],
    [413, 'output-size-exceeded', 'Recording output size limit exceeded (max 536870912).'],
    [409, 'closed', 'Recording for browser "browser-1" is already finalized; late chunk rejected.'],
  ] as const)('returns explicit %i when recording chunk admission rejects (%s)', async (statusCode, code, message) => {
    const { container, browserService } = createContainer();
    vi.mocked(browserService.persistExtensionRecordingChunk).mockRejectedValueOnce(
      new RecordingAdmissionError({ statusCode, code, message }),
    );

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/recording/chunk', {
      method: 'POST',
      body: JSON.stringify({
        browserId: 'browser-1',
        chunkBase64: 'dmhkZW8=',
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(statusCode);
    expect(await response.json()).toEqual({ success: false, error: message });
    expect(browserService.recordBrowserActivity).not.toHaveBeenCalled();
  });

  it.each([
    [429, 'max-active-recordings', 'Maximum concurrent recordings (2) reached.'],
    [413, 'output-size-exceeded', 'Recording output size limit exceeded (max 536870912).'],
    [409, 'closed', 'Recording for browser "browser-1" is already finalized; late artifact rejected.'],
  ] as const)('returns explicit %i when recording artifact upload rejects (%s)', async (statusCode, code, message) => {
    const { container, browserService } = createContainer();
    vi.mocked(browserService.persistExtensionRecordingArtifact).mockRejectedValueOnce(
      new RecordingAdmissionError({ statusCode, code, message }),
    );

    const app = mountExtensionRoutes(container);
    const response = await app.request('http://localhost:3010/extension/recording', {
      method: 'POST',
      body: JSON.stringify({
        browserId: 'browser-1',
        videoBase64: 'dmhkZW8=',
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(statusCode);
    expect(await response.json()).toEqual({ success: false, error: message });
    expect(browserService.recordBrowserActivity).not.toHaveBeenCalled();
  });

  it('relays browser log events through server telemetry', async () => {
    const { container } = createContainer();
    const app = mountExtensionRoutes(container);

    const response = await app.request('http://localhost:3010/extension/browser-log', {
      method: 'POST',
      body: JSON.stringify({
        level: 'warn',
        message: 'offscreen recording chunk persisted',
        attributes: {
          'browse_tool.extension.component': 'offscreen-recording',
          'browse_tool.recording.chunk_count': 2,
        },
      }),
      headers: {
        'content-type': 'application/json',
      },
    });

    expect(response.status).toBe(200);
    expect(telemetry.log).toHaveBeenCalledWith(
      'warn',
      'offscreen recording chunk persisted',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'browse_tool.extension.log_relay': true,
          'browse_tool.extension.component': 'offscreen-recording',
          'browse_tool.recording.chunk_count': 2,
        }),
      }),
    );
  });

  it('rejects oversized control and browser-log payloads with 413', async () => {
    const { container } = createContainer();
    const app = mountExtensionRoutes(container);
    const oversized = JSON.stringify({ message: 'x'.repeat(1024 * 1024 + 128) });

    const response = await app.request('http://localhost:3010/extension/browser-log', {
      method: 'POST',
      body: oversized,
      headers: { 'content-type': 'application/json' },
    });

    expect(response.status).toBe(413);
    expect(telemetry.log).not.toHaveBeenCalled();
  });

  it('rejects oversized task result payloads with 413', async () => {
    const { container, extensionTaskQueue } = createContainer();
    const app = mountExtensionRoutes(container);
    const oversized = JSON.stringify({
      taskId: 'task-oversized',
      success: true,
      result: { content: [{ type: 'text', text: 'x'.repeat(16 * 1024 * 1024 + 128) }] },
    });

    const response = await app.request('http://localhost:3010/extension/result', {
      method: 'POST',
      body: oversized,
      headers: { 'content-type': 'application/json' },
    });

    expect(response.status).toBe(413);
    expect(extensionTaskQueue.submitResult).not.toHaveBeenCalled();
  });
});
