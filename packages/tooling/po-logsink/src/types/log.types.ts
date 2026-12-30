/**
 * Log Types
 *
 * DESIGN PATTERNS:
 * - Type-first development
 * - Align with Drizzle schema structure
 *
 * CODING STANDARDS:
 * - Export all log-related types
 * - Use descriptive names
 * - Leverage schema inference where possible
 */

import type { Log as DrizzleLog, NewLog as DrizzleNewLog } from '../models/schema.js';

/**
 * Log entry from database (inferred from Drizzle schema)
 */
export type LogEntry = DrizzleLog;

/**
 * New log entry for insertion (inferred from Drizzle schema)
 */
export type NewLogEntry = DrizzleNewLog;

/**
 * Log level enum
 */
export enum LogLevel {
  TRACE = 'trace',
  DEBUG = 'debug',
  INFO = 'info',
  WARN = 'warn',
  ERROR = 'error',
  FATAL = 'fatal',
}

/**
 * Query filters for log retrieval
 */
export interface QueryFilters {
  level?: LogLevel | LogLevel[];
  service?: string | string[];
  traceId?: string;
  spanId?: string;
  errorType?: string;
  sessionId?: string;
  workflowRunId?: string;
  workflowName?: string;
  jobName?: string;
  jobId?: string;
  agentName?: string;
  parentSessionId?: string;
  workflowRunKey?: string;
  workflowId?: string;
  workflowWorkspace?: string;
  stepName?: string;
  phase?: string;
  signalType?: 'log' | 'span';
  startTime?: Date;
  endTime?: Date;
  limit?: number;
  offset?: number;
}

/**
 * Search options for full-text search
 */
export interface SearchOptions extends QueryFilters {
  order?: 'asc' | 'desc' | 'relevance';
  includeTotal?: boolean;
  query: string;
}

/**
 * Log aggregation result
 */
export interface LogAggregation {
  service: string;
  level: LogLevel;
  count: number;
}

/**
 * Categories of agent-run problems surfaced from Claude Code / agent telemetry.
 * These are detected from event semantics, not just log severity. Agent tool
 * failures can be warning-level returned errors or INFO-level events with
 * success=false.
 */
export type AgentIssueCategory =
  | 'unresolved_failure'
  | 'tool_failure'
  | 'infrastructure_failure'
  | 'caller_error'
  | 'expected_failure'
  | 'page_state'
  | 'api_error'
  | 'api_refusal'
  | 'api_retries_exhausted'
  | 'tool_rejected'
  | 'log_error';

/**
 * A single detected agent problem with the context needed to diagnose it.
 */
export interface AgentIssue {
  category: AgentIssueCategory;
  timestamp: Date;
  level: string;
  message: string;
  service: string;
  sessionId: string | null;
  workflowRunId: string | null;
  workflowName: string | null;
  jobName: string | null;
  jobId: string | null;
  agentName: string | null;
  stepName: string | null;
  tool: string | null;
  errorType: string | null;
  statusCode: string | null;
  model: string | null;
  detail: string | null;
  traceId: string | null;
  spanId: string | null;
  fingerprint: string;
  occurrenceCount: number;
}

/**
 * Aggregated agent-issue report for harness review.
 */
export interface AgentIssuesReport {
  scanned: number;
  matchingLogs: number;
  truncated: boolean;
  coveragePercent: number;
  oldestScannedTimestamp: Date | null;
  totalIssues: number;
  uniqueIncidents: number;
  byCategory: Record<string, number>;
  byTool: Record<string, number>;
  byErrorType: Record<string, number>;
  bySession: Record<string, number>;
  issues: AgentIssue[];
}

/**
 * Filters accepted by agent-issue analysis.
 */
export interface AgentIssueFilters {
  sessionId?: string;
  workflowRunId?: string;
  workflowName?: string;
  jobName?: string;
  jobId?: string;
  agentName?: string;
  workflowRunKey?: string;
  workflowWorkspace?: string;
  stepName?: string;
  phase?: string;
  service?: string | string[];
  startTime?: Date;
  endTime?: Date;
}

export type LogMetricsGroupBy =
  | 'session'
  | 'workflow-run'
  | 'workflow-name'
  | 'job'
  | 'step'
  | 'agent'
  | 'model'
  | 'provider';

export type LogMetricsSort = 'last-seen' | 'total-tokens' | 'issues';

/** Rolling lookback window, resolved against "now" when no explicit start time is given. */
export type LogMetricsPeriod = 'day' | 'week' | 'month' | 'all';

/** Bucket width for the report timeline. Boundaries are local-time aligned. */
export type LogMetricsBucket = 'hour' | 'day' | 'week' | 'month';

export interface LogMetricsTimelineBucket extends TokenUsageMetrics {
  /**
   * Bucket start as an absolute instant (ISO 8601, UTC). Boundaries are aligned
   * to local time, so this renders as the previous UTC day east of Greenwich:
   * display `label` instead of slicing this string.
   */
  bucketStart: string;
  /** Local-time label: 'YYYY-MM-DD HH:00' for hour, 'YYYY-MM' for month, else 'YYYY-MM-DD'. */
  label: string;
  totalRecords: number;
  issueCount: number;
}

export type ToolMetricsSort = 'p90-total-tokens' | 'avg-total-tokens' | 'invocations';

export type ToolTokenAttribution = 'toolCallTurn' | 'toolOutputImpact';

export interface LogMetricsFilters extends AgentIssueFilters {
  model?: string | string[];
  provider?: string | string[];
}

