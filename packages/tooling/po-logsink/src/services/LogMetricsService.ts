import type { Log } from '../models/schema.js';
import type {
  AgentIssueCategory,
  LogMetricGroupRow,
  LogMetricsBucket,
  LogMetricsFilters,
  LogMetricsGroupBy,
  LogMetricsPeriod,
  LogMetricsReport,
  LogMetricsSort,
  LogMetricsTimelineBucket,
  LogQueryPage,
  TokenDistributionMetrics,
  TokenUsageMetrics,
  ToolMetricRow,
  ToolMetricsSort,
  ToolTokenAttribution,
} from '../types/log.types.js';
import { extractAuxiliaryUsage, extractModelProvider, extractTokenUsage } from '../utils/metricNormalization.js';
import { assertRawCoverage, reportSegments, type ReportSegment } from './LogRollupService.js';
import type { LogStorageService } from './LogStorageService.js';
import { checkQueryAbort } from './queryCancellation.js';

export function toolFailureCategory(metadata: Record<string, unknown>) {
  const tool = metadata.tool_name ?? metadata['tool.name'];
  if (metadata['failure.kind'] === 'validation') return 'caller_error';
  if (tool !== 'exec' && tool !== 'run_script' && tool !== 'discover') return 'tool_failure';
  switch (metadata['failure.origin']) {
    case 'script':
      return 'caller_error';
    case 'expected':
      return 'expected_failure';
    case 'internal':
      return 'tool_failure';
    default:
      return metadata['failure.reason'] === 'PoTeamExpectedError' ? 'expected_failure' : 'unresolved_failure';
  }
}

interface RawMetricRow {
  id: string;
  timestamp: number | bigint;
  level: string;
  message: string;
  service: string;
  metadata: string | null;
  error_type: string | null;
  error_message: string | null;
  session_id: string | null;
  workflow_run_id: string | null;
  workflow_name: string | null;
  job_name: string | null;
  job_id: string | null;
  agent_name: string | null;
  workflow_run_key: string | null;
  workflow_id: string | null;
  workflow_workspace: string | null;
  step_name: string | null;
  phase: string | null;
  signal_type: string | null;
  duration_ms: number | null;
}

interface PreparedMetricRow {
  raw: RawMetricRow;
  timestamp: Date;
  records: number;
  lastSeen: Date;
  issue: AgentIssueCategory | null;
  failed: boolean;
  model: string | null;
  provider: string | null;
  tokenUsage: CapturedTokenUsage;
}

type CapturedTokenUsage = Required<TokenUsageMetrics>;
type MutableGroup = LogMetricGroupRow & CapturedTokenUsage;
type CapturedTimelineBucket = LogMetricsTimelineBucket & CapturedTokenUsage;

function histogram() {
  return {
    count: 0,
    input: new Map<number, number>(),
    output: new Map<number, number>(),
    total: new Map<number, number>(),
  };
}
type Histogram = ReturnType<typeof histogram>;
interface MutableToolGroup {
  toolName: string;
  models: Record<string, number>;
  providers: Record<string, number>;
  samples: Record<ToolTokenAttribution, Histogram>;
}

interface LogMetricsOptions {
  groupBy?: LogMetricsGroupBy;
  sort?: LogMetricsSort;
  toolSort?: ToolMetricsSort;
  limit?: number;
  offset?: number;
  toolLimit?: number;
  toolOffset?: number;
  timelineOffset?: number;
  timelineLimit?: number;
  period?: LogMetricsPeriod;
  bucket?: LogMetricsBucket;
}

const DEFAULT_GROUP_LIMIT = 50;
const UNKNOWN_GROUP_KEY = 'unknown';
const DEFAULT_TOOL_LIMIT = 20;

const HOUR_MS = 60 * 60 * 1000;
const QUARTER_HOUR_MS = HOUR_MS / 4;
const DAY_MS = 24 * HOUR_MS;
const MONTH_DAYS = 30;
const DAYS_PER_WEEK = 7;

/** Rolling lookback windows. A month is 30 days rather than a calendar month. */
const PERIOD_WINDOW_MS: Record<Exclude<LogMetricsPeriod, 'all'>, number> = {
  day: DAY_MS,
  week: DAYS_PER_WEEK * DAY_MS,
  month: MONTH_DAYS * DAY_MS,
};

