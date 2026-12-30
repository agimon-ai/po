import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type IntelligenceContribution,
  type IntelligenceInspectionHandle,
  type IntelligenceOpportunity,
  type IntelligenceSignal,
  type IntelligenceSuppression,
} from '@agimon-ai/po-core/intelligence';
import type {
  PoTelemetryAttributes,
  PoTelemetryEventLevel,
  PoTelemetryOptions,
  PoTraceContext,
} from '@agimon-ai/po-core/telemetry';

type MemoryTelemetryBackend = NonNullable<PoTelemetryOptions['backend']>;
type MemoryTelemetrySpan = Parameters<Parameters<MemoryTelemetryBackend['runInSpan']>[3]>[0];
import { describe, expect, it, vi } from 'vitest';

import { buildIntelligenceAuthorityContext } from '../../../src/services/authority';
import { createContributorRegistry } from '../../../src/services/contributorRegistry';
import { createIntelligenceEngine } from '../../../src/services/engine';
import {
  classifyInspectError,
  createIntelligenceTelemetry,
  estimatePacketTokens,
  INTELLIGENCE_SPAN_NAME,
  INTELLIGENCE_TELEMETRY_EVENT,
  latencyBucket,
  sanitizeIntelligenceUsage,
  sanitizeSourceAlias,
} from '../../../src/services/intelligenceTelemetry';

const NOW = '2026-12-21T12:00:00.000Z';
const FUTURE = '2026-12-21T13:00:00.000Z';
const WAKE_CYCLE_TRACE: PoTraceContext = {
  traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
};
const WAKE_EVALUATOR_TRACE: PoTraceContext = {
  traceparent: '00-11111111111111111111111111111111-3333333333333333-01',
};

interface RecordedSpan {
  readonly name: string;
  readonly attributes: PoTelemetryAttributes;
  readonly parent?: PoTraceContext;
  readonly context: PoTraceContext;
  errored: boolean;
}

interface RecordedLog {
  readonly level: PoTelemetryEventLevel;
  readonly event: string;
  readonly attributes: PoTelemetryAttributes;
  readonly context?: PoTraceContext;
}

function createMemoryTelemetryBackend() {
  const spans: RecordedSpan[] = [];
  const logs: RecordedLog[] = [];
  let spanSeq = 0;

  const backend: MemoryTelemetryBackend = {
    endpoint: undefined,
    endpointSource: 'none',
    log(level, event, attributes, context) {
      logs.push({ level, event, attributes: { ...attributes }, context });
    },
    async runInSpan(name, attributes, parent, callback) {
      spanSeq += 1;
      const traceId = parent?.traceparent.split('-')[1] ?? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const spanId = spanSeq.toString(16).padStart(16, '0');
      const context: PoTraceContext = { traceparent: `00-${traceId}-${spanId}-01` };
      const record: RecordedSpan = {
        name,
        attributes: { ...attributes },
        parent,
        context,
        errored: false,
      };
      spans.push(record);
      const span: MemoryTelemetrySpan = {
        context,
        setAttribute(key, value) {
          record.attributes[key] = value;
        },
        setError() {
          record.errored = true;
        },
      };
      return callback(span);
    },
    async flush() {
      // No-op in memory backend.
    },
  };

  return { backend, spans, logs };
}

function makeAuthority(): IntelligenceAuthorityContext {
  const baseInput = {
    environmentKind: 'local' as const,
    principal: {
      issuer: 'local',
      subject: 'owner',
      identityKind: 'local-owner' as const,
    },
    workspaceAdmission: {
      workspaceId: 'ws-1',
      admitted: true,
    },
    partition: {
      kind: 'personal' as const,
      spaceId: 'space-1',
      workspaceId: 'ws-1',
    },
    constituency: 'personal' as const,
    lane: 'private' as const,
    sessionId: 'sess-1',
    sessionGeneration: 'host-gen-1',
    grants: ['intelligence:collect'],
    trustedAssistant: false,
  };
  const probe = buildIntelligenceAuthorityContext({ ...baseInput, permittedDestinations: [] });
  return buildIntelligenceAuthorityContext({ ...baseInput, permittedDestinations: [`private:${probe.partitionKey}`] });
}

function makeSignal(id: string, partitionKey: string): IntelligenceSignal {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id,
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey },
    signalType: 'task-status',
    state: 'open',
    summary: 'CANARY_SIGNAL_BODY_SECRET',
    references: [{ namespace: 'tasks', resourceType: 'task', resourceId: id, revision: 'rev-1' }],
    correlationKeys: [],
  };
}

