import type { LogQueryResults } from '@agimon-ai/po-logsink/queryContracts';
import { describe, expect, it } from 'vitest';

import {
  isIntelligenceEvaluationDiagnostic,
  MAX_LINKED_ISSUE_LIMIT,
  MAX_LINKED_ISSUE_WINDOW_MS,
  normalizeLinkedIssueWindow,
  projectLinkedIssueSummary,
  unavailableLinkedIssueSummary,
} from '../../src/services/linkedIssueSummary';

type IssueRow = LogQueryResults['agentIssues']['issues'][number];

function makeIssue(overrides: Partial<IssueRow> = {}): IssueRow {
  return {
    category: 'tool_failure',
    timestamp: '2026-01-01T11:55:00.000Z',
    level: 'error',
    message: 'SECRET_PROMPT Bearer sk-live-1234567890 stack trace at foo.ts:42',
    service: 'po-server',
    sessionId: 'sess-a',
    workflowRunId: 'wf-run-1',
    workflowName: 'daily-sync',
    jobName: 'sync',
    jobId: 'job-1',
    agentName: 'assistant',
    stepName: 'fetch',
    tool: 'calendar.list',
    errorType: 'TimeoutError',
    statusCode: '504',
    model: 'claude-sonnet',
    detail: 'raw sensitive prompt body sk-secret',
    traceId: '0123456789abcdef0123456789abcdef',
    spanId: '0123456789abcdef',
    fingerprint: 'raw-fingerprint-secret-token',
    occurrenceCount: 1,
    ...overrides,
  };
}

function makeReport(
  issues: IssueRow[],
  overrides: Partial<LogQueryResults['agentIssues']> = {},
): LogQueryResults['agentIssues'] {
  return {
    scanned: issues.length,
    matchingLogs: issues.length,
    truncated: false,
    coveragePercent: 100,
    oldestScannedTimestamp: issues[0]?.timestamp ?? null,
    totalIssues: issues.reduce((sum, item) => sum + item.occurrenceCount, 0),
    uniqueIncidents: issues.length,
    byCategory: {},
    byTool: {},
    byErrorType: {},
    bySession: {},
    issues,
    pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
    ...overrides,
  };
}

const SCOPE = {
  kind: 'session' as const,
  sessionId: 'sess-a',
  startTime: '2026-01-01T00:00:00.000Z',
  endTime: '2026-01-01T12:00:00.000Z',
};

