import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { LOGSINK_METHODS, LOGSINK_TOOL_NAMES } from '../../schemas/logsink';
import type { LogsinkOperations } from '../logsink';

const DECLARATIONS = `interface LogScope { kind: 'session' | 'history'; sessionId?: string; startTime?: string; endTime?: string }
interface LogResponse<T> { scope: LogScope; data: T }
interface LogPage { offset: number; limit: number; hasMore: boolean; nextOffset: number | null }
interface LogFilters {
  /** Defaults to 'session'. 'history' requires explicit ISO startTime and endTime. */
  scope?: 'session' | 'history'; sessionId?: string; startTime?: string; endTime?: string;
  workflowRunId?: string; workflowName?: string; jobName?: string; jobId?: string;
  agentName?: string; workflowRunKey?: string; workflowWorkspace?: string; stepName?: string; phase?: string;
  service?: string | string[];
}
interface LogSearchBase extends LogFilters {
  level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | ('trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal')[];
  traceId?: string; spanId?: string; errorType?: string; parentSessionId?: string; workflowId?: string;
  signalType?: 'log' | 'span'; limit?: number; offset?: number; includeTotal?: boolean;
}
/** Filter-only query (supports chronological order; omit query). */
type LogFilterSearch = LogSearchBase & { query?: undefined; mode?: undefined; order?: 'asc' | 'desc' };
/** Full-text search (newest first unless overridden). */
type LogFtsSearch = LogSearchBase & { query: string; mode?: 'fts'; order?: 'asc' | 'desc' | 'relevance' };
interface LogAvailability { available: boolean; reason?: 'missing-database' }
interface LogRecord {
  id: string; timestamp: string; level: string; service: string; message: string;
  sessionId: string | null; traceId: string | null; spanId: string | null;
  metadata: Record<string, unknown> | null; errorType: string | null; errorMessage: string | null;
  parentSpanId: string | null; hostname: string | null; pid: number | null; errorStack: string | null;
  workflowRunId: string | null; workflowName: string | null; jobName: string | null; jobId: string | null;
  agentName: string | null; parentSessionId: string | null; workflowRunKey: string | null; workflowId: string | null;
  workflowWorkspace: string | null; stepName: string | null; phase: string | null; signalType: string | null;
  durationMs: number | null; createdAt: string;
}
interface LogSearch { mode: 'filter' | 'fts'; count: number; total?: number; window: { startTime: string; endTime: string }; truncated: boolean; results: LogRecord[]; pagination: LogPage }
type AgentIssueCategory =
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
interface LogIssue {
  category: AgentIssueCategory;
  timestamp: string;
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
interface LogIssues {
  scanned: number; matchingLogs: number; truncated: boolean; coveragePercent: number; oldestScannedTimestamp: string | null;
  totalIssues: number; uniqueIncidents: number; byCategory: Record<string, number>; byTool: Record<string, number>;
  byErrorType: Record<string, number>; bySession: Record<string, number>; issues: LogIssue[]; pagination: LogPage;
}
interface LogTraceEntry {
  timestamp: string;
  service: string;
  spanId: string | null;
  parentSpanId?: string | null;
  level: string;
  message: string;
  duration?: number;
  signalType: 'log' | 'span';
  errorType: string | null;
  errorMessage: string | null;
}
interface LogTrace { traceId: string; count: number; truncated: boolean; timeline: LogTraceEntry[]; pagination: LogPage }
interface LogStats { groupBy: string; signalType: 'log' | 'span' | 'all'; totalEntries: number; statistics: { service: string; level: string; count: number }[]; pagination: LogPage }
interface LogServices { count: number; truncated: boolean; services: string[]; pagination: LogPage }
interface LogTokens {
  inputTokens: number; totalPromptTokens: number; outputTokens: number; totalTokens: number;
  cachedInputTokens: number; reasoningOutputTokens: number; usageEventCount: number;
  /** Completed requests with explicit cache-read usage. */
  requestCache: { measuredRequests: number; hitRequests: number; totalPromptTokens: number; cachedInputTokens: number };
}
interface LogTokenDistribution { samples: number; avgInputTokens: number; p50InputTokens: number; p90InputTokens: number; avgOutputTokens: number; p50OutputTokens: number; p90OutputTokens: number; avgTotalTokens: number; p50TotalTokens: number; p90TotalTokens: number }
type LogMetricsGroupBy =
  | 'session'
  | 'workflow-run'
  | 'workflow-name'
  | 'job'
  | 'step'
  | 'agent'
  | 'model'
  | 'provider';

type LogMetricsSort = 'last-seen' | 'total-tokens' | 'issues';
type LogMetricsPeriod = 'day' | 'week' | 'month' | 'all';
type LogMetricsBucket = 'hour' | 'day' | 'week' | 'month';
type ToolMetricsSort = 'p90-total-tokens' | 'avg-total-tokens' | 'invocations';
interface LogMetricGroupRow extends LogTokens {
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
  firstSeen: string | null;
  lastSeen: string | null;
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
interface ToolMetricRow {
  toolName: string;
  invocationCount: number;
  models: Record<string, number>;
  providers: Record<string, number>;
  toolCallTurn: LogTokenDistribution;
  toolOutputImpact: LogTokenDistribution;
}
interface LogMetrics {
  generatedAt: string;
  groupBy: LogMetricsGroupBy;
  sort: LogMetricsSort;
  toolSort: ToolMetricsSort;
  period: LogMetricsPeriod;
  bucket: LogMetricsBucket;
  timeline: (LogTokens & { bucketStart: string; label: string; totalRecords: number; issueCount: number })[];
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
  totals: LogTokens & {
    /** Only requests with explicit cache readings. Null means no denominator. */
    cacheEfficiency?: { misses: number; requestHitPercent: number | null; promptReusePercent: number | null; uncachedPromptTokens: number };
    /** UTF-16 text units only, excluding image data. Older records count as calls but not measurements. */
    codeMode?: Record<'exec' | 'run_script' | 'discover', { calls: number; measuredResults: number; textUnits: number; maxTextUnits: number; bodyUnits: number; maxBodyUnits: number; originalUnits: number; spilledSavedCalls: number; spilledUnavailableCalls: number }>;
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
  pagination: { groups: LogPage; tools: LogPage; timeline: LogPage };
}
type UsageItemType = 'tool' | 'codemode' | 'skill';
type UsageSort = 'calls' | 'sessions' | 'failures' | 'last-used' | 'name' | 'type' | 'package';
interface MemberReliability {
  succeeded: number;
  errors: number;
  blocked: number;
  pending: number;
  unknown: number;
  /** Subset of succeeded with a positive warning_count. */
  recoveredCalls: number;
  warnings: number;
}
interface UsageItem {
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
interface UsageReport {
  sort: UsageSort;
  order: 'asc' | 'desc';
  coverage: {
    databaseAvailable: boolean;
    reason?: 'missing-database';
    inventoryAvailable: boolean;
    inventoryReady: boolean | null;
    observedEvents: { tool: number; codemode: number; skill: number };
    truncated?: boolean;
  };
  totals: {
    items: number;
    inventoryItems: number;
    observedItems: number;
    unknownUsageItems: number;
    totalCalls: number | null;
    totalFailures: number | null;
    memberReliability?: MemberReliability;
  };
  items: UsageItem[];
  pagination: LogPage;
}
interface LinkedIssueSummaryEntry {
  issueId: string;
  category: AgentIssueCategory | 'other';
  count: number;
  recurrenceCount: number;
  recurring: boolean;
  firstSeen: string;
  lastSeen: string;
  recovery: 'active' | 'recovered' | 'unknown';
  errorClass?: string;
  statusCode?: string;
  toolName?: string;
  workflowRunId?: string;
}
interface LinkedIssueSummaryReport {
  scope: LogScope;
  window: { startTime: string; endTime: string; durationMs: number };
  available: boolean;
  reason?: 'missing-database' | 'unauthorized';
  totalIssues: number;
  uniqueIncidents: number;
  recurringIncidents: number;
  excludedIntelligenceDiagnostics: number;
  truncated: boolean;
  coveragePercent: number;
  byCategory: Record<string, number>;
  issues: LinkedIssueSummaryEntry[];
}
declare const logsink: {
  /** Retained storage availability, not proof that the collector is capturing now. */
  status(): Promise<LogResponse<LogAvailability>>;
  /** Filter or full-text search. Defaults to newest first over 24 hours. Set includeTotal for exact counts. History requires explicit ISO startTime and endTime. Pages default to limit 100 (max 1000), offset 0. Reuse window bounds with pagination.nextOffset and unchanged filters; live data is not a snapshot. Oversized results are refused: lower limits or narrow the window. */
  search(input?: LogFilterSearch | LogFtsSearch): Promise<LogResponse<LogSearch>>;
  /** Pages deduplicated incidents, not scan coverage. Totals cover the whole bounded scan; truncated describes that scan. */
  agentIssues(input?: LogFilters & { limit?: number; offset?: number; scanLimit?: number }): Promise<LogResponse<LogIssues>>;
  /** A bounded trace page, filtered within scope before retrieval. */
  trace(input: LogFilters & { traceId: string; limit?: number; offset?: number }): Promise<LogResponse<LogTrace>>;
  /** Pages counts by level, service, agent, workflow, job or signal. totalEntries covers all matching groups. */
  stats(input?: LogFilters & { groupBy?: 'level' | 'service' | 'both' | 'agent' | 'workflow' | 'job' | 'signal'; signalType?: 'log' | 'span' | 'all'; limit?: number; offset?: number }): Promise<LogResponse<LogStats>>;
  /** Services that have retained records within scope, alphabetically paged. */
  services(input?: LogFilters & { limit?: number; offset?: number }): Promise<LogResponse<LogServices>>;
  /** Captured usage and tool turn costs, not exclusive per-tool token shares. Independently pages groups (limit/offset, default 50), tools (toolLimit/toolOffset, default 20), timeline (timelineLimit/timelineOffset, default 100). Totals cover the full scope. */
  metrics(input?: LogFilters & { model?: string | string[]; provider?: string | string[]; groupBy?: 'session' | 'workflow-run' | 'workflow-name' | 'job' | 'step' | 'agent' | 'model' | 'provider'; sort?: 'last-seen' | 'total-tokens' | 'issues'; toolSort?: 'p90-total-tokens' | 'avg-total-tokens' | 'invocations'; limit?: number; offset?: number; toolLimit?: number; toolOffset?: number; timelineLimit?: number; timelineOffset?: number; period?: 'day' | 'week' | 'month' | 'all'; bucket?: 'hour' | 'day' | 'week' | 'month' }): Promise<LogResponse<LogMetrics>>;
  /** Unified paginated usage of tools, code-mode methods, and skills joined with available inventory. Null means unknown, 0 means observed zero. */
  usage(input?: LogFilters & { type?: UsageItemType | UsageItemType[]; package?: string | string[]; sort?: UsageSort; order?: 'asc' | 'desc'; limit?: number; offset?: number }): Promise<LogResponse<UsageReport>>;
  /** Bounded, redacted linked-issue summary (normalized category, count, window, recurrence, recovery). Excludes raw logs, prompts, credentials, stack traces, unrelated tenants, and intelligence evaluation diagnostics. */
  linkedIssueSummary(input?: LogFilters & { limit?: number; scanLimit?: number }): Promise<LinkedIssueSummaryReport>;
};`;

