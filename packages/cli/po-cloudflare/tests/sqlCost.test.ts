import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';
import budget from './budgets/sql.json';
import type { SqlCost } from './support/sqlCost';
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-sql-cost-'));
let server: TestHarness;

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/sqlCost/entry.ts') },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-edge-sql-cost',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      vars: {
        PO_UNSENDBOX_ENDPOINT: 'https://email.invalid',
        PO_UNSENDBOX_ORGANIZATION_ID: 'test',
        PO_UNSENDBOX_API_KEY: 'test-only',
        PO_UNSENDBOX_FROM: 'po@example.com',
        PO_IDENTITY_ISSUER: 'https://identity.test',
        PO_IDENTITY_JWT_KEY_WRAP: 'worker-lookup-test-wrap-secret-0123456789',
      },
      r2_buckets: [{ binding: 'PO_ARTIFACTS', bucket_name: 'local-account' }],
      durable_objects: {
        bindings: [
          { name: 'PO_IDENTITY', class_name: 'RosterProbe' },
          { name: 'PO_OWNER', class_name: 'SqlCostProbe' },
        ],
      },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['SqlCostProbe', 'RosterProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

it('reports completed workerd cursor costs against scale budgets', async () => {
  const response = await server.fetch('/');
  const body = await response.text();
  expect(response.status, body).toBe(200);
  const costs: Record<string, SqlCost> = JSON.parse(body);
  expect(Object.keys(costs).sort()).toEqual(Object.keys(budget.limits).sort());
  const excess: string[] = [];
  for (const [name, limit] of Object.entries(budget.limits)) {
    const cost = costs[name];
    expect(cost.statements).toBeGreaterThan(0);
    for (const metric of ['statements', 'rowsRead', 'rowsWritten'] as const) {
      expect(cost[metric]).toBeGreaterThanOrEqual(0);
      if (cost[metric] > limit[metric]) excess.push(name + '.' + metric);
    }
  }
  console.info(JSON.stringify({ mode: budget.mode, costs, excess }));
  expect(costs.sessions.rowsRead).toBeGreaterThanOrEqual(500);
  expect(costs.calendar.statements).toBe(2);
  expect(costs.replayAdmission.rowsWritten).toBeGreaterThan(0);
  expect(costs.replay.rowsWritten).toBe(0);
  expect(costs.smallFileTurn.rowsWritten).toBeGreaterThanOrEqual(50);
  if (budget.mode === 'strict') expect(excess).toEqual([]);
});

it('fences account rows and org operations by durable object id', async () => {
  const response = await server.fetch('/roles');
  expect(await response.json()).toMatchObject({
    blocked: true,
    refused: [
      'Account owner mismatch',
      'Account owner mismatch',
      'Org owner required',
      'Org owner required',
      'Owner org mismatch',
      'Account owner mismatch',
      'Account owner mismatch',
      'Invalid account tenant',
    ].map((message) => expect.stringContaining(message)),
    workspaces: 1,
    row: { kind: 'directory' },
  });
});
