import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';
import { openPortableNamespace } from '@agimon-ai/po-db';
import type { LogMetricGroupRow, LogMetricsReport, ToolMetricRow } from '@agimon-ai/po-logsink';
import { and, eq, gte, sql, type SQLWrapper } from 'drizzle-orm';

import migrations from '../../../generated/migrations.sqlite';
import models from '../../../generated/models.sqlite';
import {
  METRICS_ATTRIBUTE as ATTRIBUTE,
  METRICS_MAX_ENTRIES_PER_CALL,
  TOOL_CALL_TURN_ATTRIBUTION,
} from '../../constants/metricsStore';
import type { MetricsQueryParams } from '../../types/metricsSource';
import type { MetricsDimension } from '../../types/webMetrics';
import {
  API_ERROR_RECORD,
  bucketedQuantile,
  bucketIndex,
  MAX_RETAINED_TOKEN_BUCKETS,
  TOOL_TOKEN_SAMPLE_RECORD,
  TURN_FAILED_RECORD,
  TURN_FINISHED_RECORD,
  type SampleState,
} from '../metrics';
import { DEFAULT_TOOL_LIMIT } from '../metricsSource/http';
import type { MetricsModel } from './model';
import type {
  LogMetricsAttributes,
  LogMetricsDatabase,
  LogMetricsEntry,
  LogMetricsReportWithPagination,
  LogMetricsService,
  LogMetricsStoreError,
  LogMetricsStoreOptions,
} from './type';

/**
 * Per-organization metrics kept as hourly rollups in the owner connection a host injects.
 *
 * Nothing but counters, fixed names and hashed identities is stored: every value is read through a fixed
 * attribute name and checked against a pattern, so prompts, tool input, URLs and raw session ids cannot be
 * kept even if a caller sends them. The report it answers is the log sink's own `LogMetricsReport`, so the log
 * API and the overlay read it exactly as they read the sink's.
 *
 * What the report does not measure is stated here rather than guessed. Telemetry carries no agent name, no
 * issue categories and no per-tool input or output tokens, so grouping by agent is refused, `byCategory` is
 * empty and those token statistics are 0. The timeline is bucketed in UTC and a week starts on Monday.
 *
 * Rollups are never deleted here: the `all` period is every hour ever recorded. A retention policy is a decision
 * for the host that owns the database, not something a metrics write may do as a side effect.
 */

type Period = MetricsQueryParams['period'];
type Bucket = LogMetricsReport['bucket'];
type TimelineBucket = LogMetricsReport['timeline'][number];
type Distribution = ToolMetricRow['toolCallTurn'];
type Dimension = 'session' | 'provider' | 'model';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_DAYS = 7;
/** 1970-01-01 was a Thursday, three days after a Monday. */
const EPOCH_DAYS_AFTER_MONDAY = 3;
const PERCENT = 100;
const MEDIAN = 0.5;
const P90 = 0.9;
/** A statistic the telemetry does not carry. It is 0 rather than an estimate. */
const NOT_RECORDED = 0;
const UNKNOWN = 'unknown';
/** The characters telemetry leaves in a name. It rewrites `/` and anything else to `_`, so no path or URL survives. */
const NAME_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const SESSION_PATTERN = /^id_[0-9a-f]{8}$/u;
const FAILURE_OUTCOMES: ReadonlySet<string> = new Set(['error', 'failed', 'failure']);
const FAILURE_RECORDS: ReadonlySet<string> = new Set([API_ERROR_RECORD, TURN_FAILED_RECORD]);
const GROUP_DIMENSIONS: ReadonlySet<string> = new Set<Dimension>(['session', 'provider', 'model']);
export const HOST_STORE_DIMENSIONS: readonly MetricsDimension[] = ['session', 'model', 'provider'];

function metricsStoreError(
  code: LogMetricsStoreError['code'],
  message: string,
  dimensions?: readonly MetricsDimension[],
): LogMetricsStoreError {
  const error = new Error(message) as LogMetricsStoreError;
  Object.assign(error, { code, ...(dimensions === undefined ? {} : { dimensions }) });
  return error;
}

export function isLogMetricsStoreError(error: unknown): error is LogMetricsStoreError {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'unsupported' || error.code === 'unsupported-dimension')
  );
}

