import { compareUsageItems, emptyMemberReliability, memberTotals } from '../api/queryContracts.js';
import type { Log } from '../models/schema.js';
import type { UsageItem, UsageItemType, UsageOrder, UsageReport, UsageSort } from '../types/log.types.js';
export { compareUsageItems };
import {
  type AuxiliaryTokenUsage,
  extractAuxiliaryUsage,
  normalizePrivacySafeMetrics,
} from '../utils/metricNormalization.js';
import { assertRawCoverage, reportSegments } from './LogRollupService.js';
import type { LogStorageService } from './LogStorageService.js';
import { checkQueryAbort } from './queryCancellation.js';

const DEFAULT_USAGE_LIMIT = 100;
const USAGE_EVENT_MESSAGES = [
  'po.tool_result',
  'po.child.tool_result',
  'po_codemode.member_call',
  'po_codemode.skill_load',
] as const;

const EPHEMERAL_FORK_AUX_USAGE_MESSAGE = 'ephemeral_fork.llm_usage';
const AUTHORITATIVE_AUX_USAGE_MESSAGES: readonly string[] = Object.freeze([
  'po.turn.finished',
  'model_proxy.llm_usage',
  'codex.llm_usage',
  EPHEMERAL_FORK_AUX_USAGE_MESSAGE,
]);
const EVALUATOR_AUX_USAGE_MESSAGE = 'po_wake.evaluator';
const AUX_USAGE_MESSAGES = [...AUTHORITATIVE_AUX_USAGE_MESSAGES, EVALUATOR_AUX_USAGE_MESSAGE] as const;

const AUX_CORRELATION_METADATA_KEYS = [
  'wake.evaluation_id',
  'auxiliary.correlation_id',
  'wake.correlation_id',
  'correlation_id',
  'wake.run_id',
] as const;

const AUX_USAGE_FIELDS: ReadonlyArray<keyof AuxiliaryTokenUsage> = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningOutputTokens',
  'totalTokens',
  'cost',
];

export type AuxiliaryUsageSource = 'authoritative' | 'evaluator' | 'unavailable';

export interface AuxiliaryUsageRow {
  id: string;
  timestamp: number | bigint;
  message: string;
  metadata: string | null;
  session_id: string | null;
  trace_id: string | null;
  span_id: string | null;
  signal_type: string | null;
}

export interface AuxiliaryUsageReconciliation {
  authoritativeRecords: number;
  evaluatorRecords: number;
  ignoredEvaluatorDuplicates: number;
  deduplicatedAuthoritativeRecords: number;
  matched: boolean;
  hasMismatch: boolean;
  delta: AuxiliaryTokenUsage | null;
}

export interface AuxiliaryUsageGroup {
  correlationKey: string;
  source: AuxiliaryUsageSource;
  usage: AuxiliaryTokenUsage;
  reconciliation: AuxiliaryUsageReconciliation;
  metrics: Record<string, string | number | boolean>;
  lastSeen: string | null;
}

export interface AuxiliaryUsageReport {
  totals: AuxiliaryTokenUsage;
  reconciliation: {
    groups: number;
    authoritativeGroups: number;
    evaluatorOnlyGroups: number;
    unavailableGroups: number;
    reconciledGroups: number;
    mismatchedGroups: number;
    ignoredEvaluatorDuplicates: number;
    deduplicatedAuthoritativeRecords: number;
    excludedSpanRecords: number;
  };
  groups: AuxiliaryUsageGroup[];
}

export interface LogUsageFilters {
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
  type?: UsageItemType | UsageItemType[];
  package?: string | string[];
}

export interface LogUsageOptions {
  sort?: UsageSort;
  order?: UsageOrder;
  limit?: number;
  offset?: number;
}

interface RawUsageRow {
  timestamp: number | bigint;
  level: string;
  message: string;
  metadata: string | null;
  session_id: string | null;
}

interface MutableUsageGroup {
  type: UsageItemType;
  name: string;
  calls: number;
  failures: number;
  memberReliability?: UsageItem['memberReliability'];
  sessions: Set<string>;
  lastUsedMs: number;
}

