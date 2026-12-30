import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

export const logsinkToolNames = [
  'logsink_status',
  'logsink_search',
  'logsink_agent_issues',
  'logsink_trace',
  'logsink_stats',
  'logsink_services',
  'logsink_metrics',
  'logsink_usage',
] as const;

export interface LogsinkCardSummary {
  state: 'populated' | 'history' | 'empty' | 'missing' | 'query-error' | 'running' | 'unavailable';
  scope: string;
  heading: string;
  summary?: string;
  countFreeSearch?: boolean;
  coverage?: string;
  tools?: { name: string; count: number }[];
  note?: string;
  /** True when retained evidence is present without eagerly serializing it. */
  hasEvidence: boolean;
  /** Lazily formats retained evidence only when the user expands the card. */
  formatEvidence: () => string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Shared search state for legacy transcripts and count-free pages. */
export function logSearchState(data: Record<string, unknown>) {
  const window = record(data.window);
  if (
    !count(data.count) ||
    (data.total != null && !count(data.total)) ||
    typeof data.truncated !== 'boolean' ||
    !Array.isArray(data.results) ||
    (data.window !== undefined &&
      (!window ||
        !iso(window.startTime) ||
        !iso(window.endTime) ||
        Date.parse(window.startTime) > Date.parse(window.endTime)))
  )
    return undefined;
  return {
    returned: data.count,
    total: data.total ?? undefined,
    empty: data.total == null ? data.count === 0 && !data.truncated : data.total === 0,
    more: data.truncated || (data.total == null && record(data.pagination)?.hasMore === true),
  };
}

function percent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function iso(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
}

function scopeLabel(t: Translate, value: unknown): string | undefined {
  const scope = record(value);
  if (!scope || (scope.kind !== 'session' && scope.kind !== 'history')) return undefined;
  if (scope.sessionId !== undefined && typeof scope.sessionId !== 'string') return undefined;
  if (scope.startTime !== undefined && !iso(scope.startTime)) return undefined;
  if (scope.endTime !== undefined && !iso(scope.endTime)) return undefined;
  if (scope.kind === 'history' && (!iso(scope.startTime) || !iso(scope.endTime))) return undefined;
  if (iso(scope.startTime) && iso(scope.endTime) && Date.parse(scope.startTime) > Date.parse(scope.endTime))
    return undefined;
  return [
    scope.kind === 'session' ? t('log.ui.thisSession', 'This session') : t('log.ui.history', 'History'),
    scope.startTime,
    scope.endTime,
    scope.kind === 'history' && scope.sessionId
      ? t('log.ui.sessionKey', 'Session key {hash}', { hash: scope.sessionId })
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Bound the runtime matcher to this package's eight registered tools. */
export function matchesLogsinkTool(toolName: string): boolean {
  return logsinkToolNames.some((name) => name === toolName);
}

/** No reader, telemetry runtime, or schema construction crosses into the browser. */
export function logsinkCardSummary(
  t: Translate,
  {
    toolName,
    args,
    result,
    output,
    running,
    isError,
  }: Pick<ToolMessageRenderProps, 'toolName' | 'args' | 'result' | 'output' | 'running' | 'isError'>,
): LogsinkCardSummary {
  let value: unknown = result?.details;
  if (value === undefined || value === null) {
    try {
      value = JSON.parse(output);
    } catch {
      value = undefined;
    }
  }
  const report = record(value);
  const effectiveScope = scopeLabel(t, report?.scope);
  const requestedScope =
    args.scope === 'history'
      ? [t('log.ui.requestedHistory', 'Requested history'), args.startTime, args.endTime, args.sessionId]
          .filter((part) => typeof part === 'string')
          .join(' · ')
      : t('log.ui.thisSession', 'This session');
  const hasEvidence = value !== undefined || output.length > 0;
  const formatEvidence = () => (value === undefined ? output : JSON.stringify(value, null, 2));
  const base = { scope: effectiveScope ?? requestedScope, hasEvidence, formatEvidence };
  if (running)
    return {
      ...base,
      scope: requestedScope,
      state: 'running',
      heading: t('log.ui.readingCapturedAgentEvidence', 'Reading captured agent evidence'),
      note: t('log.ui.onlyRetainedRecordsAreInspected', 'Only retained records are inspected.'),
    };
  if (isError)
    return {
      ...base,
      state: 'query-error',
      heading: t('log.ui.logQueryCouldNotBeCompleted', 'Log query could not be completed.'),
      note: t('log.ui.noCollectorChangesWereMade', 'No collector changes were made.'),
    };
  const unavailable: LogsinkCardSummary = {
    ...base,
    state: 'unavailable',
    heading: t('log.ui.logSummaryIsUnavailable', 'Log summary is unavailable.'),
    note: t('log.ui.inspectTheRetainedEvidenceForDetails', 'Inspect the retained evidence for details.'),
  };
  const data = record(report?.data);
  if (!effectiveScope || !data) return unavailable;
  const populated: LogsinkCardSummary = { ...base, state: 'populated', heading: '' };
  const empty: LogsinkCardSummary = {
    ...base,
    state: 'empty',
    heading: t('log.ui.noCapturedRecordsInThisWindow', 'No captured records in this window.'),
    note: t('log.ui.thisDoesNotEstablishThatTheRunWasHealthy', 'This does not establish that the run was healthy.'),
  };
  switch (toolName) {
    case 'logsink_status':
      if (data.available === false && data.reason === 'missing-database')
        return {
          ...base,
          state: 'missing',
          heading: t('log.ui.noRetainedLogDatabaseIsAvailable', 'No retained log database is available.'),
          note: t('log.ui.noCollectorChangesWereMade', 'No collector changes were made.'),
        };
      return data.available === true
        ? {
            ...populated,
            heading: t('log.ui.retainedLogDatabaseIsAvailable', 'Retained log database is available.'),
            note: t(
              'log.ui.thisDoesNotEstablishThatTheCollectorIsCapturingNow',
              'This does not establish that the collector is capturing now.',
            ),
          }
        : unavailable;
    case 'logsink_search': {
      const search = logSearchState(data);
      if (!search) return unavailable;
      return {
        ...(search.empty ? empty : populated),
        heading: search.empty ? empty.heading : t('log.ui.capturedLogRecords', 'Captured log records'),
        countFreeSearch: search.total === undefined,
        summary:
          search.total === undefined
            ? t('log.ui.returnedCount', '{returned} returned', { returned: search.returned })
            : t('log.ui.returnedRecords', '{returned} returned \u00b7 {total} records', {
                returned: search.returned,
                total: search.total,
              }),
        note: search.more
          ? search.total === undefined
            ? t('log.ui.moreRecordsAvailable', 'More records available.')
            : t('log.ui.resultsAreTruncated', 'Results are truncated.')
          : search.empty
            ? empty.note
            : undefined,
      };
    }
    case 'logsink_agent_issues': {
      if (
        !count(data.totalIssues) ||
        !count(data.matchingLogs) ||
        !count(data.uniqueIncidents) ||
        !count(data.scanned) ||
        !percent(data.coveragePercent) ||
        typeof data.truncated !== 'boolean' ||
        !Array.isArray(data.issues)
      )
        return unavailable;
      const byTool = record(data.byTool);
      if (!byTool || !Object.values(byTool).every(count)) return unavailable;
      return {
        ...(data.matchingLogs === 0 ? empty : populated),
        heading:
          data.matchingLogs === 0
            ? t('log.ui.noCapturedAgentIssuesInThisWindow', 'No captured agent issues in this window.')
            : t('log.ui.capturedAgentIssues', 'Captured agent issues'),
        summary: t('log.ui.occurrencesIncidents', '{occurrences} occurrences \u00b7 {incidents} incidents', {
          occurrences: data.totalIssues,
          incidents: data.uniqueIncidents,
        }),
        coverage: t(
          'log.ui.scanCoverageOfMatching',
          'Coverage {percent}% \u00b7 {scanned} of {matchingLogs} records scanned{notice}',
          {
            percent: data.coveragePercent,
            scanned: data.scanned,
            matchingLogs: data.matchingLogs,
            notice: data.truncated ? t('log.ui.scanTruncated', ' \u00b7 Scan truncated') : '',
          },
        ),
        tools: Object.entries(byTool).map(([name, n]) => ({ name, count: n as number })),
        note:
          data.matchingLogs === 0
            ? empty.note
            : t(
                'log.ui.repeatedEventsMayDescribeOneIncident',
                'Repeated events may describe one incident. Session key filters match by 32-bit hash.',
              ),
      };
    }
    case 'logsink_trace':
      if (!count(data.count) || typeof data.truncated !== 'boolean' || !Array.isArray(data.timeline))
        return unavailable;
      return {
        ...(data.count === 0 ? empty : populated),
        heading: data.count === 0 ? empty.heading : t('log.ui.capturedTraceTimeline', 'Captured trace timeline'),
        summary: t('log.ui.entryCount', '{count} entries', { count: data.count }),
        note: data.truncated
          ? t('log.ui.timelineIsTruncated', 'Timeline is truncated.')
          : data.count === 0
            ? empty.note
            : undefined,
      };
    case 'logsink_stats':
      if (
        !count(data.totalEntries) ||
        !Array.isArray(data.statistics) ||
        !data.statistics.every((row) => {
          const group = record(row);
          return count(group?.count) && typeof group?.service === 'string' && typeof group?.level === 'string';
        })
      )
        return unavailable;
      return {
        ...(data.totalEntries === 0 ? empty : populated),
        heading:
          data.totalEntries === 0 ? empty.heading : t('log.ui.retainedEntryStatistics', 'Retained entry statistics'),
        summary:
          data.statistics.length === 1
            ? t('log.ui.entryGroupsOne', '{entries} entries · {groups} group', {
                entries: data.totalEntries,
                groups: data.statistics.length,
              })
            : t('log.ui.entryGroups', '{entries} entries · {groups} groups', {
                entries: data.totalEntries,
                groups: data.statistics.length,
              }),
        tools: data.statistics.map((row) => {
          const group = row as { service: string; level: string; count: number };
          return { name: [group.service, group.level].filter(Boolean).join(' · '), count: group.count };
        }),
      };
    case 'logsink_services':
      if (
        !count(data.count) ||
        typeof data.truncated !== 'boolean' ||
        !Array.isArray(data.services) ||
        !data.services.every((service) => typeof service === 'string')
      )
        return unavailable;
      return {
        ...(data.count === 0 ? empty : populated),
        heading:
          data.count === 0 ? empty.heading : t('log.ui.servicesWithRetainedRecords', 'Services with retained records'),
        summary:
          data.count === 1
            ? t('log.ui.serviceCountOne', '{count} service', { count: data.count })
            : t('log.ui.serviceCount', '{count} services', { count: data.count }),
        note: data.truncated
          ? t('log.ui.serviceListIsTruncated', 'Service list is truncated.')
          : data.count === 0
            ? empty.note
            : undefined,
      };
    case 'logsink_metrics': {
      const totals = record(data.totals);
      if (
        !totals ||
        !count(totals.totalRecords) ||
        !count(totals.totalTokens) ||
        !count(totals.issueCount) ||
        !percent(totals.tokenCoveragePercent)
      )
        return unavailable;
      return {
        ...(totals.totalRecords === 0 ? empty : populated),
        heading:
          totals.totalRecords === 0 ? empty.heading : t('log.ui.capturedUsageAndIssues', 'Captured usage and issues'),
        summary: t('log.ui.usageSummary', '{records} records \u00b7 {tokens} tokens \u00b7 {issues} issues', {
          records: totals.totalRecords,
          tokens: totals.totalTokens,
          issues: totals.issueCount,
        }),
        coverage: t('log.ui.tokenCoveragePercent', 'Token coverage {percent}%', {
          percent: totals.tokenCoveragePercent,
        }),
        note: t('log.ui.toolCostNotice', '{notice}Tool turn costs are not exclusive per-tool token shares.', {
          notice: totals.totalRecords === 0 ? `${empty.note} ` : '',
        }),
      };
    }
    case 'logsink_usage': {
      const totals = record(data.totals);
      const coverage = record(data.coverage);
      if (!totals || !coverage || !count(totals.items) || typeof coverage.databaseAvailable !== 'boolean')
        return unavailable;
      if (!coverage.databaseAvailable) {
        return {
          ...populated,
          state: 'missing',
          heading: t('log.ui.usageInventoryOnly', 'Inventory only (no retained logs)'),
          summary: t('log.ui.usageItemsCount', '{items} items · usage unknown', { items: totals.items }),
        };
      }
      return {
        ...(totals.items === 0 ? empty : populated),
        heading:
          totals.items === 0 ? empty.heading : t('log.ui.usageInventorySummary', 'Tool, code-mode, and skill usage'),
        summary: t('log.ui.usageSummaryCounts', '{items} items · {calls} calls · {failures} failures', {
          items: totals.items,
          calls: count(totals.totalCalls) ? totals.totalCalls : '?',
          failures: count(totals.totalFailures) ? totals.totalFailures : '?',
        }),
      };
    }
    default:
      return unavailable;
  }
}
