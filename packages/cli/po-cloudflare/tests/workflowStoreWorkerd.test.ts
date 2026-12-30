// The workflow store over a Durable Object's own SQLite in workerd: admission capacity holds across concurrent
// requests, a replaced activation cannot write, and rows survive eviction. The fixture goes through the Worker's
// edge build, then wrangler's test harness serves the output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-workflow-store-'));
let server: TestHarness;

async function call<T>(route: string): Promise<T> {
  const response = await server.fetch(`/${route}`);
  const body = (await response.json()) as T;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/workflowStore/entry.ts') },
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
      name: 'po-edge-workflow-store',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'WorkflowStoreProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['WorkflowStoreProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

describe('workflow store in a Durable Object', () => {
  it('admits one run when concurrent launches race for a capacity of one', async () => {
    const statuses = await call<string[]>('race');
    expect(statuses.filter((status) => status === 'admitted')).toHaveLength(1);
    expect(statuses.filter((status) => status === 'rejected')).toHaveLength(3);
  });

  it('refuses a replaced activation and keeps rows and events across eviction', async () => {
    expect(await call<{ refused: string; revision: number }>('fence')).toEqual({
      refused: 'WORKFLOW_STORE_STALE_FENCE',
      revision: 2,
    });
    await server.getWorker().evictDurableObject('WorkflowStoreProbe', { name: 'probe' });
    expect(await call<{ runs: unknown[]; events: string[] }>('runs')).toEqual({
      runs: [{ cursor: 2 }],
      events: ['admitted', 'progress'],
    });
  });

  it('reuses currentActivation for the same database until the object is evicted', async () => {
    const first = await call<{ first: number; second: number }>('activation');
    expect(first.second).toBe(first.first);
    await server.getWorker().evictDurableObject('WorkflowStoreProbe', { name: 'probe' });
    const next = await call<{ first: number; second: number }>('activation');
    expect(next.first).toBeGreaterThan(first.first);
    expect(next.second).toBe(next.first);
  });

  it('ranks the latest generation per key and prefilters by mention in SQLite', async () => {
    const { winner, other, mentioned } = await call<{ winner: string; other: string[]; mentioned: string[] }>('latest');
    expect(other).toEqual([winner]);
    // Only the superseded generation names this session, so the latest row filters out.
    expect(mentioned).toEqual([]);
  });
});