function normalizeList(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).map((item) => item.trim()).filter(Boolean);
}

function parseMetadata(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function classifyUsage(row: Pick<Log, 'message' | 'level'>, metadata: Record<string, unknown>) {
  let type: UsageItemType;
  let name: string | undefined;
  let failed = false;

  if (row.message === 'po.tool_result' || row.message === 'po.child.tool_result') {
    type = 'tool';
    name = nonEmptyString(metadata['tool.name']) ?? nonEmptyString(metadata.tool_name);
    failed =
      metadata['tool.result.error'] === true ||
      metadata.success === false ||
      row.level === 'error' ||
      row.level === 'fatal';
  } else if (row.message === 'po_codemode.member_call') {
    type = 'codemode';
    name = nonEmptyString(metadata.operation);
  } else if (row.message === 'po_codemode.skill_load') {
    type = 'skill';
    name = nonEmptyString(metadata.skill);
    // Contract records successful skill loads only; failures are unknown.
    failed = false;
  } else {
    return;
  }

  const counters = {
    calls: 1,
    failures: Number(failed),
    successes: Number(!failed && type !== 'codemode'),
    recovered: 0,
    warnings: 0,
    pending: 0,
    unknown: 0,
    blocked: 0,
  };
  if (type === 'codemode') {
    const outcome = nonEmptyString(metadata.outcome);
    if (outcome === 'ok') {
      counters.successes += 1;
      const warnings = metadata.warning_count;
      if (typeof warnings === 'number' && Number.isSafeInteger(warnings) && warnings > 0) {
        counters.recovered += 1;
        counters.warnings += warnings;
      }
    } else if (outcome === 'error') counters.failures += 1;
    else if (outcome === 'blocked') counters.blocked += 1;
    else if (outcome === 'pending') counters.pending += 1;
    else counters.unknown += 1;
  }
  return { type, name, counters };
}

export function usageDeltas(log: Log): Array<{
  table: 'log_usage_15m';
  keys: Record<string, string | number>;
  counters: Record<string, number>;
}> {
  if (log.signalType === 'span') return [];
  const value = log.metadata;
  const event = classifyUsage(
    log,
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {},
  );
  if (!event) return [];
  return [
    {
      table: 'log_usage_15m',
      keys: {
        session_id: log.sessionId ?? '',
        usage_type: event.type,
        // Unnamed events contribute to observedEvents but not item totals.
        item_name: event.name ?? '',
        package_name: '',
        dims_key: JSON.stringify([
          log.service,
          log.workflowRunId,
          log.workflowName,
          log.jobName,
          log.jobId,
          log.agentName,
          log.workflowRunKey,
          log.workflowWorkspace,
          log.stepName,
          log.phase,
        ]),
      },
      counters: event.counters,
    },
  ];
}

export class LogUsageService {
  constructor(private storage: LogStorageService) {}

  async getUsage(filters: LogUsageFilters = {}, options: LogUsageOptions = {}): Promise<UsageReport> {
    await this.storage.ensureInitialized();
    const sqlite = this.storage.getSqliteClient();
    const typeFilterList = normalizeList(filters.type) as UsageItemType[];
    const typeFilter = typeFilterList.length > 0 ? new Set<UsageItemType>(typeFilterList) : undefined;
    const packageFilter = normalizeList(filters.package);
    const sort: UsageSort = options.sort ?? 'calls';
    const order: UsageOrder =
      options.order ?? (sort === 'name' || sort === 'type' || sort === 'package' ? 'asc' : 'desc');
    const limit = options.limit ?? DEFAULT_USAGE_LIMIT;
    const offset = options.offset ?? 0;

    const observedEvents = { tool: 0, codemode: 0, skill: 0 };
    const groups = new Map<string, MutableUsageGroup>();

    type Event = NonNullable<ReturnType<typeof classifyUsage>>;
    const merge = (event: Event, session: string | null, tsMs: number) => {
      checkQueryAbort(sqlite);
      const { type, name, counters } = event;
      observedEvents[type] += counters.calls;
      if (!name || packageFilter.length || (typeFilter && !typeFilter.has(type))) return;

      const id = `${type}:${name}`;
      let group = groups.get(id);
      if (!group) {
        group = {
          type,
          name,
          calls: 0,
          failures: 0,
          sessions: new Set<string>(),
          lastUsedMs: tsMs,
        };
        groups.set(id, group);
      }
      group.calls += counters.calls;
      group.failures += counters.failures + counters.blocked;
      if (type === 'codemode') {
        const counts = (group.memberReliability ??= emptyMemberReliability());
        counts.succeeded += counters.successes;
        counts.errors += counters.failures;
        counts.blocked += counters.blocked;
        counts.pending += counters.pending;
        counts.unknown += counters.unknown;
        counts.recoveredCalls += counters.recovered;
        counts.warnings += counters.warnings;
      }
      if (session) group.sessions.add(session);
      if (tsMs > group.lastUsedMs) group.lastUsedMs = tsMs;
    };

    sqlite.exec('BEGIN DEFERRED');
    try {
      const segments = reportSegments(this.storage, filters);
      const read = (readers: readonly LogStorageService[]) => {
        for (const { kind, start, end } of segments) {
          const { whereSql, params } = this.buildWhereClause(
            { ...filters, startTime: new Date(start), endTime: new Date(end) },
            kind === 'rollup',
          );
          if (kind === 'rollup') {
            const stmt = sqlite.prepare(`SELECT usage_type, item_name, session_id, last_ms,
            calls, successes, failures, blocked, pending, recovered, warnings, unknown
            FROM log_usage_15m ${whereSql}`);
            type Row = Event['counters'] & {
              usage_type: UsageItemType;
              item_name: string;
              session_id: string;
              last_ms: number;
            };
            for (const row of stmt.iterate(...params) as unknown as Iterable<Row>) {
              merge({ type: row.usage_type, name: row.item_name, counters: row }, row.session_id, row.last_ms);
            }
          } else {
            const placeholders = USAGE_EVENT_MESSAGES.map(() => '?').join(', ');
            for (const reader of readers) {
              const stmt = reader.getSqliteClient().prepare(`SELECT timestamp, level, message, metadata, session_id
            FROM logs ${whereSql} AND (signal_type IS NULL OR signal_type != 'span')
            AND message IN (${placeholders})`);
              for (const row of stmt.iterate(...params, ...USAGE_EVENT_MESSAGES) as unknown as Iterable<RawUsageRow>) {
                const event = classifyUsage(row, parseMetadata(row.metadata));
                if (event) merge(event, row.session_id, Number(row.timestamp));
              }
            }
          }
        }
      };
      if (this.storage.hasSharedMetrics() && segments.some(({ kind }) => kind === 'raw')) {
        await this.storage.withHistory(async (newestFirst) => {
          assertRawCoverage(this.storage, newestFirst, segments);
          read(newestFirst);
        });
      } else read([this.storage]);
    } finally {
      sqlite.exec('ROLLBACK');
    }

    let items: UsageItem[] = [];
    // Standalone log reader has no inventory, so package is always unknown (null).
    // Never falsely match a package filter against unknown packages.
    if (packageFilter.length === 0) {
      items = [...groups.entries()].map(([id, group]) => ({
        id,
        type: group.type,
        name: group.name,
        package: null,
        inInventory: null,
        active: null,
        usageStatus: 'observed',
        calls: group.calls,
        sessions: group.sessions.size,
        failures: group.type === 'skill' ? null : group.failures,
        ...(group.memberReliability ? { memberReliability: group.memberReliability } : {}),
        lastUsed: Number.isFinite(group.lastUsedMs) ? new Date(group.lastUsedMs).toISOString() : null,
      }));
    }

    items.sort((a, b) => compareUsageItems(a, b, sort, order));
    const page = items.slice(offset, offset + limit);
    const hasMore = offset + page.length < items.length;
    const totalCalls = items.reduce((sum, item) => sum + (item.calls ?? 0), 0);
    const totalFailures = items.reduce((sum, item) => sum + (item.failures ?? 0), 0);

    return {
      sort,
      order,
      coverage: {
        databaseAvailable: true,
        inventoryAvailable: false,
        inventoryReady: null,
        observedEvents,
      },
      totals: {
        items: items.length,
        inventoryItems: 0,
        observedItems: items.length,
        unknownUsageItems: 0,
        totalCalls,
        totalFailures,
        ...memberTotals(items),
      },
      items: page,
      pagination: {
        offset,
        limit,
        hasMore,
        nextOffset: hasMore ? offset + limit : null,
      },
    };
  }

  /**
   * Correlate evaluator summary usage with authoritative auxiliary usage records
   * without double counting. Span copies are excluded and absent usage stays `null`.
   */
  async getAuxiliaryUsage(filters: LogUsageFilters = {}): Promise<AuxiliaryUsageReport> {
    await this.storage.ensureInitialized();
    const sqlite = this.storage.getSqliteClient();
    const { whereSql, params } = this.buildWhereClause(filters);
    const placeholders = AUX_USAGE_MESSAGES.map(() => '?').join(', ');
    const stmt = sqlite.prepare(`
      SELECT id, timestamp, message, metadata, session_id, trace_id, span_id, signal_type
      FROM logs
      ${whereSql}
        AND message IN (${placeholders})
      ORDER BY timestamp ASC, rowid ASC
    `);

    const rows = stmt.all(...params, ...AUX_USAGE_MESSAGES) as unknown as AuxiliaryUsageRow[];
    return correlateAuxiliaryUsage(rows);
  }
  private buildWhereClause(
    filters: LogUsageFilters,
    rollup = false,
  ): { whereSql: string; params: Array<string | number> } {
    let whereSql = 'WHERE 1 = 1';
    const params: Array<string | number> = [];

    // Positions mirror usageDeltas.dims_key; session is a primary-key column.
    const dim = (column: string, index: number) => (rollup ? `json_extract(dims_key, '$[${index}]')` : column);
    const time = rollup ? 'bucket_start' : 'timestamp';
    const addEquals = (column: string, value: string | undefined): void => {
      if (value) {
        whereSql += ` AND ${column} = ?`;
        params.push(value);
      }
    };

    const services = normalizeList(filters.service);
    if (services.length > 0) {
      whereSql += ` AND ${dim('service', 0)} IN (${services.map(() => '?').join(',')})`;
      params.push(...services);
    }

    addEquals('session_id', filters.sessionId);
    addEquals(dim('workflow_run_id', 1), filters.workflowRunId);
    addEquals(dim('workflow_name', 2), filters.workflowName);
    addEquals(dim('job_name', 3), filters.jobName);
    addEquals(dim('job_id', 4), filters.jobId);
    addEquals(dim('agent_name', 5), filters.agentName);
    addEquals(dim('workflow_run_key', 6), filters.workflowRunKey);
    addEquals(dim('workflow_workspace', 7), filters.workflowWorkspace);
    addEquals(dim('step_name', 8), filters.stepName);
    addEquals(dim('phase', 9), filters.phase);

    if (filters.startTime) {
      whereSql += ` AND ${time} >= ?`;
      params.push(filters.startTime.getTime());
    }

    if (filters.endTime) {
      whereSql += ` AND ${time} <= ?`;
      params.push(filters.endTime.getTime());
    }

    return { whereSql, params };
  }
}

function emptyAuxiliaryUsage(): AuxiliaryTokenUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningOutputTokens: null,
    totalTokens: null,
    cost: null,
  };
}

