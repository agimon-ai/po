import {
  isMetricsDimension,
  isMetricsPeriod,
  type HostUsageRow,
  type IssueSample,
  type IssuesResponse,
  type IssuesView,
  type MetricsBucket,
  type MetricsDimension,
  type MetricsGroup,
  type MetricsPagination,
  type MetricsReport,
  type MetricsResponse,
  type MetricsSourceKind,
  type MetricsTool,
  type MetricsTransport,
  type MetricsUnavailable,
  type MetricsUnavailableReason,
} from '../../../../types/webMetrics';

const UNAVAILABLE_REASONS: ReadonlySet<string> = new Set<MetricsUnavailableReason>([
  'no-sink',
  'no-data',
  'no-api',
  'query-error',
  'unsupported-scope',
  'unsupported',
  'unsupported-dimension',
]);

const SOURCES: ReadonlySet<string> = new Set<MetricsSourceKind>(['log-sink', 'host-store']);
const TRANSPORTS: ReadonlySet<string> = new Set<MetricsTransport>(['http', 'worker']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidIso(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value));
}

function parseDimensions(value: unknown): readonly MetricsDimension[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const out: MetricsDimension[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !isMetricsDimension(item)) return null;
    out.push(item);
  }
  return out;
}

function parseUnavailable(body: Record<string, unknown>): MetricsUnavailable | undefined {
  if (typeof body.unavailable !== 'string' || !UNAVAILABLE_REASONS.has(body.unavailable)) return undefined;
  if (typeof body.detail !== 'string') return undefined;
  if (body.storeId !== undefined && typeof body.storeId !== 'string') return undefined;
  const dimensions = parseDimensions(body.dimensions);
  if (dimensions === null) return undefined;
  return {
    unavailable: body.unavailable as MetricsUnavailableReason,
    detail: body.detail,
    ...(body.storeId === undefined ? {} : { storeId: body.storeId }),
    ...(dimensions === undefined ? {} : { dimensions }),
  };
}

function parsePagination(value: unknown): MetricsPagination | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  if (
    (value.groupsHasMore !== undefined && typeof value.groupsHasMore !== 'boolean') ||
    (value.toolsHasMore !== undefined && typeof value.toolsHasMore !== 'boolean') ||
    (value.timelineHasMore !== undefined && typeof value.timelineHasMore !== 'boolean')
  ) {
    return null;
  }
  return {
    ...(value.groupsHasMore === undefined ? {} : { groupsHasMore: value.groupsHasMore }),
    ...(value.toolsHasMore === undefined ? {} : { toolsHasMore: value.toolsHasMore }),
    ...(value.timelineHasMore === undefined ? {} : { timelineHasMore: value.timelineHasMore }),
  };
}

function parseBucket(raw: unknown): MetricsBucket | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.label !== 'string' ||
    raw.label === '' ||
    !isNonNegativeInt(raw.totalTokens) ||
    !isNonNegativeInt(raw.inputTokens) ||
    !isNonNegativeInt(raw.outputTokens)
  ) {
    return undefined;
  }
  return {
    label: raw.label,
    totalTokens: raw.totalTokens,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
  };
}

function parseGroup(raw: unknown): MetricsGroup | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.key !== 'string' ||
    !isNonNegativeInt(raw.totalTokens) ||
    !isNonNegativeInt(raw.inputTokens) ||
    !isNonNegativeInt(raw.outputTokens) ||
    !isNonNegativeInt(raw.issueCount) ||
    typeof raw.failed !== 'boolean'
  ) {
    return undefined;
  }
  return {
    key: raw.key,
    totalTokens: raw.totalTokens,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    issueCount: raw.issueCount,
    failed: raw.failed,
  };
}

function parseTool(raw: unknown): MetricsTool | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.name !== 'string' || !isNonNegativeInt(raw.calls) || !isNonNegativeNumber(raw.p90TotalTokens)) {
    return undefined;
  }
  return {
    name: raw.name,
    calls: raw.calls,
    p90TotalTokens: raw.p90TotalTokens,
  };
}

