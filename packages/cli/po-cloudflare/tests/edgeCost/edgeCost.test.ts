import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { build } from 'tsdown';
import { afterAll, expect, it } from 'vitest';
import { createTestHarness } from 'wrangler';

import { edgeInputOptions } from '../../edgeBuild';
import budget from '../budgets/edgeCost.json';
import { EdgeCost, latency } from '../support/edgeCost';
import type { Driver } from './worker';

const root = mkdtempSync(resolve(tmpdir(), 'po-edge-cost-'));

async function buildWorker() {
  await build({
    entry: { worker: resolve(import.meta.dirname, 'worker.ts') },
    outDir: root,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  copyFileSync(resolve(import.meta.dirname, 'wrangler.jsonc'), resolve(root, 'wrangler.jsonc'));
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

function harness() {
  return createTestHarness({ root, workers: [{ configPath: 'wrangler.jsonc' }] });
}
it('counts multipart requests, not local resume or free abort', async () => {
  const cost = new EdgeCost();
  const upload = { uploadPart: async () => 1, complete: async () => 2, abort: async () => {} };
  const bucket = cost.bucket({ createMultipartUpload: async () => upload, resumeMultipartUpload: () => upload });
  const started = await bucket.createMultipartUpload();
  expect(await started.uploadPart()).toBe(1);
  expect(await bucket.resumeMultipartUpload().complete()).toBe(2);
  await bucket.resumeMultipartUpload().abort();
  expect(cost.counts).toMatchObject({ classA: 3, classB: 0, puts: 0 });
});

it('reports nearest-rank latency and counts rejected refcount attempts', async () => {
  expect(latency([...Array.from({ length: 19 }, (_, i) => i + 1), 100], 500)).toEqual({
    calls: 20,
    p95Ms: 19,
    rps: 40,
  });
  const cost = new EdgeCost();
  const stub = cost.stub('PoWorkspaceObject', {
    async changeRefcount() {
      throw new Error('failed');
    },
  });
  await expect(stub.changeRefcount()).rejects.toThrow('failed');
  expect(cost.counts).toMatchObject({ rpcs: 1, refcountRpcs: 1 });
});

it('measures local workerd reads and small-file writes', async () => {
  await buildWorker();
  const server = harness();
  try {
    await server.listen();
    async function get<T>(target: string, n: number) {
      const response = await server.fetch('/' + encodeURIComponent(target) + '?n=' + n);
      if (!response.ok) throw new Error(await response.text());
      return (await response.json()) as T;
    }
    const files = await get<Awaited<ReturnType<Driver['files']>>>('files', budget.smallFileWrites);
    expect(files.control).toMatchObject({ classA: 2, classB: 2, puts: 1, rpcs: 1 });
    expect(files.writes).toHaveLength(budget.smallFileWrites);
    for (const write of files.writes) expect(write).toEqual(budget.maxPerSmallFileWrite);
    const { callsPerTarget: n, maxRpcsPerRead, maxWarmIdentityRowsRead } = budget.localProbe;
    for (const target of ['identity-1', 'account:<personKey>', 'PoWorkspaceObject', 'org-colocated']) {
      await get(target, 1);
      const start = performance.now();
      const report = await get<Awaited<ReturnType<Driver['run']>>>(target, n);
      const stats = latency(report.ms, performance.now() - start);
      console.log(target, stats, report.counts, report.rows);
      expect(stats.calls).toBe(n);
      expect(stats.rps).toBeGreaterThanOrEqual(budget.localProbe.minRps);
      expect(stats.p95Ms).toBeLessThanOrEqual(budget.localProbe.maxP95Ms);
      expect(report.counts.rpcs).toBeLessThanOrEqual(n * maxRpcsPerRead);
      if (target === 'identity-1') {
        expect(report.rows).toHaveLength(n);
        expect(Math.min(...report.rows)).toBeGreaterThan(0);
        expect(Math.max(...report.rows)).toBeLessThanOrEqual(maxWarmIdentityRowsRead);
      }
    }
  } finally {
    await server.close();
  }
});
