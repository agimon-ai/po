/**
 * HTTP Server for Log Ingestion
 *
 * DESIGN PATTERNS:
 * - Hono for HTTP routing and middleware
 * - Dependency injection via Effect composition root
 * - Service layer for business logic
 * - Effect Schema validation for request payloads
 *
 * CODING STANDARDS:
 * - Use Hono for HTTP routing and middleware
 * - Use rate limiting for POST /logs endpoint
 * - Use CORS middleware for cross-origin requests
 * - Use Effect Schema for request validation
 * - Keep route handlers thin, delegate to services
 *
 * AVOID:
 * - Business logic in route handlers
 * - Missing rate limiting on write endpoints
 * - Missing validation for request payloads
 */

import { Schema, SchemaIssue } from 'effect';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { rateLimiter } from 'hono-rate-limiter';
import { cors } from 'hono/cors';

import packageJson from '../../package.json' with { type: 'json' };
import { isoTimestamp } from '../api/isoTimestamp.js';
import { type Container, LogSinkHostTag, LogStorageServiceTag } from '../container/index.js';
import { LogMetricsService } from '../services/LogMetricsService.js';
import { LogQueryService } from '../services/LogQueryService.js';
import { LogSearchService } from '../services/LogSearchService.js';
import type { LogShardStore } from '../services/LogShardStore.js';
import type { LogStorageService } from '../services/LogStorageService.js';
import type { NewLogEntry } from '../types/log.types.js';
import type {
  OtlpLogRecord,
  OtlpLogsRequest,
  OtlpResource,
  OtlpResourceLogs,
  OtlpResourceSpans,
  OtlpScalarValue,
  OtlpSpan,
  OtlpTraceRequest,
} from '../types/otlp.types.js';
import { createLogSinkLogger } from '../utils/logger.js';
import {
  coerceMetricNumber,
  isKnownTokenUsageMetadataKey,
  isSafeTokenUsageMetadataValue,
} from '../utils/metricNormalization.js';
import { createApiRouter, type DashboardServices } from './dashboard/routes/api.js';
import { createDashboardRouter } from './dashboard/routes/dashboard.js';

const MAX_REQUEST_BYTES = 5 * 1024 * 1024;
const MAX_LOG_BATCH_SIZE = 1000;
const MAX_OTLP_RECORDS = 2000;
const INGEST_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const INGEST_RATE_LIMIT = 10_000;
const MAX_SERVICE_NAME_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 8000;
const MAX_ERROR_MESSAGE_LENGTH = 8000;
const MAX_ERROR_STACK_LENGTH = 32000;
const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
const SIGNAL_TYPES = ['log', 'span'] as const;
const HARD_SENSITIVE_KEY = /(authorization|cookie|email|account|password|secret|token|api[_-]?key|clientsecrethash)/i;
const PAYLOAD_KEY =
  /(prompt|tool[_-]?input|tool[_-]?output|request\.body|response\.body|command|argv|stdout|stderr|transcript)/i;

/**
 * Schema for log entry validation
 */
const logEntrySchema = Schema.Struct({
  timestamp: Schema.optional(isoTimestamp(false)),
  level: Schema.Literals(LOG_LEVELS),
  message: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(MAX_MESSAGE_LENGTH)),
  traceId: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/i, { message: 'traceId must be 32 hex characters' })),
  ),
  spanId: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/i, { message: 'spanId must be 16 hex characters' })),
  ),
  parentSpanId: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/i, { message: 'parentSpanId must be 16 hex characters' })),
  ),
  service: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH)),
  hostname: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
  pid: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  errorType: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
  errorMessage: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_ERROR_MESSAGE_LENGTH))),
  errorStack: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_ERROR_STACK_LENGTH))),
  sessionId: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  workflowRunId: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  workflowName: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  jobName: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  jobId: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  agentName: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  parentSessionId: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  workflowRunKey: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  workflowId: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  workflowWorkspace: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  stepName: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  phase: Schema.optional(Schema.String.check(Schema.isMaxLength(MAX_SERVICE_NAME_LENGTH))),
  signalType: Schema.optional(Schema.Literals(SIGNAL_TYPES)),
  durationMs: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});

/**
 * Schema for batch log ingestion
 */
