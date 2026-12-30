import type { LogQueryResults } from '@agimon-ai/po-logsink/queryContracts';

export const LINKED_ISSUE_SUMMARY_METHOD = 'linkedIssueSummary' as const;
export const DEFAULT_LINKED_ISSUE_LIMIT = 10;
export const MAX_LINKED_ISSUE_LIMIT = 20;
export const MAX_LINKED_ISSUE_CATEGORIES = 12;
export const DEFAULT_LINKED_ISSUE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_LINKED_ISSUE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_RECOVERY_QUIET_MS = 15 * 60 * 1000;

export type LinkedIssueCategory =
  | 'tool_failure'
  | 'api_error'
  | 'api_refusal'
  | 'api_retries_exhausted'
  | 'infrastructure_failure'
  | 'unresolved_failure'
  | 'caller_error'
  | 'tool_rejected'
  | 'log_error'
  | 'expected_failure'
  | 'page_state'
  | 'other';

export type LinkedIssueRecovery = 'active' | 'recovered' | 'unknown';

export interface LinkedIssueSummaryScope {
  readonly kind: 'session' | 'history';
  readonly sessionId?: string;
  readonly startTime: string;
  readonly endTime: string;
}

export interface LinkedIssueSummaryEntry {
  /** Deterministic opaque identifier derived without leaking raw messages or stack traces. */
  readonly issueId: string;
  readonly category: LinkedIssueCategory;
  readonly count: number;
  readonly recurrenceCount: number;
  readonly recurring: boolean;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly recovery: LinkedIssueRecovery;
  readonly errorClass?: string;
  readonly statusCode?: string;
  readonly toolName?: string;
  readonly workflowRunId?: string;
}

export interface LinkedIssueSummaryReport {
  readonly scope: LinkedIssueSummaryScope;
  readonly window: {
    readonly startTime: string;
    readonly endTime: string;
    readonly durationMs: number;
  };
  readonly available: boolean;
  readonly reason?: 'missing-database' | 'unauthorized';
  readonly totalIssues: number;
  readonly uniqueIncidents: number;
  readonly recurringIncidents: number;
  readonly excludedIntelligenceDiagnostics: number;
  readonly truncated: boolean;
  readonly coveragePercent: number;
  readonly byCategory: Readonly<Record<string, number>>;
  readonly issues: readonly LinkedIssueSummaryEntry[];
}

export interface LinkedIssueSummaryInput {
  readonly scope?: 'session' | 'history';
  readonly sessionId?: string;
  readonly workflowRunId?: string;
  readonly workflowName?: string;
  readonly jobName?: string;
  readonly jobId?: string;
  readonly agentName?: string;
  readonly workflowRunKey?: string;
  readonly workflowWorkspace?: string;
  readonly stepName?: string;
  readonly phase?: string;
  readonly service?: string | string[];
  readonly startTime?: string;
  readonly endTime?: string;
  readonly limit?: number;
  readonly scanLimit?: number;
}

const KNOWN_CATEGORIES: readonly LinkedIssueCategory[] = Object.freeze([
  'tool_failure',
  'api_error',
  'api_refusal',
  'api_retries_exhausted',
  'infrastructure_failure',
  'unresolved_failure',
  'caller_error',
  'tool_rejected',
  'log_error',
  'expected_failure',
  'page_state',
  'other',
]);

const SAFE_ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_RUN_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const HTTP_STATUS_CODE = /^[1-5][0-9]{2}$/;
const SECRET_LIKE =
  /(token|secret|password|passwd|credential|bearer|cookie|api[_-]?key|sk-[a-z0-9]|pk_[a-z0-9]|ghp_|xox[baprs]-)/i;

// Intelligence evaluation diagnostics are excluded to prevent recursive feedback loops.
const INTELLIGENCE_DIAGNOSTIC_SOURCE =
  /(^|[/:_.-])(po-intelligence|po-wake|wake-evaluator|wake_evaluator|wakeevaluator|intelligence-evaluation|intelligence_evaluation|steering-evaluation|steering_evaluation|ephemeral-fork|ephemeral_fork)($|[/:_.-])/i;
