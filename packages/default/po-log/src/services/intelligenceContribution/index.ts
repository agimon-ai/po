/**
 * Proactive intelligence contributor for `@agimon-ai/po-log`.
 *
 * Emits bounded, redacted linked-issue signals and recovery suppressions for
 * the authorized session/partition/lane while excluding raw logs, prompts,
 * credentials, stack traces, unrelated tenants, and intelligence evaluation
 * diagnostics (preventing recursive feedback loops).
 */

import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
  type IntelligenceInspectionDeclaration,
  type IntelligenceSignal,
  type IntelligenceSuppression,
} from '@agimon-ai/po-core/intelligence';

import {
  LINKED_ISSUE_SUMMARY_METHOD,
  type LinkedIssueSummaryEntry,
  type LinkedIssueSummaryReport,
} from '../linkedIssueSummary';

export const LOG_INTELLIGENCE_NAMESPACE = 'logsink';
export const LOG_INTELLIGENCE_CONTRIBUTOR_ID = LOG_INTELLIGENCE_NAMESPACE;
export const LOG_INTELLIGENCE_SOURCE = '@agimon-ai/po-log';
export const LOG_INTELLIGENCE_INSPECTION_OPERATION = LINKED_ISSUE_SUMMARY_METHOD;
export const LOG_MAX_SIGNALS = 8;
export const LOG_MAX_SUPPRESSIONS = 8;
export const LOG_MAX_INSPECTION_BYTES = 8192;
export const LOG_DEFAULT_SIGNAL_TTL_MS = 10 * 60 * 1000;

const LOG_FAMILIES = ['signal', 'suppression'] as const;

export interface LogIntelligenceSourceContext {
  readonly sessionId: string;
  readonly sessionGeneration: string;
  readonly partitionKey: string;
  readonly lane: IntelligenceAuthorityContext['lane'];
  readonly workspaceId?: string;
  readonly spaceId?: string;
  readonly parentSpaceId?: string;
  readonly seatId?: string;
}

export interface LogIntelligenceContributorOptions {
  /** Reads the bounded, redacted linked-issue summary for the authorized session. */
  readonly readSummary: (signal?: AbortSignal) => Promise<LinkedIssueSummaryReport | undefined>;
  /**
   * Returns host-verified session, partition, and lane context. Returning
   * undefined fails closed with an empty batch.
   */
  readonly getSourceContext: () => LogIntelligenceSourceContext | undefined;
  /** Returns false once the session root is inactive or disposed. */
  readonly isActive?: () => boolean;
  /** Optional tighter signal cap (always clamped to 1..8). */
  readonly maxItems?: number;
}

const LINKED_ISSUE_INSPECTION: IntelligenceInspectionDeclaration = {
  namespace: LOG_INTELLIGENCE_NAMESPACE,
  operation: LOG_INTELLIGENCE_INSPECTION_OPERATION,
  argumentSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      scope: { type: 'string', enum: ['session'] },
      limit: { type: 'integer', minimum: 1, maximum: LOG_MAX_SIGNALS },
    },
  },
  resultSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      scope: { type: 'object' },
      window: { type: 'object' },
      available: { type: 'boolean' },
      reason: { type: 'string' },
      totalIssues: { type: 'integer', minimum: 0 },
      uniqueIncidents: { type: 'integer', minimum: 0 },
      recurringIncidents: { type: 'integer', minimum: 0 },
      excludedIntelligenceDiagnostics: { type: 'integer', minimum: 0 },
      truncated: { type: 'boolean' },
      coveragePercent: { type: 'number', minimum: 0, maximum: 100 },
      byCategory: { type: 'object' },
      issues: { type: 'array' },
    },
  },
  limits: {
    maxCalls: 2,
    maxBytes: LOG_MAX_INSPECTION_BYTES,
    timeoutMs: 5000,
  },
  appliesTo: [{ namespace: LOG_INTELLIGENCE_NAMESPACE, resourceType: 'linked-issue', resourceId: '*', revision: '1' }],
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Log intelligence collection aborted.');
  }
}

function parseNowMs(now: string): number {
  const ms = Date.parse(now);
  return Number.isFinite(ms) ? ms : Date.now();
}

function resolveAuthorizedAudience(
  source: LogIntelligenceSourceContext | undefined,
  authority: IntelligenceAuthorityContext,
): IntelligenceAudience | undefined {
  if (!source) return undefined;
  if (
    source.sessionId !== authority.sessionId ||
    source.sessionGeneration !== authority.sessionGeneration ||
    source.partitionKey !== authority.partitionKey ||
    source.lane !== authority.lane
  ) {
    return undefined;
  }
  if (source.lane === 'organizational') {
    if (!source.seatId || source.seatId !== authority.seatId) return undefined;
    if (source.workspaceId !== undefined && source.workspaceId !== authority.workspaceId) return undefined;
    if (source.spaceId !== undefined && source.spaceId !== authority.spaceId) return undefined;
    return {
      scope: 'org-seat',
      partitionKey: source.partitionKey,
      ...(source.workspaceId !== undefined ? { workspaceId: source.workspaceId } : {}),
      seatId: source.seatId,
    };
  }
  return {
    scope: source.spaceId !== undefined ? 'personal-in-space' : 'personal',
    partitionKey: source.partitionKey,
    ...(source.workspaceId !== undefined ? { workspaceId: source.workspaceId } : {}),
  };
}

