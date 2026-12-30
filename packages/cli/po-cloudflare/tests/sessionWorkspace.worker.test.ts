import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workspace-sync-'));
let server: TestHarness;
beforeAll(async () => {
  const edge = edgeInputOptions([]);
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'computer/sessionWorkspaceWorker.ts') },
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
      name: 'po-workspace-sync',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      r2_buckets: [{ binding: 'PO_ARTIFACTS', bucket_name: 'local-workspace' }],
      durable_objects: {
        bindings: [
          { name: 'PROBE', class_name: 'WorkspaceProbe' },
          { name: 'PO_SESSIONS', class_name: 'WorkspaceProbe' },
        ],
      },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['WorkspaceProbe'] }],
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
  if (!response.ok) throw new Error((await response.text()).slice(0, 1000));
  return response.json();
}

it.each(['?owner', '?scope'])(
  'reopens the persisted journal on a cold alarm and retains a retry across a failed backup (%s)',
  async (suffix) => {
    await call('seed' + suffix);
    await server.getWorker().evictDurableObject('PROBE', { name: suffix });
    expect(await call('alarm' + suffix)).toMatchObject({ failed: true, dirty: 11, armed: true });
    expect(await call('alarm' + suffix)).toMatchObject({ failed: false, dirty: 3, armed: true });
    expect(await call('alarm' + suffix)).toMatchObject({ dirty: 0, verified: 11, armed: true });
  },
);

it('awaits multiple verified batches before command completion and rejects failed backups', async () => {
  expect(await call('complete')).toMatchObject({ failed: false, dirty: 0, verified: 11, armed: true });
  expect(await call('fail')).toMatchObject({ failed: true, dirty: 10, armed: true });
});

it('does not report successful completion when the bounded sync leaves dirty revisions', async () => {
  expect(await call('limit?limit')).toMatchObject({ failed: true, dirty: 1, verified: 128, armed: true });
});