const INTELLIGENCE_DIAGNOSTIC_PREFIX = /^(wake|intelligence|steering)[._:-]/i;
const INTELLIGENCE_DIAGNOSTIC_TEXT =
  /(intelligence\s+evaluation|wake\s+evaluator|steering\s+packet|wakedecision|steeringdecision|ephemeral\s+fork)/i;

const RECOVERY_RANK: Record<LinkedIssueRecovery, number> = {
  active: 0,
  unknown: 1,
  recovered: 2,
};

function normalizeCategory(raw: unknown): LinkedIssueCategory {
  if (typeof raw !== 'string') return 'other';
  const normalized = raw.trim().toLowerCase() as LinkedIssueCategory;
  return KNOWN_CATEGORIES.includes(normalized) ? normalized : 'other';
}

function sanitizeToken(raw: unknown, pattern: RegExp): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !pattern.test(trimmed) || SECRET_LIKE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeStatusCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return HTTP_STATUS_CODE.test(trimmed) ? trimmed : undefined;
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `lsi_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function parseIsoMs(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Returns true when an issue belongs to intelligence/wake evaluation diagnostics.
 * These records must be excluded from proactive summaries to prevent recursive loops.
 */
export function isIntelligenceEvaluationDiagnostic(issue: {
  readonly service?: string | null;
  readonly agentName?: string | null;
  readonly stepName?: string | null;
  readonly tool?: string | null;
  readonly workflowName?: string | null;
  readonly errorType?: string | null;
  readonly message?: string | null;
  readonly detail?: string | null;
}): boolean {
  const sourceFields = [issue.service, issue.agentName, issue.workflowName, issue.stepName];
  for (const field of sourceFields) {
    if (typeof field === 'string' && INTELLIGENCE_DIAGNOSTIC_SOURCE.test(field)) return true;
  }
  if (typeof issue.tool === 'string' && INTELLIGENCE_DIAGNOSTIC_PREFIX.test(issue.tool.trim())) return true;
  if (typeof issue.stepName === 'string' && INTELLIGENCE_DIAGNOSTIC_PREFIX.test(issue.stepName.trim())) return true;
  if (typeof issue.errorType === 'string' && INTELLIGENCE_DIAGNOSTIC_SOURCE.test(issue.errorType)) return true;
  if (typeof issue.message === 'string' && INTELLIGENCE_DIAGNOSTIC_TEXT.test(issue.message)) return true;
  if (typeof issue.detail === 'string' && INTELLIGENCE_DIAGNOSTIC_TEXT.test(issue.detail)) return true;
  return false;
}

export function clampLinkedIssueLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LINKED_ISSUE_LIMIT;
  return Math.max(1, Math.min(Math.floor(limit), MAX_LINKED_ISSUE_LIMIT));
}

export function normalizeLinkedIssueWindow(
  input: { readonly startTime?: string; readonly endTime?: string },
  nowMs: number,
): { readonly startTime: string; readonly endTime: string; readonly durationMs: number } {
  const rawEnd = parseIsoMs(input.endTime);
  const endMs = rawEnd !== undefined ? Math.min(rawEnd, nowMs) : nowMs;
  const rawStart = parseIsoMs(input.startTime);
  const earliestAllowed = endMs - MAX_LINKED_ISSUE_WINDOW_MS;
  const defaultStart = endMs - DEFAULT_LINKED_ISSUE_WINDOW_MS;
  const startMs =
    rawStart !== undefined
      ? Math.max(earliestAllowed, Math.min(rawStart, endMs))
      : Math.max(earliestAllowed, defaultStart);
  return {
    startTime: new Date(startMs).toISOString(),
    endTime: new Date(endMs).toISOString(),
    durationMs: Math.max(0, endMs - startMs),
  };
}

function inferRecovery(lastSeenMs: number | undefined, windowEndMs: number, quietMs: number): LinkedIssueRecovery {
  if (lastSeenMs === undefined || !Number.isFinite(windowEndMs)) return 'unknown';
  return windowEndMs - lastSeenMs >= quietMs ? 'recovered' : 'active';
}

export interface ProjectLinkedIssueSummaryOptions {
  readonly scope: LinkedIssueSummaryScope;
  readonly authorizedSessionId?: string;
  readonly report: LogQueryResults['agentIssues'];
  readonly limit?: number;
  readonly recoveryQuietMs?: number;
  readonly nowMs?: number;
}

/**
 * Projects a raw bounded agentIssues report into a safe, redacted linked-issue summary.
 * Excludes raw logs, prompts, credentials, stack traces, unrelated tenants, and
 * intelligence evaluation diagnostics.
 */
export function projectLinkedIssueSummary(options: ProjectLinkedIssueSummaryOptions): LinkedIssueSummaryReport {
  const limit = clampLinkedIssueLimit(options.limit);
  const quietMs =
    typeof options.recoveryQuietMs === 'number' &&
    Number.isFinite(options.recoveryQuietMs) &&
    options.recoveryQuietMs >= 0
      ? options.recoveryQuietMs
      : DEFAULT_RECOVERY_QUIET_MS;
  const windowEndMs = parseIsoMs(options.scope.endTime) ?? options.nowMs ?? Date.now();
  const windowStartMs = parseIsoMs(options.scope.startTime) ?? windowEndMs - DEFAULT_LINKED_ISSUE_WINDOW_MS;
  const windowDurationMs = Math.max(0, windowEndMs - windowStartMs);

  let excludedIntelligenceDiagnostics = 0;
  let totalIssues = 0;
  let recurringIncidents = 0;
  const byCategoryMap = new Map<string, number>();

  interface Bucket {
    issueId: string;
    category: LinkedIssueCategory;
    count: number;
    recurrenceCount: number;
    firstSeenMs: number | undefined;
    lastSeenMs: number | undefined;
    firstSeen: string;
    lastSeen: string;
    errorClass?: string;
    statusCode?: string;
    toolName?: string;
    workflowRunId?: string;
  }

  const buckets = new Map<string, Bucket>();

  for (const issue of options.report.issues) {
    // Enforce session isolation when scoped to a single authorized session.
    if (
      options.scope.kind === 'session' &&
      (!options.authorizedSessionId || issue.sessionId !== options.authorizedSessionId)
    ) {
      continue;
    }

    if (isIntelligenceEvaluationDiagnostic(issue)) {
      excludedIntelligenceDiagnostics += 1;
      continue;
    }

    const category = normalizeCategory(issue.category);
    const errorClass = sanitizeToken(issue.errorType, SAFE_ERROR_CLASS);
    const statusCode = sanitizeStatusCode(issue.statusCode);
    const toolName = sanitizeToken(issue.tool, SAFE_TOOL_NAME);
    const workflowRunId = sanitizeToken(issue.workflowRunId, SAFE_RUN_ID);
    const occurrenceCount =
      typeof issue.occurrenceCount === 'number' && Number.isInteger(issue.occurrenceCount) && issue.occurrenceCount > 0
        ? issue.occurrenceCount
        : 1;
    const issueId = fnv1aHex(
      `${category}|${errorClass ?? ''}|${toolName ?? ''}|${statusCode ?? ''}|${issue.fingerprint}`,
    );
    const tsMs = parseIsoMs(issue.timestamp);
    const tsIso = tsMs !== undefined ? new Date(tsMs).toISOString() : options.scope.endTime;

    const existing = buckets.get(issueId);
    if (existing) {
      existing.count += occurrenceCount;
      existing.recurrenceCount += 1;
      if (tsMs !== undefined) {
        if (existing.firstSeenMs === undefined || tsMs < existing.firstSeenMs) {
          existing.firstSeenMs = tsMs;
          existing.firstSeen = tsIso;
        }
        if (existing.lastSeenMs === undefined || tsMs > existing.lastSeenMs) {
          existing.lastSeenMs = tsMs;
          existing.lastSeen = tsIso;
        }
      }
      if (!existing.workflowRunId && workflowRunId) existing.workflowRunId = workflowRunId;
    } else {
      buckets.set(issueId, {
        issueId,
        category,
        count: occurrenceCount,
        recurrenceCount: 1,
        firstSeenMs: tsMs,
        lastSeenMs: tsMs,
        firstSeen: tsIso,
        lastSeen: tsIso,
        ...(errorClass ? { errorClass } : {}),
        ...(statusCode ? { statusCode } : {}),
        ...(toolName ? { toolName } : {}),
        ...(workflowRunId ? { workflowRunId } : {}),
      });
    }

    totalIssues += occurrenceCount;
    byCategoryMap.set(category, (byCategoryMap.get(category) ?? 0) + occurrenceCount);
  }

  const entries: LinkedIssueSummaryEntry[] = [];
  for (const bucket of buckets.values()) {
    const recurring = bucket.count >= 2 || bucket.recurrenceCount >= 2;
    if (recurring) recurringIncidents += 1;
    entries.push({
      issueId: bucket.issueId,
      category: bucket.category,
      count: bucket.count,
      recurrenceCount: bucket.recurrenceCount,
      recurring,
      firstSeen: bucket.firstSeen,
      lastSeen: bucket.lastSeen,
      recovery: inferRecovery(bucket.lastSeenMs, windowEndMs, quietMs),
      ...(bucket.errorClass ? { errorClass: bucket.errorClass } : {}),
      ...(bucket.statusCode ? { statusCode: bucket.statusCode } : {}),
      ...(bucket.toolName ? { toolName: bucket.toolName } : {}),
      ...(bucket.workflowRunId ? { workflowRunId: bucket.workflowRunId } : {}),
    });
  }

  entries.sort((a, b) => {
    if (a.recurring !== b.recurring) return a.recurring ? -1 : 1;
    const recDiff = RECOVERY_RANK[a.recovery] - RECOVERY_RANK[b.recovery];
    if (recDiff !== 0) return recDiff;
    if (a.count !== b.count) return b.count - a.count;
    if (a.lastSeen !== b.lastSeen) return a.lastSeen > b.lastSeen ? -1 : 1;
    return a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0;
  });

  const boundedEntries = entries.slice(0, limit);
  const byCategoryEntries = [...byCategoryMap.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_LINKED_ISSUE_CATEGORIES);
  const byCategory: Record<string, number> = Object.fromEntries(byCategoryEntries);

  const coveragePercent =
    typeof options.report.coveragePercent === 'number' && Number.isFinite(options.report.coveragePercent)
      ? Math.max(0, Math.min(100, options.report.coveragePercent))
      : 0;

  return {
    scope: {
      kind: options.scope.kind,
      ...(options.scope.sessionId ? { sessionId: options.scope.sessionId } : {}),
      startTime: options.scope.startTime,
      endTime: options.scope.endTime,
    },
    window: {
      startTime: options.scope.startTime,
      endTime: options.scope.endTime,
      durationMs: windowDurationMs,
    },
    available: true,
    totalIssues,
    uniqueIncidents: entries.length,
    recurringIncidents,
    excludedIntelligenceDiagnostics,
    truncated: Boolean(options.report.truncated) || entries.length > limit,
    coveragePercent,
    byCategory,
    issues: boundedEntries,
  };
}

export function unavailableLinkedIssueSummary(
  scope: LinkedIssueSummaryScope,
  reason: 'missing-database' | 'unauthorized',
): LinkedIssueSummaryReport {
  const windowEndMs = parseIsoMs(scope.endTime) ?? Date.now();
  const windowStartMs = parseIsoMs(scope.startTime) ?? windowEndMs;
  return {
    scope: {
      kind: scope.kind,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      startTime: scope.startTime,
      endTime: scope.endTime,
    },
    window: {
      startTime: scope.startTime,
      endTime: scope.endTime,
      durationMs: Math.max(0, windowEndMs - windowStartMs),
    },
    available: false,
    reason,
    totalIssues: 0,
    uniqueIncidents: 0,
    recurringIncidents: 0,
    excludedIntelligenceDiagnostics: 0,
    truncated: false,
    coveragePercent: 0,
    byCategory: {},
    issues: [],
  };
}
