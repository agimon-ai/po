import { Schema } from 'effect';

import type { Log } from '../models/schema.js';
import type {
  AgentIssuesReport,
  LogAggregation,
  LogMetricsReport,
  LogQueryPage,
  MemberReliability,
  TraceTimelineEntry,
  UsageItem,
  UsageItemType,
  UsageOrder,
  UsageReport,
  UsageSort,
} from '../types/log.types.js';
import { isoTimestamp } from './isoTimestamp.js';
export type { LogQueryPage } from '../types/log.types.js';

const text = Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(1024));
const names = Schema.Union([
  text,
  Schema.mutable(Schema.Array(text)).check(Schema.isMinLength(1)).check(Schema.isMaxLength(100)),
]);
const timestamp = isoTimestamp(true);
const MAX_PAGE_LIMIT = 1000;
const limit = Schema.optionalKey(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(MAX_PAGE_LIMIT)),
);
const offset = Schema.optionalKey(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER - MAX_PAGE_LIMIT),
  ),
).annotate({
  description:
    'Zero-based list offset. Continue with pagination.nextOffset using the same filters and limit. Live data is not a snapshot.',
});
const common = {
  sessionId: Schema.optionalKey(text),
  workflowRunId: Schema.optionalKey(text),
  workflowName: Schema.optionalKey(text),
  jobName: Schema.optionalKey(text),
  jobId: Schema.optionalKey(text),
  agentName: Schema.optionalKey(text),
  workflowRunKey: Schema.optionalKey(text),
  workflowWorkspace: Schema.optionalKey(text),
  stepName: Schema.optionalKey(text),
  phase: Schema.optionalKey(text),
  service: Schema.optionalKey(names),
  startTime: Schema.optionalKey(timestamp),
  endTime: Schema.optionalKey(timestamp),
};
const chronological = (value: { startTime?: string; endTime?: string }) => {
  if (value.startTime && value.endTime && Date.parse(value.startTime) > Date.parse(value.endTime))
    return { issue: 'startTime must not be after endTime', path: ['endTime'] };
  return true;
};
const levels = Schema.Literals(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const usageType = Schema.Literals(['tool', 'codemode', 'skill']);
const usageSort = Schema.Literals(['calls', 'sessions', 'failures', 'last-used', 'name', 'type', 'package']);
const traceId = Schema.String.check(
  Schema.isPattern(/^[a-fA-F0-9]{32}$/u, { message: 'Expected a 32-character hexadecimal trace ID' }),
);
const schemas = {
  status: Schema.Record(Schema.String, Schema.Never),
  search: Schema.Struct({
    ...common,
    query: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1)).check(Schema.isMaxLength(4096))),
    // NOTE: Filter/FTS only until semantic queries can run without backfilling caches.
    mode: Schema.optionalKey(Schema.Literal('fts')),
    level: Schema.optionalKey(
      Schema.Union([
        levels,
        Schema.mutable(Schema.Array(levels)).check(Schema.isMinLength(1)).check(Schema.isMaxLength(6)),
      ]),
    ),
    traceId: Schema.optionalKey(traceId),
    spanId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{16}$/u))),
    errorType: Schema.optionalKey(text),
    parentSessionId: Schema.optionalKey(text),
    workflowId: Schema.optionalKey(text),
    signalType: Schema.optionalKey(Schema.Literals(['log', 'span'])),
    order: Schema.optionalKey(Schema.Literals(['asc', 'desc', 'relevance'])).annotate({
      description: 'Newest first by default. Relevance requires a text query.',
    }),
    includeTotal: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Request an exact count across the window. Off by default.',
    }),
    limit,
    offset,
  })
    .check(Schema.makeFilter(chronological))
    .check(
      Schema.makeFilter(
        (input) =>
          input.query !== undefined ||
          input.order !== 'relevance' || {
            issue: 'Relevance requires a text query.',
            path: ['order'],
          },
      ),
    )
    .check(
      Schema.makeFilter(
        (input) => !input.mode || !!input.query || { issue: 'FTS requires a text query.', path: ['mode'] },
      ),
    ),
  agentIssues: Schema.Struct({
    ...common,
    limit,
    offset,
    scanLimit: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(100000)),
    ),
  }).check(Schema.makeFilter(chronological)),
  trace: Schema.Struct({ ...common, traceId, limit, offset }).check(Schema.makeFilter(chronological)),
  stats: Schema.Struct({
    ...common,
    groupBy: Schema.optionalKey(Schema.Literals(['level', 'service', 'both', 'agent', 'workflow', 'job', 'signal'])),
    signalType: Schema.optionalKey(Schema.Literals(['log', 'span', 'all'])),
    limit,
    offset,
  }).check(Schema.makeFilter(chronological)),
  services: Schema.Struct({ ...common, limit, offset }).check(Schema.makeFilter(chronological)),
  metrics: Schema.Struct({
    ...common,
    model: Schema.optionalKey(names),
    provider: Schema.optionalKey(names),
    limit: limit.annotate({ description: 'Groups per page, default 50, maximum 1000.' }),
    offset: offset.annotate({
      description: 'Group offset, default 0. Continue with pagination.groups.nextOffset and unchanged filters.',
    }),
    toolLimit: limit.annotate({ description: 'Tools per page, default 20, maximum 1000.' }),
    toolOffset: offset.annotate({
      description: 'Tool offset, default 0. Continue with pagination.tools.nextOffset and unchanged filters.',
    }),
    timelineLimit: limit.annotate({ description: 'Timeline buckets per page, default 100, maximum 1000.' }),
    timelineOffset: offset.annotate({
      description: 'Timeline offset, default 0. Continue with pagination.timeline.nextOffset and unchanged filters.',
    }),
    groupBy: Schema.optionalKey(
      Schema.Literals(['session', 'workflow-run', 'workflow-name', 'job', 'step', 'agent', 'model', 'provider']),
    ),
    sort: Schema.optionalKey(Schema.Literals(['last-seen', 'total-tokens', 'issues'])),
    toolSort: Schema.optionalKey(Schema.Literals(['p90-total-tokens', 'avg-total-tokens', 'invocations'])),
    period: Schema.optionalKey(Schema.Literals(['day', 'week', 'month', 'all'])),
    bucket: Schema.optionalKey(Schema.Literals(['hour', 'day', 'week', 'month'])),
  }).check(Schema.makeFilter(chronological)),
  usage: Schema.Struct({
    ...common,
    type: Schema.optionalKey(
      Schema.Union([
        usageType,
        Schema.mutable(Schema.Array(usageType)).check(Schema.isMinLength(1)).check(Schema.isMaxLength(3)),
      ]),
    ),
    package: Schema.optionalKey(names),
    sort: Schema.optionalKey(usageSort),
    order: Schema.optionalKey(Schema.Literals(['asc', 'desc'])),
    limit,
    offset,
  }).check(Schema.makeFilter(chronological)),
};

