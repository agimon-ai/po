// Real workerd smoke test for ephemeral MemoryStorage fork execution beside a
// Durable Object-backed parent DirectHarnessRuntime.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-ephemeral-fork-'));
let server: TestHarness;

const scenarios = [
  'isolated memory fork preserves parent state',
  'followUp continuation stays isolated from parent',
  'discarded fork leaves zero parent side effects',
] as const;

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/ephemeralFork/entry.ts') },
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
      name: 'po-edge-ephemeral-fork',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'EphemeralForkProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['EphemeralForkProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
}, 120_000);

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

it.each(scenarios)(
  '%s',
  async (scenario) => {
    const query = new URLSearchParams({ object: scenario, scenario });
    const response = await server.fetch(`/run?${query.toString()}`);
    const body = (await response.json()) as { ok: boolean; error?: string };
    expect(body.error ?? '', scenario).toBe('');
    expect(body.ok).toBe(true);
  },
  30_000,
);