/** Validates a `/metrics` wire payload, preserving absent optional legacy fields as `undefined`. */
export function parseMetricsResponse(body: unknown): MetricsResponse | undefined {
  if (!isRecord(body)) return undefined;
  if ('unavailable' in body) return parseUnavailable(body);

  if (!isValidIso(body.generatedAt)) return undefined;
  if (body.startTime !== undefined && !isValidIso(body.startTime)) return undefined;
  if (body.endTime !== undefined && !isValidIso(body.endTime)) return undefined;
  if (
    body.startTime !== undefined &&
    body.endTime !== undefined &&
    Date.parse(body.startTime) > Date.parse(body.endTime)
  ) {
    return undefined;
  }
  if (typeof body.dimension !== 'string' || !isMetricsDimension(body.dimension)) return undefined;
  if (typeof body.period !== 'string' || !isMetricsPeriod(body.period)) return undefined;
  if (typeof body.bucketUnit !== 'string' || body.bucketUnit === '') return undefined;
  if (body.focus !== undefined && typeof body.focus !== 'string') return undefined;
  if (body.transport !== undefined && (typeof body.transport !== 'string' || !TRANSPORTS.has(body.transport))) {
    return undefined;
  }
  if (body.source !== undefined && (typeof body.source !== 'string' || !SOURCES.has(body.source))) return undefined;
  if (body.issuesAvailable !== undefined && typeof body.issuesAvailable !== 'boolean') return undefined;
  if (body.storeId !== undefined && typeof body.storeId !== 'string') return undefined;

  const dimensions = parseDimensions(body.dimensions);
  if (dimensions === null) return undefined;
  const pagination = parsePagination(body.pagination);
  if (pagination === null) return undefined;

  if (!isRecord(body.totals)) return undefined;
  const totals = body.totals;
  if (
    !isNonNegativeInt(totals.totalTokens) ||
    !isNonNegativeInt(totals.inputTokens) ||
    !isNonNegativeInt(totals.outputTokens) ||
    !isNonNegativeInt(totals.groupCount) ||
    !isNonNegativeInt(totals.failedGroups) ||
    !isNonNegativeInt(totals.issueCount) ||
    (totals.usageEventCount !== undefined && !isNonNegativeInt(totals.usageEventCount)) ||
    (totals.totalRecords !== undefined && !isNonNegativeInt(totals.totalRecords)) ||
    (totals.cachedTokens !== undefined && !isNonNegativeInt(totals.cachedTokens)) ||
    (totals.reasoningTokens !== undefined && !isNonNegativeInt(totals.reasoningTokens))
  ) {
    return undefined;
  }

  if (!Array.isArray(body.timeline) || !Array.isArray(body.groups) || !Array.isArray(body.tools)) return undefined;
  const timeline: MetricsBucket[] = [];
  for (const item of body.timeline) {
    const parsed = parseBucket(item);
    if (parsed === undefined) return undefined;
    timeline.push(parsed);
  }
  const groups: MetricsGroup[] = [];
  for (const item of body.groups) {
    const parsed = parseGroup(item);
    if (parsed === undefined) return undefined;
    groups.push(parsed);
  }
  const tools: MetricsTool[] = [];
  for (const item of body.tools) {
    const parsed = parseTool(item);
    if (parsed === undefined) return undefined;
    tools.push(parsed);
  }

  const report: MetricsReport = {
    generatedAt: body.generatedAt,
    ...(body.startTime === undefined ? {} : { startTime: body.startTime }),
    ...(body.endTime === undefined ? {} : { endTime: body.endTime }),
    dimension: body.dimension,
    period: body.period,
    bucketUnit: body.bucketUnit,
    ...(body.focus === undefined ? {} : { focus: body.focus }),
    ...(body.transport === undefined ? {} : { transport: body.transport as MetricsTransport }),
    ...(body.source === undefined ? {} : { source: body.source as MetricsSourceKind }),
    ...(body.storeId === undefined ? {} : { storeId: body.storeId }),
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(body.issuesAvailable === undefined ? {} : { issuesAvailable: body.issuesAvailable }),
    ...(pagination === undefined ? {} : { pagination }),
    totals: {
      ...(totals.usageEventCount === undefined ? {} : { usageEventCount: totals.usageEventCount }),
      ...(totals.totalRecords === undefined ? {} : { totalRecords: totals.totalRecords }),
      totalTokens: totals.totalTokens,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      ...(totals.cachedTokens === undefined ? {} : { cachedTokens: totals.cachedTokens }),
      ...(totals.reasoningTokens === undefined ? {} : { reasoningTokens: totals.reasoningTokens }),
      groupCount: totals.groupCount,
      failedGroups: totals.failedGroups,
      issueCount: totals.issueCount,
    },
    timeline,
    groups,
    tools,
  };
  return report;
}