// codemode drops recorded details over 16,000 characters, which leaves the log card blank;
// the transcript copy stays under that by cutting record lists, never counts or scope.
const MAX_TRANSCRIPT_JSON = 12_000;
const TRANSCRIPT_LIST_SIZES = [20, 5, 0];
const RECORD_LISTS: readonly string[] = Object.freeze([
  'results',
  'timeline',
  'issues',
  'groups',
  'rows',
  'statistics',
  'services',
  'items',
]);
const RUN_DISPOSED = 'Log Sink run is disposed.';
const FORK_LINKED_ISSUE_KEYS: readonly string[] = Object.freeze(['scope', 'limit']);
const MAX_FORK_LINKED_ISSUE_LIMIT = 8;

function parseForkLinkedIssueSummaryInput(input: unknown): { scope: 'session'; limit?: number } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Fork linkedIssueSummary requires an object with optional scope "session" and limit.');
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!FORK_LINKED_ISSUE_KEYS.includes(key)) {
      throw new Error(`Fork linkedIssueSummary does not allow argument "${key}".`);
    }
  }
  if (record.scope !== undefined && record.scope !== 'session') {
    throw new Error('Fork linkedIssueSummary only allows scope "session".');
  }
  if (
    record.limit !== undefined &&
    (typeof record.limit !== 'number' ||
      !Number.isInteger(record.limit) ||
      record.limit < 1 ||
      record.limit > MAX_FORK_LINKED_ISSUE_LIMIT)
  ) {
    throw new Error(`Fork linkedIssueSummary limit must be an integer between 1 and ${MAX_FORK_LINKED_ISSUE_LIMIT}.`);
  }
  return { scope: 'session', limit: record.limit ?? MAX_FORK_LINKED_ISSUE_LIMIT };
}

