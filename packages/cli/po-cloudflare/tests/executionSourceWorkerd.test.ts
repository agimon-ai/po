import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-execution-source-'));
let server: TestHarness;
beforeAll(async () => {
  const edge = edgeInputOptions([]);
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/executionSource/entry.ts') },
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
      name: 'po-execution-source',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'ExecutionSourceProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['ExecutionSourceProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});
afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

async function call(name: string, action: string) {
  const response = await server.fetch('/' + name + '/' + action);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    instance: string;
    state: string;
    submitted: string[];
    checked: unknown[];
    committed: unknown[];
    operations: string[];
  };
}

it.each(['resume', 'stale', 'timeout'])('Cloud source after DO SQLite eviction: %s', async (name) => {
  const first = await call(name, 'queue');
  expect(first).toMatchObject({ state: 'rejected', operations: ['probe'], committed: [] });
  expect(first.submitted).toHaveLength(1);
  expect(first.checked).toEqual([
    expect.objectContaining({ approvalId: first.submitted[0], pin: expect.stringMatching(/^po-execution-v1:/) }),
  ]);
  await server.getWorker().evictDurableObject('ExecutionSourceProbe', { name });
  const next = await call(name, name);
  expect(next.instance).not.toBe(first.instance);
  expect(next.submitted).toEqual([]);
  expect(next.checked).toEqual(name === 'timeout' ? [] : first.checked);
  if (name !== 'resume') {
    expect(next).toMatchObject({ state: 'rejected', operations: ['probe'], committed: [] });
    return;
  }
  expect(next).toMatchObject({ state: 'registered', operations: ['probe', 'admit'], committed: first.checked });
  await server.getWorker().evictDurableObject('ExecutionSourceProbe', { name });
  expect(await call(name, 'resume')).toMatchObject({
    state: 'registered',
    operations: [],
    submitted: [],
    checked: [],
    committed: [],
  });
});
