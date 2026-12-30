import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-routine-review-'));
let server: TestHarness;
beforeAll(async () => {
  const edge = edgeInputOptions(['@agimon-ai/po-review']);
  edge.plugins.push({
    name: 'check-review-modules',
    buildEnd(error) {
      if (error) return;
      const modules = [...this.getModuleIds()].map((id) => id.split(path.sep).join('/'));
      expect(modules.some((id) => id.endsWith('/po-review/generated/server.ts'))).toBe(true);
      expect(modules.filter((id) => id.includes('/po-lint/') || id.includes('/vibe-lint/'))).toEqual([]);
    },
  });
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/routineReview/entry.ts') },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edge,
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-edge-routine-review',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'RoutineProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['RoutineProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});
async function call(route: string) {
  const response = await server.fetch('/' + route);
  expect(response.status).toBe(200);
  return response.json();
}
it('serializes checkpoint updates and preserves session and owner isolation across eviction', async () => {
  const keys = ['first', 'second', 'third'];
  await Promise.all(keys.map((key) => call('checkpoint?write&key=' + key)));
  await server.getWorker().evictDurableObject('RoutineProbe', { name: '/checkpoint' });
  for (const key of keys) expect(await call('checkpoint?key=' + key)).toMatchObject({ targetKey: key, state: 'held' });
  expect(await call('checkpoint?key=first&owner=other')).toBeNull();
  expect(await call('checkpoint?key=first&session=other')).toBeNull();
});
it('binds the generated session reviewer and verifies paired routine proof without po-lint', async () => {
  expect(await call('valid')).toMatchObject({ credits: 1, status: 'pending' });
  await server.getWorker().evictDurableObject('RoutineProbe', { name: '/valid' });
  const retry = await call('valid');
  expect(retry).toMatchObject({ credits: 1, status: 'in_progress' });
  expect(JSON.stringify(retry)).toContain('already credited');
});
it.each(['missing', 'reject', 'malformed', 'interrupted', 'unavailable'])('blocks %s proof', async (route) => {
  expect(await call(route)).toMatchObject({ credits: 0, status: 'in_progress' });
});