const batchLogsSchema = Schema.Struct({
  logs: Schema.mutable(Schema.Array(logEntrySchema))
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(MAX_LOG_BATCH_SIZE)),
});

function parseUnixNanoToDate(value: string | undefined): Date {
  if (!value || !/^\d+$/.test(value)) {
    throw new Error('OTLP timestamp must be a numeric unix-nanoseconds string');
  }

  const timestampMs = Number(BigInt(value) / BigInt(1000000));
  return new Date(timestampMs);
}

function isValidHexId(value: string | undefined, expectedLength: number): boolean {
  return typeof value === 'string' && new RegExp(`^[0-9a-f]{${expectedLength}}$`, 'i').test(value);
}

function validateRequestSize(contentLengthHeader: string | undefined): string | null {
  if (!contentLengthHeader) {
    return null;
  }

  const contentLength = Number(contentLengthHeader);
  if (!Number.isFinite(contentLength) || contentLength <= 0) {
    return null;
  }

  if (contentLength > MAX_REQUEST_BYTES) {
    return `Request body exceeds ${MAX_REQUEST_BYTES} bytes`;
  }

  return null;
}

function redactSensitiveString(value: string): string {
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/((?:token|secret|password|api[_-]?key|clientsecrethash)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function summarizeSensitiveValue(value: unknown): Promise<{ length: number; sha256: string }> {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  return {
    length: serialized.length,
    sha256: await sha256Hex(serialized),
  };
}

async function sanitizeMetadataValue(key: string, value: unknown, allowPayloads: boolean): Promise<unknown> {
  if (HARD_SENSITIVE_KEY.test(key) && isKnownTokenUsageMetadataKey(key)) {
    if (value && typeof value === 'object') {
      return Array.isArray(value)
        ? Promise.all(value.map((item) => sanitizeMetadataValue(key, item, allowPayloads)))
        : Object.fromEntries(
            await Promise.all(
              Object.entries(value).map(async ([nestedKey, nestedValue]) => [
                nestedKey,
                await sanitizeMetadataValue(nestedKey, nestedValue, allowPayloads),
              ]),
            ),
          );
    }

    if (isSafeTokenUsageMetadataValue(value)) {
      return value;
    }
  }

  if (HARD_SENSITIVE_KEY.test(key)) {
    return '[REDACTED]';
  }

  // Sizes and counts under payload keys (transcript bytes, prompt counts) carry no content.
  if (PAYLOAD_KEY.test(key) && !allowPayloads && typeof value !== 'boolean' && coerceMetricNumber(value) === null) {
    return summarizeSensitiveValue(value);
  }

  if (typeof value === 'string') {
    return redactSensitiveString(value).slice(0, MAX_MESSAGE_LENGTH);
  }

  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => sanitizeMetadataValue(key, item, allowPayloads)));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(async ([nestedKey, nestedValue]) => [
          nestedKey,
          await sanitizeMetadataValue(nestedKey, nestedValue, allowPayloads),
        ]),
      ),
    );
  }

  return value;
}

