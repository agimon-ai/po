// Spike S2: quickjs-emscripten loads in workerd through an imported .wasm module. The fixture goes
// through the Worker's own edge build (tsdown + edgeInputOptions, so quickjs.edge.ts and the wasm
// plugin apply), then wrangler's test harness serves the output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-isolate-'));
let server: TestHarness;

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/isolate/entry.ts') },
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
      name: 'po-edge-isolate',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

describe('S2 edge isolate in workerd', () => {
  it('imports the QuickJS wasm as a module next to the bundle', () => {
    expect(fs.existsSync(path.join(out, 'emscripten-module.wasm'))).toBe(true);
    expect(fs.readFileSync(path.join(out, 'worker.js'), 'utf8')).toContain('from "./emscripten-module.wasm"');
  });

  it('runs scripts, bridges JSON functions and stops at the deadline', async () => {
    const response = await server.fetch('/');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      arithmetic: { ok: true, value: 42 },
      bridge: { ok: true, value: { title: 'X', url: 'https://x.test' } },
      timeout: expect.objectContaining({ ok: false, error: expect.objectContaining({ kind: 'timeout' }) }),
      after: { ok: true, value: 'still works' },
      // workerd carries full ICU time zone data, so the bridged Intl reads Sydney wall time.
      intl: { ok: true, value: '2026-11-13, 18:04' },
    });
  });
});