function buildEmptyBatch(cursor: string | undefined, emittedIds: Set<string>, now: string): IntelligenceDeltaBatch {
  const removedIds = [...emittedIds];
  emittedIds.clear();
  return {
    items: [],
    removedIds,
    nextCursor: cursor ?? `log-empty:${now}`,
    isDelta: cursor !== undefined,
  };
}

function formatIssueSummary(entry: LinkedIssueSummaryEntry): string {
  const parts = [
    `${entry.category}`,
    `count=${entry.count}`,
    entry.recurring ? 'recurring' : 'single',
    `recovery=${entry.recovery}`,
  ];
  if (entry.statusCode) parts.push(`status=${entry.statusCode}`);
  if (entry.errorClass) parts.push(`error=${entry.errorClass}`);
  return parts.join(' ');
}

export function createLogIntelligenceContributor(
  options: LogIntelligenceContributorOptions,
): IntelligenceContributorDefinition<typeof LOG_FAMILIES> {
  const maxSignals = Math.max(1, Math.min(options.maxItems ?? LOG_MAX_SIGNALS, LOG_MAX_SIGNALS));
  const emittedIds = new Set<string>();

  return defineIntelligenceContributor({
    id: LOG_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Log Sink Issues',
    version: '1',
    description:
      'Bounded, redacted linked-issue summaries (normalized category, count, window, recurrence, recovery). Excludes raw logs, prompts, credentials, stack traces, unrelated tenants, and intelligence evaluation diagnostics.',
    families: LOG_FAMILIES,
    supportsDelta: true,
    maxSignalCount: maxSignals,
    inspections: [LINKED_ISSUE_INSPECTION],
    async collect(context): Promise<IntelligenceDeltaBatch> {
      throwIfAborted(context.signal);
      if (options.isActive && !options.isActive()) {
        return buildEmptyBatch(context.cursor, emittedIds, context.now);
      }

      const audience = resolveAuthorizedAudience(options.getSourceContext(), context.authority);
      if (!audience) {
        return buildEmptyBatch(context.cursor, emittedIds, context.now);
      }

      const summary = await options.readSummary(context.signal);
      throwIfAborted(context.signal);
      if (!summary || !summary.available) {
        return buildEmptyBatch(context.cursor, emittedIds, context.now);
      }

      const nowMs = parseNowMs(context.now);
      const observedAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + LOG_DEFAULT_SIGNAL_TTL_MS).toISOString();

      const items: (IntelligenceSignal | IntelligenceSuppression)[] = [];
      const nextIds = new Set<string>();

      for (const issue of summary.issues) {
        if (issue.recovery === 'recovered') {
          if (items.filter((item) => item.kind === 'suppression').length >= LOG_MAX_SUPPRESSIONS) continue;
          const id = `log-sup:${issue.issueId}`;
          nextIds.add(id);
          items.push({
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            kind: 'suppression',
            id,
            revision: `${issue.count}:${issue.lastSeen}`,
            observedAt,
            expiresAt,
            audience,
            references: [
              {
                namespace: LOG_INTELLIGENCE_NAMESPACE,
                resourceType: 'linked-issue',
                resourceId: issue.issueId,
                revision: `${issue.count}:${issue.lastSeen}`,
              },
            ],
            targetRefs: [
              {
                namespace: LOG_INTELLIGENCE_NAMESPACE,
                resourceType: 'linked-issue',
                resourceId: issue.issueId,
                revision: `${issue.count}:${issue.lastSeen}`,
              },
            ],
            reason: 'recently-addressed',
            until: expiresAt,
          });
          continue;
        }

        if (items.filter((item) => item.kind === 'signal').length >= maxSignals) continue;
        const id = `log-sig:${issue.issueId}`;
        nextIds.add(id);
        items.push({
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          kind: 'signal',
          id,
          revision: `${issue.count}:${issue.lastSeen}`,
          observedAt,
          expiresAt,
          audience,
          references: [
            {
              namespace: LOG_INTELLIGENCE_NAMESPACE,
              resourceType: 'linked-issue',
              resourceId: issue.issueId,
              revision: `${issue.count}:${issue.lastSeen}`,
            },
            ...(issue.workflowRunId
              ? [
                  {
                    namespace: LOG_INTELLIGENCE_NAMESPACE,
                    resourceType: 'workflow-run',
                    resourceId: issue.workflowRunId,
                    revision: '1',
                  },
                ]
              : []),
          ],
          signalType: 'logsink.linked-issue',
          state: issue.recurring ? 'recurring' : issue.recovery,
          summary: formatIssueSummary(issue),
          measurement: {
            value: issue.count,
            unit: 'occurrences',
          },
          window: {
            startAt: issue.firstSeen,
            endAt: issue.lastSeen,
          },
        });
      }

      const removedIds: string[] = [];
      for (const prev of emittedIds) {
        if (!nextIds.has(prev)) removedIds.push(prev);
      }
      emittedIds.clear();
      for (const id of nextIds) emittedIds.add(id);

      const nextCursor = `log:${summary.window.endTime}:${summary.totalIssues}:${summary.uniqueIncidents}`;
      return {
        items,
        removedIds,
        nextCursor,
        isDelta: context.cursor !== undefined,
      };
    },
  });
}
