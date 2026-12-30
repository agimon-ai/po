import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { LogQueryService } from '../../src/services/LogQueryService';
import { LogStorageService } from '../../src/services/LogStorageService';
import { LogLevel } from '../../src/types/log.types';

const width = 900000;
const scope = { startTime: new Date(0), endTime: new Date(2 * width - 1) };
const dims = {
  workflowRunId: 'run',
  workflowName: 'workflow',
  jobName: 'job',
  jobId: 'id',
  agentName: 'agent',
  workflowRunKey: 'key',
  workflowId: 'workflowId',
  workflowWorkspace: 'workspace',
  stepName: 'step',
  phase: 'phase',
  parentSessionId: 'parent',
  sessionId: 'session',
};
let storage: LogStorageService;
let query: LogQueryService;
beforeEach(async () => {
  storage = new LogStorageService({ ...createNodeLogStorageHost(), rollups: { read: true } });
  await storage.initializeDatabase(':memory:', true);
  query = new LogQueryService(storage);
  await storage.insertBatch(
    [0, 1, width - 1, width, 2 * width - 1, 2 * width].map((ms, i) => ({
      timestamp: new Date(ms),
      service: i === 2 ? 'a' : 'z',
      level: 'error' as const,
      message: 'tool failed',
      errorType: 'failure',
      ...(i === 2 ? { signalType: 'span' as const, workflowId: 'fallback' } : dims),
    })),
  );
});
afterEach(async () => {
  await storage.disconnect();
});

async function reports(filters = scope) {
  const result = [];
  for (const group of ['both', 'level', 'service', 'agent', 'workflow', 'job', 'signal'] as const) {
    result.push(await query.getStatistics(undefined, group, 'all', filters));
  }
  result.push(
    await query.getStatistics(undefined, 'service', 'log', {
      ...filters,
      ...dims,
      service: ['z'],
      level: [LogLevel.ERROR],
    }),
  );
  result.push(await query.getActiveServices({ ...filters, offset: 1 }, 1));
  return result;
}

it('matches raw groups and service pages, reading covered logs only for drilldown and incident samples', async () => {
  const enabled = vi.spyOn(storage, 'canReadRollups').mockReturnValue(false);
  const expected = await reports();
  const issues = () => query.analyzeAgentIssues({ ...scope, ...dims }, { scanLimit: 2 });
  const rawIssues = await issues();
  expect(rawIssues).toMatchObject({ matchingLogs: 4, coveragePercent: 50, truncated: true });
  enabled.mockRestore();
  const sql = vi.spyOn(storage.getSqliteClient(), 'prepare');
  const raw = () => sql.mock.calls.filter(([statement]) => /FROM\s+logs\b/i.test(statement));
  expect(await reports()).toEqual(expected);
  expect(raw()).toHaveLength(4); // agent, workflow, job, and dimension filters
  sql.mockClear();
  expect(await issues()).toEqual(rawIssues);
  expect(raw()).toHaveLength(2); // scoped sample and matching count
  expect(raw()[0][0]).toContain('LIMIT ?');
});

it('merges partial boundaries, falls back for dirty buckets and raw-only predicates', async () => {
  const mixed = { startTime: new Date(1), endTime: new Date(2 * width) };
  const enabled = vi.spyOn(storage, 'canReadRollups').mockReturnValue(false);
  const expected = await reports(mixed);
  const full = await reports();
  enabled.mockRestore();
  expect(await reports(mixed)).toEqual(expected);
  storage
    .getSqliteClient()
    .exec(
      'UPDATE log_rollup_coverage SET dirty=1 WHERE bucket_start=0; DELETE FROM log_stats_15m WHERE bucket_start=0',
    );
  expect(await reports()).toEqual(full);
  expect(await query.getStatistics(undefined, 'level', 'all', { ...scope, errorType: 'failure' })).toEqual([
    { service: '', level: 'error', count: 5 },
  ]);
});

it('combines sessions in covered global reports and seeks raw indexes for drilldown', async () => {
  await storage.insertBatch([
    { timestamp: new Date(2), service: 'z', level: 'error', message: 'other', sessionId: 'other', workflowRunId: 'r2' },
  ]);
  const db = storage.getSqliteClient();
  expect(db.prepare("SELECT records FROM log_stats_15m WHERE bucket_start=0 AND service='z'").all()).toEqual([
    { records: 3 },
  ]);
  const sql = vi.spyOn(db, 'prepare');
  expect(await query.getStatistics(undefined, 'both', 'log', scope)).toEqual([
    { service: 'z', level: 'error', count: 5 },
  ]);
  expect(await query.getActiveServices(scope)).toEqual(['a', 'z']);
  expect(sql.mock.calls.some(([statement]) => /FROM logs\b/.test(statement))).toBe(false);
  expect(await query.getStatistics(undefined, 'service', 'all', { ...scope, sessionId: 'other' })).toEqual([
    { service: 'z', level: '', count: 1 },
  ]);
  expect(await query.getActiveServices({ ...scope, workflowRunId: 'r2' })).toEqual(['z']);
  const raw = sql.mock.calls.filter(([statement]) => /FROM logs\b/.test(statement));
  const plans = raw.map(([statement], i) =>
    db.prepare('EXPLAIN QUERY PLAN ' + statement).all(i ? 'r2' : 'other', 0, 2 * width - 1),
  );
  expect(JSON.stringify(plans[0])).toContain('logs_session_time_idx');
  expect(JSON.stringify(plans[1])).toContain('logs_workflow_run_id_idx');
});
