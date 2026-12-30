import type { Duration } from 'effect';

import type { PoLogLevel } from './logLevel';

export type TelemetryAttributes = Record<string, string | number | boolean>;

/** The composition's redaction policy, applied before any record is serialized. */
export interface TelemetrySanitizer {
  /** Keeps only admitted scalar attributes, hashing identifiers. */
  attributes(attributes: Readonly<Record<string, unknown>>): TelemetryAttributes;
  /** Metadata-only error attributes; must include `error.type` and never a message or stack. */
  error(error: unknown): TelemetryAttributes;
  /** Returns a trusted, pre-sanitized diagnostic, never the original error message. */
  callbackFailureMessage?(error: unknown): string | undefined;
}

/** Explicit OTLP signal URLs the host admitted; never read from ambient `OTEL_*` configuration. */
export interface ObservabilityOptions {
  readonly sanitize: TelemetrySanitizer;
  readonly serviceName: string;
  readonly serviceVersion?: string;
  /** Full OTLP/HTTP JSON traces URL, such as `http://127.0.0.1:4318/v1/traces`. */
  readonly tracesUrl?: string;
  /** Full OTLP/HTTP JSON logs URL, such as `http://127.0.0.1:4318/v1/logs`. */
  readonly logsUrl?: string;
  /** Only provided for an explicitly approved metrics collector, never for Log Sink. */
  readonly metricsUrl?: string;
  readonly resourceAttributes?: TelemetryAttributes;
  readonly exportInterval?: Duration.Input;
  readonly maxBatchSize?: number;
  readonly maxQueueSize?: number;
  readonly flushTimeout?: Duration.Input;
  readonly endpoint?: string;
  readonly endpointSource: 'env' | 'logsink' | 'none';
  /** Pipeline-wide headers only; per-session identity rides on each record. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Raw stderr channel for exporter faults, so a failing collector never feeds itself. */
  readonly notice?: (message: string) => void;
  /** Minimum log level admitted by the host pipeline. Defaults to 'info'. */
  readonly minimumLogLevel?: PoLogLevel;
}