/**
 * Bound by a shared signed-in hosted owner where per-organization metrics are not isolated yet.
 * Writes are explicit no-ops and reads fail closed with `unsupported` before touching any database or sink.
 */
export function createUnsupportedLogMetricsService(
  detail = 'Per-organization host metrics are not enabled on shared signed-in hosts.',
): LogMetricsService {
  return {
    async record() {},
    async query() {
      throw metricsStoreError('unsupported', detail);
    },
  };
}
const PERIOD_MS: Record<Exclude<Period, 'all'>, number> = { day: DAY_MS, week: WEEK_DAYS * DAY_MS, month: 30 * DAY_MS };
const BUCKET_OF_PERIOD: Record<Period, Bucket> = { day: 'hour', week: 'day', month: 'day', all: 'week' };

interface UsageSums {
  records: number;
  turns: number;
  usage_events: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  reasoning_tokens: number;
  issues: number;
}

interface UsageRow extends UsageSums {
  session: string;
  provider: string;
  model: string;
  first_at: number;
  last_at: number;
}

interface HourRow extends UsageSums {
  hour_start: number;
}

interface ToolRow {
  tool: string;
  provider: string;
  model: string;
  bucket: number;
  samples: number;
}

interface UsageDelta {
  hour: number;
  session: string;
  provider: string;
  model: string;
  records: number;
  turns: number;
  usageEvents: number;
  input: number;
  output: number;
  total: number;
  cached: number;
  reasoning: number;
  issues: number;
  firstAt: number;
  lastAt: number;
}

interface ToolDelta {
  hour: number;
  session: string;
  provider: string;
  model: string;
  tool: string;
  bucket: number;
  samples: number;
}

interface Sums {
  records: number;
  turns: number;
  usageEvents: number;
  input: number;
  output: number;
  total: number;
  cached: number;
  reasoning: number;
  issues: number;
}

interface Accumulated extends Sums {
  firstAt: number;
  lastAt: number;
  models: Map<string, number>;
  providers: Map<string, number>;
}

const hourOf = (at: number): number => Math.floor(at / HOUR_MS) * HOUR_MS;

function readCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function readName(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

function isEntry(value: unknown): value is LogMetricsEntry {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Record<keyof LogMetricsEntry, unknown>>;
  return (
    typeof candidate.at === 'number' &&
    Number.isFinite(candidate.at) &&
    typeof candidate.event === 'string' &&
    candidate.event.length > 0 &&
    typeof candidate.attributes === 'object' &&
    candidate.attributes !== null
  );
}

function isFailure(event: string, attributes: LogMetricsAttributes): boolean {
  if (FAILURE_RECORDS.has(event) || attributes[ATTRIBUTE.toolError] === true) return true;
  const outcome = attributes[ATTRIBUTE.outcome];
  return typeof outcome === 'string' && FAILURE_OUTCOMES.has(outcome);
}

/**
 * Folds one batch into the rows it changes, checking every entry first so a malformed one rejects the batch
 * before anything is written. A record cannot be from after `observedAt`: a skewed clock would otherwise count
 * usage in an hour that has not happened yet.
 */
function foldEntries(
  entries: readonly unknown[],
  observedAt: number,
): { usage: Map<string, UsageDelta>; tools: Map<string, ToolDelta> } {
  const usage = new Map<string, UsageDelta>();
  const tools = new Map<string, ToolDelta>();
  for (const item of entries) {
    if (!isEntry(item)) throw new TypeError('Metrics entry is invalid.');
    const at = Math.min(Math.floor(item.at), observedAt);
    const { attributes } = item;
    const hour = hourOf(at);
    const session = readName(attributes[ATTRIBUTE.session], SESSION_PATTERN) ?? UNKNOWN;
    const provider = readName(attributes[ATTRIBUTE.provider], NAME_PATTERN) ?? UNKNOWN;
    const model =
      readName(attributes[ATTRIBUTE.responseModel], NAME_PATTERN) ??
      readName(attributes[ATTRIBUTE.requestModel], NAME_PATTERN) ??
      UNKNOWN;
    const usageKey = [hour, session, provider, model].join('|');
    const delta = usage.get(usageKey) ?? {
      hour,
      session,
      provider,
      model,
      records: 0,
      turns: 0,
      usageEvents: 0,
      input: 0,
      output: 0,
      total: 0,
      cached: 0,
      reasoning: 0,
      issues: 0,
      firstAt: at,
      lastAt: at,
    };
    usage.set(usageKey, delta);
    delta.records += 1;
    delta.firstAt = Math.min(delta.firstAt, at);
    delta.lastAt = Math.max(delta.lastAt, at);
    if (isFailure(item.event, attributes)) delta.issues += 1;

    if (item.event === TURN_FINISHED_RECORD) {
      delta.turns += 1;
      const input = readCount(attributes[ATTRIBUTE.inputTokens]);
      const output = readCount(attributes[ATTRIBUTE.outputTokens]);
      const total = readCount(attributes[ATTRIBUTE.totalTokens]);
      const cached = readCount(attributes[ATTRIBUTE.cacheReadTokens]);
      const reasoning = readCount(attributes[ATTRIBUTE.reasoningTokens]);
      if ([input, output, total, cached, reasoning].some((count) => count !== undefined)) {
        delta.usageEvents += 1;
        delta.input += input ?? 0;
        delta.output += output ?? 0;
        delta.total += total ?? 0;
        delta.cached += cached ?? 0;
        delta.reasoning += reasoning ?? 0;
      }
    } else if (
      item.event === TOOL_TOKEN_SAMPLE_RECORD &&
      attributes[ATTRIBUTE.tokenAttribution] === TOOL_CALL_TURN_ATTRIBUTION
    ) {
      const total = readCount(attributes[ATTRIBUTE.totalTokens]);
      if (total === undefined || total <= 0) continue;
      const tool = readName(attributes[ATTRIBUTE.tool], NAME_PATTERN) ?? UNKNOWN;
      const bucket = bucketIndex(total, MAX_RETAINED_TOKEN_BUCKETS);
      const toolKey = [hour, session, provider, model, tool, bucket].join('|');
      const sample = tools.get(toolKey) ?? { hour, session, provider, model, tool, bucket, samples: 0 };
      sample.samples += 1;
      tools.set(toolKey, sample);
    }
  }
  return { usage, tools };
}

const emptySums = (): Sums => ({
  records: 0,
  turns: 0,
  usageEvents: 0,
  input: 0,
  output: 0,
  total: 0,
  cached: 0,
  reasoning: 0,
  issues: 0,
});

function addSums(into: Sums, row: UsageSums): void {
  into.records += Number(row.records);
  into.turns += Number(row.turns);
  into.usageEvents += Number(row.usage_events);
  into.input += Number(row.input_tokens);
  into.output += Number(row.output_tokens);
  into.total += Number(row.total_tokens);
  into.cached += Number(row.cached_tokens);
  into.reasoning += Number(row.reasoning_tokens);
  into.issues += Number(row.issues);
}

function bump(counts: Map<string, number>, key: string, by: number): void {
  counts.set(key, (counts.get(key) ?? 0) + by);
}

/** Of the turns that finished, the share that carried usage. */
const coverage = (sums: Sums): number => (sums.turns === 0 ? 0 : Math.round((sums.usageEvents / sums.turns) * PERCENT));

function tokenUsage(sums: Sums) {
  return {
    inputTokens: sums.input,
    outputTokens: sums.output,
    totalTokens: sums.total,
    cachedInputTokens: sums.cached,
    reasoningOutputTokens: sums.reasoning,
    usageEventCount: sums.usageEvents,
  };
}

function bucketStart(hour: number, unit: Bucket): number {
  if (unit === 'hour') return hour;
  const day = Math.floor(hour / DAY_MS) * DAY_MS;
  if (unit === 'day') return day;
  return day - ((day / DAY_MS + EPOCH_DAYS_AFTER_MONDAY) % WEEK_DAYS) * DAY_MS;
}

function bucketLabel(start: number, unit: Bucket): string {
  const iso = new Date(start).toISOString();
  return unit === 'hour' ? `${iso.slice(0, 10)} ${iso.slice(11, 13)}:00` : iso.slice(0, 10);
}

function toTimeline(rows: readonly HourRow[], unit: Bucket): TimelineBucket[] {
  const buckets = new Map<number, Sums>();
  for (const row of rows) {
    const start = bucketStart(Number(row.hour_start), unit);
    const sums = buckets.get(start) ?? emptySums();
    addSums(sums, row);
    buckets.set(start, sums);
  }
  return [...buckets.entries()]
    .sort(([left], [right]) => left - right)
    .map(([start, sums]) => ({
      bucketStart: new Date(start).toISOString(),
      label: bucketLabel(start, unit),
      totalRecords: sums.records,
      issueCount: sums.issues,
      ...tokenUsage(sums),
    }));
}

function toGroups(rows: readonly UsageRow[], dimension: Dimension, limit: number) {
  const groups = new Map<string, Accumulated>();
  for (const row of rows) {
    const key = row[dimension];
    const group = groups.get(key) ?? {
      ...emptySums(),
      firstAt: Number(row.first_at),
      lastAt: Number(row.last_at),
      models: new Map<string, number>(),
      providers: new Map<string, number>(),
    };
    addSums(group, row);
    group.firstAt = Math.min(group.firstAt, Number(row.first_at));
    group.lastAt = Math.max(group.lastAt, Number(row.last_at));
    bump(group.models, row.model, Number(row.records));
    bump(group.providers, row.provider, Number(row.records));
    groups.set(key, group);
  }
  const ranked = [...groups.entries()].sort(
    ([leftKey, left], [rightKey, right]) => right.total - left.total || leftKey.localeCompare(rightKey),
  );
  const rowsOut: LogMetricGroupRow[] = ranked.slice(0, limit).map(([key, group]) => ({
    key,
    sessionId: dimension === 'session' ? key : null,
    workflowRunKey: null,
    workflowRunId: null,
    workflowName: null,
    jobName: null,
    stepName: null,
    agentName: null,
    model: dimension === 'model' ? key : null,
    provider: dimension === 'provider' ? key : null,
    firstSeen: new Date(group.firstAt),
    lastSeen: new Date(group.lastAt),
    totalRecords: group.records,
    logRecords: group.records,
    spanRecords: 0,
    issueCount: group.issues,
    failed: group.issues > 0,
    byCategory: {},
    models: Object.fromEntries(group.models),
    providers: Object.fromEntries(group.providers),
    tokenCoveragePercent: coverage(group),
    ...tokenUsage(group),
  }));
  return { rows: rowsOut, count: groups.size, failed: ranked.filter(([, group]) => group.issues > 0).length };
}

function distribution(state: SampleState): Distribution {
  return {
    samples: state.samples,
    avgInputTokens: NOT_RECORDED,
    p50InputTokens: NOT_RECORDED,
    p90InputTokens: NOT_RECORDED,
    avgOutputTokens: NOT_RECORDED,
    p50OutputTokens: NOT_RECORDED,
    p90OutputTokens: NOT_RECORDED,
    avgTotalTokens: NOT_RECORDED,
    p50TotalTokens: bucketedQuantile(state, MEDIAN) ?? NOT_RECORDED,
    p90TotalTokens: bucketedQuantile(state, P90) ?? NOT_RECORDED,
  };
}

function toToolRows(rows: readonly ToolRow[], limit: number): { rows: ToolMetricRow[]; count: number } {
  const tools = new Map<string, { state: SampleState; models: Map<string, number>; providers: Map<string, number> }>();
  for (const row of rows) {
    const tool = tools.get(row.tool) ?? {
      state: { samples: 0, buckets: new Map<number, number>() },
      models: new Map<string, number>(),
      providers: new Map<string, number>(),
    };
    const samples = Number(row.samples);
    tool.state.samples += samples;
    tool.state.buckets.set(Number(row.bucket), (tool.state.buckets.get(Number(row.bucket)) ?? 0) + samples);
    bump(tool.models, row.model, samples);
    bump(tool.providers, row.provider, samples);
    tools.set(row.tool, tool);
  }
  const ranked = [...tools.entries()]
    .map(([toolName, tool]) => ({
      toolName,
      // The telemetry emits a sample per tool result in a turn that reported usage, so a call without usage has none.
      invocationCount: tool.state.samples,
      models: Object.fromEntries(tool.models),
      providers: Object.fromEntries(tool.providers),
      toolCallTurn: distribution(tool.state),
      // Nothing attributes a tool's own output to tokens, so nothing is claimed.
      toolOutputImpact: distribution({ samples: 0, buckets: new Map<number, number>() }),
    }))
    .sort(
      (left, right) =>
        right.toolCallTurn.p90TotalTokens - left.toolCallTurn.p90TotalTokens ||
        left.toolName.localeCompare(right.toolName),
    );
  return { rows: ranked.slice(0, limit), count: ranked.length };
}

/** Only fixed column names are interpolated. Every caller value is a bound parameter. */
function scopeOf(
  t: Record<'hour' | 'session' | 'provider' | 'model', SQLWrapper>,
  from: number | undefined,
  filter: MetricsQueryParams['filter'],
) {
  return and(
    from === undefined ? undefined : gte(t.hour, from),
    filter?.sessionId ? eq(t.session, filter.sessionId) : undefined,
    filter?.model ? eq(t.model, filter.model) : undefined,
    filter?.provider ? eq(t.provider, filter.provider) : undefined,
  );
}
const sumCount = (column: SQLWrapper) => sql<number>`sum(${column})`.mapWith(Number);
const increment = (column: SQLWrapper, value: number) => sql`${column} + ${value}`;

function assertSupported({ groupBy, filter }: MetricsQueryParams): Dimension {
  if (!GROUP_DIMENSIONS.has(groupBy)) {
    throw metricsStoreError(
      'unsupported-dimension',
      `Metrics cannot be grouped by '${groupBy}' on this host.`,
      HOST_STORE_DIMENSIONS,
    );
  }
  if (filter?.agentName !== undefined && filter.agentName !== '') {
    throw metricsStoreError(
      'unsupported-dimension',
      'Agent names are not recorded on this host.',
      HOST_STORE_DIMENSIONS,
    );
  }
  return groupBy as Dimension;
}

const echoed = (value: string | undefined): string[] | undefined =>
  value === undefined || value === '' ? undefined : [value];

export function createLogMetricsStore(
  database: LogMetricsDatabase,
  options: LogMetricsStoreOptions = {},
): LogMetricsService {
  const now = options.now ?? Date.now;
  return {
    supportedDimensions: HOST_STORE_DIMENSIONS,
    async record(entries) {
      if (entries.length > METRICS_MAX_ENTRIES_PER_CALL)
        throw new RangeError(`A metrics batch holds at most ${METRICS_MAX_ENTRIES_PER_CALL} entries.`);
      if (entries.length === 0) return;
      const observedAt = now();
      const { usage, tools } = foldEntries(entries, observedAt);
      if (usage.size === 0 && tools.size === 0) return;
      await database.transaction(async (transaction) => {
        const { db, tables } = transaction.query<MetricsModel>('metrics');
        const { usage: u, tools: t } = tables;
        for (const row of usage.values()) {
          const set = {
            records: increment(u.records, row.records),
            turns: increment(u.turns, row.turns),
            usageEvents: increment(u.usageEvents, row.usageEvents),
            input: increment(u.input, row.input),
            output: increment(u.output, row.output),
            total: increment(u.total, row.total),
            cached: increment(u.cached, row.cached),
            reasoning: increment(u.reasoning, row.reasoning),
            issues: increment(u.issues, row.issues),
            firstAt: sql`case when ${u.firstAt} < ${row.firstAt} then ${u.firstAt} else ${row.firstAt} end`,
            lastAt: sql`case when ${u.lastAt} > ${row.lastAt} then ${u.lastAt} else ${row.lastAt} end`,
          };
          await db
            .insert(u)
            .values(row)
            .onConflictDoUpdate({ target: [u.hour, u.session, u.provider, u.model], set });
        }
        for (const row of tools.values()) {
          const set = { samples: increment(t.samples, row.samples) };
          await db
            .insert(t)
            .values(row)
            .onConflictDoUpdate({
              target: [t.hour, t.session, t.provider, t.model, t.tool, t.bucket],
              set,
            });
        }
      });
    },

    async query(params) {
      const dimension = assertSupported(params);
      const generatedAt = now();
      const from = params.period === 'all' ? undefined : hourOf(generatedAt - PERIOD_MS[params.period]);
      const { db, tables } = database.query<MetricsModel>('metrics');
      const { usage: u, tools: t } = tables;
      const sums = {
        records: sumCount(u.records),
        turns: sumCount(u.turns),
        usage_events: sumCount(u.usageEvents),
        input_tokens: sumCount(u.input),
        output_tokens: sumCount(u.output),
        total_tokens: sumCount(u.total),
        cached_tokens: sumCount(u.cached),
        reasoning_tokens: sumCount(u.reasoning),
        issues: sumCount(u.issues),
      };
      const usageFilter = scopeOf(u, from, params.filter);
      const toolFilter = scopeOf(t, from, params.filter);
      const usageBy = {
        session: sql<string>`${u.session}`,
        provider: sql<string>`${u.provider}`,
        model: sql<string>`${u.model}`,
      };
      const groupFields = {
        ...usageBy,
        ...sums,
        first_at: sql<number>`min(${u.firstAt})`.mapWith(Number),
        last_at: sql<number>`max(${u.lastAt})`.mapWith(Number),
      };
      const hour = sql<number>`${u.hour}`.mapWith(Number);
      const hourFields = { hour_start: hour, ...sums };
      const toolsBy = {
        tool: sql<string>`${t.tool}`,
        provider: sql<string>`${t.provider}`,
        model: sql<string>`${t.model}`,
        bucket: sql<number>`${t.bucket}`.mapWith(Number),
      };
      const toolFields = { ...toolsBy, samples: sumCount(t.samples) };
      const [usage, hours, toolRows] = await Promise.all([
        db.select(groupFields).from(u).where(usageFilter).groupBy(usageBy.session, usageBy.provider, usageBy.model),
        db.select(hourFields).from(u).where(usageFilter).groupBy(hour).orderBy(hour),
        db
          .select(toolFields)
          .from(t)
          .where(toolFilter)
          .groupBy(toolsBy.tool, toolsBy.provider, toolsBy.model, toolsBy.bucket),
      ]);
      const totals = emptySums();
      const models = new Map<string, number>();
      const providers = new Map<string, number>();
      for (const row of usage) {
        addSums(totals, row);
        bump(models, row.model, Number(row.records));
        bump(providers, row.provider, Number(row.records));
      }
      const toolLimit = params.toolLimit ?? DEFAULT_TOOL_LIMIT;
      const groups = toGroups(usage, dimension, params.limit);
      const tools = toToolRows(toolRows, toolLimit);
      const timeline = toTimeline(hours, BUCKET_OF_PERIOD[params.period]);
      const groupsHasMore = groups.count > groups.rows.length;
      const toolsHasMore = tools.count > tools.rows.length;

      return {
        generatedAt: new Date(generatedAt),
        groupBy: params.groupBy,
        sort: 'total-tokens',
        toolSort: 'p90-total-tokens',
        period: params.period,
        bucket: BUCKET_OF_PERIOD[params.period],
        timeline,
        filters: {
          ...(from === undefined ? {} : { startTime: new Date(from).toISOString() }),
          endTime: new Date(generatedAt).toISOString(),
          ...(params.filter?.sessionId ? { sessionId: params.filter.sessionId } : {}),
          ...(echoed(params.filter?.model) ? { model: echoed(params.filter?.model) } : {}),
          ...(echoed(params.filter?.provider) ? { provider: echoed(params.filter?.provider) } : {}),
        },
        totals: {
          ...tokenUsage(totals),
          totalRecords: totals.records,
          logRecords: totals.records,
          spanRecords: 0,
          groupCount: groups.count,
          returnedGroups: groups.rows.length,
          failedGroups: groups.failed,
          issueCount: totals.issues,
          tokenCoveragePercent: coverage(totals),
          models: Object.fromEntries(models),
          providers: Object.fromEntries(providers),
        },
        groups: groups.rows,
        tools: { returnedTools: tools.rows.length, rows: tools.rows },
        pagination: {
          groups: {
            offset: 0,
            limit: params.limit,
            hasMore: groupsHasMore,
            nextOffset: groupsHasMore ? groups.rows.length : null,
          },
          tools: {
            offset: 0,
            limit: toolLimit,
            hasMore: toolsHasMore,
            nextOffset: toolsHasMore ? tools.rows.length : null,
          },
          timeline: {
            offset: 0,
            limit: timeline.length,
            hasMore: false,
            nextOffset: null,
          },
        },
      } satisfies LogMetricsReportWithPagination;
    },
  };
}

/** Shared hosts supply a migrated namespace; standalone owners supply their SQLite database. */
export async function openLogMetricsStore(
  database: LogMetricsDatabase | SqliteDatabase,
  options: LogMetricsStoreOptions = {},
): Promise<LogMetricsService> {
  const namespace = 'query' in database ? database : await openPortableNamespace(database, migrations[0], models);
  return createLogMetricsStore(namespace, options);
}