function cutLists(value: unknown, size: number): unknown {
  if (Array.isArray(value)) return value.map((item) => cutLists(item, size));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      RECORD_LISTS.includes(key) && Array.isArray(item) ? item.slice(0, size) : cutLists(item, size),
    ]),
  );
}

/** The result as the transcript keeps it: whole when small, otherwise with record lists cut and a note. */
export function transcriptCopy(result: unknown): unknown {
  const json = JSON.stringify(result);
  if (json === undefined || json.length <= MAX_TRANSCRIPT_JSON)
    return json === undefined ? undefined : JSON.parse(json);
  for (const size of TRANSCRIPT_LIST_SIZES) {
    const cut = cutLists(JSON.parse(json), size);
    const kept = {
      ...(cut as Record<string, unknown>),
      note: `Transcript copy keeps at most ${size} items per record list; the script received every record in the requested page.`,
    };
    if (JSON.stringify(kept).length <= MAX_TRANSCRIPT_JSON) return kept;
  }
  return undefined;
}

export function createLogsinkNamespace(operations: LogsinkOperations): PoCodemodeNamespace {
  return {
    name: 'logsink',
    summary:
      'Read captured log issues, metrics, traces and search results. Defaults to this session; explicit bounded history supports workflow analysis. Read-only, never manages the collector.',
    declarations: DECLARATIONS,
    portable: true,
    access: {
      caller: 'any',
      childScope: 'session-only',
      effect: 'read',
      members: { linkedIssueSummary: { effect: 'read', forkReadonly: 'steering' } },
    },
    bind(run) {
      if (run.sessionId !== operations.sessionId) throw new Error('Log Sink namespace belongs to another session.');
      let disposed = false;
      const controller = new AbortController();
      run.onDispose(() => {
        disposed = true;
        controller.abort(new Error(RUN_DISPOSED));
      });
      const signal = AbortSignal.any([run.signal, controller.signal]);
      const check = () => {
        signal.throwIfAborted();
        if (disposed) throw new Error(RUN_DISPOSED);
      };
      const members: Record<string, unknown> = Object.create(null);
      for (const method of run.caller === 'fork-readonly' ? [] : LOGSINK_METHODS) {
        members[method] = async (input: unknown = {}) => {
          const started = Date.now();
          let args: Record<string, unknown> = {};
          let result: unknown;
          try {
            check();
            const snapshot: unknown = JSON.parse(JSON.stringify(input));
            if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
              args = snapshot as Record<string, unknown>;
            }
            result = await operations.read(method, input, signal);
            check();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            run.record?.({
              name: `logsink.${method}`,
              tool: LOGSINK_TOOL_NAMES[LOGSINK_METHODS.indexOf(method)],
              args,
              ok: false,
              ms: Date.now() - started,
              error: message,
              result: { content: [{ type: 'text', text: message }] },
            });
            throw error instanceof Error ? error : new Error(message, { cause: error });
          }
          const details = transcriptCopy(result);
          run.record?.({
            name: `logsink.${method}`,
            tool: LOGSINK_TOOL_NAMES[LOGSINK_METHODS.indexOf(method)],
            args,
            ok: true,
            ms: Date.now() - started,
            result: {
              content: [
                {
                  type: 'text',
                  text: details === undefined ? '[log result too large to keep]' : JSON.stringify(details),
                },
              ],
              details,
            },
          });
          return result;
        };
      }
      members.linkedIssueSummary = async (input: unknown = {}) => {
        const started = Date.now();
        let args: Record<string, unknown> = {};
        let result: unknown;
        try {
          check();
          const snapshot: unknown = JSON.parse(JSON.stringify(input));
          if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
            args = snapshot as Record<string, unknown>;
          }
          const effectiveInput = run.caller === 'fork-readonly' ? parseForkLinkedIssueSummaryInput(snapshot) : input;
          const raw = await operations.linkedIssueSummary(effectiveInput, signal);
          check();
          result = JSON.parse(JSON.stringify(raw));
          if (
            run.caller === 'fork-readonly' &&
            (!result ||
              typeof result !== 'object' ||
              (result as { scope?: { kind?: unknown } }).scope?.kind !== 'session')
          ) {
            throw new Error('Fork linkedIssueSummary must return session-scoped data.');
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          run.record?.({
            name: 'logsink.linkedIssueSummary',
            tool: 'logsink_linked_issue_summary',
            args,
            ok: false,
            ms: Date.now() - started,
            error: message,
            result: { content: [{ type: 'text', text: message }] },
          });
          throw error instanceof Error ? error : new Error(message, { cause: error });
        }
        const details = transcriptCopy(result);
        run.record?.({
          name: 'logsink.linkedIssueSummary',
          tool: 'logsink_linked_issue_summary',
          args,
          ok: true,
          ms: Date.now() - started,
          result: {
            content: [
              {
                type: 'text',
                text: details === undefined ? '[log result too large to keep]' : JSON.stringify(details),
              },
            ],
            details,
          },
        });
        return result;
      };
      return members;
    },
  };
}