function addAuxiliaryUsage(target: AuxiliaryTokenUsage, source: AuxiliaryTokenUsage): void {
  for (const field of AUX_USAGE_FIELDS) {
    const value = source[field];
    if (value !== null) {
      target[field] = (target[field] ?? 0) + value;
    }
  }
}

function hasAnyAuxiliaryUsage(usage: AuxiliaryTokenUsage): boolean {
  return AUX_USAGE_FIELDS.some((field) => usage[field] !== null);
}

function computeUsageDelta(
  authoritative: AuxiliaryTokenUsage,
  evaluator: AuxiliaryTokenUsage,
): { delta: AuxiliaryTokenUsage; hasMismatch: boolean } {
  const delta = emptyAuxiliaryUsage();
  let hasMismatch = false;
  for (const field of AUX_USAGE_FIELDS) {
    const authVal = authoritative[field];
    const evalVal = evaluator[field];
    if (authVal !== null && evalVal !== null) {
      const diff = authVal - evalVal;
      delta[field] = diff;
      if (Math.abs(diff) > 1e-9) {
        hasMismatch = true;
      }
    }
  }
  return { delta, hasMismatch };
}

function extractExplicitCorrelationId(metadata: Record<string, unknown>): string | undefined {
  for (const key of AUX_CORRELATION_METADATA_KEYS) {
    const value = nonEmptyString(metadata[key]);
    if (value) return value;
  }
  return undefined;
}

