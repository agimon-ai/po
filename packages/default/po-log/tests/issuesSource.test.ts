import { describe, expect, it, vi } from 'vitest';

import { createIssuesSource } from '../src/services/issuesSource';

const VALID_SAMPLE = {
  fingerprint: 'tool_failure|pi|bash||po.tool_result',
  occurrenceCount: 4,
  category: 'tool_failure',
  timestamp: '2026-09-02T01:05:07.100Z',
  level: 'warn',
  message: 'po.tool_result',
  detail: 'command not found',
  tool: 'bash',
  errorType: 'ENOENT',
  agentName: 'pi',
  model: null,
  statusCode: null,
};

describe('the issues source pre-mapping validation', () => {
  it('validates and maps a complete report including scan coverage', async () => {
    const cliRunner = vi.fn().mockResolvedValue({
      totalIssues: 69,
      uniqueIncidents: 27,
      byCategory: { tool_failure: 33, log_error: 36 },
      byTool: { bash: 25 },
      byErrorType: { ENOENT: 20 },
      issues: [VALID_SAMPLE],
      scanned: 400,
      matchingLogs: 500,
      truncated: true,
      coveragePercent: 80,
    });

    const report = await createIssuesSource({ cliRunner }).query({ limit: 25 });

    expect(report.totalIssues).toBe(69);
    expect(report.byTool).toEqual({ bash: 25 });
    expect(report.samples).toEqual([VALID_SAMPLE]);
    expect(report.scanned).toBe(400);
    expect(report.matchingLogs).toBe(500);
    expect(report.truncated).toBe(true);
    expect(report.coveragePercent).toBe(80);
  });

  it('preserves absent legacy scan-coverage fields as undefined and uses message when detail is null', async () => {
    const cliRunner = vi.fn().mockResolvedValue({
      totalIssues: 4,
      uniqueIncidents: 1,
      byCategory: {},
      byTool: {},
      byErrorType: {},
      issues: [{ ...VALID_SAMPLE, detail: null }],
    });

    const report = await createIssuesSource({ cliRunner }).query({ limit: 5 });

    expect(report.samples[0]?.detail).toBe('po.tool_result');
    expect(report.scanned).toBeUndefined();
    expect(report.matchingLogs).toBeUndefined();
    expect(report.truncated).toBeUndefined();
    expect(report.coveragePercent).toBeUndefined();
  });

  it('rejects malformed sample rows instead of fabricating occurrenceCount or dropping them', async () => {
    const missingCount = vi.fn().mockResolvedValue({
      totalIssues: 1,
      uniqueIncidents: 1,
      issues: [{ ...VALID_SAMPLE, occurrenceCount: undefined }],
    });
    await expect(createIssuesSource({ cliRunner: missingCount }).query({ limit: 5 })).rejects.toThrow(/cannot read/);

    const zeroCount = vi.fn().mockResolvedValue({
      totalIssues: 1,
      uniqueIncidents: 1,
      issues: [{ ...VALID_SAMPLE, occurrenceCount: 0 }],
    });
    await expect(createIssuesSource({ cliRunner: zeroCount }).query({ limit: 5 })).rejects.toThrow(/cannot read/);

    const badRow = vi.fn().mockResolvedValue({
      totalIssues: 1,
      uniqueIncidents: 1,
      issues: ['not-an-object'],
    });
    await expect(createIssuesSource({ cliRunner: badRow }).query({ limit: 5 })).rejects.toThrow(/cannot read/);
  });

  it('rejects malformed top-level counts, bad count maps, and scanned > matchingLogs', async () => {
    for (const payload of [
      'not a report',
      { totalIssues: 3 },
      { totalIssues: -1, uniqueIncidents: 0, issues: [] },
      { totalIssues: 1, uniqueIncidents: 1, issues: [], byTool: { bash: 'lots' } },
      { totalIssues: 1, uniqueIncidents: 1, issues: [], scanned: 200, matchingLogs: 100 },
    ]) {
      const cliRunner = vi.fn().mockResolvedValue(payload);
      await expect(createIssuesSource({ cliRunner }).query({ limit: 5 })).rejects.toThrow(/cannot read/);
    }
  });

  it('forwards the sample limit, session filter, and AbortSignal to the runner', async () => {
    const cliRunner = vi.fn().mockResolvedValue({ totalIssues: 0, uniqueIncidents: 0, issues: [] });
    const controller = new AbortController();

    await createIssuesSource({ cliRunner }).query({ limit: 25, sessionId: 'id_abc' }, controller.signal);

    expect(cliRunner).toHaveBeenCalledWith({ limit: 25, sessionId: 'id_abc' }, controller.signal);
  });
});
