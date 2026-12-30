import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import type { PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { PoChildSessionHookRegistry } from '@agimon-ai/po-core/childSession';
import type { PoTelemetryOptions } from '@agimon-ai/po-core/telemetry';
import type { PoWorkflowContextService } from '@agimon-ai/po-core/workflow';

import type { LogMetricsRecorder } from '../services/metrics';
import type { MetricsSource } from './metricsSource';
import type { SinkStatus } from './sinkStatus';
export type TelemetryFactory = NonNullable<PoTelemetryOptions['telemetryFactory']>;
export type TelemetryAttributes = Record<string, string | number | boolean>;
export type RecordLevel = 'debug' | 'info' | 'warn' | 'error';

export interface PastDaySessionSummary {
  readonly sessionKey: string;
  readonly totalTokens: number;
  readonly totalRecords: number;
  readonly issueCount: number;
  readonly tokenCoveragePercent?: number;
}

export interface PiTelemetryExtensionOptions {
  /** Trusted optional step-session capability, never serialized. */
  workflowContext?: PoWorkflowContextService;
  /** Lazy lookup for step-session context so late bindings are observed. */
  resolveWorkflowContext?: () => PoWorkflowContextService | undefined;
  /** Optional observer seam, ordinary sessions never wait for it. */
  childSessionHookRegistry?: PoChildSessionHookRegistry;
  /** Lazy lookup for the child-session hook registry so late bindings are observed. */
  resolveChildSessionHookRegistry?: () => PoChildSessionHookRegistry | undefined;
  allowFileFallback?: boolean;
  /** Overrides the telemetry service identity. */
  serviceName?: string;
  /** Overrides the leader contribution owner. */
  leaderSource?: string;
  env?: Record<string, string | undefined>;
  minimumLogLevel?: PoLogLevel;
  telemetryFactory?: TelemetryFactory;
  /** The host's own pipeline, borrowed instead of a session exporter; the host alone shuts it down. */
  host?: PoHostTelemetryService;
  /** Receives every sanitized record, whether or not a sink is live. */
  metrics?: LogMetricsRecorder;
  /** Called once the sink backend is resolved, so the overlay can report it. */
  onSinkStatus?: (status: SinkStatus | undefined) => void;
  /** Overrides the sink-history transport; injected in tests. */
  metricsSource?: MetricsSource;
  /** Receives telemetry lifecycle failures without writing into the TUI. */
  onDiagnostic?: (message: string) => void;
  /**
   * Host-admitted execution-permission check for reading past-day session-key usage in `/log-metrics`.
   * Verified before opening a reader and again before returning; omitted or false stays status-only.
   */
  authorizePastDaySummary?: (execution: { readonly sessionId?: string }) => boolean;
  /** Optional past-day session-key reader, invoked only when `authorizePastDaySummary` permits it. */
  readPastDaySummary?: (sessionKey: string) => Promise<PastDaySessionSummary | undefined>;
}