function parseCountMap(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (!isNonNegativeInt(count)) return undefined;
    out[key] = count;
  }
  return out;
}

function parseNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  return undefined;
}

function parseIssueSample(raw: unknown): IssueSample | undefined {
  if (!isRecord(raw)) return undefined;
  const tool = parseNullableString(raw.tool);
  const errorType = parseNullableString(raw.errorType);
  const agentName = parseNullableString(raw.agentName);
  const model = parseNullableString(raw.model);
  const statusCode = parseNullableString(raw.statusCode);
  if (
    typeof raw.fingerprint !== 'string' ||
    !isPositiveInt(raw.occurrenceCount) ||
    typeof raw.category !== 'string' ||
    typeof raw.timestamp !== 'string' ||
    typeof raw.level !== 'string' ||
    typeof raw.message !== 'string' ||
    typeof raw.detail !== 'string' ||
    tool === undefined ||
    errorType === undefined ||
    agentName === undefined ||
    model === undefined ||
    statusCode === undefined
  ) {
    return undefined;
  }
  return {
    fingerprint: raw.fingerprint,
    occurrenceCount: raw.occurrenceCount,
    category: raw.category,
    timestamp: raw.timestamp,
    level: raw.level,
    message: raw.message,
    detail: raw.detail,
    tool,
    errorType,
    agentName,
    model,
    statusCode,
  };
}

/** Validates an `/issues` wire payload, preserving absent legacy scan-coverage fields as `undefined`. */
export function parseIssuesResponse(body: unknown): IssuesResponse | undefined {
  if (!isRecord(body)) return undefined;
  if ('unavailable' in body) return parseUnavailable(body);

  if (!isNonNegativeInt(body.totalIssues) || !isNonNegativeInt(body.uniqueIncidents)) return undefined;
  const byCategory = parseCountMap(body.byCategory);
  const byTool = parseCountMap(body.byTool);
  const byErrorType = parseCountMap(body.byErrorType);
  if (byCategory === undefined || byTool === undefined || byErrorType === undefined) return undefined;
  if (!Array.isArray(body.samples)) return undefined;

  const samples: IssueSample[] = [];
  for (const item of body.samples) {
    const parsed = parseIssueSample(item);
    if (parsed === undefined) return undefined;
    samples.push(parsed);
  }

  if (body.scanned !== undefined && !isNonNegativeInt(body.scanned)) return undefined;
  if (body.matchingLogs !== undefined && !isNonNegativeInt(body.matchingLogs)) return undefined;
  if (body.truncated !== undefined && typeof body.truncated !== 'boolean') return undefined;
  if (
    body.coveragePercent !== undefined &&
    (!isNonNegativeNumber(body.coveragePercent) || body.coveragePercent > 100)
  ) {
    return undefined;
  }
  if (body.scanned !== undefined && body.matchingLogs !== undefined && body.scanned > body.matchingLogs) {
    return undefined;
  }

  const view: IssuesView = {
    totalIssues: body.totalIssues,
    uniqueIncidents: body.uniqueIncidents,
    byCategory,
    byTool,
    byErrorType,
    samples,
    ...(body.scanned === undefined ? {} : { scanned: body.scanned }),
    ...(body.matchingLogs === undefined ? {} : { matchingLogs: body.matchingLogs }),
    ...(body.truncated === undefined ? {} : { truncated: body.truncated }),
    ...(body.coveragePercent === undefined ? {} : { coveragePercent: body.coveragePercent }),
  };
  return view;
}

/** Validates a `/usage` wire payload. */
export function parseHostUsageResponse(body: unknown): readonly HostUsageRow[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.rows)) return undefined;
  const rows: HostUsageRow[] = [];
  for (const raw of body.rows) {
    if (!isRecord(raw)) return undefined;
    if (
      typeof raw.key !== 'string' ||
      typeof raw.label !== 'string' ||
      !isNonNegativeNumber(raw.used) ||
      (raw.limit !== undefined && !isNonNegativeNumber(raw.limit)) ||
      (raw.unit !== 'seconds' && raw.unit !== 'bytes') ||
      typeof raw.detail !== 'string'
    ) {
      return undefined;
    }
    rows.push({
      key: raw.key,
      label: raw.label,
      used: raw.used,
      ...(raw.limit === undefined ? {} : { limit: raw.limit }),
      unit: raw.unit,
      detail: raw.detail,
    });
  }
  return rows;
}
