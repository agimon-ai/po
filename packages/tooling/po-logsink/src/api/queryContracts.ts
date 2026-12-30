import { z } from 'zod';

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
export type { LogQueryPage } from '../types/log.types.js';

const text = z.string().trim().min(1).max(1024);
const names = z.union([text, z.array(text).min(1).max(100)]);
const timestamp = z.iso.datetime({ offset: true });
const MAX_PAGE_LIMIT = 1000;
const limit = z.number().int().min(1).max(MAX_PAGE_LIMIT).optional();
const offset = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - MAX_PAGE_LIMIT)
  .optional()
  .describe(
    'Zero-based list offset. Continue with pagination.nextOffset using the same filters and limit. Live data is not a snapshot.',
  );
const common = {
  sessionId: text.optional(),
  workflowRunId: text.optional(),
  workflowName: text.optional(),
  jobName: text.optional(),
  jobId: text.optional(),
  agentName: text.optional(),
  workflowRunKey: text.optional(),
  workflowWorkspace: text.optional(),
  stepName: text.optional(),
  phase: text.optional(),
  service: names.optional(),
  startTime: timestamp.optional(),
  endTime: timestamp.optional(),
};
const chronological = (value: { startTime?: string; endTime?: string }, context: z.RefinementCtx): void => {
  if (value.startTime && value.endTime && Date.parse(value.startTime) > Date.parse(value.endTime)) {
    context.addIssue({ code: 'custom', message: 'startTime must not be after endTime', path: ['endTime'] });
  }
};
const levels = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const usageType = z.enum(['tool', 'codemode', 'skill']);
const usageSort = z.enum(['calls', 'sessions', 'failures', 'last-used', 'name', 'type', 'package']);
const traceId = z.string().regex(/^[a-fA-F0-9]{32}$/, 'Expected a 32-character hexadecimal trace ID');
const schemas = {
  status: z.object({}).strict(),
  search: z
    .object({
      ...common,
      query: z.string().trim().min(1).max(4096).optional(),
      // NOTE: Filter/FTS only until semantic queries can run without backfilling caches.
      mode: z.literal('fts').optional(),
      level: z.union([levels, z.array(levels).min(1).max(6)]).optional(),
      traceId: traceId.optional(),
      spanId: z
        .string()
        .regex(/^[a-fA-F0-9]{16}$/)
        .optional(),
      errorType: text.optional(),
      parentSessionId: text.optional(),
      workflowId: text.optional(),
      signalType: z.enum(['log', 'span']).optional(),
      order: z
        .enum(['asc', 'desc', 'relevance'])
        .optional()
        .describe('Newest first by default. Relevance requires a text query.'),
      includeTotal: z.boolean().optional().describe('Request an exact count across the window. Off by default.'),
      limit,
      offset,
    })
    .strict()
    .superRefine(chronological)
    .refine((input) => input.query !== undefined || input.order !== 'relevance', {
      message: 'Relevance requires a text query.',
      path: ['order'],
    })
    .refine((input) => !input.mode || !!input.query, { message: 'FTS requires a text query.', path: ['mode'] }),
  agentIssues: z
    .object({ ...common, limit, offset, scanLimit: z.number().int().min(1).max(100000).optional() })
    .strict()
    .superRefine(chronological),
  trace: z
    .object({ ...common, traceId, limit, offset })
    .strict()
    .superRefine(chronological),
  stats: z
    .object({
      ...common,
      groupBy: z.enum(['level', 'service', 'both', 'agent', 'workflow', 'job', 'signal']).optional(),
      signalType: z.enum(['log', 'span', 'all']).optional(),
      limit,
      offset,
    })
    .strict()
    .superRefine(chronological),
  services: z
    .object({ ...common, limit, offset })
    .strict()
    .superRefine(chronological),
  metrics: z
    .object({
      ...common,
      model: names.optional(),
      provider: names.optional(),
      limit: limit.describe('Groups per page, default 50, maximum 1000.'),
      offset: offset.describe(
        'Group offset, default 0. Continue with pagination.groups.nextOffset and unchanged filters.',
      ),
      toolLimit: limit.describe('Tools per page, default 20, maximum 1000.'),
      toolOffset: offset.describe(
        'Tool offset, default 0. Continue with pagination.tools.nextOffset and unchanged filters.',
      ),
      timelineLimit: limit.describe('Timeline buckets per page, default 100, maximum 1000.'),
      timelineOffset: offset.describe(
        'Timeline offset, default 0. Continue with pagination.timeline.nextOffset and unchanged filters.',
      ),
      groupBy: z
        .enum(['session', 'workflow-run', 'workflow-name', 'job', 'step', 'agent', 'model', 'provider'])
        .optional(),
      sort: z.enum(['last-seen', 'total-tokens', 'issues']).optional(),
      toolSort: z.enum(['p90-total-tokens', 'avg-total-tokens', 'invocations']).optional(),
      period: z.enum(['day', 'week', 'month', 'all']).optional(),
      bucket: z.enum(['hour', 'day', 'week', 'month']).optional(),
    })
    .strict()
    .superRefine(chronological),
  usage: z
    .object({
      ...common,
      type: z.union([usageType, z.array(usageType).min(1).max(3)]).optional(),
      package: names.optional(),
      sort: usageSort.optional(),
      order: z.enum(['asc', 'desc']).optional(),
      limit,
      offset,
    })
    .strict()
    .superRefine(chronological),
};

export type LogQueryMethod = keyof typeof schemas;
export type LogQueryInputs = { [K in LogQueryMethod]: z.infer<(typeof schemas)[K]> };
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
export const LOG_QUERY_INPUT_SCHEMAS = {
  status: z.toJSONSchema(schemas.status, { io: 'input', reused: 'inline' }),
  search: z.toJSONSchema(schemas.search, { io: 'input', reused: 'inline' }),
  agentIssues: z.toJSONSchema(schemas.agentIssues, { io: 'input', reused: 'inline' }),
  trace: z.toJSONSchema(schemas.trace, { io: 'input', reused: 'inline' }),
  stats: z.toJSONSchema(schemas.stats, { io: 'input', reused: 'inline' }),
  services: z.toJSONSchema(schemas.services, { io: 'input', reused: 'inline' }),
  metrics: z.toJSONSchema(schemas.metrics, { io: 'input', reused: 'inline' }),
  usage: z.toJSONSchema(schemas.usage, { io: 'input', reused: 'inline' }),
} satisfies Record<LogQueryMethod, Record<string, unknown>>;

export function parseLogQueryInput<K extends LogQueryMethod>(method: K, input: unknown): LogQueryInputs[K] {
  if (!Object.hasOwn(schemas, method)) throw new Error(`Unknown log query method: ${String(method)}`);
  return schemas[method].parse(input) as LogQueryInputs[K];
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
