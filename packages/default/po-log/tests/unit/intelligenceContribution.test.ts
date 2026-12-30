import { validateIntelligenceDeltaBatch, type IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import {
  createLogIntelligenceContributor,
  LOG_INTELLIGENCE_CONTRIBUTOR_ID,
  LOG_INTELLIGENCE_INSPECTION_OPERATION,
  LOG_INTELLIGENCE_NAMESPACE,
} from '../../src/services/intelligenceContribution';
import type { LinkedIssueSummaryReport } from '../../src/services/linkedIssueSummary';

const AUTHORITY: IntelligenceAuthorityContext = {
  principalIssuer: 'local',
  principalSubject: 'owner',
  identityKind: 'local-owner',
  constituency: 'personal',
  lane: 'private',
  partitionKey: 'part-1',
  sessionId: 'sess-1',
  sessionGeneration: 'gen-1',
  trustedAssistant: false,
  grants: [],
  permittedDestinations: [],
  authorityFingerprint: 'fp-1',
};

const SOURCE_CONTEXT = {
  sessionId: 'sess-1',
  sessionGeneration: 'gen-1',
  partitionKey: 'part-1',
  lane: 'private' as const,
};

function makeSummary(overrides: Partial<LinkedIssueSummaryReport> = {}): LinkedIssueSummaryReport {
  return {
    scope: {
      kind: 'session',
      sessionId: 'sess-1',
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-01T12:00:00.000Z',
    },
    window: {
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-01T12:00:00.000Z',
      durationMs: 12 * 60 * 60 * 1000,
    },
    available: true,
    totalIssues: 4,
    uniqueIncidents: 2,
    recurringIncidents: 1,
    excludedIntelligenceDiagnostics: 1,
    truncated: false,
    coveragePercent: 100,
    byCategory: { api_error: 3, tool_failure: 1 },
    issues: [
      {
        issueId: 'lsi_0000000000000001',
        category: 'api_error',
        count: 3,
        recurrenceCount: 2,
        recurring: true,
        firstSeen: '2026-01-01T11:40:00.000Z',
        lastSeen: '2026-01-01T11:58:00.000Z',
        recovery: 'active',
        statusCode: '429',
        errorClass: 'RateLimitError',
        workflowRunId: 'wf-123',
      },
      {
        issueId: 'lsi_0000000000000002',
        category: 'tool_failure',
        count: 1,
        recurrenceCount: 1,
        recurring: false,
        firstSeen: '2026-01-01T09:00:00.000Z',
        lastSeen: '2026-01-01T09:00:00.000Z',
        recovery: 'recovered',
      },
    ],
    ...overrides,
  };
}

describe('po-log intelligence contributor', () => {
  it('declares the reviewed read-only logsink.linkedIssueSummary inspection', () => {
    const contributor = createLogIntelligenceContributor({
      readSummary: async () => undefined,
      getSourceContext: () => SOURCE_CONTEXT,
    });
    expect(contributor.id).toBe(LOG_INTELLIGENCE_CONTRIBUTOR_ID);
    expect(contributor.id).toBe(LOG_INTELLIGENCE_NAMESPACE);
    expect(contributor.inspections).toHaveLength(1);
    expect(contributor.inspections?.[0]).toMatchObject({
      namespace: LOG_INTELLIGENCE_NAMESPACE,
      operation: LOG_INTELLIGENCE_INSPECTION_OPERATION,
      argumentSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['session'] },
          limit: { type: 'integer', minimum: 1, maximum: 8 },
        },
      },
      limits: { maxCalls: 2, maxBytes: 8192, timeoutMs: 5000 },
    });
  });

  it('emits schema-valid signals and recovery suppressions, then tracks removedIds', async () => {
    let summary: LinkedIssueSummaryReport | undefined = makeSummary();
    const contributor = createLogIntelligenceContributor({
      readSummary: async () => summary,
      getSourceContext: () => SOURCE_CONTEXT,
    });

    const first = await contributor.collect({
      authority: AUTHORITY,
      now: '2026-01-01T12:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(first).ok).toBe(true);
    expect(first.items).toHaveLength(2);
    expect(first.items.find((item) => item.kind === 'signal')).toMatchObject({
      signalType: 'logsink.linked-issue',
      state: 'recurring',
      summary: 'api_error count=3 recurring recovery=active status=429 error=RateLimitError',
    });
    const suppression = first.items.find((item) => item.kind === 'suppression');
    expect(suppression).toMatchObject({
      reason: 'recently-addressed',
      targetRefs: [{ namespace: contributor.id, resourceType: 'linked-issue' }],
    });
    expect(suppression?.references.every((ref) => ref.namespace === contributor.id)).toBe(true);

    summary = makeSummary({ issues: [], totalIssues: 0, uniqueIncidents: 0, recurringIncidents: 0 });
    const second = await contributor.collect({
      authority: AUTHORITY,
      now: '2026-01-01T12:05:00.000Z',
      cursor: first.nextCursor,
      signal: new AbortController().signal,
    });
    expect(second.items).toEqual([]);
    expect([...(second.removedIds ?? [])].sort()).toEqual([
      'log-sig:lsi_0000000000000001',
      'log-sup:lsi_0000000000000002',
    ]);
  });

  it('fails closed on missing or mismatched authority context', async () => {
    let calls = 0;
    const contributor = createLogIntelligenceContributor({
      readSummary: async () => {
        calls += 1;
        return makeSummary();
      },
      getSourceContext: () => ({ ...SOURCE_CONTEXT, partitionKey: 'other-partition' }),
    });

    const batch = await contributor.collect({
      authority: AUTHORITY,
      now: '2026-01-01T12:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(batch.items).toEqual([]);
    expect(calls).toBe(0);
  });

  it('respects inactive state and abort signal', async () => {
    const contributor = createLogIntelligenceContributor({
      readSummary: async () => makeSummary(),
      getSourceContext: () => SOURCE_CONTEXT,
      isActive: () => false,
    });

    const inactive = await contributor.collect({
      authority: AUTHORITY,
      now: '2026-01-01T12:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(inactive.items).toEqual([]);

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      contributor.collect({
        authority: AUTHORITY,
        now: '2026-01-01T12:00:00.000Z',
        signal: controller.signal,
      }),
    ).rejects.toThrow('cancelled');
  });

  it('scopes organizational lane with seatId and workspaceId and fails closed on seat mismatch', async () => {
    const orgAuthority: IntelligenceAuthorityContext = {
      ...AUTHORITY,
      constituency: 'org-seat',
      lane: 'organizational',
      workspaceId: 'ws-1',
      seatId: 'seat-1',
    };
    let source = {
      ...SOURCE_CONTEXT,
      lane: 'organizational' as const,
      workspaceId: 'ws-1',
      seatId: 'seat-1',
    };
    let summary: LinkedIssueSummaryReport | undefined = makeSummary();
    const contributor = createLogIntelligenceContributor({
      readSummary: async () => summary,
      getSourceContext: () => source,
    });

    const orgBatch = await contributor.collect({
      authority: orgAuthority,
      now: '2026-01-01T12:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(orgBatch.items).toHaveLength(2);
    expect(orgBatch.items[0]?.audience).toEqual({
      scope: 'org-seat',
      partitionKey: 'part-1',
      workspaceId: 'ws-1',
      seatId: 'seat-1',
    });

    source = { ...source, seatId: 'seat-other' };
    const mismatch = await contributor.collect({
      authority: orgAuthority,
      now: '2026-01-01T12:01:00.000Z',
      signal: new AbortController().signal,
    });
    expect(mismatch.items).toEqual([]);

    source = { ...source, seatId: 'seat-1' };
    summary = makeSummary({ available: false, reason: 'missing-database', issues: [] });
    const unavailable = await contributor.collect({
      authority: orgAuthority,
      now: '2026-01-01T12:02:00.000Z',
      signal: new AbortController().signal,
    });
    expect(unavailable.items).toEqual([]);
  });
});
