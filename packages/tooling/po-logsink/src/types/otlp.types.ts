/**
 * OTLP (OpenTelemetry Protocol) Type Definitions
 *
 * DESIGN PATTERNS:
 * - Type definitions for OTLP trace format
 * - Simplified types for trace ingestion
 *
 * CODING STANDARDS:
 * - Use TypeScript interfaces for type safety
 * - Document field meanings
 * - Keep types minimal for performance
 *
 * AVOID:
 * - Including all OTLP fields (only what we need)
 * - Complex nested validation
 */

/** OTLP scalar AnyValue. Effect's serializer may send `intValue` as a JSON number. */
export interface OtlpScalarValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
}
/**
 * OTLP Span Status
 */
export interface OtlpSpanStatus {
  code?: number;
  message?: string;
}

/**
 * OTLP Span representing a single trace span
 */
export interface OtlpSpan {
  traceId: string; // 32 hex characters
  spanId: string; // 16 hex characters
  parentSpanId?: string; // 16 hex characters
  name: string; // Span name/operation
  kind?: number; // SpanKind enum
  startTimeUnixNano: string; // Nanosecond timestamp
  endTimeUnixNano: string; // Nanosecond timestamp
  attributes?: Array<{
    key: string;
    value: {
      stringValue?: string;
      intValue?: string;
      doubleValue?: number;
      boolValue?: boolean;
    };
  }>;
  status?: OtlpSpanStatus;
  /** Span events; only a recognized `exception` event is read. */
  events?: Array<{
    name: string;
    attributes?: Array<{ key: string; value: OtlpScalarValue }>;
  }>;
}

/**
 * OTLP Resource representing service metadata
 */
export interface OtlpResource {
  attributes?: Array<{
    key: string;
    value: {
      stringValue?: string;
      intValue?: string;
      doubleValue?: number;
      boolValue?: boolean;
    };
  }>;
}

/**
 * OTLP Scope Spans grouping spans by instrumentation scope
 */
export interface OtlpScopeSpans {
  scope?: {
    name?: string;
    version?: string;
  };
  spans: OtlpSpan[];
}

/**
 * OTLP Resource Spans grouping spans by resource (service)
 */
export interface OtlpResourceSpans {
  resource?: OtlpResource;
  scopeSpans: OtlpScopeSpans[];
}

/**
 * OTLP Trace Request body
 */
export interface OtlpTraceRequest {
  resourceSpans: OtlpResourceSpans[];
}

/**
 * OTLP Log Record representing a single log entry
 */
export interface OtlpLogRecord {
  timeUnixNano: string; // Nanosecond timestamp
  observedTimeUnixNano?: string; // When log was observed
  severityNumber?: number; // 1-24 severity levels
  severityText?: string; // TRACE, DEBUG, INFO, WARN, ERROR, FATAL
  body?: {
    stringValue?: string;
    kvlistValue?: {
      values: Array<{
        key: string;
        value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
      }>;
    };
    /** Effect's OtlpLogger emits multi-argument log messages as an array. */
    arrayValue?: { values: Array<OtlpScalarValue & { arrayValue?: unknown; kvlistValue?: unknown }> };
  };
  attributes?: Array<{
    key: string;
    value: {
      stringValue?: string;
      intValue?: string;
      doubleValue?: number;
      boolValue?: boolean;
    };
  }>;
  traceId?: string; // 32 hex characters (linked trace)
  spanId?: string; // 16 hex characters (linked span)
}

/**
 * OTLP Scope Logs grouping logs by instrumentation scope
 */
export interface OtlpScopeLogs {
  scope?: {
    name?: string;
    version?: string;
  };
  logRecords: OtlpLogRecord[];
}

/**
 * OTLP Resource Logs grouping logs by resource (service)
 */
export interface OtlpResourceLogs {
  resource?: OtlpResource;
  scopeLogs: OtlpScopeLogs[];
}

/**
 * OTLP Logs Request body
 */
export interface OtlpLogsRequest {
  resourceLogs: OtlpResourceLogs[];
}
