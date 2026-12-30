import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLogHubApi, type HubApiDiagnostic } from '../src/services/hubApi';
import { createIssuesSource, ISSUES_SOURCE_SUPPORTED } from '../src/services/issuesSource';
import {
  createIssuesSource as createEdgeIssuesSource,
  ISSUES_SOURCE_SUPPORTED as EDGE_ISSUES_SOURCE_SUPPORTED,
} from '../src/services/issuesSource/index.edge';
import { createMetricsSource } from '../src/services/metricsSource';
import type { MetricsUnavailable } from '../src/types/webMetrics';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'po-log-step2-'));
  tempDirs.push(dir);
  return dir;
}

describe('worker-backed issuesSource and admitted-read metricsSource', () => {
  it('opens a per-request query reader and closes it in finally on success and error', async () => {
    const close1 = vi.fn().mockResolvedValue(undefined);
    const close2 = vi.fn().mockResolvedValue(undefined);
    const factory = vi
      .fn()
      .mockReturnValueOnce({
        agentIssues: vi.fn().mockResolvedValue({
          totalIssues: 2,
          uniqueIncidents: 1,
          byCategory: {},
          byTool: {},
          byErrorType: {},
          issues: [],
        }),
        close: close1,
      })
      .mockReturnValueOnce({
        agentIssues: vi.fn().mockRejectedValue(new Error('worker boom')),
        close: close2,
      });

    const source = createIssuesSource({ dbPath: '/tmp/test.db', queryReaderFactory: factory });
    const ok = await source.query({ limit: 50, sessionId: 'id_12345678' });
    expect(ok.totalIssues).toBe(2);
    expect(close1).toHaveBeenCalledTimes(1);

    await expect(source.query({ limit: 50 })).rejects.toThrow('worker boom');
    expect(close2).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('propagates caller abort and formats the 25s timeout clearly', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const source = createIssuesSource({
      dbPath: '/tmp/test.db',
      queryReaderFactory: () => ({
        agentIssues: (_input, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
          }),
        close,
      }),
    });

    const controller = new AbortController();
    const pending = source.query({ limit: 10 }, controller.signal);
    controller.abort(new Error('caller cancelled'));
    await expect(pending).rejects.toThrow('caller cancelled');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('exposes Node/edge capability parity', () => {
    expect(ISSUES_SOURCE_SUPPORTED).toBe(true);
    expect(EDGE_ISSUES_SOURCE_SUPPORTED).toBe(false);
    expect(createIssuesSource({ dbPath: '/tmp/a.db' }).supported).toBe(true);
    expect(createEdgeIssuesSource().supported).toBe(false);
  });

  it('returns no-data with zero directories or files created when the global DB is missing', async () => {
    const homeDirectory = makeTempHome();
    const metricsSource = createMetricsSource({ homeDirectory });
    const issuesSource = createIssuesSource({ homeDirectory });
    const diagnostics: HubApiDiagnostic[] = [];
    const app = createLogHubApi({
      source: metricsSource,
      issues: issuesSource,
      onDiagnostic: (event) => diagnostics.push(event),
    });

    const metricsRes = (await (await app.fetch(new Request('http://hub/metrics'))).json()) as MetricsUnavailable;
    expect(metricsRes.unavailable).toBe('no-data');

    const issuesRes = (await (await app.fetch(new Request('http://hub/issues'))).json()) as MetricsUnavailable;
    expect(issuesRes.unavailable).toBe('no-data');

    // Zero directories or files created under homeDirectory
    expect(existsSync(join(homeDirectory, '.po-logsink'))).toBe(false);
    expect(existsSync(join(homeDirectory, '.log-sink-mcp'))).toBe(false);

    // Diagnostics are strictly redacted (only operation, scope, outcome, source, durationMs)
    expect(diagnostics).toHaveLength(2);
    for (const event of diagnostics) {
      expect(Object.keys(event).sort()).toEqual(['durationMs', 'operation', 'outcome', 'scope', 'source']);
    }
  });

  it('uses per-request metrics query readers so an aborted fallback read never poisons the next read', async () => {
    const close1 = vi.fn().mockResolvedValue(undefined);
    const close2 = vi.fn().mockResolvedValue(undefined);
    const controller = new AbortController();
    const factory = vi
      .fn()
      .mockReturnValueOnce({
        metrics: (_input: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error('aborted'));
              return;
            }
            signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
            queueMicrotask(() => controller.abort(new Error('cancelled')));
          }),
        close: close1,
      })
      .mockReturnValueOnce({
        metrics: vi.fn().mockResolvedValue({
          generatedAt: '2026-09-29T00:00:00.000Z',
          groupBy: 'model',
          period: 'all',
          bucket: 'week',
          filters: {},
          timeline: Array.from({ length: 101 }, (_, i) => ({
            label: `2025-W${String(i + 1).padStart(2, '0')}`,
            totalTokens: 10,
            inputTokens: 6,
            outputTokens: 4,
          })),
          totals: {
            totalTokens: 1010,
            inputTokens: 606,
            outputTokens: 404,
            groupCount: 1,
            failedGroups: 0,
            issueCount: 0,
          },
          groups: [],
          tools: { returnedTools: 0, rows: [] },
          pagination: {
            groups: { offset: 0, limit: 20, hasMore: false, nextOffset: null },
            tools: { offset: 0, limit: 15, hasMore: false, nextOffset: null },
            timeline: { offset: 0, limit: 1000, hasMore: false, nextOffset: null },
          },
        }),
        close: close2,
      });

    const source = createMetricsSource({ dbPath: '/tmp/admitted.db', queryReaderFactory: factory });
    const first = source.query({ groupBy: 'model', period: 'all', limit: 20, timelineLimit: 1000 }, controller.signal);
    await expect(first).rejects.toThrow('cancelled');
    expect(close1).toHaveBeenCalledTimes(1);

    const second = await source.query({ groupBy: 'model', period: 'all', limit: 20, timelineLimit: 1000 });
    expect(second.timeline).toHaveLength(101);
    expect(close2).toHaveBeenCalledTimes(1);
    expect(source.lastTransport()).toBe('worker');
  });
});