function addSession(map: Map<string, Set<string>>, id: string, sessionId: string | undefined): void {
  let sessions = map.get(id);
  if (!sessions) {
    sessions = new Set<string>();
    map.set(id, sessions);
  }
  if (sessionId) {
    sessions.add(sessionId);
  }
}

function addTraceTarget(map: Map<string, Set<string>>, scopeKey: string, groupKey: string): void {
  let targets = map.get(scopeKey);
  if (!targets) {
    targets = new Set<string>();
    map.set(scopeKey, targets);
  }
  targets.add(groupKey);
}

function traceScopeKey(traceId: string, sessionId: string | undefined): string {
  return `${sessionId ?? ''}\0${traceId}`;
}

function formatExplicitCorrelationKey(
  explicitId: string,
  sessionId: string | undefined,
  sessions: Set<string> | undefined,
): string {
  if (sessions && sessions.size > 1) {
    return `${sessionId ?? 'unscoped'}::${explicitId}`;
  }
  return explicitId;
}

function formatTraceCorrelationKey(
  traceId: string,
  sessionId: string | undefined,
  sessions: Set<string> | undefined,
): string {
  if (sessions && sessions.size > 1) {
    return `${sessionId ?? 'unscoped'}::${traceId}`;
  }
  return traceId;
}