function makeOpportunity(id: string, summary: string, key: string, partitionKey: string): IntelligenceOpportunity {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'opportunity',
    id,
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey },
    intent: 'act',
    summary,
    references: [{ namespace: 'tasks', resourceType: 'task', resourceId: id, revision: 'rev-1' }],
    evidenceRefs: ['sig-1'],
    correlationKeys: [{ namespace: 'task', kind: 'objective-ref', value: key }],
    expectedBenefit: 'CANARY_ACTION_BENEFIT_TEXT',
  };
}

function makeSuppression(id: string, targetId: string, partitionKey: string): IntelligenceSuppression {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'suppression',
    id,
    revision: 'rev-1',
    observedAt: NOW,
    expiresAt: FUTURE,
    audience: { scope: 'personal', partitionKey },
    references: [{ namespace: 'tasks', resourceType: 'task', resourceId: targetId, revision: 'rev-1' }],
    targetRefs: [{ namespace: 'tasks', resourceType: 'task', resourceId: targetId, revision: 'rev-1' }],
    reason: 'dismissed',
    until: FUTURE,
  };
}

describe('intelligenceTelemetry', () => {
  it('correlates collect, contributor, rank, and inspect spans with parent trace contexts', async () => {
    const { backend, spans, logs } = createMemoryTelemetryBackend();
    const authority = makeAuthority();
    const registry = createContributorRegistry({ generation: authority.sessionGeneration });
    const telemetry = createIntelligenceTelemetry({ backend, env: { PO_LOG_LEVEL: 'debug' } });

    registry.register({
      id: 'po-task',
      label: 'Tasks',
      version: '1.0.0',
      description: 'Task intelligence contributor.',
      families: ['signal', 'opportunity', 'suppression'],
      collect: async () => ({
        items: [
          makeSignal('sig-1', authority.partitionKey),
          makeOpportunity('opp-1', 'CANARY_SUMMARY_SECRET_PROMPT_TEXT', 'obj-1', authority.partitionKey),
          makeOpportunity('opp-2', 'CANARY_SUPPRESSED_ACTION_TEXT', 'obj-2', authority.partitionKey),
          makeSuppression('sup-2', 'opp-2', authority.partitionKey),
        ] satisfies readonly IntelligenceContribution[],
      }),
    });

    const handle: IntelligenceInspectionHandle = {
      handleId: 'handle-1',
      contributorId: 'po-task',
      namespace: 'tasks',
      operation: 'task.read',
      authorityFingerprint: authority.authorityFingerprint,
      partitionKey: authority.partitionKey,
      expiresAt: FUTURE,
      limits: { maxCalls: 1, maxBytes: 4096, timeoutMs: 500 },
    };

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => authority,
      telemetry,
      deriveInspectionHandles: () => [handle],
      executeInspection: async () => ({
        ok: true,
        handleId: handle.handleId,
        data: { body: 'CANARY_EVIDENCE_BODY_DO_NOT_LOG' },
        checkedAt: NOW,
      }),
      now: () => Date.parse(NOW),
    });

    const packet = await engine.collectPacket(
      {
        authority,
        reason: 'CANARY_PROMPT_REASON_TEXT',
        requestedAt: NOW,
      },
      { parentTraceContext: WAKE_CYCLE_TRACE },
    );

    expect(packet.degradedContributors).toEqual([]);
    expect(packet.opportunities).toHaveLength(2);
    expect(packet.inspections).toHaveLength(1);

    const inspectResult = await engine.inspectEvidence(
      handle,
      authority,
      { note: 'CANARY_INSPECT_ARG_SECRET' },
      undefined,
      { parentTraceContext: WAKE_EVALUATOR_TRACE },
    );
    expect(inspectResult.ok).toBe(true);

    await telemetry.flush();

    const collectSpan = spans.find((s) => s.name === INTELLIGENCE_SPAN_NAME.collect);
    const contributorSpan = spans.find((s) => s.name === INTELLIGENCE_SPAN_NAME.contributor);
    const rankSpan = spans.find((s) => s.name === INTELLIGENCE_SPAN_NAME.rank);
    const inspectSpan = spans.find((s) => s.name === INTELLIGENCE_SPAN_NAME.inspect);

    expect(collectSpan).toBeDefined();
    expect(collectSpan?.parent?.traceparent).toBe(WAKE_CYCLE_TRACE.traceparent);

    expect(contributorSpan).toBeDefined();
    expect(contributorSpan?.parent?.traceparent).toBe(collectSpan?.context.traceparent);
    expect(contributorSpan?.attributes['intelligence.source']).toBe('po-task');

    expect(rankSpan).toBeDefined();
    expect(rankSpan?.parent?.traceparent).toBe(WAKE_CYCLE_TRACE.traceparent);

    expect(inspectSpan).toBeDefined();
    expect(inspectSpan?.parent?.traceparent).toBe(WAKE_EVALUATOR_TRACE.traceparent);
    expect(inspectSpan?.attributes['intelligence.source']).toBe('po-task');

    const serialized = JSON.stringify({ spans, logs, metrics: telemetry.getMetricsSnapshot() });
    for (const canary of [
      'CANARY_SUMMARY_SECRET_PROMPT_TEXT',
      'CANARY_SUPPRESSED_ACTION_TEXT',
      'CANARY_FEEDBACK_REASON_PRIVATE',
      'CANARY_EVIDENCE_BODY_DO_NOT_LOG',
      'CANARY_PROMPT_REASON_TEXT',
      'CANARY_INSPECT_ARG_SECRET',
    ]) {
      expect(serialized).not.toContain(canary);
    }

    const collectLog = logs.find((l) => l.event === INTELLIGENCE_TELEMETRY_EVENT.collect);
    expect(collectLog?.attributes['intelligence.completeness_status']).toBe('complete');
    expect(collectLog?.attributes['intelligence.selected_count']).toBe(1);
    expect(collectLog?.attributes['intelligence.item_count']).toBe(4);

    const packetLog = logs.find((l) => l.event === INTELLIGENCE_TELEMETRY_EVENT.packet);
    expect(typeof packetLog?.attributes['intelligence.packet_chars']).toBe('number');
    expect(typeof packetLog?.attributes['intelligence.estimated_tokens']).toBe('number');

    const snapshot = telemetry.getMetricsSnapshot();
    expect(snapshot.collections.total).toBe(1);
    expect(snapshot.contributors.total).toBe(1);
    expect(snapshot.contributors.bySource['po-task']).toBe(1);
    expect(snapshot.contributors.outcomes.ok).toBe(1);
    expect(snapshot.rankings.total).toBe(1);
    expect(snapshot.rankings.selectedCount).toBe(2);
    expect(snapshot.packets.suppressionCount).toBe(0);
    expect(snapshot.inspections.total).toBe(1);
    expect(snapshot.inspections.outcomes.ok).toBe(1);
    expect(snapshot.packets.total).toBe(1);
    // Absent usage is never fabricated as 0.
    expect(snapshot.usage.samples).toBe(0);
    expect(snapshot.usage.inputTokens).toBeUndefined();
    expect(snapshot.usage.cost).toBeUndefined();

    engine.dispose();
    registry.dispose();
  });

  it('sanitizes unapproved contributor aliases, raw exceptions, and inspection errors', async () => {
    const { backend, spans, logs } = createMemoryTelemetryBackend();
    const authority = makeAuthority();
    const registry = createContributorRegistry({ generation: authority.sessionGeneration });
    const telemetry = createIntelligenceTelemetry({ backend, env: { PO_LOG_LEVEL: 'debug' } });
    const secretContributorId = 'alice@private.org:/Users/alice/secret.md';

    registry.register({
      id: secretContributorId,
      label: 'Secret Plugin',
      version: '1.0.0',
      description: 'Unapproved contributor.',
      families: ['signal'],
      collect: async () => {
        throw new Error('CANARY_RAW_EXCEPTION_PATH_/Users/alice/secret.md');
      },
    });

    const handle: IntelligenceInspectionHandle = {
      handleId: 'handle-bad',
      contributorId: secretContributorId,
      namespace: 'private',
      operation: 'private.read',
      authorityFingerprint: authority.authorityFingerprint,
      partitionKey: authority.partitionKey,
      expiresAt: FUTURE,
      limits: { maxCalls: 1, maxBytes: 4096, timeoutMs: 500 },
    };

    const engine = createIntelligenceEngine({
      registry,
      resolveAuthority: () => authority,
      telemetry,
      deriveInspectionHandles: () => [handle],
      executeInspection: async () => ({
        ok: false,
        handleId: handle.handleId,
        error: 'CANARY_INSPECT_EXCEPTION_DETAIL_TOKEN',
        checkedAt: NOW,
      }),
      now: () => Date.parse(NOW),
    });

    await engine.collectPacket({ authority, reason: 'test', requestedAt: NOW });
    const inspectResult = await engine.inspectEvidence(handle, authority);
    expect(inspectResult.ok).toBe(false);

    const serialized = JSON.stringify({ spans, logs, metrics: telemetry.getMetricsSnapshot() });
    expect(serialized).not.toContain('alice@private.org');
    expect(serialized).not.toContain('/Users/alice/secret.md');
    expect(serialized).not.toContain('CANARY_RAW_EXCEPTION_PATH');
    expect(serialized).not.toContain('CANARY_INSPECT_EXCEPTION_DETAIL_TOKEN');

    const snapshot = telemetry.getMetricsSnapshot();
    expect(snapshot.contributors.bySource.custom).toBe(1);
    expect(snapshot.contributors.outcomes.unavailable).toBe(1);
    expect(snapshot.inspections.bySource.custom).toBe(1);
    expect(snapshot.inspections.outcomes.error).toBe(1);

    engine.dispose();
    registry.dispose();
  });

  it('keeps absent usage undefined and sanitizes usage, enums, latency buckets, and packet tokens', async () => {
    const { backend, logs } = createMemoryTelemetryBackend();
    const telemetry = createIntelligenceTelemetry({ backend, env: { PO_LOG_LEVEL: 'debug' } });

    expect(sanitizeIntelligenceUsage(undefined)).toBeUndefined();
    expect(
      sanitizeIntelligenceUsage({
        inputTokens: -5,
        outputTokens: Number.NaN,
        totalTokens: Number.POSITIVE_INFINITY,
      }),
    ).toBeUndefined();
    expect(
      sanitizeIntelligenceUsage({
        inputTokens: 120,
        outputTokens: 30,
        cost: 0.002,
      }),
    ).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cost: 0.002,
    });

    expect(latencyBucket(5)).toBe('le_10');
    expect(latencyBucket(40)).toBe('le_50');
    expect(latencyBucket(85)).toBe('le_100');
    expect(latencyBucket(200)).toBe('le_250');
    expect(latencyBucket(450)).toBe('le_500');
    expect(latencyBucket(900)).toBe('le_1000');
    expect(latencyBucket(2000)).toBe('le_2500');
    expect(latencyBucket(4000)).toBe('gt_2500');
    expect(estimatePacketTokens(0)).toBe(0);
    expect(estimatePacketTokens(9)).toBe(3);

    expect(sanitizeSourceAlias('po-calendar', new Set(['po-calendar']))).toBe('po-calendar');
    expect(sanitizeSourceAlias('unknown-plugin-123', new Set(['po-calendar']))).toBe('custom');

    expect(classifyInspectError('authority-unavailable')).toBe('authority-unavailable');
    expect(classifyInspectError('authority-changed')).toBe('authority-changed');
    expect(classifyInspectError('cancelled')).toBe('cancelled');
    expect(classifyInspectError('handle-not-found')).toBe('handle-not-found');
    expect(classifyInspectError('inspection-executor-unavailable')).toBe('executor-unavailable');
    expect(classifyInspectError('cross-partition-access')).toBe('denied');
    expect(classifyInspectError('arbitrary secret message')).toBe('error');

    telemetry.recordDisposition({
      source: 'po-routine',
      disposition: 'act',
      retryOutcome: 'succeeded',
      usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125, cost: 0.001 },
    });
    telemetry.recordDisposition({
      source: 'po-routine',
      disposition: 'quiet',
      // No usage provided; must not affect totals or fabricate 0.
    });
    telemetry.recordDisposition({
      source: 'private-plugin',
      disposition: 'unknown-enum' as 'act',
      retryOutcome: 'bogus-retry' as 'none',
    });

    const snapshot = telemetry.getMetricsSnapshot();
    expect(snapshot.dispositions.total).toBe(3);
    expect(snapshot.dispositions.outcomes.act).toBe(1);
    expect(snapshot.dispositions.outcomes.quiet).toBe(1);
    expect(snapshot.dispositions.outcomes.error).toBe(1);
    expect(snapshot.dispositions.retries.succeeded).toBe(1);
    expect(snapshot.dispositions.retries.none).toBe(2);
    expect(snapshot.usage).toEqual({
      samples: 1,
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      cost: 0.001,
    });

    await telemetry.flush();
    const dispLogs = logs.filter((l) => l.event === INTELLIGENCE_TELEMETRY_EVENT.disposition);
    expect(dispLogs).toHaveLength(3);
    const quietLog = dispLogs.find((l) => l.attributes['intelligence.disposition_action'] === 'quiet');
    const customLog = dispLogs.find((l) => l.attributes['intelligence.source'] === 'custom');
    expect(quietLog?.attributes['intelligence.usage.input_tokens']).toBeUndefined();
    expect(customLog?.attributes['intelligence.disposition_action']).toBe('error');

    telemetry.resetMetrics();
    const reset = telemetry.getMetricsSnapshot();
    expect(reset.dispositions.total).toBe(0);
    expect(reset.usage.samples).toBe(0);
    expect(reset.usage.inputTokens).toBeUndefined();
  });

  it('forwards legacy IntelligenceTelemetryEvent emissions to the optional sink', () => {
    const emit = vi.fn();
    const telemetry = createIntelligenceTelemetry({ sink: { emit }, enableLogs: false, enableTraces: false });
    const event = {
      kind: 'collection.completed' as const,
      sessionGeneration: 'host-gen-1',
      contributorId: 'po-task',
      timestamp: NOW,
    };
    telemetry.emit(event);
    expect(emit).toHaveBeenCalledWith(event);
  });

  it('covers bounded source allowlists, cache token usage, and full metric fields', async () => {
    const { backend } = createMemoryTelemetryBackend();
    const telemetry = createIntelligenceTelemetry({
      backend,
      approvedSourceAliases: ['partner-crm', 'BAD UPPER CASE', '', 'a'.repeat(80)],
    });

    expect(telemetry.sanitizeSourceAlias('partner-crm')).toBe('partner-crm');
    expect(telemetry.sanitizeSourceAlias('BAD UPPER CASE')).toBe('custom');
    expect(telemetry.sanitizeSourceAlias('')).toBe('custom');
    expect(classifyInspectError('expired-handle')).toBe('denied');
    expect(classifyInspectError('revoked-authority')).toBe('denied');
    expect(classifyInspectError(undefined)).toBe('error');
    expect(classifyInspectError('')).toBe('error');

    telemetry.recordCollect({
      completeness: 'optional-degraded',
      outcome: 'timeout',
      durationMs: 1600,
      eligibleCount: 10,
      selectedCount: 6,
      skippedCount: 4,
      deferredCount: 2,
      degradedCount: 1,
      suppressedCount: 3,
      blockedCount: 1,
      itemCount: 12,
      timedOut: true,
    });
    telemetry.recordContributor({
      source: 'partner-crm',
      outcome: 'ok',
      durationMs: 300,
      itemCount: 4,
      blockedCount: 0,
      isDelta: true,
      payloadBytes: 512,
      renderedChars: 240,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 20,
        cacheWriteTokens: 4,
        totalTokens: 39,
        cost: 0.0005,
      },
    });
    telemetry.recordContributor({
      source: 'partner-crm',
      outcome: 'skipped',
      durationMs: 0,
      usage: { cacheReadTokens: 10, cacheWriteTokens: 2 },
    });
    telemetry.recordPacket({
      completeness: 'complete',
      packetChars: 400,
      directionCount: 1,
      signalCount: 2,
      guidanceCount: 1,
      opportunityCount: 2,
      suppressionCount: 1,
      degradedCount: 0,
      inspectionCount: 1,
    });
    telemetry.recordDisposition({
      disposition: 'defer',
      retryOutcome: 'retried',
      deferredCount: 2,
      suppressedCount: 1,
    });

    const snap = telemetry.getMetricsSnapshot();
    expect(snap.collections.timedOutCount).toBe(1);
    expect(snap.collections.deferredCount).toBe(2);
    expect(snap.contributors.bySource['partner-crm']).toBe(2);
    expect(snap.packets.estimatedTokensMax).toBe(100);
    expect(snap.usage.cacheReadTokens).toBe(30);
    expect(snap.usage.cacheWriteTokens).toBe(6);
    expect(snap.dispositions.outcomes.defer).toBe(1);
    expect(snap.dispositions.retries.retried).toBe(1);

    await telemetry.shutdown();
  });
});