export type LogQueryMethod = keyof typeof schemas;
export type LogQueryInputs = { [K in LogQueryMethod]: (typeof schemas)[K]['Type'] };
/** Database dates are ISO strings at every public query boundary. */
export type LogQueryJson<T> = T extends Date
  ? string
  : T extends Array<infer U>
    ? LogQueryJson<U>[]
    : T extends object
      ? { [K in keyof T]: LogQueryJson<T[K]> }
      : T;
export interface LogQueryResults {
  status: { available: boolean; reason?: 'missing-database' };
  search: {
    mode: 'filter' | 'fts';
    count: number;
    total?: number;
    window: { startTime: string; endTime: string };
    truncated: boolean;
    results: LogQueryJson<Log & { rank?: number }>[];
    pagination: LogQueryPage;
  };
  agentIssues: LogQueryJson<AgentIssuesReport> & { pagination: LogQueryPage };
  trace: {
    traceId: string;
    count: number;
    truncated: boolean;
    timeline: LogQueryJson<TraceTimelineEntry>[];
    pagination: LogQueryPage;
  };
  stats: {
    groupBy: NonNullable<LogQueryInputs['stats']['groupBy']>;
    signalType: 'log' | 'span' | 'all';
    totalEntries: number;
    statistics: LogAggregation[];
    pagination: LogQueryPage;
  };
  services: { count: number; truncated: boolean; services: string[]; pagination: LogQueryPage };
  metrics: LogQueryJson<LogMetricsReport> & { pagination: Record<'groups' | 'tools' | 'timeline', LogQueryPage> };
  usage: LogQueryJson<UsageReport>;
}
function queryJsonSchema(schema: Schema.Top) {
  return { ...Schema.toJsonSchemaDocument(Schema.toType(schema), { onExcessProperty: 'error' }).schema };
}
export const LOG_QUERY_INPUT_SCHEMAS = {
  status: queryJsonSchema(schemas.status),
  search: queryJsonSchema(schemas.search),
  agentIssues: queryJsonSchema(schemas.agentIssues),
  trace: queryJsonSchema(schemas.trace),
  stats: queryJsonSchema(schemas.stats),
  services: queryJsonSchema(schemas.services),
  metrics: queryJsonSchema(schemas.metrics),
  usage: queryJsonSchema(schemas.usage),
} satisfies Record<LogQueryMethod, Record<string, unknown>>;