async function sanitizeEntry(
  entry: NewLogEntry,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<NewLogEntry> {
  const allowPayloads = ['1', 'true', 'yes', 'on'].includes(
    String(env?.LOG_SINK_ALLOW_SENSITIVE_TELEMETRY ?? '').toLowerCase(),
  );
  const metadata = entry.metadata
    ? ((await sanitizeMetadataValue('metadata', entry.metadata, allowPayloads)) as Record<string, unknown>)
    : null;

  if (metadata?.['console.args'] === entry.message) {
    delete metadata['console.args'];
  }

  return {
    ...entry,
    message: redactSensitiveString(entry.message).slice(0, MAX_MESSAGE_LENGTH),
    metadata,
    errorMessage: entry.errorMessage
      ? redactSensitiveString(entry.errorMessage).slice(0, MAX_ERROR_MESSAGE_LENGTH)
      : null,
    errorStack: entry.errorStack ? redactSensitiveString(entry.errorStack).slice(0, MAX_ERROR_STACK_LENGTH) : null,
  };
}

function structuredFieldsFromMetadata(metadata: Record<string, unknown>): Partial<NewLogEntry> {
  const value = (...keys: string[]): string | null => {
    for (const key of keys) {
      const candidate = metadata[key];
      if (typeof candidate === 'string' && candidate.length > 0) {
        return candidate.slice(0, MAX_SERVICE_NAME_LENGTH);
      }
    }
    return null;
  };

  return {
    agentName: value('agent.name', 'agent'),
    // Shared server processes have no session env, so their records carry po.session.id.
    sessionId: value('agent.session.id', 'session.id', 'po.session.id', 'session_id'),
    parentSessionId: value('agent.parent_session.id', 'parent.session.id'),
    workflowRunId: value('workflow.run.id'),
    workflowRunKey: value('workflow.run.key'),
    workflowId: value('workflow.id'),
    workflowName: value('workflow.name'),
    workflowWorkspace: value('workflow.workspace'),
    jobId: value('workflow.job.id'),
    jobName: value('workflow.job.name'),
    stepName: value('workflow.step.name'),
    phase: value('workflow.phase'),
  };
}

async function parseJsonRequestBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch (error) {
    throw new Error(`Invalid JSON body: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function validateOtlpTraceRequest(body: OtlpTraceRequest): void {
  if (!Array.isArray(body.resourceSpans) || body.resourceSpans.length === 0) {
    throw new Error('Invalid OTLP trace request: missing resourceSpans');
  }

  let spanCount = 0;
  for (const resourceSpan of body.resourceSpans) {
    if (!Array.isArray(resourceSpan.scopeSpans)) {
      throw new Error('Invalid OTLP trace request: scopeSpans must be an array');
    }

    for (const scopeSpan of resourceSpan.scopeSpans) {
      if (!Array.isArray(scopeSpan.spans)) {
        throw new Error('Invalid OTLP trace request: spans must be an array');
      }

      for (const span of scopeSpan.spans) {
        spanCount += 1;
        if (spanCount > MAX_OTLP_RECORDS) {
          throw new Error(`OTLP trace request exceeds ${MAX_OTLP_RECORDS} spans`);
        }

        if (!isValidHexId(span.traceId, 32)) {
          throw new Error('Invalid OTLP trace request: traceId must be 32 hex characters');
        }

        if (!isValidHexId(span.spanId, 16)) {
          throw new Error('Invalid OTLP trace request: spanId must be 16 hex characters');
        }

        if (span.parentSpanId && !isValidHexId(span.parentSpanId, 16)) {
          throw new Error('Invalid OTLP trace request: parentSpanId must be 16 hex characters');
        }

        if (!span.name || span.name.length > MAX_MESSAGE_LENGTH) {
          throw new Error('Invalid OTLP trace request: span name is missing or too long');
        }

        parseUnixNanoToDate(span.startTimeUnixNano);
        parseUnixNanoToDate(span.endTimeUnixNano);
      }
    }
  }
}

function validateOtlpLogsRequest(body: OtlpLogsRequest): void {
  if (!Array.isArray(body.resourceLogs) || body.resourceLogs.length === 0) {
    throw new Error('Invalid OTLP logs request: missing resourceLogs');
  }

  let recordCount = 0;
  for (const resourceLog of body.resourceLogs) {
    if (!Array.isArray(resourceLog.scopeLogs)) {
      throw new Error('Invalid OTLP logs request: scopeLogs must be an array');
    }

    for (const scopeLog of resourceLog.scopeLogs) {
      if (!Array.isArray(scopeLog.logRecords)) {
        throw new Error('Invalid OTLP logs request: logRecords must be an array');
      }

      for (const logRecord of scopeLog.logRecords) {
        recordCount += 1;
        if (recordCount > MAX_OTLP_RECORDS) {
          throw new Error(`OTLP logs request exceeds ${MAX_OTLP_RECORDS} log records`);
        }

        if (logRecord.traceId && !isValidHexId(logRecord.traceId, 32)) {
          throw new Error('Invalid OTLP logs request: traceId must be 32 hex characters');
        }

        if (logRecord.spanId && !isValidHexId(logRecord.spanId, 16)) {
          throw new Error('Invalid OTLP logs request: spanId must be 16 hex characters');
        }

        if (logRecord.severityText && logRecord.severityText.length > 32) {
          throw new Error('Invalid OTLP logs request: severityText is too long');
        }

        parseUnixNanoToDate(logRecord.timeUnixNano);
      }
    }
  }
}

/**
 * Extract service name from OTLP resource attributes
 */
function extractServiceName(resourceSpans: OtlpResourceSpans): string {
  const serviceNameAttr = resourceSpans.resource?.attributes?.find((attr) => attr.key === 'service.name');
  return serviceNameAttr?.value?.stringValue || 'unknown-service';
}

/**
 * Extract attribute value as string
 */
function getAttributeValue(
  attributes: Array<{ key: string; value: OtlpScalarValue }> | undefined,
  key: string,
): string | undefined {
  const attr = attributes?.find((a) => a.key === key);
  return attr ? scalarText(attr.value) : undefined;
}

function scalarText(value: OtlpScalarValue): string | undefined {
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.intValue !== undefined) return String(value.intValue);
  if (value.doubleValue !== undefined) return String(value.doubleValue);
  if (value.boolValue !== undefined) return String(value.boolValue);
  return undefined;
}

/** Most array items joined into one log message; nested arrays and lists are skipped. */
const MAX_LOG_BODY_ARRAY_ITEMS = 32;

/**
 * Extract service name from OTLP resource logs attributes
 */
function extractServiceNameFromResourceLogs(resourceLogs: OtlpResourceLogs): string {
  const serviceNameAttr = resourceLogs.resource?.attributes?.find((attr) => attr.key === 'service.name');
  return serviceNameAttr?.value?.stringValue || 'unknown-service';
}

interface OtlpProcessResource {
  pid: number | null;
  metadata: Record<string, unknown>;
}

function parseProcessId(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Keep only process identity fields that are safe and useful for lifecycle
 * attribution. Resource payloads such as argv or command lines are deliberately
 * excluded because they can contain credentials.
 */
function extractOtlpProcessResource(resource: OtlpResource | undefined): OtlpProcessResource {
  const metadata: Record<string, unknown> = {};
  const parentPid = parseProcessId(getAttributeValue(resource?.attributes, 'process.parent_pid'));
  const processGroupId = parseProcessId(getAttributeValue(resource?.attributes, 'process.pgid'));
  const processStartTime = getAttributeValue(resource?.attributes, 'process.start_time');
  const serviceVersion = getAttributeValue(resource?.attributes, 'service.version');

  if (parentPid !== undefined) metadata['process.parent_pid'] = parentPid;
  if (processGroupId !== undefined) metadata['process.pgid'] = processGroupId;
  if (processStartTime) metadata['process.start_time'] = processStartTime.slice(0, MAX_SERVICE_NAME_LENGTH);
  if (serviceVersion) metadata['resource.service.version'] = serviceVersion.slice(0, MAX_SERVICE_NAME_LENGTH);

  return {
    pid: parseProcessId(getAttributeValue(resource?.attributes, 'process.pid')) ?? null,
    metadata,
  };
}

/**
 * Convert OTLP severity number to log level string
 */
function severityNumberToLevel(severityNumber: number | undefined): string {
  if (severityNumber === undefined) return 'info';
  // OTEL severity: 1-4 TRACE, 5-8 DEBUG, 9-12 INFO, 13-16 WARN, 17-20 ERROR, 21-24 FATAL
  if (severityNumber <= 4) return 'trace';
  if (severityNumber <= 8) return 'debug';
  if (severityNumber <= 12) return 'info';
  if (severityNumber <= 16) return 'warn';
  if (severityNumber <= 20) return 'error';
  return 'fatal';
}

/**
 * Agent-run scoping read from ingest request headers. The launcher scripts inject
 * these via OTEL_EXPORTER_OTLP_HEADERS so telemetry can be filtered per agent run /
 * workflow without relying on resource attributes (which OTLP ingest does not persist).
 */
interface IngestEnrichment {
  sessionId: string | null;
  workflowRunId: string | null;
  workflowName: string | null;
  jobName: string | null;
  jobId: string | null;
  agent: string | null;
  parentSessionId: string | null;
  workflowRunKey: string | null;
  workflowId: string | null;
  workflowWorkspace: string | null;
  stepName: string | null;
  phase: string | null;
}

function extractEnrichment(c: Context): IngestEnrichment {
  const header = (name: string): string | null => {
    const value = c.req.header(name);
    return value && value.length > 0 ? value.slice(0, MAX_SERVICE_NAME_LENGTH) : null;
  };

  return {
    sessionId: header('x-agent-session-id'),
    workflowRunId: header('x-workflow-run-id'),
    workflowName: header('x-workflow-name'),
    jobName: header('x-workflow-job-name'),
    jobId: header('x-workflow-job-id'),
    agent: header('x-agent'),
    parentSessionId: header('x-agent-parent-session-id'),
    workflowRunKey: header('x-workflow-run-key'),
    workflowId: header('x-workflow-id'),
    workflowWorkspace: header('x-workflow-workspace'),
    stepName: header('x-workflow-step-name'),
    phase: header('x-workflow-phase'),
  };
}

/**
 * Merge request-level enrichment onto a converted log entry. The `x-agent` header
 * is used as the service name only when the payload did not carry a real one.
 */
function withEnrichment(entry: NewLogEntry, enrichment: IngestEnrichment): NewLogEntry {
  return {
    ...entry,
    service: entry.service === 'unknown-service' && enrichment.agent ? enrichment.agent : entry.service,
    sessionId: entry.sessionId ?? enrichment.sessionId,
    workflowRunId: entry.workflowRunId ?? enrichment.workflowRunId,
    workflowName: entry.workflowName ?? enrichment.workflowName,
    jobName: entry.jobName ?? enrichment.jobName,
    jobId: entry.jobId ?? enrichment.jobId,
    agentName: entry.agentName ?? enrichment.agent,
    parentSessionId: entry.parentSessionId ?? enrichment.parentSessionId,
    workflowRunKey: entry.workflowRunKey ?? enrichment.workflowRunKey,
    workflowId: entry.workflowId ?? enrichment.workflowId,
    workflowWorkspace: entry.workflowWorkspace ?? enrichment.workflowWorkspace,
    stepName: entry.stepName ?? enrichment.stepName,
    phase: entry.phase ?? enrichment.phase,
  };
}

/**
 * Convert OTLP log record to NewLogEntry
 */
function convertOtlpLogRecordToLogEntry(
  logRecord: OtlpLogRecord,
  serviceName: string,
  processResource: OtlpProcessResource,
): NewLogEntry {
  const timestamp = parseUnixNanoToDate(logRecord.timeUnixNano);

  // Get log level from severity
  const level = logRecord.severityText?.toLowerCase() || severityNumberToLevel(logRecord.severityNumber);

  // Extract message from body
  let message = '';
  if (logRecord.body?.stringValue) {
    message = logRecord.body.stringValue;
  } else if (logRecord.body?.kvlistValue) {
    // Convert key-value list to JSON string
    const kvObj: Record<string, unknown> = {};
    for (const kv of logRecord.body.kvlistValue.values) {
      const val = kv.value.stringValue ?? kv.value.intValue ?? kv.value.doubleValue ?? kv.value.boolValue;
      kvObj[kv.key] = val;
    }
    message = JSON.stringify(kvObj);
  } else if (logRecord.body?.arrayValue) {
    message = logRecord.body.arrayValue.values
      .slice(0, MAX_LOG_BODY_ARRAY_ITEMS)
      .map(scalarText)
      .filter((part) => part !== undefined)
      .join(' ');
  }

  // Build metadata from attributes
  const metadata: Record<string, unknown> = { ...processResource.metadata };
  let errorType: string | null = null;
  let errorMessage: string | null = null;
  let errorStack: string | null = null;
  let resolvedServiceName = serviceName;

  if (logRecord.attributes) {
    for (const attr of logRecord.attributes) {
      const value = attr.value.stringValue ?? attr.value.intValue ?? attr.value.doubleValue ?? attr.value.boolValue;
      // Extract error info from standard OTEL attributes
      if (attr.key === 'exception.type') {
        errorType = String(value);
      } else if (attr.key === 'exception.message') {
        errorMessage = String(value);
      } else if (attr.key === 'exception.stacktrace') {
        errorStack = String(value);
      } else if (attr.key === 'service.name' && value) {
        resolvedServiceName = String(value).slice(0, MAX_SERVICE_NAME_LENGTH);
        metadata['resource.service.name'] = serviceName;
      } else {
        metadata[attr.key] = value;
      }
    }
  }

  return {
    timestamp,
    level,
    message: message || `[LOG] ${serviceName}`,
    traceId: logRecord.traceId ?? null,
    spanId: logRecord.spanId ?? null,
    parentSpanId: null,
    service: resolvedServiceName,
    hostname: null,
    pid: processResource.pid,
    metadata: Object.keys(metadata).length > 0 ? metadata : null,
    errorType: errorType ?? (typeof metadata['error.type'] === 'string' ? metadata['error.type'] : null),
    errorMessage,
    errorStack,
    signalType: 'log',
    ...structuredFieldsFromMetadata(metadata),
  };
}

/**
 * Convert OTLP span to NewLogEntry
 */
function convertOtlpSpanToLogEntry(
  span: OtlpSpan,
  serviceName: string,
  processResource: OtlpProcessResource,
): NewLogEntry {
  const timestamp = parseUnixNanoToDate(span.startTimeUnixNano);

  // Determine log level from span status
  const statusCode = span.status?.code;
  let level = 'info';
  if (statusCode === 2) {
    // ERROR status
    level = 'error';
  } else if (statusCode === 1) {
    // OK status
    level = 'info';
  }

  // Span attributes win; Effect's OtlpTracer reports failures as an `exception` event instead.
  const exceptionEvent = span.events?.find((event) => event.name === 'exception');
  const errorType =
    getAttributeValue(span.attributes, 'exception.type') ??
    getAttributeValue(span.attributes, 'error.type') ??
    getAttributeValue(exceptionEvent?.attributes, 'exception.type');
  const errorMessage =
    getAttributeValue(span.attributes, 'exception.message') ??
    getAttributeValue(exceptionEvent?.attributes, 'exception.message') ??
    (statusCode === 2 ? span.status?.message : undefined);
  const errorStack =
    getAttributeValue(span.attributes, 'exception.stacktrace') ??
    getAttributeValue(exceptionEvent?.attributes, 'exception.stacktrace');

  // Build metadata from attributes
  const metadata: Record<string, unknown> = { ...processResource.metadata };
  let resolvedServiceName = serviceName;
  if (span.attributes) {
    for (const attr of span.attributes) {
      const value = attr.value.stringValue ?? attr.value.intValue ?? attr.value.doubleValue ?? attr.value.boolValue;
      metadata[attr.key] = value;
      if (attr.key === 'service.name' && value) {
        resolvedServiceName = String(value).slice(0, MAX_SERVICE_NAME_LENGTH);
        metadata['resource.service.name'] = serviceName;
      }
    }
  }

  // Add span metadata
  metadata.spanName = span.name;
  metadata.spanKind = span.kind;
  if (span.status?.message) {
    metadata.statusMessage = span.status.message;
  }

  return {
    timestamp,
    level,
    message: `[SPAN] ${span.name}`,
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId ?? null,
    service: resolvedServiceName,
    hostname: null,
    pid: processResource.pid,
    metadata,
    errorType: errorType ?? null,
    errorMessage: errorMessage ?? null,
    errorStack: errorStack ?? null,
    signalType: 'span',
    durationMs: Math.max(0, Number((BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / BigInt(1000000))),
    ...structuredFieldsFromMetadata(metadata),
  };
}

function shardDashboardServices(store: LogShardStore): DashboardServices {
  function head<T>(run: (storage: LogStorageService) => Promise<T>) {
    return store.withHead((reader) => (reader ? run(reader) : store.withEmptyHead(run)));
  }
  function report<T>(run: (storage: LogStorageService) => Promise<T>) {
    return store.hasSharedMetrics() ? store.withMetrics(run) : head(run);
  }
  return {
    query: {
      queryLogs: (...args) => head((reader) => new LogQueryService(reader).queryLogs(...args)),
      getActiveServices: (...args) => report((reader) => new LogQueryService(reader).getActiveServices(...args)),
      getStatistics: (...args) => report((reader) => new LogQueryService(reader).getStatistics(...args)),
    },
    search: {
      searchLogsPaginated: (...args) => head((reader) => new LogSearchService(reader).searchLogsPaginated(...args)),
    },
    metrics: {
      getMetrics: (...args) => report((reader) => new LogMetricsService(reader).getMetrics(...args)),
    },
  };
}

/**
 * Create HTTP server for log ingestion
 *
 * @param container - service container
 * @returns Configured Hono app
 */
export interface CreateHttpServerOptions {
  dbPathHash?: string;
  shardStore?: LogShardStore;
  env?: Readonly<Record<string, string | undefined>>;
}

export function createHttpServer(container: Container, options?: CreateHttpServerOptions): Hono {
  const app = new Hono();
  const logStorageService = options?.shardStore ?? container.get(LogStorageServiceTag);
  const readHost = () => {
    try {
      return container.get(LogSinkHostTag);
    } catch {
      return undefined;
    }
  };
  const readHostEnv = (): Readonly<Record<string, string | undefined>> | undefined => {
    if (options?.env) return options.env;
    return readHost()?.env;
  };
  const host = readHost();
  const logger = createLogSinkLogger({
    env: options?.env ?? host?.env,
    writeStderr: host?.telemetry?.writeStderr,
  });
  // CORS middleware - allow all origins for trace ingestion
  // When credentials are included, origin must be specific (not '*')
  app.use(
    '*',
    cors({
      origin: (origin) => origin ?? null,
      credentials: true,
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Accept',
        'Authorization',
        'x-agent',
        'x-agent-session-id',
        'x-agent-parent-session-id',
        'x-workflow-run-id',
        'x-workflow-run-key',
        'x-workflow-id',
        'x-workflow-name',
        'x-workflow-workspace',
        'x-workflow-job-id',
        'x-workflow-job-name',
        'x-workflow-step-name',
        'x-workflow-phase',
      ],
    }),
  );

  // Health check endpoint
  app.get('/health', async (c) => {
    try {
      return c.json({
        status: 'healthy',
        dbPathHash: options?.dbPathHash,
        service: 'log-sink-mcp-http',
        serviceName: 'log-sink-mcp-http',
        version: packageJson.version,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      return c.json(
        {
          status: 'unhealthy',
          error: error instanceof Error ? error.message : String(error),
        },
        503,
      );
    }
  });

  // Rate limiter for the ingest endpoints.
  //
  // Loopback callers send neither x-forwarded-for nor x-real-ip, so falling back
  // to a single constant collapsed every client onto one bucket: the limit became
  // a daemon-wide budget that one noisy agent could exhaust for everyone. Fall
  // back to the agent identity headers so each service is metered separately.
  //
  // The ceiling only exists to bound a runaway client. A single agent process can
  // legitimately host dozens of OTLP batch processors, each exporting on its own
  // schedule, so it is sized well above realistic traffic; request size and record
  // count are capped independently.
  const ingestRateLimiter = rateLimiter({
    windowMs: INGEST_RATE_LIMIT_WINDOW_MS,
    limit: INGEST_RATE_LIMIT,
    standardHeaders: 'draft-6',
    keyGenerator: (c) => {
      return (
        c.req.header('x-forwarded-for') ||
        c.req.header('x-real-ip') ||
        c.req.header('x-agent-session-id') ||
        c.req.header('x-agent') ||
        'unknown'
      );
    },
  });

  // POST /logs endpoint with rate limiting and validation
  app.post('/logs', ingestRateLimiter, async (c) => {
    try {
      const requestTooLarge = validateRequestSize(c.req.header('content-length'));
      if (requestTooLarge) {
        return c.json({ success: false, error: requestTooLarge }, 413);
      }

      const body = await parseJsonRequestBody(c);

      // Validate with Effect Schema
      const validation = Schema.decodeUnknownResult(batchLogsSchema)(body);
      if (validation._tag === 'Failure') {
        return c.json(
          {
            success: false,
            error: 'Validation failed',
            details: SchemaIssue.makeFormatterStandardSchemaV1()(validation.failure.issue).issues,
          },
          400,
        );
      }

      const { logs } = validation.success;
      const enrichment = extractEnrichment(c);

      // Convert string timestamps to Date objects and apply request enrichment
      const logsToInsert = await Promise.all(
        logs.map((log) =>
          sanitizeEntry(
            withEnrichment(
              {
                ...log,
                timestamp: log.timestamp ? new Date(log.timestamp) : new Date(),
              },
              enrichment,
            ),
            readHostEnv(),
          ),
        ),
      );

      // Insert batch
      const insertedLogs = await logStorageService.insertBatch(logsToInsert);

      return c.json(
        {
          success: true,
          count: insertedLogs.length,
          message: `Successfully inserted ${insertedLogs.length} logs`,
        },
        201,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('Invalid JSON body')) {
        return c.json({ success: false, error: message }, 400);
      }

      logger.error('Failed to insert logs', { error });
      return c.json(
        {
          success: false,
          error: 'Failed to insert logs',
        },
        500,
      );
    }
  });

  // POST /v1/traces endpoint for OTLP trace ingestion
  app.post('/v1/traces', ingestRateLimiter, async (c) => {
    try {
      const requestTooLarge = validateRequestSize(c.req.header('content-length'));
      if (requestTooLarge) {
        return c.json({ success: false, error: requestTooLarge }, 413);
      }

      const body = (await parseJsonRequestBody(c)) as OtlpTraceRequest;
      validateOtlpTraceRequest(body);

      const enrichment = extractEnrichment(c);
      const logEntries: NewLogEntry[] = [];

      // Process each resource span
      for (const resourceSpan of body.resourceSpans) {
        const serviceName = extractServiceName(resourceSpan);
        const processResource = extractOtlpProcessResource(resourceSpan.resource);

        // Process each scope span
        for (const scopeSpan of resourceSpan.scopeSpans) {
          // Convert each span to a log entry
          for (const span of scopeSpan.spans) {
            const logEntry = await sanitizeEntry(
              withEnrichment(convertOtlpSpanToLogEntry(span, serviceName, processResource), enrichment),
              readHostEnv(),
            );
            logEntries.push(logEntry);
          }
        }
      }

      // Insert all log entries
      const insertedLogs = await logStorageService.insertBatch(logEntries);

      return c.json(
        {
          success: true,
          count: insertedLogs.length,
          message: `Successfully inserted ${insertedLogs.length} trace spans as logs`,
        },
        201,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('Invalid JSON body') || message.startsWith('Invalid OTLP') || message.startsWith('OTLP')) {
        return c.json({ success: false, error: message }, 400);
      }

      logger.error('Failed to insert OTLP traces', { error });
      return c.json(
        {
          success: false,
          error: 'Failed to insert OTLP traces',
        },
        500,
      );
    }
  });

  // POST /v1/logs endpoint for OTLP log ingestion
  app.post('/v1/logs', ingestRateLimiter, async (c) => {
    try {
      const requestTooLarge = validateRequestSize(c.req.header('content-length'));
      if (requestTooLarge) {
        return c.json({ success: false, error: requestTooLarge }, 413);
      }

      const body = (await parseJsonRequestBody(c)) as OtlpLogsRequest;
      validateOtlpLogsRequest(body);

      const enrichment = extractEnrichment(c);
      const logEntries: NewLogEntry[] = [];

      // Process each resource log
      for (const resourceLog of body.resourceLogs) {
        const serviceName = extractServiceNameFromResourceLogs(resourceLog);
        const processResource = extractOtlpProcessResource(resourceLog.resource);

        // Process each scope log
        for (const scopeLog of resourceLog.scopeLogs) {
          // Convert each log record to a log entry
          for (const logRecord of scopeLog.logRecords) {
            const logEntry = await sanitizeEntry(
              withEnrichment(convertOtlpLogRecordToLogEntry(logRecord, serviceName, processResource), enrichment),
              readHostEnv(),
            );
            logEntries.push(logEntry);
          }
        }
      }

      // Insert all log entries
      const insertedLogs = await logStorageService.insertBatch(logEntries);

      return c.json(
        {
          success: true,
          count: insertedLogs.length,
          message: `Successfully inserted ${insertedLogs.length} OTLP logs`,
        },
        201,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith('Invalid JSON body') || message.startsWith('Invalid OTLP') || message.startsWith('OTLP')) {
        return c.json({ success: false, error: message }, 400);
      }

      logger.error('Failed to insert OTLP logs', { error });
      return c.json(
        {
          success: false,
          error: 'Failed to insert OTLP logs',
        },
        500,
      );
    }
  });

  // Mount dashboard API routes
  const services = options?.shardStore && shardDashboardServices(options.shardStore);
  const apiRouter = createApiRouter(container, logger, services);
  app.route('/api', apiRouter);

  // Mount dashboard routes (should be last to not interfere with other routes)
  const dashboardRouter = createDashboardRouter(container, logger, services);
  app.route('/', dashboardRouter);

  return app;
}