describe('linkedIssueSummary projection', () => {
  it('redacts raw logs, prompts, credentials, stack traces, and raw fingerprints', () => {
    const result = projectLinkedIssueSummary({
      scope: SCOPE,
      authorizedSessionId: 'sess-a',
      report: makeReport([
        makeIssue({
          errorType: 'sk-live-secret-key',
          tool: 'Bearer token',
          statusCode: 'not-a-code',
          workflowRunId: 'api_key=abc',
        }),
      ]),
    });

    expect(result.available).toBe(true);
    expect(result.issues).toHaveLength(1);
    const entry = result.issues[0]!;
    const json = JSON.stringify(result);
    expect(entry.issueId).toMatch(/^lsi_[0-9a-f]{16}$/);
    expect(entry.errorClass).toBeUndefined();
    expect(entry.toolName).toBeUndefined();
    expect(entry.statusCode).toBeUndefined();
    expect(entry.workflowRunId).toBeUndefined();
    expect(json).not.toContain('SECRET_PROMPT');
    expect(json).not.toContain('sk-live-');
    expect(json).not.toContain('raw sensitive prompt');
    expect(json).not.toContain('raw-fingerprint-secret-token');
    expect(json).not.toContain('stack trace');
    expect(json).not.toContain('foo.ts:42');
  });

  it('normalizes categories, aggregates recurrence, and infers recovery conservatively', () => {
    const result = projectLinkedIssueSummary({
      scope: SCOPE,
      authorizedSessionId: 'sess-a',
      recoveryQuietMs: 15 * 60 * 1000,
      report: makeReport([
        makeIssue({
          fingerprint: 'fp-active',
          category: 'api_error',
          statusCode: '429',
          occurrenceCount: 3,
          timestamp: '2026-01-01T11:58:00.000Z',
        }),
        makeIssue({
          fingerprint: 'fp-recovered',
          category: 'unknown_vendor_cat' as IssueRow['category'],
          occurrenceCount: 1,
          timestamp: '2026-01-01T10:00:00.000Z',
        }),
        makeIssue({
          fingerprint: 'fp-active',
          category: 'api_error',
          statusCode: '429',
          occurrenceCount: 1,
          timestamp: '2026-01-01T11:59:00.000Z',
          workflowRunId: 'wf-merged',
        }),
      ]),
    });

    expect(result.totalIssues).toBe(5);
    expect(result.uniqueIncidents).toBe(2);
    expect(result.recurringIncidents).toBe(1);
    expect(result.byCategory).toEqual({ api_error: 4, other: 1 });
    expect(result.issues[0]).toMatchObject({
      category: 'api_error',
      count: 4,
      recurrenceCount: 2,
      recurring: true,
      recovery: 'active',
      firstSeen: '2026-01-01T11:58:00.000Z',
      lastSeen: '2026-01-01T11:59:00.000Z',
      statusCode: '429',
    });
    expect(result.issues[1]).toMatchObject({
      category: 'other',
      count: 1,
      recurring: false,
      recovery: 'recovered',
    });
  });

  it('excludes unrelated tenants and intelligence evaluation diagnostics', () => {
    const result = projectLinkedIssueSummary({
      scope: SCOPE,
      authorizedSessionId: 'sess-a',
      report: makeReport([
        makeIssue({ fingerprint: 'fp-ok', sessionId: 'sess-a', message: 'normal timeout' }),
        makeIssue({ fingerprint: 'fp-other-tenant', sessionId: 'sess-b', message: 'other tenant error' }),
        makeIssue({ fingerprint: 'fp-unattributed', sessionId: null, message: 'unknown session' }),
        makeIssue({ fingerprint: 'fp-wake-svc', service: 'po-wake', message: 'eval failed' }),
        makeIssue({ fingerprint: 'fp-intel-svc', service: 'po-intelligence', message: 'collector failed' }),
        makeIssue({ fingerprint: 'fp-wake-tool', tool: 'wake.evaluate', message: 'timeout' }),
        makeIssue({ fingerprint: 'fp-eval-text', message: 'Steering packet validation failed' }),
      ]),
    });

    expect(result.issues).toHaveLength(1);
    expect(result.excludedIntelligenceDiagnostics).toBe(4);
    expect(result.totalIssues).toBe(1);
    expect(isIntelligenceEvaluationDiagnostic({ service: 'ephemeral-fork' })).toBe(true);
    expect(isIntelligenceEvaluationDiagnostic({ service: 'po-server', tool: 'calendar.list' })).toBe(false);
  });

  it('clamps output limit and window bounds', () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      makeIssue({ fingerprint: `fp-${index}`, timestamp: '2026-01-01T11:50:00.000Z' }),
    );
    const result = projectLinkedIssueSummary({
      scope: SCOPE,
      authorizedSessionId: 'sess-a',
      limit: 999,
      report: makeReport(many),
    });

    expect(result.issues).toHaveLength(MAX_LINKED_ISSUE_LIMIT);
    expect(result.truncated).toBe(true);

    const nowMs = Date.parse('2026-01-10T00:00:00.000Z');
    const clamped = normalizeLinkedIssueWindow(
      { startTime: '2025-01-01T00:00:00.000Z', endTime: '2027-01-01T00:00:00.000Z' },
      nowMs,
    );
    expect(clamped.durationMs).toBe(MAX_LINKED_ISSUE_WINDOW_MS);
    expect(clamped.endTime).toBe(new Date(nowMs).toISOString());
  });

  it('returns an explicit unavailable report when storage is missing', () => {
    const result = unavailableLinkedIssueSummary(SCOPE, 'missing-database');
    expect(result.available).toBe(false);
    expect(result.reason).toBe('missing-database');
    expect(result.issues).toEqual([]);
    expect(result.totalIssues).toBe(0);
  });
});
