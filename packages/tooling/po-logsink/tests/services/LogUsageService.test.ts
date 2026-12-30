import { describe, expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { LogStorageService } from '../../src/services/LogStorageService';
import { LogUsageService, usageDeltas } from '../../src/services/LogUsageService';
import {
  extractAuxiliaryUsage,
  isKnownTokenUsageMetadataKey,
  normalizePrivacySafeMetrics,
} from '../../src/utils/metricNormalization';

const storageHost = createNodeLogStorageHost();

describe('LogUsageService', () => {
  it('matches raw usage across covered, boundary and dirty buckets without reading covered logs', async () => {
    const rollups = { read: false };
    const storage = new LogStorageService({ ...storageHost, rollups });
    await storage.initializeDatabase(':memory:', true);
    try {
      const width = 900000;
      const common = { level: 'info' as const, service: 'pi', workflowName: 'flow', phase: 'run', sessionId: 'same' };
      await storage.insertBatch(
        [1, width, width + 1, width + 2, width * 2, width * 3 - 1].map((ms, i) => ({
          ...common,
          timestamp: new Date(ms),
          message: 'po_codemode.member_call',
          metadata: {
            operation: 'read',
            outcome: ['blocked', 'ok', 'ok', 'pending', 'error', 'other'][i],
            warning_count: 2,
          },
        })),
      );
      await storage.insertBatch([
        {
          ...common,
          timestamp: new Date(width),
          sessionId: 'other',
          message: 'po_codemode.member_call',
          metadata: { operation: 'read' },
        },
        { ...common, timestamp: new Date(width), message: 'po.tool_result' },
        { ...common, timestamp: new Date(width), message: 'po_codemode.skill_load', metadata: { skill: 'guide' } },
        {
          ...common,
          timestamp: new Date(width),
          phase: 'skip',
          message: 'po.tool_result',
          metadata: { tool_name: 'skip' },
        },
      ]);
      const service = new LogUsageService(storage);
      const db = storage.getSqliteClient();
      const prepare = vi.spyOn(db, 'prepare');
      let dirty = false;
      for (const start of [0, 1, 0]) {
        const filters = {
          startTime: new Date(start),
          endTime: new Date(width * 3 - 1 - start),
          service: ['pi'],
          workflowName: 'flow',
          phase: 'run',
        };
        rollups.read = false;
        const raw = await service.getUsage(filters);
        expect(raw.items[0]).toMatchObject({ sessions: 2, calls: start ? 6 : 7 });
        rollups.read = true;
        prepare.mockClear();
        expect(await service.getUsage(filters)).toEqual(raw);
        const sql = prepare.mock.calls.map(([q]) => q).join(' ');
        expect(sql).toContain('FROM log_usage_15m');
        expect(sql.includes('FROM logs ')).toBe(Boolean(start || dirty));
        if (start) {
          db.exec('UPDATE log_rollup_coverage SET dirty=1 WHERE granularity=15 AND bucket_start=0');
          dirty = true;
        }
      }
    } finally {
      await storage.disconnect();
    }
  });

  it('folds only usage events into additive counters and compact filter dimensions', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      const log = await storage.insertLog({
        service: 'pi',
        level: 'info',
        message: 'po_codemode.member_call',
        sessionId: 's',
        workflowRunId: 'run',
        phase: 'phase',
        metadata: { operation: ' files.read ', outcome: 'ok', warning_count: 3, input: 'SECRET' },
      });
      expect(usageDeltas(log)).toEqual([
        {
          table: 'log_usage_15m',
          keys: {
            session_id: 's',
            usage_type: 'codemode',
            item_name: 'files.read',
            package_name: '',
            dims_key: JSON.stringify(['pi', 'run', null, null, null, null, null, null, null, 'phase']),
          },
          counters: {
            calls: 1,
            successes: 1,
            failures: 0,
            blocked: 0,
            pending: 0,
            recovered: 1,
            warnings: 3,
            unknown: 0,
          },
        },
      ]);
      expect(usageDeltas({ ...log, signalType: 'span' })).toEqual([]);
      expect(usageDeltas({ ...log, message: 'po_wake.evaluator' })).toEqual([]);
      expect(usageDeltas({ ...log, metadata: null, sessionId: null })).toMatchObject([
        { keys: { session_id: '', item_name: '' }, counters: { calls: 1, unknown: 1 } },
      ]);
      expect(
        usageDeltas({ ...log, metadata: { operation: 'files.read', outcome: 'blocked', warning_count: 3 } }),
      ).toMatchObject([{ counters: { blocked: 1, failures: 0, warnings: 0, recovered: 0 } }]);
      expect(
        usageDeltas({ ...log, message: 'po.child.tool_result', level: 'fatal', metadata: { tool_name: 'bash' } }),
      ).toMatchObject([{ keys: { usage_type: 'tool', item_name: 'bash' }, counters: { failures: 1 } }]);
      expect(usageDeltas({ ...log, message: 'po_codemode.skill_load', metadata: { skill: 'guide' } })).toMatchObject([
        { keys: { usage_type: 'skill', item_name: 'guide' }, counters: { successes: 1 } },
      ]);
    } finally {
      await storage.disconnect();
    }
  });

  it('aggregates tools, code-mode member calls, and skill loads while excluding spans and payloads', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch([
        {
          timestamp: new Date('2026-01-01T10:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-1',
          message: 'po.tool_result',
          metadata: { 'tool.name': 'bash', 'tool.result.error': false, 'tool.input': 'SECRET_INPUT' },
        },
        {
          timestamp: new Date('2026-01-01T11:00:00Z'),
          level: 'error',
          service: 'pi',
          sessionId: 'sess-2',
          message: 'po.child.tool_result',
          metadata: { tool_name: 'bash', success: false, 'tool.result': 'SECRET_OUTPUT' },
        },
        {
          // Span copy must be ignored so counts are never doubled.
          timestamp: new Date('2026-01-01T11:01:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-2',
          signalType: 'span',
          message: 'po.tool_result',
          metadata: { 'tool.name': 'bash', 'tool.result.error': false },
        },
        {
          timestamp: new Date('2026-01-01T12:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-1',
          message: 'po_codemode.member_call',
          metadata: { operation: 'files.read', outcome: 'ok', warning_count: 3 },
        },
        {
          timestamp: new Date('2026-01-01T12:05:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-1',
          message: 'po_codemode.member_call',
          metadata: { operation: 'files.read', outcome: 'pending' },
        },
        {
          timestamp: new Date('2026-01-01T12:10:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-2',
          message: 'po_codemode.member_call',
          metadata: { operation: 'files.read', outcome: 'error', warning_count: 6, code: 'member/internal_error' },
        },
        {
          timestamp: new Date('2026-01-01T12:15:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-2',
          message: 'po_codemode.member_call',
          metadata: { operation: 'files.read', outcome: 'blocked', code: 'hook/blocked' },
        },
        {
          timestamp: new Date('2026-01-01T13:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-1',
          message: 'po_codemode.skill_load',
          metadata: { skill: 'codemode-how-to-logsink' },
        },
        {
          timestamp: new Date('2026-01-01T13:30:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'sess-3',
          message: 'po_codemode.skill_load',
          metadata: { skill: 'codemode-how-to-logsink' },
        },
      ]);

      const page = await new LogUsageService(storage).getUsage({}, { limit: 1, offset: 1 });
      expect(page.items[0]?.memberReliability).toBeUndefined();
      expect(page.totals.memberReliability).toMatchObject({ errors: 1, recoveredCalls: 1 });
      const report = await new LogUsageService(storage).getUsage();
      expect(report.coverage).toEqual({
        databaseAvailable: true,
        inventoryAvailable: false,
        inventoryReady: null,
        observedEvents: { tool: 2, codemode: 4, skill: 2 },
      });
      expect(report.totals).toEqual({
        items: 3,
        inventoryItems: 0,
        observedItems: 3,
        unknownUsageItems: 0,
        totalCalls: 8,
        totalFailures: 3,
        memberReliability: {
          succeeded: 1,
          errors: 1,
          blocked: 1,
          pending: 1,
          unknown: 0,
          recoveredCalls: 1,
          warnings: 3,
        },
      });
      expect(report.items).toEqual([
        {
          id: 'codemode:files.read',
          type: 'codemode',
          name: 'files.read',
          package: null,
          inInventory: null,
          active: null,
          usageStatus: 'observed',
          calls: 4,
          sessions: 2,
          failures: 2,
          memberReliability: {
            succeeded: 1,
            errors: 1,
            blocked: 1,
            pending: 1,
            unknown: 0,
            recoveredCalls: 1,
            warnings: 3,
          },
          lastUsed: '2026-01-01T12:15:00.000Z',
        },
        {
          id: 'tool:bash',
          type: 'tool',
          name: 'bash',
          package: null,
          inInventory: null,
          active: null,
          usageStatus: 'observed',
          calls: 2,
          sessions: 2,
          failures: 1,
          lastUsed: '2026-01-01T11:00:00.000Z',
        },
        {
          id: 'skill:codemode-how-to-logsink',
          type: 'skill',
          name: 'codemode-how-to-logsink',
          package: null,
          inInventory: null,
          active: null,
          usageStatus: 'observed',
          calls: 2,
          sessions: 2,
          // Contract records successful skill loads only; failures are unknown.
          failures: null,
          lastUsed: '2026-01-01T13:30:00.000Z',
        },
      ]);
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain('SECRET_INPUT');
      expect(serialized).not.toContain('SECRET_OUTPUT');
    } finally {
      await storage.disconnect();
    }
  });

  it('supports type, time, and package filters plus deterministic sorting and pagination', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch([
        {
          timestamp: new Date('2026-01-01T00:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 's1',
          message: 'po.tool_result',
          metadata: { 'tool.name': 'zeta' },
        },
        {
          timestamp: new Date('2026-01-02T00:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 's1',
          message: 'po.tool_result',
          metadata: { 'tool.name': 'alpha' },
        },
        {
          timestamp: new Date('2026-01-03T00:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 's2',
          message: 'po_codemode.member_call',
          metadata: { operation: 'demo.run', outcome: 'ok' },
        },
        {
          timestamp: new Date('2026-01-03T01:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 's2',
          message: 'po_codemode.skill_load',
          metadata: { skill: 'demo-skill' },
        },
      ]);
      const service = new LogUsageService(storage);

      // Unknown packages must never falsely match a package filter.
      const pkgFiltered = await service.getUsage({ package: '@agimon-ai/po-log' });
      expect(pkgFiltered.items).toEqual([]);
      expect(pkgFiltered.totals.items).toBe(0);

      // Time + type filter + observedEvents preserved.
      const windowFiltered = await service.getUsage({
        startTime: new Date('2026-01-02T00:00:00Z'),
        endTime: new Date('2026-01-03T00:30:00Z'),
        type: ['tool', 'codemode'],
      });
      expect(windowFiltered.items.map((i) => i.id)).toEqual(['tool:alpha', 'codemode:demo.run']);
      expect(windowFiltered.coverage.observedEvents).toEqual({ tool: 1, codemode: 1, skill: 0 });

      // Failures sort puts null skill failures last regardless of asc/desc.
      const ascFailures = await service.getUsage({}, { sort: 'failures', order: 'asc' });
      expect(ascFailures.items.at(-1)?.type).toBe('skill');
      const descFailures = await service.getUsage({}, { sort: 'failures', order: 'desc' });
      expect(descFailures.items.at(-1)?.type).toBe('skill');

      // Pagination.
      const page1 = await service.getUsage({}, { sort: 'name', order: 'asc', limit: 2, offset: 0 });
      expect(page1.items.map((i) => i.name)).toEqual(['alpha', 'demo-skill']);
      expect(page1.pagination).toEqual({ offset: 0, limit: 2, hasMore: true, nextOffset: 2 });
      const page2 = await service.getUsage({}, { sort: 'name', order: 'asc', limit: 2, offset: 2 });
      expect(page2.items.map((i) => i.name)).toEqual(['demo.run', 'zeta']);
      expect(page2.pagination).toEqual({ offset: 2, limit: 2, hasMore: false, nextOffset: null });
    } finally {
      await storage.disconnect();
    }
  });

  it('correlates auxiliary usage with authoritative records without double counting or fabricating zeros', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch([
        // Group 1 (eval-1): 2 authoritative turns + 1 duplicate turn + 1 span copy + 1 matching evaluator summary
        {
          timestamp: new Date('2026-02-01T10:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'fork-1',
          traceId: 'trace-1',
          message: 'po.turn.finished',
          metadata: {
            'wake.evaluation_id': 'eval-1',
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 40,
            'gen_ai.usage.cache_read_tokens': 20,
            'gen_ai.usage.cache_write_tokens': 5,
            'gen_ai.usage.total_tokens': 165,
            'gen_ai.usage.cost': 0.01,
            'gen_ai.response.finish_reasons': 'stop',
          },
        },
        {
          // Duplicate of turn 0 must be deduplicated.
          timestamp: new Date('2026-02-01T10:00:01Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'fork-1',
          traceId: 'trace-1',
          message: 'po.turn.finished',
          metadata: {
            'wake.evaluation_id': 'eval-1',
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 40,
            'gen_ai.usage.total_tokens': 165,
            'gen_ai.usage.cost': 0.01,
          },
        },
        {
          // Span copy must be ignored completely.
          timestamp: new Date('2026-02-01T10:00:02Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'fork-1',
          traceId: 'trace-1',
          signalType: 'span',
          message: 'po.turn.finished',
          metadata: {
            'wake.evaluation_id': 'eval-1',
            'gen_ai.usage.input_tokens': 999,
            'gen_ai.usage.total_tokens': 999,
          },
        },
        {
          timestamp: new Date('2026-02-01T10:00:03Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'fork-1',
          traceId: 'trace-1',
          message: 'po.turn.finished',
          metadata: {
            'wake.evaluation_id': 'eval-1',
            'po.turn.index': 1,
            'gen_ai.usage.input_tokens': 50,
            'gen_ai.usage.output_tokens': 10,
            'gen_ai.usage.cache_read_tokens': 10,
            'gen_ai.usage.cache_write_tokens': 0,
            'gen_ai.usage.total_tokens': 70,
            'gen_ai.usage.cost': 0.005,
          },
        },
        {
          // Evaluator summary matches authoritative sum; must NOT be added on top.
          timestamp: new Date('2026-02-01T10:00:04Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'fork-1',
          traceId: 'trace-1',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-1',
            'wake.kind': 'scheduled',
            'wake.outcome': 'act',
            'wake.duration_ms': 420,
            'wake.turns_used': 2,
            'wake.usage.input_tokens': 150,
            'wake.usage.output_tokens': 50,
            'wake.usage.cache_read_tokens': 30,
            'wake.usage.cache_write_tokens': 5,
            'wake.usage.total_tokens': 235,
            'wake.usage.cost': 0.015,
            prompt: 'CANARY_PROMPT_SECRET',
            thought: 'CANARY_THOUGHT_SECRET',
            action: 'CANARY_ACTION_SECRET',
            evidence: 'CANARY_EVIDENCE_SECRET',
            feedback: 'CANARY_FEEDBACK_SECRET',
            email: 'owner@example.com',
            path: '/Users/alice/private/note.md',
          },
        },
        // Group 2 (eval-2): evaluator-only record with partial usage (no cost, no cache)
        {
          timestamp: new Date('2026-02-01T10:05:00Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'fork-2',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-2',
            'wake.outcome': 'noop',
            'wake.usage.input_tokens': 80,
            'wake.usage.output_tokens': 20,
            'wake.usage.total_tokens': 100,
          },
        },
        // Group 3 (eval-3): timeout with NO usage fields -> must remain null, never 0
        {
          timestamp: new Date('2026-02-01T10:10:00Z'),
          level: 'warn',
          service: 'po-wake',
          sessionId: 'fork-3',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-3',
            'wake.outcome': 'timeout',
            'wake.duration_ms': 1000,
          },
        },
        // Group 4 (eval-4): authoritative vs evaluator mismatch detected without double counting
        {
          timestamp: new Date('2026-02-01T10:15:00Z'),
          level: 'info',
          service: 'model-proxy',
          sessionId: 'fork-4',
          message: 'model_proxy.llm_usage',
          metadata: {
            'wake.evaluation_id': 'eval-4',
            'gen_ai.usage.input_tokens': 120,
            'gen_ai.usage.output_tokens': 30,
            'gen_ai.usage.total_tokens': 150,
          },
        },
        {
          timestamp: new Date('2026-02-01T10:15:01Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'fork-4',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-4',
            'wake.usage.input_tokens': 100,
            'wake.usage.output_tokens': 30,
            'wake.usage.total_tokens': 130,
          },
        },
      ]);

      const report = await new LogUsageService(storage).getAuxiliaryUsage();
      expect(report.reconciliation).toEqual({
        groups: 4,
        authoritativeGroups: 2,
        evaluatorOnlyGroups: 1,
        unavailableGroups: 1,
        reconciledGroups: 2,
        mismatchedGroups: 1,
        ignoredEvaluatorDuplicates: 2,
        deduplicatedAuthoritativeRecords: 1,
        excludedSpanRecords: 1,
      });

      // Totals reconcile exactly:
      // eval-1 (auth): 150/50/30/5/null/235/0.015
      // eval-2 (eval): 80/20/null/null/null/100/null
      // eval-3 (none): all null
      // eval-4 (auth): 120/30/null/null/null/150/null
      expect(report.totals).toEqual({
        inputTokens: 350,
        outputTokens: 100,
        cacheReadTokens: 30,
        cacheWriteTokens: 5,
        reasoningOutputTokens: null,
        totalTokens: 485,
        cost: 0.015,
      });

      const byKey = new Map(report.groups.map((group) => [group.correlationKey, group]));

      const eval1 = byKey.get('eval-1');
      expect(eval1?.source).toBe('authoritative');
      expect(eval1?.reconciliation.matched).toBe(true);
      expect(eval1?.reconciliation.hasMismatch).toBe(false);
      expect(eval1?.reconciliation.ignoredEvaluatorDuplicates).toBe(1);
      expect(eval1?.reconciliation.deduplicatedAuthoritativeRecords).toBe(1);
      expect(eval1?.metrics['wake.outcome']).toBe('act');
      expect(eval1?.metrics['wake.turns_used']).toBe(2);

      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain('CANARY_PROMPT_SECRET');
      expect(serialized).not.toContain('CANARY_THOUGHT_SECRET');
      expect(serialized).not.toContain('CANARY_ACTION_SECRET');
      expect(serialized).not.toContain('CANARY_EVIDENCE_SECRET');
      expect(serialized).not.toContain('CANARY_FEEDBACK_SECRET');
      expect(serialized).not.toContain('owner@example.com');
      expect(serialized).not.toContain('/Users/alice/private/note.md');

      const eval2 = byKey.get('eval-2');
      expect(eval2?.source).toBe('evaluator');
      expect(eval2?.usage.cost).toBeNull();
      expect(eval2?.usage.cacheReadTokens).toBeNull();

      const eval3 = byKey.get('eval-3');
      expect(eval3?.source).toBe('unavailable');
      expect(eval3?.usage).toEqual({
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningOutputTokens: null,
        totalTokens: null,
        cost: null,
      });

      const eval4 = byKey.get('eval-4');
      expect(eval4?.source).toBe('authoritative');
      expect(eval4?.reconciliation.hasMismatch).toBe(true);
      expect(eval4?.reconciliation.delta?.inputTokens).toBe(20);
      expect(eval4?.reconciliation.delta?.totalTokens).toBe(20);
    } finally {
      await storage.disconnect();
    }
  });

  it('normalizes privacy-safe metrics and recognizes wake usage metadata keys', () => {
    expect(isKnownTokenUsageMetadataKey('wake.usage.input_tokens')).toBe(true);
    expect(isKnownTokenUsageMetadataKey('wake.usage.cache_read_tokens')).toBe(true);
    expect(isKnownTokenUsageMetadataKey('wake.usage.cache_write_tokens')).toBe(true);
    expect(isKnownTokenUsageMetadataKey('wake.usage.total_tokens')).toBe(true);
    expect(isKnownTokenUsageMetadataKey('wake.usage.cost')).toBe(true);

    expect(extractAuxiliaryUsage({ 'wake.outcome': 'timeout' })).toBeNull();
    expect(extractAuxiliaryUsage({ 'wake.usage.input_tokens': 42 })).toEqual({
      inputTokens: 42,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningOutputTokens: null,
      totalTokens: null,
      cost: null,
    });

    const normalized = normalizePrivacySafeMetrics({
      'wake.outcome': 'act',
      'wake.reason': '/Users/secret/path',
      'intelligence.contributor': 'po-task',
      'intelligence.eligible_count': 5,
      'intelligence.selected_count': 2,
      'intelligence.deferred_count': 1,
      'intelligence.degraded_count': 1,
      'intelligence.suppressed_count': 1,
      'intelligence.packet_chars': 1200,
      'intelligence.est_tokens': 300,
      'intelligence.latency_ms': 42,
      'intelligence.degraded': true,
      disposition: 'owner@example.com',
      'retry.outcome': 'succeeded',
      prompt: 'SECRET_PROMPT',
      thought: 'SECRET_THOUGHT',
      action: 'SECRET_ACTION',
      evidence: 'SECRET_EVIDENCE',
      feedback: 'SECRET_FEEDBACK',
      exception: 'SECRET_STACK',
    });

    expect(normalized).toEqual({
      'wake.outcome': 'act',
      'intelligence.contributor': 'po-task',
      'intelligence.eligible_count': 5,
      'intelligence.selected_count': 2,
      'intelligence.deferred_count': 1,
      'intelligence.degraded_count': 1,
      'intelligence.suppressed_count': 1,
      'intelligence.packet_chars': 1200,
      'intelligence.est_tokens': 300,
      'intelligence.latency_ms': 42,
      'intelligence.degraded': true,
      'retry.outcome': 'succeeded',
    });
  });

  it('excludes unrelated main turns and avoids conflating multiple evaluations in one session', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch([
        // Unrelated main-session turn with no evaluation ID and no trace ID must be excluded.
        {
          timestamp: new Date('2026-02-02T10:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'session-shared',
          message: 'po.turn.finished',
          metadata: {
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 5000,
            'gen_ai.usage.output_tokens': 1000,
            'gen_ai.usage.total_tokens': 6000,
            'gen_ai.usage.cost': 0.5,
          },
        },
        // Unrelated main-session turn with its own trace_id (no matching evaluator) must be excluded.
        {
          timestamp: new Date('2026-02-02T10:00:01Z'),
          level: 'info',
          service: 'model-proxy',
          sessionId: 'session-shared',
          traceId: 'main-turn-trace',
          message: 'model_proxy.llm_usage',
          metadata: {
            'gen_ai.usage.input_tokens': 4000,
            'gen_ai.usage.total_tokens': 4000,
          },
        },
        // Unscoped authoritative row with no session/trace/eval ID must be excluded.
        {
          timestamp: new Date('2026-02-02T10:00:02Z'),
          level: 'info',
          service: 'codex',
          message: 'codex.llm_usage',
          metadata: {
            'gen_ai.usage.input_tokens': 3000,
            'gen_ai.usage.total_tokens': 3000,
          },
        },
        // Two distinct evaluations in the same session with explicit IDs.
        {
          timestamp: new Date('2026-02-02T10:01:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'session-shared',
          traceId: 'trace-eval-a',
          message: 'po.turn.finished',
          metadata: {
            'wake.evaluation_id': 'eval-a',
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.total_tokens': 100,
          },
        },
        {
          timestamp: new Date('2026-02-02T10:01:01Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-shared',
          traceId: 'trace-eval-a',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-a',
            'wake.usage.input_tokens': 100,
            'wake.usage.total_tokens': 100,
          },
        },
        // Authoritative row carrying only trace_id matching eval-b evaluator joins eval-b unambiguously.
        {
          timestamp: new Date('2026-02-02T10:02:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'session-shared',
          traceId: 'trace-eval-b',
          message: 'po.turn.finished',
          metadata: {
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 60,
            'gen_ai.usage.total_tokens': 60,
          },
        },
        {
          timestamp: new Date('2026-02-02T10:02:01Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-shared',
          traceId: 'trace-eval-b',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-b',
            'wake.usage.input_tokens': 60,
            'wake.usage.total_tokens': 60,
          },
        },
        // Two evaluator rows in the same session missing BOTH evaluation ID and trace ID must stay separate.
        {
          timestamp: new Date('2026-02-02T10:03:00Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-shared',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.usage.input_tokens': 20,
            'wake.usage.total_tokens': 20,
          },
        },
        {
          timestamp: new Date('2026-02-02T10:04:00Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-shared',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.usage.input_tokens': 30,
            'wake.usage.total_tokens': 30,
          },
        },
      ]);

      const report = await new LogUsageService(storage).getAuxiliaryUsage();
      expect(report.reconciliation).toEqual({
        groups: 4,
        authoritativeGroups: 2,
        evaluatorOnlyGroups: 2,
        unavailableGroups: 0,
        reconciledGroups: 2,
        mismatchedGroups: 0,
        ignoredEvaluatorDuplicates: 2,
        deduplicatedAuthoritativeRecords: 0,
        excludedSpanRecords: 0,
      });

      // Only eval-a (100) + eval-b (60) + isolated missing-id evaluators (20 + 30) = 210.
      // Unrelated main turns (5000, 4000, 3000) are excluded.
      expect(report.totals.inputTokens).toBe(210);
      expect(report.totals.totalTokens).toBe(210);
      expect(report.totals.cost).toBeNull();

      const byKey = new Map(report.groups.map((group) => [group.correlationKey, group]));
      expect(byKey.has('session-shared')).toBe(false);
      expect(byKey.has('main-turn-trace')).toBe(false);
      expect(byKey.get('eval-a')?.reconciliation.matched).toBe(true);
      expect(byKey.get('eval-b')?.reconciliation.matched).toBe(true);
      expect(byKey.get('eval-b')?.usage.totalTokens).toBe(60);
    } finally {
      await storage.disconnect();
    }
  });

  it('prevents cross-session collisions on evaluation IDs, trace IDs, and ambiguous trace links', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch([
        // Same wake.evaluation_id and same po.turn.index in two distinct sessions must NOT merge or dedupe.
        {
          timestamp: new Date('2026-02-02T11:00:00Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'session-a',
          message: 'po.turn.finished',
          metadata: {
            'wake.evaluation_id': 'eval-shared',
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 110,
            'gen_ai.usage.total_tokens': 110,
          },
        },
        {
          timestamp: new Date('2026-02-02T11:00:01Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-a',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-shared',
            'wake.usage.input_tokens': 110,
            'wake.usage.total_tokens': 110,
          },
        },
        {
          timestamp: new Date('2026-02-02T11:00:02Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'session-b',
          message: 'po.turn.finished',
          metadata: {
            'wake.evaluation_id': 'eval-shared',
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 220,
            'gen_ai.usage.total_tokens': 220,
          },
        },
        {
          timestamp: new Date('2026-02-02T11:00:03Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-b',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-shared',
            'wake.usage.input_tokens': 220,
            'wake.usage.total_tokens': 220,
          },
        },
        // Missing session_id row during cross-session eval-shared collision stays isolated.
        {
          timestamp: new Date('2026-02-02T11:00:04Z'),
          level: 'info',
          service: 'model-proxy',
          message: 'model_proxy.llm_usage',
          metadata: {
            'wake.evaluation_id': 'eval-shared',
            'gen_ai.usage.input_tokens': 15,
            'gen_ai.usage.total_tokens': 15,
          },
        },
        // Cross-session trace_id collision: evaluator in session-a, unrelated turn in session-b.
        {
          timestamp: new Date('2026-02-02T11:01:00Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-a',
          traceId: 'trace-shared',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.usage.input_tokens': 40,
            'wake.usage.total_tokens': 40,
          },
        },
        {
          timestamp: new Date('2026-02-02T11:01:01Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'session-b',
          traceId: 'trace-shared',
          message: 'po.turn.finished',
          metadata: {
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 999,
            'gen_ai.usage.total_tokens': 999,
          },
        },
        // Ambiguous trace shared by two different evaluations in one session excludes trace-only authoritative row.
        {
          timestamp: new Date('2026-02-02T11:02:00Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-c',
          traceId: 'trace-ambiguous',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-c1',
            'wake.usage.input_tokens': 50,
            'wake.usage.total_tokens': 50,
          },
        },
        {
          timestamp: new Date('2026-02-02T11:02:01Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-c',
          traceId: 'trace-ambiguous',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'eval-c2',
            'wake.usage.input_tokens': 70,
            'wake.usage.total_tokens': 70,
          },
        },
        {
          timestamp: new Date('2026-02-02T11:02:02Z'),
          level: 'info',
          service: 'pi',
          sessionId: 'session-c',
          traceId: 'trace-ambiguous',
          message: 'po.turn.finished',
          metadata: {
            'po.turn.index': 0,
            'gen_ai.usage.input_tokens': 888,
            'gen_ai.usage.total_tokens': 888,
          },
        },
      ]);

      const report = await new LogUsageService(storage).getAuxiliaryUsage();
      const byKey = new Map(report.groups.map((group) => [group.correlationKey, group]));

      expect(byKey.get('session-a::eval-shared')?.usage.totalTokens).toBe(110);
      expect(byKey.get('session-a::eval-shared')?.reconciliation.matched).toBe(true);
      expect(byKey.get('session-a::eval-shared')?.reconciliation.deduplicatedAuthoritativeRecords).toBe(0);

      expect(byKey.get('session-b::eval-shared')?.usage.totalTokens).toBe(220);
      expect(byKey.get('session-b::eval-shared')?.reconciliation.matched).toBe(true);
      expect(byKey.get('session-b::eval-shared')?.reconciliation.deduplicatedAuthoritativeRecords).toBe(0);

      expect(byKey.get('unscoped::eval-shared')?.usage.totalTokens).toBe(15);
      expect(byKey.get('trace-shared')?.source).toBe('evaluator');
      expect(byKey.get('trace-shared')?.usage.totalTokens).toBe(40);
      expect(byKey.get('eval-c1')?.source).toBe('evaluator');
      expect(byKey.get('eval-c2')?.source).toBe('evaluator');

      // 110 + 220 + 15 + 40 + 50 + 70 = 505 (999 and 888 excluded).
      expect(report.totals.totalTokens).toBe(505);
      expect(report.reconciliation.deduplicatedAuthoritativeRecords).toBe(0);
    } finally {
      await storage.disconnect();
    }
  });

  it('reconciles authoritative ephemeral_fork.llm_usage with po_wake.evaluator across same-span turns without double counting', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    try {
      await storage.insertBatch([
        {
          timestamp: new Date('2026-02-02T12:00:00Z'),
          level: 'info',
          service: 'po-core',
          sessionId: 'session-fork-1',
          traceId: 'trace-fork-1',
          spanId: 'span-shared-fork',
          message: 'ephemeral_fork.llm_usage',
          metadata: {
            'wake.evaluation_id': 'id_deadbeef',
            'request.id': 'id_00000001',
            'po.turn.index': 1,
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 25,
            'gen_ai.usage.total_tokens': 125,
            'gen_ai.usage.cost': 0.002,
          },
        },
        // Duplicate delivery of turn 1 must be deduplicated.
        {
          timestamp: new Date('2026-02-02T12:00:01Z'),
          level: 'info',
          service: 'po-core',
          sessionId: 'session-fork-1',
          traceId: 'trace-fork-1',
          spanId: 'span-shared-fork',
          message: 'ephemeral_fork.llm_usage',
          metadata: {
            'wake.evaluation_id': 'id_deadbeef',
            'request.id': 'id_00000001',
            'po.turn.index': 1,
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 25,
            'gen_ai.usage.total_tokens': 125,
            'gen_ai.usage.cost': 0.002,
          },
        },
        // Distinct turn 2 sharing the exact same spanId must be summed, not dropped.
        {
          timestamp: new Date('2026-02-02T12:00:02Z'),
          level: 'info',
          service: 'po-core',
          sessionId: 'session-fork-1',
          traceId: 'trace-fork-1',
          spanId: 'span-shared-fork',
          message: 'ephemeral_fork.llm_usage',
          metadata: {
            'wake.evaluation_id': 'id_deadbeef',
            'request.id': 'id_00000002',
            'po.turn.index': 2,
            'gen_ai.usage.input_tokens': 60,
            'gen_ai.usage.output_tokens': 15,
            'gen_ai.usage.total_tokens': 75,
            'gen_ai.usage.cost': 0.001,
          },
        },
        // Evaluator summary for the same opaque wake.evaluation_id reconciles cleanly.
        {
          timestamp: new Date('2026-02-02T12:00:03Z'),
          level: 'info',
          service: 'po-wake',
          sessionId: 'session-fork-1',
          traceId: 'trace-fork-1',
          spanId: 'span-eval-summary',
          message: 'po_wake.evaluator',
          metadata: {
            'wake.evaluation_id': 'id_deadbeef',
            'wake.usage.input_tokens': 160,
            'wake.usage.output_tokens': 40,
            'wake.usage.total_tokens': 200,
            'wake.usage.cost': 0.003,
          },
        },
        // Uncorrelated fork usage with only sessionId must never join the evaluation group.
        {
          timestamp: new Date('2026-02-02T12:00:04Z'),
          level: 'info',
          service: 'po-core',
          sessionId: 'session-fork-1',
          traceId: 'trace-unrelated',
          message: 'ephemeral_fork.llm_usage',
          metadata: {
            'po.turn.index': 1,
            'gen_ai.usage.input_tokens': 500,
            'gen_ai.usage.total_tokens': 500,
          },
        },
      ]);

      const report = await new LogUsageService(storage).getAuxiliaryUsage();
      expect(report.groups).toHaveLength(1);
      const group = report.groups[0]!;
      expect(group.correlationKey).toBe('id_deadbeef');
      expect(group.source).toBe('authoritative');
      expect(group.usage.inputTokens).toBe(160);
      expect(group.usage.outputTokens).toBe(40);
      expect(group.usage.totalTokens).toBe(200);
      expect(group.usage.cost).toBeCloseTo(0.003);
      expect(group.reconciliation.authoritativeRecords).toBe(2);
      expect(group.reconciliation.deduplicatedAuthoritativeRecords).toBe(1);
      expect(group.reconciliation.ignoredEvaluatorDuplicates).toBe(1);
      expect(group.reconciliation.matched).toBe(true);
      expect(group.reconciliation.hasMismatch).toBe(false);
      expect(report.totals.totalTokens).toBe(200);
    } finally {
      await storage.disconnect();
    }
  });
});
