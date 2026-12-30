// The shared session lifecycle conformance (plan 0.3) on the Durable Object host: the same stop, steer, queue,
// park, pause, resume and wake scenarios the Node leg runs (po-core tests/conformance), executed inside workerd on
// the real Durable Object platform. The fixture goes through the Worker's own edge build.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { defineSessionLifecycleConformance } from '../../../core/po-core/tests/conformance/sessionLifecycle.conformance';
import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-lifecycle-conformance-'));
let server: TestHarness;

// Scenario names come from the shared definition, so a scenario added there is run here too.
const scenarios: string[] = [];
defineSessionLifecycleConformance(
  {
    name: 'durable-object',
    open: () => Promise.reject(new Error('Scenarios run inside workerd.')),
  },
  { it: (name) => void scenarios.push(name), expect, waitFor: (() => undefined) as never },
);

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/lifecycleConformance/entry.ts') },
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
      name: 'po-edge-lifecycle-conformance',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'LifecycleConformanceProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['LifecycleConformanceProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
}, 120_000);

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

it('defines the same eight scenarios as the Node leg', () => {
  expect(scenarios).toHaveLength(8);
});

it.each([...scenarios, 'activation context', 'workspace parent', 'host parent'])(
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
