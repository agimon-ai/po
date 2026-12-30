import type { PoEmitLogLevel, PoLogLevel } from '@agimon-ai/po-contract/observability';

import type { NodeTelemetryHandle, NodeTelemetryOptions, ResolvedNodeTelemetryEndpoints } from '../node';

export type PoTelemetryHandle = NodeTelemetryHandle;

export type PoTelemetryEventLevel = PoEmitLogLevel;
export type PoTelemetryAttributes = Record<string, string | number | boolean>;

export interface PoTelemetryRecord {
  event: string;
  level: PoTelemetryEventLevel;
  attributes: PoTelemetryAttributes;
}

export interface PoTelemetryStatus {
  serviceName: string;
  packageName?: string;
  backend: NodeTelemetryHandle['backend'] | 'effect' | 'disabled';
  enabled: boolean;
  minimumLogLevel: PoLogLevel;
  endpoint?: string;
  endpointSource: NodeTelemetryHandle['endpointSource'];
  traces: boolean;
  fileFallback: boolean;
}

export interface PoTelemetryOptions {
  serviceName: string;
  packageName?: string;
  cwd?: string;
  workspaceRoot?: string;
  env?: Readonly<Record<string, string | undefined>>;
  minimumLogLevel?: PoLogLevel;
  enableTraces?: boolean;
  enableLogs?: boolean;
  allowFileFallback?: boolean;
  retryDelayMs?: number;
  telemetryFactory?: TelemetryFactory;
  endpointResolver?: EndpointResolver;
  warn?: (message: string) => void;
  onRecord?: (record: PoTelemetryRecord) => void;
  onStatus?: (status: PoTelemetryStatus) => void;
  /** A host-owned pipeline to borrow instead of resolving and creating an exporter; never shut down here. */
  backend?: PoTelemetryBackend;
}

/** A span the backend opened; attributes reach it already sanitized. */
export interface PoTelemetrySpan {
  readonly context?: PoTraceContext;
  setAttribute(key: string, value: string | number | boolean): void;
  setError(): void;
}

/** The narrow host pipeline contract: records arrive sanitized, and exceptions never cross it. */
export interface PoTelemetryBackend {
  readonly endpoint?: string;
  readonly endpointSource: NodeTelemetryHandle['endpointSource'];
  log(level: PoTelemetryEventLevel, event: string, attributes: PoTelemetryAttributes, context?: PoTraceContext): void;
  runInSpan<T>(
    name: string,
    attributes: PoTelemetryAttributes,
    parent: PoTraceContext | undefined,
    callback: (span: PoTelemetrySpan) => Promise<T>,
  ): Promise<T>;
  flush(): Promise<void>;
}

export interface PoTelemetryErrorOptions {
  /** Export the error as an OTEL exception. Callers must opt in because exception details can contain sensitive data. */
  includeException?: boolean;
}

export interface PoTraceContext {
  traceparent: string;
}

export interface PoTelemetry {
  isLevelEnabled(level: PoEmitLogLevel): boolean;
  recordTrace(event: string, attributes?: Record<string, unknown>): Promise<void>;
  recordDebug(event: string, attributes?: Record<string, unknown>): Promise<void>;
  /** `context` parents a record emitted after its span's callback returned, such as a response completion. */
  recordEvent(event: string, attributes?: Record<string, unknown>, context?: PoTraceContext): Promise<void>;
  recordWarning(event: string, error?: unknown, attributes?: Record<string, unknown>): Promise<void>;
  recordError(
    event: string,
    error?: unknown,
    attributes?: Record<string, unknown>,
    options?: PoTelemetryErrorOptions,
  ): Promise<void>;
  runInSpan<T>(
    name: string,
    attributes: Record<string, unknown>,
    callback: (context?: PoTraceContext) => Promise<T> | T,
    parent?: PoTraceContext,
  ): Promise<T>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  status(): PoTelemetryStatus;
}

export type TelemetryFactory = (options: NodeTelemetryOptions) => Promise<NodeTelemetryHandle>;
export type EndpointResolver = (options: {
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  packageName?: string;
  serviceName?: string;
  workspaceRoot?: string;
  discoverEndpoint?: boolean;
  healthCheck?: boolean;
}) => Promise<ResolvedNodeTelemetryEndpoints>;

export interface PoTelemetryRuntime {
  createNodeTelemetry: TelemetryFactory;
  resolveNodeTelemetryEndpoints: EndpointResolver;
}

export type PoTelemetryRuntimeLoader = () => Promise<PoTelemetryRuntime>;
