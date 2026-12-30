// The workflow engine on a Durable Object in workerd, with no shell: a scripted agent records native outcomes,
// and every case asserts the stored final stage, the agent effect counts and that the shell was never called.
// The fixture goes through the Worker's edge build, then wrangler's test harness serves the output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

interface CaseResult {
  exitCode: number;
  runs: Record<string, number>;
  shellCalls: number;
  stage?: string;
  outcome?: string;
  failureReason?: string;
  lead?: { state: Record<string, unknown>; invocations: Record<string, unknown>[] };
  briefVersions?: { versionId: string; job?: string; swept: boolean }[];
}

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-workflow-engine-'));
let server: TestHarness;

async function run<Result = CaseResult>(name: string): Promise<Result> {
  const response = await server.fetch(`/${name}`);
  const body = (await response.json()) as Result;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/workflowEngine/entry.ts') },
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
      name: 'po-edge-workflow-engine',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'WorkflowEngineProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['WorkflowEngineProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
}, 120_000);

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

describe('workflow engine in a Durable Object without a shell', () => {
  it('completes a step through its native complete outcome', async () => {
    expect(await run('complete')).toEqual({
      exitCode: 0,
      runs: { Work: 1 },
      shellCalls: 0,
      stage: 'completed',
      outcome: 'success',
    });
  });

  it('ends the run on a native fail outcome without retrying', async () => {
    expect(await run('fail')).toEqual({
      exitCode: 1,
      runs: { Work: 1 },
      shellCalls: 0,
      stage: 'error',
      outcome: 'failed',
      failureReason: 'Step "Work" failed: blocked by missing credentials',
    });
  });

  it('restarts from the named job on a native fix outcome, then completes', async () => {
    expect(await run('fix')).toEqual({
      exitCode: 0,
      runs: { Plan: 2, Review: 2 },
      shellCalls: 0,
      stage: 'completed',
      outcome: 'success',
    });
  });

  it('takes a managed lead, worker and independent verifier to acceptance', async () => {
    const result = await run('managed');
    expect(result).toMatchObject({
      exitCode: 0,
      runs: { brief: 3, draft: 1, review: 1 },
      shellCalls: 0,
      stage: 'completed',
      outcome: 'success',
    });
    // The verifier checked the criterion against the sealed version the worker wrote, and both children settled.
    const sealed = result.briefVersions?.at(-1);
    expect(sealed).toMatchObject({ swept: false });
    expect(result.lead?.state).toMatchObject({
      accepted: true,
      continuations: 0,
      criteria: { accuracy: { status: 'checked', manifest: { 'brief.md': sealed?.versionId } } },
    });
    expect(result.lead?.invocations.map(({ job, state }) => [job, state])).toEqual([
      ['draft', 'completed'],
      ['review', 'completed'],
    ]);
  });

  it('ends a managed run on an explicit fail without spending a continuation', async () => {
    const result = await run('managed-fail');
    expect(result).toMatchObject({
      exitCode: 1,
      runs: { brief: 1 },
      shellCalls: 0,
      stage: 'error',
      outcome: 'failed',
      failureReason: 'Step "Brief" failed: the brief cannot be grounded',
    });
    expect(result.lead?.state).toMatchObject({ accepted: false, continuations: 0 });
    expect(result.lead?.invocations).toEqual([]);
  });

  it('seals versions on its own files, keeps an old one readable and refuses oversize files without R2', async () => {
    expect(await run('content')).toEqual({
      reread: 'first',
      sweptFirst: true,
      oversize: 'invalid',
      largeVersions: 0,
      shellCalls: 0,
    });
  });

  it('refuses a shell-dependent workflow at preflight, before any run, step or spawn', async () => {
    expect(await run('shell-refused')).toEqual({
      refused: 'WORKFLOW_SHELL_UNAVAILABLE',
      runs: 0,
      steps: 0,
      shellCalls: 0,
    });
  });
  it('dispatches a registered successor as the original member on the original pin after owner eviction', async () => {
    type Grant = { member: string; pin: string; fingerprint: string };
    type Registration = {
      predecessor: string;
      successor: string;
      owner: { token: string; generation: number };
      predecessorGrant: Grant;
      successorGrant: Grant;
    };
    const registered = await run<Registration>('pin-register');
    expect(registered.predecessor).not.toBe(registered.successor);
    const before = registered.predecessorGrant;
    expect(before).toMatchObject({
      member: JSON.stringify({ issuer: 'https://po.test', subject: 'original', org: 'org' }),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(registered.successorGrant).toEqual(before);
    await server.getWorker().evictDurableObject('WorkflowEngineProbe', { name: 'pinned-probe' });
    const dispatched = await run<
      Pick<Registration, 'predecessor' | 'successor' | 'owner'> & { dispatches: string[]; checked: string[] }
    >('pin-dispatch');
    expect(dispatched).toMatchObject({
      predecessor: registered.predecessor,
      successor: registered.successor,
      owner: { generation: registered.owner.generation + 1 },
      pin: { version: 3, identity: { name: 'Writer v3' } },
      grant: before,
    });
    expect(dispatched.owner.token).not.toBe(registered.owner.token);
    expect(dispatched.checked).toHaveLength(4);
    expect(new Set(dispatched.checked)).toEqual(new Set(['original']));
    expect(dispatched.dispatches).toHaveLength(1);
    expect(dispatched.dispatches[0]).toContain('Original persona v3');
    expect(dispatched.dispatches[0]).toContain('Dispatch the registered fixture step.');
    expect(dispatched.dispatches[0]).not.toContain('Current parent persona v4');
  });
});