export function parseLogQueryInput<K extends LogQueryMethod>(method: K, input: unknown): LogQueryInputs[K] {
  if (!Object.hasOwn(schemas, method)) throw new Error(`Unknown log query method: ${String(method)}`);
  // In-process callers explicitly set absent filters to undefined. Only omit known
  // fields so that strict decoding still rejects unrecognized keys.
  const schema = schemas[method];
  if ('fields' in schema && input !== null && typeof input === 'object' && !Array.isArray(input)) {
    input = Object.fromEntries(
      Object.entries(input).filter(([key, value]) => value !== undefined || !Object.hasOwn(schema.fields, key)),
    );
  }
  return Schema.decodeUnknownSync(schema, { onExcessProperty: 'error' })(input) as LogQueryInputs[K];
}

/** Resolve once after scope checks, before intersecting with authorized retention. */
export function normalizeLogSearch(input: LogQueryInputs['search'], now = Date.now()) {
  const parsed = parseLogQueryInput('search', input);
  const end = parsed.endTime === undefined ? now : Date.parse(parsed.endTime);
  const start = parsed.startTime === undefined ? end - 86_400_000 : Date.parse(parsed.startTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end)
    throw new RangeError('Invalid search window: startTime must not be after endTime');
  return {
    ...parsed,
    startTime: new Date(start).toISOString(),
    endTime: new Date(end).toISOString(),
    order: parsed.order ?? 'desc',
    limit: parsed.limit ?? 100,
    offset: parsed.offset ?? 0,
    includeTotal: parsed.includeTotal ?? false,
  };
}

export function emptyMemberReliability(): MemberReliability {
  return { succeeded: 0, errors: 0, blocked: 0, pending: 0, unknown: 0, recoveredCalls: 0, warnings: 0 };
}

/** Only member events, never enclosing tool results or page totals. */
export function memberTotals(items: readonly UsageItem[]): { memberReliability?: MemberReliability } {
  const total = emptyMemberReliability();
  let observed = false;
  for (const item of items) {
    if (item.type !== 'codemode' || !item.memberReliability) continue;
    observed = true;
    for (const key of Object.keys(total) as (keyof MemberReliability)[]) total[key] += item.memberReliability[key];
  }
  return observed ? { memberReliability: total } : {};
}

const USAGE_TYPE_ORDER: Record<UsageItemType, number> = {
  tool: 0,
  codemode: 1,
  skill: 2,
};

function compareUsageStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic comparator for unified usage rows.
 * Unknown (null) values always sort last regardless of direction.
 */
export function compareUsageItems(a: UsageItem, b: UsageItem, sort: UsageSort, order: UsageOrder): number {
  const dir = order === 'asc' ? 1 : -1;
  let primary = 0;

  if (sort === 'calls' || sort === 'sessions' || sort === 'failures') {
    const av = a[sort];
    const bv = b[sort];
    if (av === null && bv !== null) return 1;
    if (av !== null && bv === null) return -1;
    if (av !== null && bv !== null) primary = (av - bv) * dir;
  } else if (sort === 'last-used') {
    const av = a.lastUsed === null ? null : Date.parse(a.lastUsed);
    const bv = b.lastUsed === null ? null : Date.parse(b.lastUsed);
    if (av === null && bv !== null) return 1;
    if (av !== null && bv === null) return -1;
    if (av !== null && bv !== null) primary = (av - bv) * dir;
  } else if (sort === 'package') {
    if (a.package === null && b.package !== null) return 1;
    if (a.package !== null && b.package === null) return -1;
    if (a.package !== null && b.package !== null) primary = compareUsageStrings(a.package, b.package) * dir;
  } else if (sort === 'type') {
    primary = (USAGE_TYPE_ORDER[a.type] - USAGE_TYPE_ORDER[b.type]) * dir;
  } else {
    primary = compareUsageStrings(a.name, b.name) * dir;
  }

  if (primary !== 0) return primary;
  return (
    USAGE_TYPE_ORDER[a.type] - USAGE_TYPE_ORDER[b.type] ||
    compareUsageStrings(a.name, b.name) ||
    compareUsageStrings(a.package ?? '', b.package ?? '') ||
    compareUsageStrings(a.id, b.id)
  );
}
