/**
 * OTLP Trace Ingestion Integration Tests
 *
 * Tests the OTLP /v1/traces endpoint end-to-end to verify:
 * - OTLP trace format parsing
 * - Span to log entry conversion
 * - Trace ID propagation to database
 * - Service name extraction from resource attributes
 */

import type { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  type Container,
  createContainer,
  LogQueryServiceTag,
  LogStorageServiceTag,
} from '../../src/container/index.js';
import { createHttpServer } from '../../src/server/http.js';
import type { LogQueryService } from '../../src/services/LogQueryService.js';
import type { LogStorageService } from '../../src/services/LogStorageService.js';
import type { OtlpTraceRequest } from '../../src/types/otlp.types.js';

describe('OTLP Trace Ingestion Integration Tests', () => {
  let container: Container;
  let app: Hono;
  let logStorageService: LogStorageService;
  let logQueryService: LogQueryService;

  beforeEach(async () => {
    container = createContainer();
    logStorageService = container.get(LogStorageServiceTag);
    logQueryService = container.get(LogQueryServiceTag);

    // Initialize in-memory database (auto-runs migrations)
    await logStorageService.initializeDatabase(':memory:', true);

    // Create HTTP server
    app = createHttpServer(container);
  });

  describe('POST /v1/traces - Valid OTLP Traces', () => {
    it('should ingest OTLP trace and convert spans to log entries', async () => {
      const traceId = 'a1b2c3d4e5f6789012345678901234ab';
      const spanId = '1234567890abcdef';
      const parentSpanId = 'fedcba0987654321';

      const otlpTrace: OtlpTraceRequest = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                {
                  key: 'service.name',
                  value: { stringValue: 'test-api' },
                },
                {
                  key: 'service.version',
                  value: { stringValue: '1.2.3' },
                },
                {
                  key: 'process.pid',
                  value: { intValue: '4321' },
                },
                {
                  key: 'process.parent_pid',
                  value: { intValue: '1234' },
                },
                {
                  key: 'process.pgid',
                  value: { intValue: '4300' },
                },
                {
                  key: 'process.start_time',
                  value: { stringValue: '2026-08-07T10:00:00.000Z' },
                },
                {
                  key: 'process.command_line',
                  value: { stringValue: 'node --api-key secret-value' },
                },
              ],
            },
            scopeSpans: [
              {
                scope: {
                  name: '@opentelemetry/instrumentation-http',
                  version: '0.52.0',
                },
                spans: [
                  {
                    traceId,
                    spanId,
                    parentSpanId,
                    name: 'GET /api/users',
                    kind: 2, // SERVER
                    startTimeUnixNano: '1704067200000000000', // 2024-01-01T00:00:00Z
                    endTimeUnixNano: '1704067200500000000', // 500ms later
                    attributes: [
                      {
                        key: 'http.method',
                        value: { stringValue: 'GET' },
                      },
                      {
                        key: 'http.target',
                        value: { stringValue: '/api/users' },
                      },
                      {
                        key: 'http.status_code',
                        value: { intValue: '200' },
                      },
                    ],
                    status: {
                      code: 1, // OK
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(otlpTrace),
      });

      const json = await response.json();

      expect(response.status).toBe(201);
      expect(json).toMatchObject({
        success: true,
        count: 1,
        message: 'Successfully inserted 1 trace spans as logs',
      });

      // Verify trace was stored in database
      const logs = await logQueryService.filterByTrace(traceId);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        traceId,
        spanId,
        parentSpanId,
        service: 'test-api',
        level: 'info',
        message: '[SPAN] GET /api/users',
        signalType: 'span',
        durationMs: 500,
        pid: 4321,
      });
      expect(logs[0].metadata).toMatchObject({
        'resource.service.version': '1.2.3',
        'process.parent_pid': 1234,
        'process.pgid': 4300,
        'process.start_time': '2026-08-07T10:00:00.000Z',
        'http.method': 'GET',
        'http.target': '/api/users',
        'http.status_code': '200',
        spanName: 'GET /api/users',
        spanKind: 2,
      });
      expect(logs[0].metadata).not.toHaveProperty('process.command_line');
    });

    it('should handle multiple spans in single trace', async () => {
      const traceId = 'aaaabbbbccccdddd1111222233334444';
      const rootSpanId = '1111111111111111';
      const childSpan1Id = '2222222222222222';
      const childSpan2Id = '3333333333333333';

      const otlpTrace: OtlpTraceRequest = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                {
                  key: 'service.name',
                  value: { stringValue: 'frontend-app' },
                },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: rootSpanId,
                    name: 'HTTP GET',
                    startTimeUnixNano: '1704067200000000000',
                    endTimeUnixNano: '1704067201000000000',
                    status: { code: 1 },
                  },
                  {
                    traceId,
                    spanId: childSpan1Id,
                    parentSpanId: rootSpanId,
                    name: 'fetch /api/users',
                    startTimeUnixNano: '1704067200100000000',
                    endTimeUnixNano: '1704067200800000000',
                    status: { code: 1 },
                  },
                  {
                    traceId,
                    spanId: childSpan2Id,
                    parentSpanId: rootSpanId,
                    name: 'render UserList',
                    startTimeUnixNano: '1704067200850000000',
                    endTimeUnixNano: '1704067200950000000',
                    status: { code: 1 },
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(otlpTrace),
      });

      const json = await response.json();

      expect(response.status).toBe(201);
      expect(json.count).toBe(3);

      // Verify all spans stored with same traceId
      const logs = await logQueryService.filterByTrace(traceId);
      expect(logs).toHaveLength(3);

      // Check parent-child relationships
      const rootSpan = logs.find((log) => log.spanId === rootSpanId);
      const child1 = logs.find((log) => log.spanId === childSpan1Id);
      const child2 = logs.find((log) => log.spanId === childSpan2Id);

      expect(rootSpan?.parentSpanId).toBeNull();
      expect(child1?.parentSpanId).toBe(rootSpanId);
      expect(child2?.parentSpanId).toBe(rootSpanId);
    });

    it('should extract error information from span attributes', async () => {
      const traceId = 'eeee5555ffff66661111222233334444';
      const spanId = '9999999999999999';

      const otlpTrace: OtlpTraceRequest = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                {
                  key: 'service.name',
                  value: { stringValue: 'error-service' },
                },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId,
                    name: 'POST /api/create',
                    startTimeUnixNano: '1704067200000000000',
                    endTimeUnixNano: '1704067200100000000',
                    attributes: [
                      {
                        key: 'exception.type',
                        value: { stringValue: 'ValidationError' },
                      },
                      {
                        key: 'exception.message',
                        value: { stringValue: 'Invalid email format' },
                      },
                      {
                        key: 'exception.stacktrace',
                        value: {
                          stringValue: 'ValidationError: Invalid email format\n  at validate (app.js:42)',
                        },
                      },
                    ],
                    status: {
                      code: 2, // ERROR
                      message: 'Validation failed',
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(otlpTrace),
      });

      expect(response.status).toBe(201);

      // Verify error information extracted
      const logs = await logQueryService.filterByTrace(traceId);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        level: 'error',
        errorType: 'ValidationError',
        errorMessage: 'Invalid email format',
      });
      expect(logs[0].errorStack).toContain('ValidationError: Invalid email format');
      expect(logs[0].metadata).toMatchObject({
        statusMessage: 'Validation failed',
      });
    });

    it('should handle missing service.name with default', async () => {
      const traceId = 'bbbb1111cccc22223333444455556666';

      const otlpTrace: OtlpTraceRequest = {
        resourceSpans: [
          {
            resource: {
              attributes: [], // No service.name
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: '7777777777777777',
                    name: 'anonymous operation',
                    startTimeUnixNano: '1704067200000000000',
                    endTimeUnixNano: '1704067200100000000',
                    status: { code: 1 },
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(otlpTrace),
      });

      expect(response.status).toBe(201);

      const logs = await logQueryService.filterByTrace(traceId);
      expect(logs[0].service).toBe('unknown-service');
    });
  });

  describe('POST /v1/traces - Validation Errors', () => {
    it('should reject request missing resourceSpans', async () => {
      const invalidTrace = {};

      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(invalidTrace),
      });

      const json = await response.json();

      expect(response.status).toBe(400);
      expect(json.success).toBe(false);
      expect(json.error).toContain('missing resourceSpans');
    });

    it('should reject non-array resourceSpans', async () => {
      const invalidTrace = {
        resourceSpans: 'not an array',
      };

      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(invalidTrace),
      });

      const json = await response.json();

      expect(response.status).toBe(400);
      expect(json.success).toBe(false);
    });
  });

  describe('CORS Headers', () => {
    it('should include CORS headers on POST /v1/traces', async () => {
      const otlpTrace: OtlpTraceRequest = {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 'a1b2c3d4e5f6789012345678901234ab',
                    spanId: '1234567890abcdef',
                    name: 'test',
                    startTimeUnixNano: '1704067200000000000',
                    endTimeUnixNano: '1704067200100000000',
                    status: { code: 1 },
                  },
                ],
              },
            ],
          },
        ],
      };

      const response = await app.request('/v1/traces', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://example.com',
        },
        body: JSON.stringify(otlpTrace),
      });

      expect(response.headers.get('access-control-allow-origin')).toBe('*');
    });
  });
});