/** Bucket width that keeps a period readable: roughly 24-30 points per report. */
const PERIOD_DEFAULT_BUCKET: Record<LogMetricsPeriod, LogMetricsBucket> = {
  day: 'hour',
  week: 'day',
  month: 'day',
  all: 'week',
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Local-time label for a bucket. Bucket starts serialize to UTC, which shifts the
 * date backwards east of Greenwich, so the label is carried explicitly rather
 * than left for the consumer to re-derive.
 */
function bucketLabel(date: Date, bucket: LogMetricsBucket): string {
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (bucket === 'hour') return `${day} ${pad2(date.getHours())}:00`;
  if (bucket === 'month') return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
  return day;
}

/** Local-time bucket start, so a "day" matches the operator's day rather than UTC. */
function bucketStart(date: Date, bucket: LogMetricsBucket): Date {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();

  switch (bucket) {
    case 'hour':
      return new Date(year, month, day, date.getHours());
    case 'week': {
      const start = new Date(year, month, day);
      // ISO weeks start Monday; getDay() is Sunday-based.
      start.setDate(start.getDate() - ((start.getDay() + 6) % DAYS_PER_WEEK));
      return start;
    }
    case 'month':
      return new Date(year, month, 1);
    case 'day':
    default:
      return new Date(year, month, day);
  }
}

/**
 * Rows arrive in time order, so consecutive rows nearly always share a bucket. Local time
 * offsets are whole quarter hours, so every instant in one quarter hour has the same start.
 */
function createBucketStart(bucket: LogMetricsBucket): (date: Date) => Date {
  let slot = Number.NaN;
  let start = new Date(0);
  return (date) => {
    const next = Math.floor(date.getTime() / QUARTER_HOUR_MS);
    if (next !== slot) {
      slot = next;
      start = bucketStart(date, bucket);
    }
    return start;
  };
}

function parseMetadata(raw: string | null): Record<string, unknown> {
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function tokenMetricsFromExtraction(
  metadata: Record<string, unknown>,
  message: string,
): CapturedTokenUsage & { hasUsage: boolean } {
  const usage = extractTokenUsage(metadata);
  const { cacheReadTokens, totalPromptTokens } = usage;
  const finishReason = metadata['gen_ai.response.finish_reasons'];
  const measured =
    (message === 'po.turn.finished' || message === 'model_proxy.llm_usage' || message === 'codex.llm_usage') &&
    finishReason !== 'error' &&
    finishReason !== 'aborted' &&
    totalPromptTokens !== null &&
    totalPromptTokens > 0 &&
    cacheReadTokens !== null &&
    cacheReadTokens <= totalPromptTokens;
  return {
    inputTokens: usage.inputTokens,
    totalPromptTokens: totalPromptTokens ?? 0,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    cachedInputTokens: cacheReadTokens ?? 0,
    reasoningOutputTokens: usage.reasoningOutputTokens,
    usageEventCount: usage.hasUsage ? 1 : 0,
    requestCache: {
      measuredRequests: measured ? 1 : 0,
      hitRequests: measured && cacheReadTokens > 0 ? 1 : 0,
      totalPromptTokens: measured ? totalPromptTokens : 0,
      cachedInputTokens: measured ? cacheReadTokens : 0,
    },
    hasUsage: usage.hasUsage,
  };
}

function emptyTokenUsage(): CapturedTokenUsage {
  return {
    inputTokens: 0,
    totalPromptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    usageEventCount: 0,
    requestCache: { measuredRequests: 0, hitRequests: 0, totalPromptTokens: 0, cachedInputTokens: 0 },
  };
}

/** Shared by every row without usage, so it must never be mutated. */
const NO_TOKEN_USAGE: CapturedTokenUsage & { hasUsage: boolean } = Object.freeze({
  ...emptyTokenUsage(),
  requestCache: Object.freeze(emptyTokenUsage().requestCache),
  hasUsage: false,
});

/** Every token field path ends in a key containing "token" or "Token", so its absence rules out usage. */
function mayHaveTokenUsage(rawMetadata: string | null): boolean {
  return rawMetadata !== null && rawMetadata.includes('oken');
}

function addTokenUsage(target: CapturedTokenUsage, source: CapturedTokenUsage): void {
  target.inputTokens += source.inputTokens;
  target.totalPromptTokens += source.totalPromptTokens;
  target.outputTokens += source.outputTokens;
  target.totalTokens += source.totalTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.reasoningOutputTokens += source.reasoningOutputTokens;
  target.usageEventCount += source.usageEventCount;
  target.requestCache.measuredRequests += source.requestCache.measuredRequests;
  target.requestCache.hitRequests += source.requestCache.hitRequests;
  target.requestCache.totalPromptTokens += source.requestCache.totalPromptTokens;
  target.requestCache.cachedInputTokens += source.requestCache.cachedInputTokens;
}

function addCount(map: Record<string, number>, key: string | null, count = 1): void {
  if (!key) {
    return;
  }
  map[key] = (map[key] ?? 0) + count;
}

function normalizeList(value: string | string[] | undefined): string[] {
  if (!value) {
    return [];
  }
  return (Array.isArray(value) ? value : [value])
    .flatMap((item) => item.split(','))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function matchesList(value: string | null, accepted: string[]): boolean {
  return accepted.length === 0 || (value !== null && accepted.includes(value));
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100;
}

// Traverse ordered frequencies once. Exact percentiles without retaining every sample in JS.
function distribution(hist: Histogram, check: () => void): TokenDistributionMetrics {
  const samples = hist.count;
  function summarize(field: Map<number, number>) {
    let sum = 0,
      seen = 0,
      p50 = 0,
      p90 = 0;
    for (const [value, count] of [...field].sort(([a], [b]) => a - b)) {
      check();
      if (seen < Math.ceil(samples * 0.5)) p50 = value;
      if (seen < Math.ceil(samples * 0.9)) p90 = value;
      seen += count;
      sum += value * count;
    }
    return { avg: samples ? roundMetric(sum / samples) : 0, p50, p90 };
  }
  const input = summarize(hist.input),
    output = summarize(hist.output),
    total = summarize(hist.total);
  return {
    samples,
    avgInputTokens: input.avg,
    p50InputTokens: input.p50,
    p90InputTokens: input.p90,
    avgOutputTokens: output.avg,
    p50OutputTokens: output.p50,
    p90OutputTokens: output.p90,
    avgTotalTokens: total.avg,
    p50TotalTokens: total.p50,
    p90TotalTokens: total.p90,
  };
}

function coverage(usageEvents: number, totalRecords: number): number {
  if (totalRecords === 0) {
    return 100;
  }
  return roundMetric((usageEvents / totalRecords) * 100);
}

function isToolTokenSample(message: string): boolean {
  return message.endsWith('.tool_token_sample');
}

function stringValue(metadata: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
  }

  return null;
}

interface ClassificationRow {
  raw: Pick<RawMetricRow, 'message' | 'signal_type' | 'level' | 'error_type'>;
  metadata: Record<string, unknown>;
}
function classifyRowIssue(row: ClassificationRow): AgentIssueCategory | null {
  const metadata = row.metadata;
  const message = row.raw.message ?? '';
  const errorType = stringValue(metadata, 'error_type') ?? row.raw.error_type;
  const success = metadata.success;
  const toolResultError = metadata['tool.result.error'];
  const isToolFailure =
    success === false || success === 'false' || toolResultError === true || toolResultError === 'true';
  const decision = stringValue(metadata, 'decision');
  const browseToolCategory = stringValue(metadata, 'browse_tool.error.category');

  if (browseToolCategory === 'caller_validation' || browseToolCategory === 'caller_execution') {
    return 'caller_error';
  }
  if (browseToolCategory === 'spec_failure') {
    return 'expected_failure';
  }
  if (browseToolCategory === 'page_state') {
    return 'page_state';
  }
  if (browseToolCategory === 'infrastructure_failure') {
    return 'infrastructure_failure';
  }
  if (message.includes('api_error')) {
    return 'api_error';
  }
  if (message.includes('api_retries_exhausted')) {
    return 'api_retries_exhausted';
  }
  if (message.includes('api_refusal')) {
    return 'api_refusal';
  }
  if ((message.includes('tool_result') || message.includes('tool error')) && isToolFailure) {
    return toolFailureCategory(metadata);
  }
  if (message.includes('tool_decision') && decision === 'reject') {
    return 'tool_rejected';
  }
  if (row.raw.level === 'error' || row.raw.level === 'fatal' || errorType) {
    return 'log_error';
  }

  return null;
}

function classifyIssue(row: ClassificationRow): AgentIssueCategory | null {
  if (row.raw.signal_type === 'span' && row.raw.message === '[SPAN] codemode.exec') return null;
  const category = classifyRowIssue(row);
  return row.raw.signal_type === 'span' && category !== 'log_error' ? null : category;
}

function providerFromSelectionEvent(
  row: Pick<RawMetricRow, 'message'>,
  metadata: Record<string, unknown>,
): string | null {
  if (row.message !== 'Selected LLM provider' && row.message !== 'LLM provider attempt failed') {
    return null;
  }

  return stringValue(metadata, 'tool');
}

function workflowNameSignature(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ');
}

function isFailedTerminalOutcome(row: ClassificationRow, groupBy: LogMetricsGroupBy): boolean {
  const terminalMessage = groupBy === 'job' ? 'workflow.job.finished' : 'workflow.run.finished';
  if (row.raw.message !== terminalMessage) {
    return false;
  }

  const outcomeKey = groupBy === 'job' ? 'workflow.job.outcome' : 'workflow.outcome';
  return stringValue(row.metadata, outcomeKey) === 'failed';
}

function sampleIdentity(metadata: Record<string, unknown>): { toolName: string; attribution: ToolTokenAttribution } {
  const toolName =
    stringValue(
      metadata,
      'model_proxy.tool.name',
      'model_proxy.tool_name',
      'codex.tool.name',
      'tool.name',
      'tool_name',
    ) ?? 'unknown';
  const rawAttribution = stringValue(
    metadata,
    'model_proxy.token_attribution',
    'codex.token_attribution',
    'token_attribution',
  );
  const attribution = rawAttribution === 'toolOutputImpact' ? 'toolOutputImpact' : 'toolCallTurn';
  return { toolName, attribution };
}
const emptyResult = () => ({
  calls: 0,
  measuredResults: 0,
  textUnits: 0,
  maxTextUnits: 0,
  bodyUnits: 0,
  maxBodyUnits: 0,
  originalUnits: 0,
  spilledSavedCalls: 0,
  spilledUnavailableCalls: 0,
});

function addCodeMode(
  codeMode: Record<'exec' | 'discover' | 'run_script', ReturnType<typeof emptyResult>>,
  row: Pick<RawMetricRow, 'message' | 'signal_type'>,
  metadata: Record<string, unknown>,
) {
  if (row.signal_type !== 'span' && (row.message === 'po.tool_result' || row.message === 'po.child.tool_result')) {
    const name = metadata['tool.name'];
    if (name === 'exec' || name === 'run_script' || name === 'discover') {
      const stats = codeMode[name];
      stats.calls++;
      const units = metadata['tool.result.text_units'];
      if (typeof units === 'number' && Number.isSafeInteger(units) && units >= 0) {
        stats.measuredResults++;
        stats.textUnits += units;
        stats.maxTextUnits = Math.max(stats.maxTextUnits, units);
      }
      const bodyUnits = metadata['tool.result.body_units'];
      if (typeof bodyUnits === 'number' && Number.isSafeInteger(bodyUnits) && bodyUnits >= 0) {
        stats.bodyUnits += bodyUnits;
        stats.maxBodyUnits = Math.max(stats.maxBodyUnits, bodyUnits);
      }
      const originalUnits = metadata['tool.result.original_units'];
      if (typeof originalUnits === 'number' && Number.isSafeInteger(originalUnits) && originalUnits >= 0) {
        stats.originalUnits += originalUnits;
      }
      const spill = metadata['tool.result.spill'];
      if (spill === 'saved') {
        stats.spilledSavedCalls++;
      } else if (spill === 'unavailable') {
        stats.spilledUnavailableCalls++;
      }
      return name;
    }
  }
  return undefined;
}

interface MetricDelta {
  table: 'log_metrics_15m' | 'log_tool_samples_15m';
  keys: Record<string, string | number>;
  counters: Record<string, number>;
}

export function metricDeltas(log: Log): MetricDelta[] {
  const metadata =
    log.metadata && typeof log.metadata === 'object' && !Array.isArray(log.metadata)
      ? (log.metadata as Record<string, unknown>)
      : {};
  const raw = { message: log.message, signal_type: log.signalType, level: log.level, error_type: log.errorType };
  const row = { raw, metadata };
  const issue = classifyIssue(row);
  const { model, provider } = extractModelProvider(metadata);
  const stats = emptyResult();
  const codeMode = addCodeMode({ exec: stats, run_script: stats, discover: stats }, raw, metadata);
  const sample = isToolTokenSample(log.message);
  const usage = log.metadata ? tokenMetricsFromExtraction(metadata, log.message) : NO_TOKEN_USAGE;
  const captured = sample ? NO_TOKEN_USAGE : usage;
  const cache = captured.requestCache;
  // Nullable extraction shares the token paths but wake-specific aliases are not ordinary usage.
  const components = usage.hasUsage
    ? extractAuxiliaryUsage({
        ...metadata,
        wake: undefined,
        'wake.usage.input_tokens': null,
        'wake.usage.output_tokens': null,
        'wake.usage.total_tokens': null,
        'wake.usage.cache_write_tokens': null,
      })
    : null;
  const dimensions = {
    emptySession: log.sessionId === '' || undefined,
    workflowRunId: log.workflowRunId ?? undefined,
    workflowRunKey: log.workflowRunKey ?? undefined,
    workflowId: log.workflowId ?? undefined,
    workflowName: log.workflowName ?? undefined,
    workflowWorkspace: log.workflowWorkspace ?? undefined,
    jobId: log.jobId ?? undefined,
    jobName: log.jobName ?? undefined,
    agentName: log.agentName ?? undefined,
    stepName: log.stepName ?? undefined,
    phase: log.phase ?? undefined,
    model: model ?? undefined,
    provider: provider ?? providerFromSelectionEvent(raw, metadata) ?? undefined,
  };
  const keys = { session_id: log.sessionId ?? '', service: log.service };
  const deltas: MetricDelta[] = [
    {
      table: 'log_metrics_15m',
      keys: {
        ...keys,
        signal_type: log.signalType ?? 'log',
        dims_key: JSON.stringify({
          ...dimensions,
          canonical: log.message === 'workflow.run.started' || log.message === 'workflow.run.finished' || undefined,
          issue: issue ?? undefined,
          codeMode,
        }),
      },
      counters: {
        records: 1,
        input_tokens: captured.inputTokens,
        output_tokens: captured.outputTokens,
        total_tokens: captured.totalTokens,
        total_prompt_tokens: captured.totalPromptTokens,
        cached_input_tokens: captured.cachedInputTokens,
        cache_write_tokens: sample ? 0 : (components?.cacheWriteTokens ?? 0),
        reasoning_output_tokens: captured.reasoningOutputTokens,
        usage_event_count: captured.usageEventCount,
        measured_requests: cache.measuredRequests,
        hit_requests: cache.hitRequests,
        measured_prompt_tokens: cache.totalPromptTokens,
        measured_cached_tokens: cache.cachedInputTokens,
        issues: Number(!!issue),
        errors: Number(issue === 'log_error'),
        failure_flags:
          Number(isFailedTerminalOutcome(row, 'workflow-run')) | (Number(isFailedTerminalOutcome(row, 'job')) << 1),
        calls: stats.calls,
        measured_results: stats.measuredResults,
        text_units: stats.textUnits,
        max_text_units: stats.maxTextUnits,
        body_units: stats.bodyUnits,
        max_body_units: stats.maxBodyUnits,
        original_units: stats.originalUnits,
        spilled_saved_calls: stats.spilledSavedCalls,
        spilled_unavailable_calls: stats.spilledUnavailableCalls,
      },
    },
  ];
  if (sample && usage.hasUsage) {
    const { toolName, attribution } = sampleIdentity(metadata);
    deltas.push({
      table: 'log_tool_samples_15m',
      keys: {
        ...keys,
        tool_name: toolName,
        dims_key: JSON.stringify({ ...dimensions, attribution }),
        has_input: Number(components?.inputTokens != null),
        input_tokens: usage.inputTokens,
        has_output: Number(components?.outputTokens != null),
        output_tokens: usage.outputTokens,
        has_total: Number(components?.totalTokens != null),
        total_tokens: usage.totalTokens,
      },
      counters: { samples: 1 },
    });
  }
  return deltas;
}

// Decode once per persisted row instead of extracting every dimension in SQLite.
function decodeDimensions(row: CompactRow) {
  const dims = row.dims_key === '{}' ? {} : JSON.parse(row.dims_key);
  row.workflow_run_id = dims.workflowRunId ?? null;
  row.workflow_run_key = dims.workflowRunKey ?? null;
  row.workflow_name = dims.workflowName ?? null;
  row.workflow_id = dims.workflowId ?? null;
  row.job_name = dims.jobName ?? null;
  row.step_name = dims.stepName ?? null;
  row.agent_name = dims.agentName ?? null;
  row.model = dims.model ?? null;
  row.provider = dims.provider ?? null;
  row.issue = dims.issue ?? null;
  row.code_mode = dims.codeMode;
  row.attribution = dims.attribution;
  row.canonical = dims.canonical;
  if (row.session_id === '' && !dims.emptySession) row.session_id = null;
}

// Ordinary logs have neither token nor code-mode counters. Keep zero-filled
// columns out of the SQLite sort and the JS row in that common case.
const metricColumns = `dims_key, session_id, service, signal_type, first_ms, last_ms, records, failure_flags,
  CASE WHEN usage_event_count OR calls THEN json_object(
    'input_tokens', input_tokens,
    'output_tokens', output_tokens,
    'total_tokens', total_tokens,
    'total_prompt_tokens', total_prompt_tokens,
    'cached_input_tokens', cached_input_tokens,
    'reasoning_output_tokens', reasoning_output_tokens,
    'usage_event_count', usage_event_count,
    'measured_requests', measured_requests,
    'hit_requests', hit_requests,
    'measured_prompt_tokens', measured_prompt_tokens,
    'measured_cached_tokens', measured_cached_tokens,
    'calls', calls,
    'measured_results', measured_results,
    'text_units', text_units,
    'max_text_units', max_text_units,
    'body_units', body_units,
    'max_body_units', max_body_units,
    'original_units', original_units,
    'spilled_saved_calls', spilled_saved_calls,
    'spilled_unavailable_calls', spilled_unavailable_calls) END AS counters`;
type CompactRow = RawMetricRow &
  Record<
    | 'records'
    | 'first_ms'
    | 'last_ms'
    | 'canonical'
    | 'calls'
    | 'measured_results'
    | 'text_units'
    | 'max_text_units'
    | 'body_units'
    | 'max_body_units'
    | 'original_units'
    | 'spilled_saved_calls'
    | 'spilled_unavailable_calls'
    | 'samples'
    | 'failure_flags'
    | 'input_tokens'
    | 'output_tokens'
    | 'total_prompt_tokens'
    | 'total_tokens'
    | 'cached_input_tokens'
    | 'reasoning_output_tokens'
    | 'usage_event_count'
    | 'measured_requests'
    | 'hit_requests'
    | 'measured_prompt_tokens'
    | 'measured_cached_tokens',
    number
  > & {
    model: string | null;
    provider: string | null;
    issue: AgentIssueCategory | null;
    code_mode: 'exec' | 'discover' | 'run_script' | null;
    counters: string | null;
    dims_key: string;
    tool_name: string;
    attribution: ToolTokenAttribution;
  };
function compactUsage(row: CompactRow): CapturedTokenUsage {
  return {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalPromptTokens: row.total_prompt_tokens,
    totalTokens: row.total_tokens,
    cachedInputTokens: row.cached_input_tokens,
    reasoningOutputTokens: row.reasoning_output_tokens,
    usageEventCount: row.usage_event_count,
    requestCache: {
      measuredRequests: row.measured_requests,
      hitRequests: row.hit_requests,
      totalPromptTokens: row.measured_prompt_tokens,
      cachedInputTokens: row.measured_cached_tokens,
    },
  };
}
// One pending row per shard. Older shards win timestamp ties to preserve insertion order.
function* mergeHistory(streams: Iterable<CompactRow>[]) {
  const cursors = streams.reverse().map((stream) => stream[Symbol.iterator]());
  try {
    const heads = cursors.map((cursor) => cursor.next());
    for (;;) {
      let next = -1;
      let earliest: number | bigint = Infinity;
      for (const [i, head] of heads.entries()) {
        if (!head.done && head.value.timestamp < earliest) {
          next = i;
          earliest = head.value.timestamp;
        }
      }
      if (next < 0) return;
      yield heads[next].value as CompactRow;
      heads[next] = cursors[next].next();
    }
  } finally {
    for (const cursor of cursors) cursor.return?.();
  }
}

export class LogMetricsService {
  constructor(private storage: LogStorageService) {}

  async getMetrics(
    filters: LogMetricsFilters = {},
    options: LogMetricsOptions = {},
  ): Promise<LogMetricsReport & { pagination: Record<'groups' | 'tools' | 'timeline', LogQueryPage> }> {
    await this.storage.ensureInitialized();
    const sqlite = this.storage.getSqliteClient();
    const modelFilter = normalizeList(filters.model);
    const providerFilter = normalizeList(filters.provider);
    const period = options.period ?? 'all';
    const bucket = options.bucket ?? PERIOD_DEFAULT_BUCKET[period];
    // An explicit startTime always wins; the period only fills a missing bound.
    const effectiveFilters: LogMetricsFilters =
      period === 'all' || filters.startTime
        ? filters
        : { ...filters, startTime: new Date(Date.now() - PERIOD_WINDOW_MS[period]) };
    const { whereSql, params } = this.buildWhereClause(effectiveFilters);
    const compactWhere = this.buildWhereClause(effectiveFilters, true).whereSql;
    const groupBy = options.groupBy ?? 'workflow-run';
    const groupMap = new Map<string, MutableGroup>();
    const toolMap = new Map<string, MutableToolGroup>();
    const codeMode = { exec: emptyResult(), run_script: emptyResult(), discover: emptyResult() };
    const buckets = new Map<number, CapturedTimelineBucket>();
    const startOf = createBucketStart(bucket);
    // Resolve late workflow identities in the same snapshot without retaining log payloads.
    const check = () => checkQueryAbort(sqlite);
    sqlite.exec('SAVEPOINT metrics_report');
    try {
      check();
      // A compact row retains only a representative session, not session membership.
      const segments = reportSegments(this.storage, effectiveFilters, !filters.sessionId && groupBy !== 'session');
      const scan = (readers: readonly LogStorageService[]) => {
        function rows(segment: ReportSegment, pass: 'identity' | 'metric' | 'tool') {
          const identity = pass === 'identity';
          const table = pass === 'tool' ? 'log_tool_samples_15m' : 'log_metrics_15m';
          const rawColumns = identity
            ? "timestamp, workflow_run_key, workflow_run_id, workflow_name, message IN ('workflow.run.started','workflow.run.finished') AS canonical"
            : 'timestamp, level, message, metadata, error_type, signal_type, service, session_id, workflow_run_id, workflow_run_key, workflow_name, workflow_id, job_name, step_name, agent_name';
          const order = identity
            ? 'ORDER BY bucket_start,last_ms,last_rowid'
            : pass === 'metric'
              ? 'ORDER BY bucket_start,first_ms,first_rowid'
              : '';
          const scope = identity
            ? 'AND workflow_run_id IS NOT NULL AND (workflow_run_key IS NOT NULL OR canonical)'
            : '';

          // Bucket order lets SQLite sort ties locally instead of sorting the entire report.
          const compactColumns = identity
            ? 'dims_key'
            : pass === 'tool'
              ? 'dims_key, tool_name, input_tokens, output_tokens, total_tokens, samples'
              : metricColumns;
          const identityScope = identity ? `AND instr(dims_key, '"workflowRunId":')` : '';
          const sql =
            segment.kind === 'raw'
              ? `SELECT ${rawColumns} FROM logs ${filters.sessionId || filters.service ? '' : 'INDEXED BY logs_timestamp_idx'}
              ${whereSql} AND timestamp BETWEEN ? AND ? ${scope} ORDER BY timestamp,rowid`
              : `SELECT ${compactColumns} FROM ${table}
              ${compactWhere} AND bucket_start BETWEEN ? AND ? ${identityScope} ${order}`;
          const read = (db: typeof sqlite) =>
            db.prepare(sql).iterate(...params, segment.start, segment.end) as unknown as Iterable<CompactRow>;
          if (segment.kind === 'raw' && readers.length)
            return mergeHistory(readers.map((reader) => read(reader.getSqliteClient())));
          return read(sqlite);
        }
        const runIdsByKey = new Map<string, Set<string>>();
        const canonicalWorkflowNames = new Map<string, string>();
        const canonicalWorkflowNamesBySignature = new Map<string, string>();
        // Last canonical event wins, including rowid ties. Group context uses first occurrence instead.
        const needsIdentity =
          filters.workflowName || ['workflow-run', 'workflow-name', 'job', 'step'].includes(groupBy);
        for (const segment of needsIdentity ? segments : [])
          for (const row of rows(segment, 'identity')) {
            check();
            if (segment.kind === 'rollup') decodeDimensions(row);
            if (row.workflow_run_key && row.workflow_run_id) {
              const runIds = runIdsByKey.get(row.workflow_run_key) ?? new Set<string>();
              runIds.add(row.workflow_run_id);
              runIdsByKey.set(row.workflow_run_key, runIds);
            }
            if (row.workflow_run_id && row.canonical && row.workflow_name) {
              canonicalWorkflowNames.set(row.workflow_run_id, row.workflow_name);
              canonicalWorkflowNamesBySignature.set(workflowNameSignature(row.workflow_name), row.workflow_name);
            }
          }
        function matches(row: RawMetricRow, model: string | null, provider: string | null) {
          const runIdsForKey = row.workflow_run_key ? runIdsByKey.get(row.workflow_run_key) : undefined;
          const workflowRunId =
            row.workflow_run_id ?? (runIdsForKey?.size === 1 ? [...runIdsForKey][0] : undefined) ?? null;
          const canonicalWorkflowName =
            (workflowRunId ? canonicalWorkflowNames.get(workflowRunId) : undefined) ??
            (row.workflow_name
              ? (canonicalWorkflowNamesBySignature.get(workflowNameSignature(row.workflow_name)) ?? row.workflow_name)
              : null);
          row.workflow_run_id = workflowRunId;
          row.workflow_name = canonicalWorkflowName;
          return (
            (!filters.workflowName || canonicalWorkflowName === filters.workflowName) &&
            matchesList(model, modelFilter) &&
            matchesList(provider, providerFilter)
          );
        }
        for (const segment of segments) {
          for (const row of rows(segment, 'metric')) {
            check();
            let prepared: PreparedMetricRow;
            if (segment.kind === 'rollup') {
              decodeDimensions(row);
              if (!matches(row, row.model, row.provider)) continue;
              if (row.counters) Object.assign(row, JSON.parse(row.counters));
              prepared = {
                raw: row,
                timestamp: new Date(row.first_ms),
                lastSeen: new Date(row.last_ms),
                records: row.records,
                model: row.model,
                provider: row.provider,
                issue: row.issue,
                failed: !!(row.failure_flags & (groupBy === 'job' ? 2 : 1)),
                tokenUsage: row.usage_event_count ? compactUsage(row) : NO_TOKEN_USAGE,
              };
              if (row.code_mode) {
                const stats = codeMode[row.code_mode];
                stats.calls += row.calls;
                stats.measuredResults += row.measured_results;
                stats.textUnits += row.text_units;
                stats.maxTextUnits = Math.max(stats.maxTextUnits, row.max_text_units);
                stats.bodyUnits += row.body_units;
                stats.maxBodyUnits = Math.max(stats.maxBodyUnits, row.max_body_units);
                stats.originalUnits += row.original_units;
                stats.spilledSavedCalls += row.spilled_saved_calls;
                stats.spilledUnavailableCalls += row.spilled_unavailable_calls;
              }
            } else {
              const metadata = parseMetadata(row.metadata);
              const extracted = extractModelProvider(metadata);
              const model = extracted.model,
                provider = extracted.provider ?? providerFromSelectionEvent(row, metadata);
              if (!matches(row, model, provider)) continue;
              const usage = mayHaveTokenUsage(row.metadata)
                ? tokenMetricsFromExtraction(metadata, row.message)
                : NO_TOKEN_USAGE;
              const sample = isToolTokenSample(row.message);
              if (sample && usage.hasUsage)
                this.updateTool(toolMap, sampleIdentity(metadata), model, provider, usage, 1);
              const timestamp = new Date(Number(row.timestamp));
              const classification = { raw: row, metadata };
              prepared = {
                raw: row,
                timestamp,
                lastSeen: timestamp,
                records: 1,
                model,
                provider,
                tokenUsage: sample ? NO_TOKEN_USAGE : usage,
                issue: classifyIssue(classification),
                failed: isFailedTerminalOutcome(classification, groupBy),
              };
              addCodeMode(codeMode, row, metadata);
            }
            this.updateGroup(groupMap, prepared, groupBy);
            this.updateTimeline(buckets, prepared, bucket, startOf);
          }
          if (segment.kind === 'rollup')
            for (const row of rows(segment, 'tool')) {
              check();
              decodeDimensions(row);
              if (matches(row, row.model, row.provider))
                this.updateTool(
                  toolMap,
                  { toolName: row.tool_name, attribution: row.attribution },
                  row.model,
                  row.provider,
                  { inputTokens: row.input_tokens, outputTokens: row.output_tokens, totalTokens: row.total_tokens },
                  row.samples,
                );
            }
        }
      };
      if (this.storage.hasSharedMetrics() && segments.some((segment) => segment.kind === 'raw')) {
        await this.storage.withHistory(async (readers) => {
          assertRawCoverage(this.storage, readers, segments);
          scan(readers);
        });
      } else scan([]);
    } finally {
      sqlite.exec('RELEASE metrics_report');
    }
    const tools = this.finishTools(toolMap, check);
    check();
    const sort = options.sort ?? 'last-seen';
    const toolSort = options.toolSort ?? 'p90-total-tokens';
    const limit = options.limit ?? DEFAULT_GROUP_LIMIT;
    const toolLimit = options.toolLimit ?? DEFAULT_TOOL_LIMIT;
    const groups = this.finishGroups(groupMap, groupBy);
    const sortedGroups = this.sortGroups(groups, sort);
    const sortedTools = this.sortToolRows(tools, toolSort);
    const totals = this.buildTotals(groups);
    const offset = options.offset ?? 0;
    const toolOffset = options.toolOffset ?? 0;
    const timelineOffset = options.timelineOffset ?? 0;
    const timeline = [...buckets.entries()].sort(([a], [b]) => a - b).map(([, entry]) => entry);
    const timelineLimit = options.timelineLimit ?? (timeline.length || 1);
    const groupPage = sortedGroups.slice(offset, offset + limit);
    const toolPage = sortedTools.slice(toolOffset, toolOffset + toolLimit);
    const timelinePage = timeline.slice(timelineOffset, timelineOffset + timelineLimit);
    const groupsHasMore = offset + groupPage.length < sortedGroups.length;
    const toolsHasMore = toolOffset + toolPage.length < sortedTools.length;
    const timelineHasMore = timelineOffset + timelinePage.length < timeline.length;

    return {
      generatedAt: new Date(),
      groupBy,
      sort,
      toolSort,
      period,
      bucket,
      timeline: timelinePage,
      pagination: {
        groups: {
          offset,
          limit,
          hasMore: groupsHasMore,
          nextOffset: groupsHasMore ? offset + groupPage.length : null,
        },
        tools: {
          offset: toolOffset,
          limit: toolLimit,
          hasMore: toolsHasMore,
          nextOffset: toolsHasMore ? toolOffset + toolPage.length : null,
        },
        timeline: {
          offset: timelineOffset,
          limit: timelineLimit,
          hasMore: timelineHasMore,
          nextOffset: timelineHasMore ? timelineOffset + timelinePage.length : null,
        },
      },
      filters: {
        startTime: effectiveFilters.startTime?.toISOString(),
        endTime: effectiveFilters.endTime?.toISOString(),
        sessionId: filters.sessionId,
        workflowRunId: filters.workflowRunId,
        workflowName: filters.workflowName,
        jobName: filters.jobName,
        stepName: filters.stepName,
        agentName: filters.agentName,
        service: normalizeList(filters.service),
        model: modelFilter,
        provider: providerFilter,
      },
      totals: {
        ...totals,
        codeMode,
        cacheEfficiency: {
          misses: totals.requestCache.measuredRequests - totals.requestCache.hitRequests,
          requestHitPercent: totals.requestCache.measuredRequests
            ? roundMetric((100 * totals.requestCache.hitRequests) / totals.requestCache.measuredRequests)
            : null,
          promptReusePercent: totals.requestCache.totalPromptTokens
            ? roundMetric((100 * totals.requestCache.cachedInputTokens) / totals.requestCache.totalPromptTokens)
            : null,
          uncachedPromptTokens: totals.requestCache.totalPromptTokens - totals.requestCache.cachedInputTokens,
        },
        returnedGroups: groupPage.length,
      },
      groups: groupPage,
      tools: {
        returnedTools: toolPage.length,
        rows: toolPage,
      },
    };
  }

  private buildWhereClause(
    filters: LogMetricsFilters,
    compact = false,
  ): { whereSql: string; params: Array<string | number> } {
    let whereSql = 'WHERE 1 = 1';
    const params: Array<string | number> = [];

    const addEquals = (column: string, value: string | undefined): void => {
      if (value) {
        if (compact && column !== 'session_id') {
          const key = column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
          column = `json_extract(dims_key, '$.${key}')`;
        }
        whereSql += ` AND ${column} = ?`;
        params.push(value);
      }
    };

    const services = normalizeList(filters.service);
    if (services.length > 0) {
      whereSql += ` AND service IN (${services.map(() => '?').join(',')})`;
      params.push(...services);
    }

    addEquals('session_id', filters.sessionId);
    addEquals('workflow_run_id', filters.workflowRunId);
    addEquals('job_name', filters.jobName);
    addEquals('job_id', filters.jobId);
    addEquals('agent_name', filters.agentName);
    addEquals('workflow_run_key', filters.workflowRunKey);
    addEquals('workflow_workspace', filters.workflowWorkspace);
    addEquals('step_name', filters.stepName);
    addEquals('phase', filters.phase);

    return { whereSql, params };
  }

  /**
   * Token burn over time, so a board can show direction rather than one total.
   * Buckets with no records are omitted: the caller knows the window and can
   * render gaps, and emitting empty hours for an 'all' report is unbounded.
   */
  private updateTimeline(
    buckets: Map<number, CapturedTimelineBucket>,
    row: PreparedMetricRow,
    bucket: LogMetricsBucket,
    startOf: (date: Date) => Date,
  ): void {
    const start = startOf(row.timestamp);
    const startMs = start.getTime();
    let entry = buckets.get(startMs);
    if (!entry) {
      entry = {
        bucketStart: start.toISOString(),
        label: bucketLabel(start, bucket),
        totalRecords: 0,
        issueCount: 0,
        ...emptyTokenUsage(),
      };
      buckets.set(startMs, entry);
    }

    entry.totalRecords += row.records;
    if (row.tokenUsage.usageEventCount) {
      addTokenUsage(entry, row.tokenUsage);
    }
    if (row.issue) {
      entry.issueCount += row.records;
    }
  }

  private updateGroup(groups: Map<string, MutableGroup>, row: PreparedMetricRow, groupBy: LogMetricsGroupBy): void {
    const key = this.groupKey(row, groupBy);
    let group = groups.get(key);
    if (!group) {
      group = this.createGroup(key, row);
      groups.set(key, group);
    }

    this.addRowToGroup(group, row);
  }

  private finishGroups(groups: Map<string, MutableGroup>, groupBy: LogMetricsGroupBy): MutableGroup[] {
    return [...groups.values()].map((group) =>
      this.clearAmbiguousContext(
        {
          ...group,
          tokenCoveragePercent: group.usageEventCount > 0 ? 100 : 0,
        },
        groupBy,
      ),
    );
  }

  private groupKey(row: PreparedMetricRow, groupBy: LogMetricsGroupBy): string {
    switch (groupBy) {
      case 'session':
        return row.raw.session_id ?? UNKNOWN_GROUP_KEY;
      case 'workflow-name':
        return row.raw.workflow_name ?? row.raw.workflow_id ?? UNKNOWN_GROUP_KEY;
      case 'job':
        return [
          row.raw.workflow_run_id ?? row.raw.workflow_run_key ?? row.raw.workflow_name ?? UNKNOWN_GROUP_KEY,
          row.raw.job_name ?? UNKNOWN_GROUP_KEY,
        ].join(' / ');
      case 'step':
        return [
          row.raw.workflow_run_id ?? row.raw.workflow_run_key ?? row.raw.workflow_name ?? UNKNOWN_GROUP_KEY,
          row.raw.step_name ?? UNKNOWN_GROUP_KEY,
        ].join(' / ');
      case 'agent':
        return row.raw.agent_name ?? row.raw.service ?? UNKNOWN_GROUP_KEY;
      case 'model':
        return row.model ?? UNKNOWN_GROUP_KEY;
      case 'provider':
        return row.provider ?? UNKNOWN_GROUP_KEY;
      case 'workflow-run':
      default:
        // No session_id fallback: a bare agent session is not a workflow run, and
        // folding one into the other is what makes this view unreadable. Group by
        // 'session' for those records instead.
        return row.raw.workflow_run_id ?? row.raw.workflow_run_key ?? UNKNOWN_GROUP_KEY;
    }
  }

  private createGroup(key: string, row: PreparedMetricRow): MutableGroup {
    return {
      key,
      sessionId: row.raw.session_id,
      workflowRunKey: row.raw.workflow_run_key,
      workflowRunId: row.raw.workflow_run_id,
      workflowName: row.raw.workflow_name,
      jobName: row.raw.job_name,
      stepName: row.raw.step_name,
      agentName: row.raw.agent_name,
      model: row.model,
      provider: row.provider,
      firstSeen: null,
      lastSeen: null,
      totalRecords: 0,
      logRecords: 0,
      spanRecords: 0,
      issueCount: 0,
      failed: false,
      byCategory: {},
      models: {},
      providers: {},
      tokenCoveragePercent: 0,
      ...emptyTokenUsage(),
    };
  }

  private addRowToGroup(group: MutableGroup, row: PreparedMetricRow): void {
    group.totalRecords += row.records;
    if ((row.raw.signal_type ?? 'log') === 'span') {
      group.spanRecords += row.records;
    } else {
      group.logRecords += row.records;
    }

    if (!group.firstSeen || row.timestamp < group.firstSeen) {
      group.firstSeen = row.timestamp;
    }
    if (!group.lastSeen || row.lastSeen > group.lastSeen) {
      group.lastSeen = row.lastSeen;
    }

    if (!group.sessionId && row.raw.session_id) group.sessionId = row.raw.session_id;
    if (!group.workflowRunKey && row.raw.workflow_run_key) group.workflowRunKey = row.raw.workflow_run_key;
    if (!group.workflowRunId && row.raw.workflow_run_id) group.workflowRunId = row.raw.workflow_run_id;
    if (!group.workflowName && row.raw.workflow_name) group.workflowName = row.raw.workflow_name;
    if (!group.jobName && row.raw.job_name) group.jobName = row.raw.job_name;
    if (!group.stepName && row.raw.step_name) group.stepName = row.raw.step_name;
    if (!group.agentName && row.raw.agent_name) group.agentName = row.raw.agent_name;
    if (!group.model && row.model) group.model = row.model;
    if (!group.provider && row.provider) group.provider = row.provider;

    addCount(group.models, row.model, row.records);
    addCount(group.providers, row.provider, row.records);

    if (row.tokenUsage.usageEventCount) {
      addTokenUsage(group, row.tokenUsage);
    }

    const issueCategory = row.issue;
    if (issueCategory) {
      group.issueCount += row.records;
      group.byCategory[issueCategory] = (group.byCategory[issueCategory] ?? 0) + row.records;
    }

    if (row.failed) {
      group.failed = true;
    }
  }

  private clearAmbiguousContext(group: MutableGroup, groupBy: LogMetricsGroupBy): MutableGroup {
    switch (groupBy) {
      // One session belongs to one agent, so agentName stays; everything a
      // session can span (workflows, jobs, steps, models) is cleared.
      case 'session':
        return {
          ...group,
          workflowRunKey: null,
          workflowRunId: null,
          workflowName: null,
          jobName: null,
          stepName: null,
          model: null,
          provider: null,
        };
      case 'workflow-name':
        return {
          ...group,
          sessionId: null,
          workflowRunKey: null,
          workflowRunId: null,
          jobName: null,
          stepName: null,
          agentName: null,
          model: null,
          provider: null,
        };
      case 'job':
        return { ...group, sessionId: null, stepName: null, agentName: null, model: null, provider: null };
      case 'step':
        return { ...group, sessionId: null, jobName: null, agentName: null, model: null, provider: null };
      case 'agent':
        return {
          ...group,
          sessionId: null,
          workflowRunKey: null,
          workflowRunId: null,
          workflowName: null,
          jobName: null,
          stepName: null,
          model: null,
          provider: null,
        };
      case 'model':
        return {
          ...group,
          sessionId: null,
          workflowRunKey: null,
          workflowRunId: null,
          workflowName: null,
          jobName: null,
          stepName: null,
          agentName: null,
          provider: null,
        };
      case 'provider':
        return {
          ...group,
          sessionId: null,
          workflowRunKey: null,
          workflowRunId: null,
          workflowName: null,
          jobName: null,
          stepName: null,
          agentName: null,
          model: null,
        };
      case 'workflow-run':
      default:
        return {
          ...group,
          sessionId: null,
          jobName: null,
          stepName: null,
          agentName: null,
          model: null,
          provider: null,
        };
    }
  }

  private sortGroups(groups: LogMetricGroupRow[], sort: LogMetricsSort): LogMetricGroupRow[] {
    return [...groups].sort((a, b) => {
      if (sort === 'total-tokens') {
        return (
          b.totalTokens - a.totalTokens ||
          (b.lastSeen?.getTime() ?? 0) - (a.lastSeen?.getTime() ?? 0) ||
          a.key.localeCompare(b.key)
        );
      }
      if (sort === 'issues') {
        return (
          b.issueCount - a.issueCount ||
          (b.lastSeen?.getTime() ?? 0) - (a.lastSeen?.getTime() ?? 0) ||
          a.key.localeCompare(b.key)
        );
      }
      return (b.lastSeen?.getTime() ?? 0) - (a.lastSeen?.getTime() ?? 0) || a.key.localeCompare(b.key);
    });
  }

  private buildTotals(groups: MutableGroup[]): LogMetricsReport['totals'] & CapturedTokenUsage {
    const totals: LogMetricsReport['totals'] & CapturedTokenUsage = {
      ...emptyTokenUsage(),
      totalRecords: 0,
      logRecords: 0,
      spanRecords: 0,
      groupCount: groups.length,
      returnedGroups: groups.length,
      failedGroups: 0,
      issueCount: 0,
      tokenCoveragePercent: 100,
      models: {},
      providers: {},
    };

    for (const group of groups) {
      totals.totalRecords += group.totalRecords;
      totals.logRecords += group.logRecords;
      totals.spanRecords += group.spanRecords;
      totals.issueCount += group.issueCount;
      if (group.failed) {
        totals.failedGroups += 1;
      }
      addTokenUsage(totals, group);
      for (const [model, count] of Object.entries(group.models)) {
        totals.models[model] = (totals.models[model] ?? 0) + count;
      }
      for (const [provider, count] of Object.entries(group.providers)) {
        totals.providers[provider] = (totals.providers[provider] ?? 0) + count;
      }
    }

    totals.tokenCoveragePercent = coverage(groups.filter((group) => group.usageEventCount > 0).length, groups.length);
    return totals;
  }

  private updateTool(
    groups: Map<string, MutableToolGroup>,
    { toolName, attribution }: ReturnType<typeof sampleIdentity>,
    model: string | null,
    provider: string | null,
    usage: Pick<CapturedTokenUsage, 'inputTokens' | 'outputTokens' | 'totalTokens'>,
    count: number,
  ) {
    let group = groups.get(toolName);
    if (!group) {
      group = {
        toolName,
        models: {},
        providers: {},
        samples: {
          toolCallTurn: histogram(),
          toolOutputImpact: histogram(),
        },
      };
      groups.set(toolName, group);
    }
    addCount(group.models, model, count);
    addCount(group.providers, provider, count);
    const hist = group.samples[attribution];
    hist.count += count;
    for (const field of ['input', 'output', 'total'] as const) {
      const value = usage[`${field}Tokens`];
      hist[field].set(value, (hist[field].get(value) ?? 0) + count);
    }
  }
  private finishTools(groups: Map<string, MutableToolGroup>, check: () => void): ToolMetricRow[] {
    return [...groups.values()].map((group) => ({
      toolName: group.toolName,
      invocationCount: Math.max(group.samples.toolCallTurn.count, group.samples.toolOutputImpact.count),
      models: group.models,
      providers: group.providers,
      toolCallTurn: distribution(group.samples.toolCallTurn, check),
      toolOutputImpact: distribution(group.samples.toolOutputImpact, check),
    }));
  }

  private sortToolRows(rows: ToolMetricRow[], sort: ToolMetricsSort): ToolMetricRow[] {
    return [...rows].sort((a, b) => {
      if (sort === 'avg-total-tokens') {
        return (
          Math.max(b.toolCallTurn.avgTotalTokens, b.toolOutputImpact.avgTotalTokens) -
            Math.max(a.toolCallTurn.avgTotalTokens, a.toolOutputImpact.avgTotalTokens) ||
          b.invocationCount - a.invocationCount ||
          a.toolName.localeCompare(b.toolName)
        );
      }
      if (sort === 'invocations') {
        return b.invocationCount - a.invocationCount || a.toolName.localeCompare(b.toolName);
      }
      return (
        Math.max(b.toolCallTurn.p90TotalTokens, b.toolOutputImpact.p90TotalTokens) -
          Math.max(a.toolCallTurn.p90TotalTokens, a.toolOutputImpact.p90TotalTokens) ||
        b.invocationCount - a.invocationCount ||
        a.toolName.localeCompare(b.toolName)
      );
    });
  }
}