export interface TokenUsageMetrics {
  /** Input as emitted by the source, which can exclude cached tokens. */
  inputTokens: number;
  /** Normalized input across usage records, when the reader has per-record data. */
  totalPromptTokens?: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  reasoningOutputTokens: number;
  usageEventCount: number;
  /** Completed requests with explicit cache reads. Omitted by aggregate-only readers. */
  requestCache?: {
    measuredRequests: number;
    hitRequests: number;
    totalPromptTokens: number;
    cachedInputTokens: number;
  };
}

export interface LogMetricGroupRow extends TokenUsageMetrics {
  key: string;
  sessionId: string | null;
  workflowRunKey: string | null;
  workflowRunId: string | null;
  workflowName: string | null;
  jobName: string | null;
  stepName: string | null;
  agentName: string | null;
  model: string | null;
  provider: string | null;
  firstSeen: Date | null;
  lastSeen: Date | null;
  totalRecords: number;
  logRecords: number;
  spanRecords: number;
  issueCount: number;
  failed: boolean;
  byCategory: Record<string, number>;
  models: Record<string, number>;
  providers: Record<string, number>;
  tokenCoveragePercent: number;
}

export interface TokenDistributionMetrics {
  samples: number;
  avgInputTokens: number;
  p50InputTokens: number;
  p90InputTokens: number;
  avgOutputTokens: number;
  p50OutputTokens: number;
  p90OutputTokens: number;
  avgTotalTokens: number;
  p50TotalTokens: number;
  p90TotalTokens: number;
}

export interface ToolMetricRow {
  toolName: string;
  invocationCount: number;
  models: Record<string, number>;
  providers: Record<string, number>;
  toolCallTurn: TokenDistributionMetrics;
  toolOutputImpact: TokenDistributionMetrics;
}

export type LogQueryPage = {
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
};

export interface LogMetricsReport {
  generatedAt: Date;
  groupBy: LogMetricsGroupBy;
  sort: LogMetricsSort;
  toolSort: ToolMetricsSort;
  period: LogMetricsPeriod;
  bucket: LogMetricsBucket;
  timeline: LogMetricsTimelineBucket[];
  filters: {
    startTime?: string;
    endTime?: string;
    sessionId?: string;
    workflowRunId?: string;
    workflowName?: string;
    jobName?: string;
    stepName?: string;
    agentName?: string;
    service?: string[];
    model?: string[];
    provider?: string[];
  };
  totals: TokenUsageMetrics & {
    /** Only requests with explicit cache readings. Null means no denominator. */
    cacheEfficiency?: {
      misses: number;
      requestHitPercent: number | null;
      promptReusePercent: number | null;
      uncachedPromptTokens: number;
    };
    /** UTF-16 text units only, excluding image data. Older records count as calls but not measurements. */
    codeMode?: Record<
      'exec' | 'run_script' | 'discover',
      {
        calls: number;
        measuredResults: number;
        textUnits: number;
        maxTextUnits: number;
        bodyUnits: number;
        maxBodyUnits: number;
        originalUnits: number;
        spilledSavedCalls: number;
        spilledUnavailableCalls: number;
      }
    >;
    totalRecords: number;
    logRecords: number;
    spanRecords: number;
    groupCount: number;
    returnedGroups: number;
    failedGroups: number;
    issueCount: number;
    tokenCoveragePercent: number;
    models: Record<string, number>;
    providers: Record<string, number>;
  };
  groups: LogMetricGroupRow[];
  tools: {
    returnedTools: number;
    rows: ToolMetricRow[];
  };
}

/**
 * Trace timeline entry
 */
export interface TraceTimelineEntry {
  timestamp: Date;
  service: string;
  spanId: string | null;
  parentSpanId?: string | null;
  level: LogLevel;
  message: string;
  duration?: number;
  signalType: 'log' | 'span';
  errorType: string | null;
  errorMessage: string | null;
}

export type UsageItemType = 'tool' | 'codemode' | 'skill';
export type UsageSort = 'calls' | 'sessions' | 'failures' | 'last-used' | 'name' | 'type' | 'package';
export type UsageOrder = 'asc' | 'desc';

export interface MemberReliability {
  succeeded: number;
  errors: number;
  blocked: number;
  pending: number;
  unknown: number;
  /** Subset of succeeded with a positive warning_count. */
  recoveredCalls: number;
  warnings: number;
}
export interface UsageItem {
  id: string;
  type: UsageItemType;
  name: string;
  package: string | null;
  inInventory: boolean | null;
  active: boolean | null;
  usageStatus: 'observed' | 'unknown';
  calls: number | null;
  sessions: number | null;
  failures: number | null;
  memberReliability?: MemberReliability;
  lastUsed: string | null;
}

export interface UsageCoverage {
  databaseAvailable: boolean;
  reason?: 'missing-database';
  inventoryAvailable: boolean;
  inventoryReady: boolean | null;
  observedEvents: {
    tool: number;
    codemode: number;
    skill: number;
  };
  truncated?: boolean;
}

export interface UsageTotals {
  items: number;
  inventoryItems: number;
  observedItems: number;
  unknownUsageItems: number;
  totalCalls: number | null;
  totalFailures: number | null;
  memberReliability?: MemberReliability;
}

export interface UsageReport {
  sort: UsageSort;
  order: UsageOrder;
  coverage: UsageCoverage;
  totals: UsageTotals;
  items: UsageItem[];
  pagination: LogQueryPage;
}