function authoritativeDedupeKey(row: AuxiliaryUsageRow, metadata: Record<string, unknown>): string {
  if (row.message === EPHEMERAL_FORK_AUX_USAGE_MESSAGE) {
    const turnIndex = metadata['po.turn.index'];
    if (typeof turnIndex === 'number' && Number.isSafeInteger(turnIndex)) {
      return row.message + ':turn:' + String(turnIndex);
    }
    const requestId = nonEmptyString(metadata['request.id']);
    if (requestId) return row.message + ':req:' + requestId;
  }
  const spanId = nonEmptyString(row.span_id);
  if (spanId) return row.message + ':span:' + spanId;
  const turnIndex = metadata['po.turn.index'];
  if (typeof turnIndex === 'number' && Number.isSafeInteger(turnIndex)) {
    return row.message + ':turn:' + String(turnIndex);
  }
  const requestId = nonEmptyString(metadata['request.id']) ?? nonEmptyString(metadata['model_proxy.request_id']);
  if (requestId) return row.message + ':req:' + requestId;
  return row.message + ':row:' + row.id;
}

/**
 * Pure correlation helper reconciling authoritative auxiliary usage records with
 * `po_wake.evaluator` summary records per correlation group with zero double counting.
 */
export function correlateAuxiliaryUsage(rows: ReadonlyArray<AuxiliaryUsageRow>): AuxiliaryUsageReport {
  let excludedSpanRecords = 0;

  interface MutableAuxGroup {
    authoritativeUsage: AuxiliaryTokenUsage;
    authoritativeRecords: number;
    authoritativeHasUsage: boolean;
    seenAuthoritativeKeys: Set<string>;
    deduplicatedAuthoritativeRecords: number;
    evaluatorUsage: AuxiliaryTokenUsage;
    evaluatorRecords: number;
    evaluatorHasUsage: boolean;
    metrics: Record<string, string | number | boolean>;
    lastSeenMs: number;
  }

  interface ParsedCandidate {
    row: AuxiliaryUsageRow;
    metadata: Record<string, unknown>;
    isAuthoritative: boolean;
    isEvaluator: boolean;
    explicitId: string | undefined;
    traceId: string | undefined;
    sessionId: string | undefined;
  }

  const candidates: ParsedCandidate[] = [];
  const explicitSessionsById = new Map<string, Set<string>>();
  const traceSessionsById = new Map<string, Set<string>>();

  // Pass 1: collect eligible non-span rows and track session scopes per identifier
  // to prevent cross-session collisions without falling back to session_id alone.
  for (const row of rows) {
    if (row.signal_type === 'span') {
      excludedSpanRecords += 1;
      continue;
    }

    const isAuthoritative = AUTHORITATIVE_AUX_USAGE_MESSAGES.includes(row.message);
    const isEvaluator = row.message === EVALUATOR_AUX_USAGE_MESSAGE;
    if (!isAuthoritative && !isEvaluator) {
      continue;
    }

    const metadata = parseMetadata(row.metadata);
    const explicitId = extractExplicitCorrelationId(metadata);
    const traceId = nonEmptyString(row.trace_id);
    const sessionId = nonEmptyString(row.session_id);

    if (explicitId) {
      addSession(explicitSessionsById, explicitId, sessionId);
    } else if (isEvaluator && traceId) {
      addSession(traceSessionsById, traceId, sessionId);
    }

    candidates.push({
      row,
      metadata,
      isAuthoritative,
      isEvaluator,
      explicitId,
      traceId,
      sessionId,
    });
  }

  // Index evaluator trace IDs so authoritative rows carrying only a matching trace_id
  // join the unambiguous evaluator group rather than creating duplicate groups or
  // sweeping in unrelated main turns.
  const evaluatorTraceTargets = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (!candidate.isEvaluator || !candidate.traceId) continue;
    const targetKey = candidate.explicitId
      ? formatExplicitCorrelationKey(
          candidate.explicitId,
          candidate.sessionId,
          explicitSessionsById.get(candidate.explicitId),
        )
      : formatTraceCorrelationKey(candidate.traceId, candidate.sessionId, traceSessionsById.get(candidate.traceId));
    addTraceTarget(evaluatorTraceTargets, traceScopeKey(candidate.traceId, candidate.sessionId), targetKey);
  }

  const groupMap = new Map<string, MutableAuxGroup>();

  for (const candidate of candidates) {
    const { row, metadata, isAuthoritative, isEvaluator, explicitId, traceId, sessionId } = candidate;
    let correlationKey: string | undefined;

    if (explicitId) {
      correlationKey = formatExplicitCorrelationKey(explicitId, sessionId, explicitSessionsById.get(explicitId));
    } else if (traceId) {
      if (isEvaluator) {
        correlationKey = formatTraceCorrelationKey(traceId, sessionId, traceSessionsById.get(traceId));
      } else {
        const scopedTargets = evaluatorTraceTargets.get(traceScopeKey(traceId, sessionId));
        if (scopedTargets && scopedTargets.size === 1) {
          correlationKey = scopedTargets.values().next().value;
        } else if (!scopedTargets && !sessionId) {
          const fallbackTargets = new Set<string>();
          for (const [key, targets] of evaluatorTraceTargets.entries()) {
            if (key.endsWith(`\0${traceId}`)) {
              for (const target of targets) fallbackTargets.add(target);
            }
          }
          if (fallbackTargets.size === 1) {
            correlationKey = fallbackTargets.values().next().value;
          }
        }
      }
    } else if (isEvaluator) {
      correlationKey = `row:${row.id}`;
    }

    if (!correlationKey) {
      continue;
    }

    const tsMs = Number(row.timestamp);

    let group = groupMap.get(correlationKey);
    if (!group) {
      group = {
        authoritativeUsage: emptyAuxiliaryUsage(),
        authoritativeRecords: 0,
        authoritativeHasUsage: false,
        seenAuthoritativeKeys: new Set<string>(),
        deduplicatedAuthoritativeRecords: 0,
        evaluatorUsage: emptyAuxiliaryUsage(),
        evaluatorRecords: 0,
        evaluatorHasUsage: false,
        metrics: {},
        lastSeenMs: tsMs,
      };
      groupMap.set(correlationKey, group);
    }

    if (Number.isFinite(tsMs) && tsMs > group.lastSeenMs) {
      group.lastSeenMs = tsMs;
    }

    Object.assign(group.metrics, normalizePrivacySafeMetrics(metadata));

    const extracted = extractAuxiliaryUsage(metadata);

    if (isAuthoritative) {
      const dedupeKey = authoritativeDedupeKey(row, metadata);
      if (group.seenAuthoritativeKeys.has(dedupeKey)) {
        group.deduplicatedAuthoritativeRecords += 1;
        continue;
      }
      group.seenAuthoritativeKeys.add(dedupeKey);
      group.authoritativeRecords += 1;
      if (extracted) {
        addAuxiliaryUsage(group.authoritativeUsage, extracted);
        group.authoritativeHasUsage = true;
      }
    } else if (isEvaluator) {
      group.evaluatorRecords += 1;
      if (extracted) {
        // Evaluator events are aggregate summaries for the correlation group; keep the latest snapshot
        // rather than summing repeated/superseded summary rows.
        group.evaluatorUsage = { ...extracted };
        group.evaluatorHasUsage = true;
      }
    }
  }

  const totals = emptyAuxiliaryUsage();
  let authoritativeGroups = 0;
  let evaluatorOnlyGroups = 0;
  let unavailableGroups = 0;
  let reconciledGroups = 0;
  let mismatchedGroups = 0;
  let ignoredEvaluatorDuplicates = 0;
  let deduplicatedAuthoritativeRecords = 0;

  const groups: AuxiliaryUsageGroup[] = [];
  for (const [correlationKey, group] of groupMap.entries()) {
    let source: AuxiliaryUsageSource;
    let usage: AuxiliaryTokenUsage;
    let ignoredForGroup = 0;
    let matched = false;
    let hasMismatch = false;
    let delta: AuxiliaryTokenUsage | null = null;

    if (group.authoritativeHasUsage) {
      source = 'authoritative';
      usage = group.authoritativeUsage;
      authoritativeGroups += 1;
      if (group.evaluatorRecords > 0) {
        ignoredForGroup = group.evaluatorRecords;
        ignoredEvaluatorDuplicates += ignoredForGroup;
        if (group.evaluatorHasUsage) {
          matched = true;
          reconciledGroups += 1;
          const comparison = computeUsageDelta(group.authoritativeUsage, group.evaluatorUsage);
          delta = comparison.delta;
          hasMismatch = comparison.hasMismatch;
          if (hasMismatch) {
            mismatchedGroups += 1;
          }
        }
      }
    } else if (group.evaluatorHasUsage) {
      source = 'evaluator';
      usage = group.evaluatorUsage;
      evaluatorOnlyGroups += 1;
    } else {
      source = 'unavailable';
      usage = emptyAuxiliaryUsage();
      unavailableGroups += 1;
    }

    if (hasAnyAuxiliaryUsage(usage)) {
      addAuxiliaryUsage(totals, usage);
    }

    deduplicatedAuthoritativeRecords += group.deduplicatedAuthoritativeRecords;

    groups.push({
      correlationKey,
      source,
      usage,
      reconciliation: {
        authoritativeRecords: group.authoritativeRecords,
        evaluatorRecords: group.evaluatorRecords,
        ignoredEvaluatorDuplicates: ignoredForGroup,
        deduplicatedAuthoritativeRecords: group.deduplicatedAuthoritativeRecords,
        matched,
        hasMismatch,
        delta,
      },
      metrics: group.metrics,
      lastSeen: Number.isFinite(group.lastSeenMs) ? new Date(group.lastSeenMs).toISOString() : null,
    });
  }

  return {
    totals,
    reconciliation: {
      groups: groups.length,
      authoritativeGroups,
      evaluatorOnlyGroups,
      unavailableGroups,
      reconciledGroups,
      mismatchedGroups,
      ignoredEvaluatorDuplicates,
      deduplicatedAuthoritativeRecords,
      excludedSpanRecords,
    },
    groups,
  };
}
