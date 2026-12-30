/**
 * HTTP Server Integration Tests
 *
 * Tests the HTTP server endpoints end-to-end with real container and services.
 * Follows Vitest integration testing patterns.
 */

import type { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { type Container, createContainer, LogStorageServiceTag } from '../../src/container/index.js';
import { createHttpServer } from '../../src/server/http.js';
import type { LogStorageService } from '../../src/services/LogStorageService.js';

describe('HTTP Server Integration Tests', () => {
  let container: Container;
  let app: Hono;
  let logStorageService: LogStorageService;

  beforeEach(async () => {
    container = createContainer();
    logStorageService = container.get(LogStorageServiceTag);

    // Initialize in-memory database (auto-runs migrations)
    await logStorageService.initializeDatabase(':memory:', true);

    // Create HTTP server
    app = createHttpServer(container);
  });

  describe('GET /health', () => {
    it('should return healthy status', async () => {
      const response = await app.request('/health');
      const json = await response.json();

      expect(response.status).toBe(200);
      expect(json).toMatchObject({
        status: 'healthy',
        service: 'log-sink-mcp-http',
        serviceName: 'log-sink-mcp-http',
        version: '0.28.1',
      });
      expect(json.timestamp).toBeDefined();
    });

    it('should include CORS headers', async () => {
      const response = await app.request('/health', {
        headers: {
          Origin: 'http://localhost:3000',
        },
      });

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    });
  });

  describe('POST /logs - Valid Input', () => {
    it('should insert valid log batch successfully', async () => {
      const validLogs = {
        logs: [
          {
            timestamp: new Date().toISOString(),
            level: 'info',
            message: 'Test log message 1',
            service: 'test-service',
            hostname: 'test-host',
            pid: 12345,
            metadata: { key: 'value' },
          },
          {
            timestamp: new Date().toISOString(),
            level: 'error',
            message: 'Test error message',
            service: 'test-service',
            errorType: 'TypeError',
            errorMessage: 'Something went wrong',
            errorStack: 'Error: ...',
          },
        ],
      };

      const response = await app.request('/logs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(validLogs),
      });

      const json = await response.json();

      expect(response.status).toBe(201);
      expect(json).toMatchObject({
        success: true,
        count: 2,
        message: 'Successfully inserted 2 logs',
      });
    });

    it('should insert logs with trace IDs successfully', async () => {
      const logsWithTraceId = {
        logs: [
          {
            level: 'info',
            message: 'Request started',
            service: 'api-gateway',
            traceId: 'a1b2c3d4e5f6789012345678901234ab',
            spanId: '1234567890abcdef',
          },
        ],
      };

      const response = await app.request('/logs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(logsWithTraceId),
      });

      const json = await response.json();

      expect(response.status).toBe(201);
      expect(json.success).toBe(true);
    });
  });

  describe('POST /logs - Validation Errors', () => {
    it('should reject empty log array', async () => {
      const emptyLogs = { logs: [] };

      const response = await app.request('/logs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(emptyLogs),
      });

      const json = await response.json();

      expect(response.status).toBe(400);
      expect(json.success).toBe(false);
      expect(json.error).toBe('Validation failed');
    });

    it('should reject logs missing required fields', async () => {
      const invalidLogs = {
        logs: [{ level: 'info' }],
      };

      const response = await app.request('/logs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(invalidLogs),
      });

      const json = await response.json();

      expect(response.status).toBe(400);
      expect(json.success).toBe(false);
    });

    it('should reject invalid traceId format', async () => {
      const invalidTraceId = {
        logs: [
          {
            level: 'info',
            message: 'Test',
            service: 'test',
            traceId: 'invalid',
          },
        ],
      };

      const response = await app.request('/logs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(invalidTraceId),
      });

      const json = await response.json();

      expect(response.status).toBe(400);
      expect(json.success).toBe(false);
    });
  });

  describe('CORS Headers', () => {
    it('should include CORS headers on POST /logs', async () => {
      const validLog = {
        logs: [
          {
            level: 'info',
            message: 'Test',
            service: 'test',
          },
        ],
      };

      const response = await app.request('/logs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://example.com',
        },
        body: JSON.stringify(validLog),
      });

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('reads LOG_SINK_ALLOW_SENSITIVE_TELEMETRY from injected env without ambient globals', async () => {
      const permissiveApp = createHttpServer(container, { env: { LOG_SINK_ALLOW_SENSITIVE_TELEMETRY: '1' } });
      const response = await permissiveApp.request('/logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: [
            {
              level: 'info',
              message: 'Payload test',
              service: 'test-service',
              metadata: { prompt: 'hello world' },
            },
          ],
        }),
      });

      expect(response.status).toBe(201);
      const stored = await logStorageService.queryLogs({ limit: 1 });
      expect(stored[0]?.metadata).toMatchObject({ prompt: 'hello world' });
    });
  });
});
