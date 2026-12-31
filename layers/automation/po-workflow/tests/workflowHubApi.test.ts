import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Schema as S } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STOPPED_WHILE_WAITING } from '../src/constants/workflow';
import { WorkflowReferenceError } from '../src/dataTypes/WorkflowReferenceError';
import { type WorkflowRunRecord, WorkflowProgressEventSchema } from '../src/schemas/workflowEngine';
import { WorkflowContentService } from '../src/services/workflowContent';
import { createWorkflowApi, createWorkflowHubApi } from '../src/services/workflowHubApi';
import { WorkflowRegistryService } from '../src/services/WorkflowRegistryService';
import type { WorkflowRuntimeContext } from '../src/services/workflowRuntime/type';
import type { WorkflowStepRunsResponse } from '../src/types/webWorkflows';
import type {
  WorkflowArtifactContentResponse,
  WorkflowArtifactsResponse,
  WorkflowArtifactVersionsResponse,
  WorkflowControlResponse,
} from '../src/types/webWorkflowTerminal';
import { createTestWorkflowRuntime, createTestWorkflowStore } from './helpers/workflowRuntime';
import { writeWorkflowRun } from './support/workflowRuns';

const requestSpans = vi.hoisted(() =>
  vi.fn(async (_name: string, _attributes: unknown, work: () => Promise<unknown>) => work()),
);
vi.mock('@agimon-ai/po-core/telemetry', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/telemetry')>()),
  createPoTelemetry: () => ({
    runInSpan: requestSpans,
    recordWarning: vi.fn().mockResolvedValue(undefined),
    shutdown: async () => undefined,
  }),
}));

const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function runDirectory(files: Record<string, string> = {}): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-api-'));
  directories.push(directory);
  for (const [name, contents] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), contents);
  return directory;
}

function waitFixture(sessionIds: string[], job = 'deploy') {
  return {
    epoch: 'epoch-1',
    parkedRunId: 'run-1',
    job,
    jobAttempt: 1,
    matrixIndex: 0,
    entries: sessionIds.map((sessionId, index) => ({
      slot: `slot-${index}`,
      stepName: `Approve ${index + 1}`,
      sessionId,
      approvalIds: [`apr-${index}`],
      timeoutAttempt: 0,
    })),
  };
}

function record(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    displayName: 'blog-writing',
    dryRun: false,
    env: { PO_SESSION_ID: 'owner-1' },
    runId: 'run-1',
    runKey: 'blog-writing-4',
    stage: 'running',
    startedAt: new Date(0).toISOString(),
    workflowPath: '/repo/blog.workflow.yml',
    workspace: 'repo',
    launcher: { type: 'tmux', sessionName: 'workflow-blog-writing', paneId: '%7' },
    ...overrides,
  } as WorkflowRunRecord;
}

/** Only well-formed progress events, as the store-backed reader returns. */
function valid(events: object[]) {
  return events.flatMap((event) => {
    const parsed = S.decodeUnknownResult(WorkflowProgressEventSchema)(event);
    return parsed._tag === 'Success' ? [parsed.success] : [];
  });
}
/**
 * A registry standing in for the store-backed one, answering for a single run. Its progress is
 * the given list, which a test may grow between reads.
 */
function fakeRegistry(current: WorkflowRunRecord, runDir: string, progress: object[] = []): WorkflowRegistryService {
  return {
    readRunByKey: (_workspace: string | undefined, stage: string, runKey: string) =>
      stage === current.stage && runKey === current.runKey
        ? Promise.resolve(current)
        : Promise.reject(new WorkflowReferenceError({ message: 'not found' })),
    runDirectoryFor: () => runDir,
    requestStop: vi.fn(() => Promise.resolve({ runId: current.runId })),
    reconcileStaleRun: vi.fn(async () => current),
    clearWait: vi.fn(() => Promise.resolve()),
    deleteRun: vi.fn(async (_record: WorkflowRunRecord, options?: { expectedRunId?: string }) => {
      if (options?.expectedRunId !== undefined && options.expectedRunId !== current.runId) {
        return { deleted: false, reason: 'generation-mismatch' as const };
      }
      fs.rmSync(runDir, { recursive: true, force: true });
      return { deleted: true as const };
    }),
    readProgress: async () => valid(progress),
    readProgressFrom: async (runId: string, cursor: Record<string, number> = {}) => ({
      events: valid(progress.slice(cursor[runId] ?? 0)),
      cursor: { [runId]: progress.length },
    }),
  } as unknown as WorkflowRegistryService;
}

const WRITABLE = { readable: true, writable: true, resizable: true };

function fakeTerminal(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    capabilities: () => WRITABLE,
    screen: () => Promise.resolve(['one', 'two']),
    write: vi.fn(() => Promise.resolve()),
    resize: vi.fn(() => Promise.resolve(true)),
    ...overrides,
  };
}

function runtimeFor(runDir: string, platform = process.platform) {
  const runtime = createTestWorkflowRuntime({
    cwd: runDir,
    homeDirectory: runDir,
    temporaryDirectory: runDir,
    baseEnvironment: {},
  });
  return {
    ...runtime,
    workflowHost: { ...runtime.workflowHost, platform },
    shell: {
      exec: vi.fn<NonNullable<WorkflowRuntimeContext['shell']>['exec']>(async () => ({
        ok: true,
        value: { exitCode: 0 },
      })),
      cleanup: async () => undefined,
    },
  };
}

function api(
  current = record(),
  runDir = runDirectory(),
  terminal = fakeTerminal(),
  platform = process.platform,
  progress: object[] = [],
  approvals?: () =>
    | { abandon: (sessionId: string) => Promise<number>; abandonIds?: (ids: readonly string[]) => Promise<number> }
    | undefined,
  options?: { sessionId?: string; isLiveSession?: (id: string) => boolean },
) {
  const runtime = runtimeFor(runDir, platform);
  const registry = fakeRegistry(current, runDir, progress);
  const sessionId = options && 'sessionId' in options ? options.sessionId : current.env?.PO_SESSION_ID;
  const app = createWorkflowHubApi({
    runtime,
    registry,
    // The facade is a class in the engine; the routes only use these four.
    terminal: terminal as never,
    now: () => 1_000,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(options?.isLiveSession === undefined ? {} : { isLiveSession: options.isLiveSession }),
    ...(approvals === undefined ? {} : { approvals }),
  });
  return { app, registry, runDir, terminal, shellExec: runtime.shell.exec };
}

const BASE = 'http://hub/runs/repo/blog-writing-4';

describe('workflow hub api: control and keys', () => {
  // A panel closing its screen stream happens every time a reader moves from the
  // inline output to the step tab; it must not take the new tab's keyboard away.
  it('keeps a lease when a screen stream of a running run closes', async () => {
    const { app } = api();
    const control = (await (
      await app.request(`${BASE}/control`, { method: 'POST', body: '{}' })
    ).json()) as WorkflowControlResponse;
    const stream = await app.request(`${BASE}/screen/stream`);
    const frames = stream.body?.getReader();
    await frames?.read();
    await frames?.cancel();
    await new Promise((settle) => setTimeout(settle, 700));

    const typed = await app.request(`${BASE}/keys`, {
      method: 'POST',
      body: JSON.stringify({ token: control.token, data: 'y' }),
    });
    expect(typed.status).toBe(204);
  });

  it('hands out a control token and takes the keystrokes that carry it', async () => {
    const { app, terminal } = api();
    const taken = await app.request(`${BASE}/control`, { method: 'POST', body: '{}' });
    expect(taken.status).toBe(200);
    const control = (await taken.json()) as WorkflowControlResponse;
    expect(control.held).toBe(true);

    const typed = await app.request(`${BASE}/keys`, {
      method: 'POST',
      body: JSON.stringify({ token: control.token, data: 'y\r' }),
    });
    expect(typed.status).toBe(204);
    expect(terminal.write).toHaveBeenCalledWith(expect.anything(), 'y\r');
  });

  // The whole point of the lease: a second tab watching the same run must not
  // be able to type into it while somebody else is answering a prompt.
  it('refuses a keystroke that carries no lease', async () => {
    const { app, terminal } = api();
    const refused = await app.request(`${BASE}/keys`, {
      method: 'POST',
      body: JSON.stringify({ token: 'not-the-holder', data: 'y' }),
    });
    expect(refused.status).toBe(409);
    expect(terminal.write).not.toHaveBeenCalled();
  });

  it('refuses control for a run whose terminal cannot be driven', async () => {
    const { app } = api(
      record(),
      runDirectory(),
      fakeTerminal({
        capabilities: () => ({ readable: false, writable: false, resizable: false, reason: 'hosted natively' }),
      }),
    );
    const refused = await app.request(`${BASE}/control`, { method: 'POST', body: '{}' });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as WorkflowControlResponse).reason).toBe('hosted natively');
  });

  it('gives control to the next reader once the holder releases it', async () => {
    const { app } = api();
    const first = (await (
      await app.request(`${BASE}/control`, { method: 'POST', body: '{}' })
    ).json()) as WorkflowControlResponse;
    await app.request(`${BASE}/control`, {
      method: 'POST',
      body: JSON.stringify({ token: first.token, release: true }),
    });
    const second = await app.request(`${BASE}/control`, { method: 'POST', body: '{}' });
    expect(second.status).toBe(200);
  });

  it('answers 404 for a run the registry does not have', async () => {
    const { app } = api();
    const missing = await app.request('http://hub/runs/repo/no-such-run/control', { method: 'POST', body: '{}' });
    expect(missing.status).toBe(404);
  });

  // The run key reaches the registry, so a segment that could climb out of it
  // is refused before any path is built.
  it('refuses a run key that is not a plain segment', async () => {
    const { app } = api();
    const climbing = await app.request('http://hub/runs/repo/..%2F..%2Fetc/control', { method: 'POST', body: '{}' });
    expect(climbing.status).toBe(404);
  });
});

describe('workflow hub api: deletion', () => {
  const del = (expectedRunId = 'run-1') => ({
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRunId }),
  });

  it.each(['completed', 'error'] as const)('permanently deletes a %s run directory', async (stage) => {
    const runDir = runDirectory({ 'artifact.md': 'finished work', 'run.log': 'output' });
    const { app } = api(record({ stage }), runDir);

    const response = await app.request(BASE, del());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    expect(fs.existsSync(runDir)).toBe(false);
  });

  it('removes the screens its finished panes left, which live outside the run directory', async () => {
    const panes = runDirectory();
    const pane = { kind: 'pane', id: path.join(panes, 'step.sock') };
    fs.writeFileSync(`${pane.id}.log`, 'last screen');
    const progress = [{ type: 'step', status: 'completed', job: 'build', step: 'Install', ref: pane, at: 'now' }];
    const { app } = api(record({ stage: 'completed' }), runDirectory(), fakeTerminal(), process.platform, progress);

    const response = await app.request(BASE, del());

    expect(response.status).toBe(200);
    expect(fs.existsSync(`${pane.id}.log`)).toBe(false);
  });

  it('stops a running workflow, waits for it to settle, then deletes it', async () => {
    const runDir = runDirectory({ 'run.log': 'still working' });
    const running = record();
    const { app, registry } = api(running, runDir);
    vi.mocked(registry.requestStop).mockImplementation(async () => {
      Object.assign(running, { stage: 'error', outcome: 'interrupted' });
      return { runId: 'run-1' } as never;
    });

    const response = await app.request(BASE, del());

    expect(response.status).toBe(200);
    expect(registry.requestStop).toHaveBeenCalledOnce();
    expect(fs.existsSync(runDir)).toBe(false);
  });

  it('keeps a running workflow whose engine never stops, and says to try again', async () => {
    vi.useFakeTimers();
    try {
      const runDir = runDirectory({ 'run.log': 'still working' });
      const { app, registry } = api(record(), runDir);
      const pending = app.request(BASE, del());
      await vi.advanceTimersByTimeAsync(31_000);
      expect((await pending).status).toBe(503);
      expect(registry.deleteRun).not.toHaveBeenCalled();
      expect(fs.existsSync(runDir)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes a run still marked running after its process died, without asking it to stop', async () => {
    const runDir = runDirectory({ 'run.log': 'left behind' });
    const { app, registry } = api(record(), runDir);
    vi.mocked(registry.reconcileStaleRun).mockResolvedValue(record({ stage: 'error', outcome: 'interrupted' }));
    expect((await app.request(BASE, del())).status).toBe(200);
    expect(registry.requestStop).not.toHaveBeenCalled();
    expect(fs.existsSync(runDir)).toBe(false);
  });

  it('answers 404 when the run does not exist', async () => {
    const { app } = api(record({ stage: 'completed' }));
    const response = await app.request('http://hub/runs/repo/no-such-run', del());
    expect(response.status).toBe(404);
  });

  it('releases pending wait approvals by recorded ID before deleting a waiting run', async () => {
    const runDir = runDirectory({ 'run.log': 'waiting' });
    const order: string[] = [];
    const abandon = vi.fn(async (sessionId: string) => {
      order.push(`abandon:${sessionId}:${fs.existsSync(runDir)}`);
      return 1;
    });
    const abandonIds = vi.fn(async (ids: readonly string[]) => {
      order.push(`abandonIds:${ids.join(',')}:${fs.existsSync(runDir)}`);
      return ids.length;
    });
    const waiting = record({
      stage: 'error',
      wait: waitFixture(['step-approval-1']),
    });
    const { app, registry } = api(waiting, runDir, fakeTerminal(), process.platform, [], () => ({
      abandon,
      abandonIds,
    }));

    const response = await app.request(BASE, del());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true, approvalWithdrawal: 'confirmed' });
    expect(registry.clearWait).toHaveBeenCalledWith(
      { workspace: 'repo', runKey: 'blog-writing-4', runId: 'run-1' },
      STOPPED_WHILE_WAITING,
      undefined,
    );
    expect(order).toEqual(['abandonIds:apr-0:true']);
    expect(abandon).not.toHaveBeenCalled();
    expect(fs.existsSync(runDir)).toBe(false);
  });

  it.each([
    ['completed', 'success'],
    ['error', 'failed'],
  ] as const)('allows launcher cleanup of %s runs while the owner is live', async (stage, outcome) => {
    const settled = record({
      stage,
      outcome,
      admission: { ownerSessionId: 'owner-1', launcherSessionId: 'launcher-1' } as WorkflowRunRecord['admission'],
      env: { PO_SESSION_ID: 'owner-1' },
    });
    const dir = runDirectory({ 'run.log': 'clean' });
    const { app } = api(settled, dir, fakeTerminal(), process.platform, [], undefined, {
      sessionId: 'launcher-1',
      isLiveSession: () => true,
    });
    expect((await app.request(BASE, del('stale'))).status).toBe(409);
    expect(fs.existsSync(dir)).toBe(true);
    expect((await app.request(BASE, del())).status).toBe(200);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('lets the launcher delete a waiting run, and no other session delete anything', async () => {
    const waiting = record({
      stage: 'error',
      outcome: 'failed',
      admission: { ownerSessionId: 'owner-1', launcherSessionId: 'launcher-1' } as WorkflowRunRecord['admission'],
      env: { PO_SESSION_ID: 'owner-1' },
      wait: waitFixture(['step-1']),
    });
    const as = (sessionId: string, dir: string) =>
      api(waiting, dir, fakeTerminal(), process.platform, [], undefined, { sessionId, isLiveSession: () => true }).app;
    const dir = runDirectory({ 'run.log': 'waiting' });
    expect((await as('stranger', dir).request(BASE, del())).status).toBe(403);
    expect((await as('launcher-1', dir).request(BASE, { method: 'DELETE' })).status).toBe(400);
    expect((await as('launcher-1', dir).request(BASE, del('wrong-run-id'))).status).toBe(409);
    expect(fs.existsSync(dir)).toBe(true);
    expect((await as('launcher-1', dir).request(BASE, del())).status).toBe(200);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('deletes a run from the registry home that holds it when its session has several', async () => {
    const root = runDirectory();
    const runtime = runtimeFor(root);
    const homes = ['old', 'new'].map((name) => path.join(root, name, 'owner-1', 'workflow'));
    const runs: {
      registry: WorkflowRegistryService;
      run: Awaited<ReturnType<WorkflowRegistryService['createRun']>>;
    }[] = [];
    for (const home of homes) {
      const registry = new WorkflowRegistryService(runtime, home);
      const run = await registry.createRun({
        workspace: 'repo',
        displayName: path.basename(path.dirname(path.dirname(home))),
        dryRun: false,
        workflowPath: '/tmp/wf.yml',
        env: { PO_SESSION_ID: 'owner-1' },
      });
      await registry.finalizeRun(run, { stage: 'error', outcome: 'failed', errorMessage: 'boom' });
      runs.push({ registry, run });
    }
    // The session's current home leads, and the run is in the other one.
    const app = createWorkflowApi(runtime, undefined, async () => homes[1]).start({
      scope: 'session',
      sessionId: 'owner-1',
      homeDirectory: root,
      environment: {},
      onNotice: () => undefined,
    });
    const { registry, run } = runs[0]!;
    const url = `http://hub/runs/repo/${encodeURIComponent(`owner-1~${run.runKey}`)}`;
    const response = await app.fetch(new Request(url, del(run.runId)));
    expect(await response.json()).toEqual({ deleted: true });
    await expect(registry.readRunByKey('repo', 'error', run.runKey)).rejects.toThrow();
    const kept = runs[1]!;
    await expect(kept.registry.readRunByKey('repo', 'error', kept.run.runKey)).resolves.toMatchObject({
      runId: kept.run.runId,
    });
    app.close();
  });

  it('tombstones DB record under registry lock and rejects stale expectedRunId against newer generation', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const registry = new WorkflowRegistryService(runtime);
    const first = await registry.createRun({
      workspace: 'repo',
      displayName: 'live',
      dryRun: false,
      workflowPath: '/tmp/wf.yml',
      env: { PO_SESSION_ID: 'owner-1' },
    });
    await registry.finalizeRun(first, { stage: 'error', outcome: 'failed', errorMessage: 'boom' });
    const claim = await registry.claimRunRecovery('repo', first.runKey);
    await registry.adoptRunRecoveryClaim('repo', first.runKey, claim.claimId);
    const second = await registry.createRun({
      workspace: 'repo',
      displayName: 'live',
      dryRun: false,
      workflowPath: '/tmp/wf.yml',
      recoveryClaimId: claim.claimId,
      env: { PO_SESSION_ID: 'owner-1' },
    });
    await registry.finalizeRun(second, { stage: 'completed', outcome: 'success' });
    const app = createWorkflowHubApi({ runtime, registry, sessionId: 'owner-1' });

    const stale = await app.request(`http://hub/runs/repo/${encodeURIComponent(first.runKey)}`, del(first.runId));
    expect(stale.status).toBe(409);
    await expect(registry.readRunByKey('repo', 'completed', first.runKey)).resolves.toMatchObject({
      runId: second.runId,
    });

    const current = await app.request(`http://hub/runs/repo/${encodeURIComponent(first.runKey)}`, del(second.runId));
    expect(current.status).toBe(200);
    await expect(registry.readRunByKey('repo', 'completed', first.runKey)).rejects.toThrow();
  });
});

/** Progress whose running step sits in the given place. */
function progressWithRef(ref: { kind: string; id: string }): object[] {
  return [
    { type: 'job', status: 'running', job: 'report', at: '2026-01-01T00:00:00.000Z' },
    { type: 'step', status: 'running', job: 'report', step: 'Report', at: '2026-01-01T00:00:00.000Z' },
    { type: 'step', status: 'running', job: 'report', step: 'Report', ref, at: '2026-01-01T00:00:01.000Z' },
  ];
}

function steerApi(
  current: WorkflowRunRecord,
  progress: object[],
  steer?: (id: string, message: string) => Promise<void>,
  sessionId: string | null = current.env?.PO_SESSION_ID ?? null,
) {
  const runDir = runDirectory();
  return createWorkflowHubApi({
    runtime: runtimeFor(runDir),
    registry: fakeRegistry(current, runDir, progress),
    terminal: fakeTerminal() as never,
    now: () => 1_000,
    ...(sessionId === null ? {} : { sessionId }),
    ...(steer === undefined ? {} : { steer }),
  });
}

const STEER = {
  method: 'POST',
  body: JSON.stringify({ message: '  focus on the failing test  ', expectedRunId: 'run-1' }),
};

describe('workflow hub api: steer', () => {
  it('only classifies proven pre-dispatch refusals, never an accepted then thrown delivery', async () => {
    const receive = vi.fn(async () => {
      throw new Error('generation_changed');
    });
    const progress = progressWithRef({ kind: 'session', id: 'step-1' });
    const stale = await steerApi(record({ stage: 'completed' }), progress, receive).request(BASE + '/steer', STEER);
    expect(await stale.json()).toMatchObject({ code: 'generation_changed' });
    expect(receive).not.toHaveBeenCalled();
    const uncertain = await steerApi(record(), progress, receive).request(BASE + '/steer', STEER);
    expect(uncertain.status).toBe(409);
    expect(await uncertain.json()).not.toHaveProperty('code');
    expect(receive).toHaveBeenCalledTimes(1);
  });
  it('guides the agent session the running step is in', async () => {
    const steer = vi.fn(async () => undefined);
    const app = steerApi(record(), progressWithRef({ kind: 'session', id: 'step-1' }), steer);

    const response = await app.request(`${BASE}/steer`, STEER);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delivered: true });
    expect(steer).toHaveBeenCalledWith('step-1', 'focus on the failing test');
  });

  it('guides the session of the step it names inside a parallel group', async () => {
    const steer = vi.fn(async () => undefined);
    const events = [
      { type: 'step', status: 'running', job: 'checks', step: 'A', ref: { kind: 'session', id: 'step-a' } },
      { type: 'step', status: 'running', job: 'checks', step: 'B', ref: { kind: 'session', id: 'step-b' } },
    ].map((event) => ({ ...event, at: '2026-01-01T00:00:00.000Z' }));
    const app = steerApi(record(), events, steer);

    const named = await app.request(`${BASE}/steer`, {
      method: 'POST',
      body: JSON.stringify({ message: 'check the fixture', step: 'step-a', expectedRunId: 'run-1' }),
    });
    const unknown = await app.request(`${BASE}/steer`, {
      method: 'POST',
      body: JSON.stringify({ message: 'x', step: 'another-session', expectedRunId: 'run-1' }),
    });

    expect(named.status).toBe(200);
    expect(steer).toHaveBeenCalledWith('step-a', 'check the fixture');
    expect(unknown.status).toBe(409);
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it('rejects the interrupted session until indexed recovery records its replacement', async () => {
    const steer = vi.fn(async () => undefined);
    const progress = progressWithRef({ kind: 'session', id: 'old' });
    const app = steerApi(record(), progress, steer);
    const request = (step?: string) =>
      app.request(`${BASE}/steer`, {
        method: 'POST',
        body: JSON.stringify({
          message: 'continue',
          expectedRunId: 'run-1',
          ...(step === undefined ? {} : { step }),
        }),
      });
    const append = (fields: object) =>
      progress.push({
        type: 'step',
        status: 'running',
        job: 'report',
        step: 'Report',
        at: '2026-01-01T00:01:00.000Z',
        ...fields,
      });
    // Prime the refs cache before recording the recovery start.
    expect((await request('old')).status).toBe(200);
    steer.mockClear();
    append({ index: 0, total: 1 });
    expect((await request('old')).status).toBe(409);
    expect((await request()).status).toBe(409);
    expect(steer).not.toHaveBeenCalled();
    append({ ref: { kind: 'session', id: 'replacement' } });
    append({ ref: { kind: 'session' } });
    expect((await request('old')).status).toBe(409);
    expect((await request('replacement')).status).toBe(200);
    expect((await request()).status).toBe(200);
    expect(steer.mock.calls).toEqual([
      ['replacement', 'continue'],
      ['replacement', 'continue'],
    ]);
  });

  it('refuses a step that runs in a terminal pane', async () => {
    const steer = vi.fn(async () => undefined);
    const app = steerApi(record(), progressWithRef({ kind: 'pane', id: '/tmp/p.sock' }), steer);

    const response = await app.request(`${BASE}/steer`, STEER);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'not_agent_step',
      error: 'The running step is not an agent session.',
    });
    expect(steer).not.toHaveBeenCalled();
  });

  it('refuses a settled run, an empty message, missing expectedRunId, and a mount without a session', async () => {
    const progress = progressWithRef({ kind: 'session', id: 'step-1' });
    const steer = vi.fn(async () => undefined);

    const settled = await steerApi(record({ stage: 'completed' }), progress, steer).request(`${BASE}/steer`, STEER);
    expect(settled.status).toBe(409);
    const empty = await steerApi(record(), progress, steer).request(`${BASE}/steer`, {
      method: 'POST',
      body: JSON.stringify({ message: '   ', expectedRunId: 'run-1' }),
    });
    expect(empty.status).toBe(400);
    const missingFence = await steerApi(record(), progress, steer).request(`${BASE}/steer`, {
      method: 'POST',
      body: JSON.stringify({ message: 'hello' }),
    });
    expect(missingFence.status).toBe(400);
    const sessionless = await steerApi(record(), progress, steer, null).request(`${BASE}/steer`, STEER);
    expect(sessionless.status).toBe(403);
    const hub = await steerApi(record(), progress).request(`${BASE}/steer`, STEER);
    expect(hub.status).toBe(409);
    expect(await hub.json()).toEqual({
      code: 'not_owner_session',
      error: 'Steering is available from the session that launched this run.',
    });
    expect(steer).not.toHaveBeenCalled();
  });

  it('re-verifies run generation and running step immediately before delivery (send-time fence)', async () => {
    const progress = progressWithRef({ kind: 'session', id: 'step-1' });
    const steer = vi.fn(async () => undefined);
    const current = record();
    const runDir = runDirectory();
    const baseRegistry = fakeRegistry(current, runDir, progress);
    const originalRead = baseRegistry.readRunByKey.bind(baseRegistry);
    let readCount = 0;
    vi.spyOn(baseRegistry, 'readRunByKey').mockImplementation(
      async (workspace: string | undefined, stage: WorkflowRunRecord['stage'], runKey: string) => {
        readCount += 1;
        if (readCount >= 2) {
          return { ...current, runId: 'run-2' };
        }
        return originalRead(workspace, stage, runKey);
      },
    );
    const app = createWorkflowHubApi({
      runtime: runtimeFor(runDir),
      registry: baseRegistry,
      terminal: fakeTerminal() as never,
      now: () => 1_000,
      sessionId: 'owner-1',
      steer,
    });

    const response = await app.request(`${BASE}/steer`, {
      method: 'POST',
      body: JSON.stringify({ message: 'stay on target', step: 'step-1', expectedRunId: 'run-1' }),
    });
    expect(response.status).toBe(409);
    expect(steer).not.toHaveBeenCalled();
  });

  it('passes on why the session refused the guidance', async () => {
    const steer = vi.fn(async () => {
      throw new Error('Only the parent session can drive this session.');
    });
    const app = steerApi(record(), progressWithRef({ kind: 'session', id: 'step-1' }), steer);

    const response = await app.request(`${BASE}/steer`, STEER);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Only the parent session can drive this session.' });
  });
});

describe('workflow hub api: stop', () => {
  const RUN_ID = '6c1f4a3e-0b7d-4c55-9a8e-2f1d3b4c5a6e';

  const stopBody = (expectedRunId = RUN_ID) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRunId }),
  });

  it('records a stop request against the running run it read', async () => {
    const { app, registry } = api(record({ runId: RUN_ID }));

    const response = await app.request(`${BASE}/stop`, stopBody());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requested: true });
    expect(registry.requestStop).toHaveBeenCalledWith(
      'repo',
      'blog-writing-4',
      'Stopped from the web workflow panel.',
      RUN_ID,
    );
  });

  it('refuses to stop a settled run', async () => {
    const { app, registry } = api(record({ stage: 'completed', runId: RUN_ID }));

    const response = await app.request(`${BASE}/stop`, stopBody());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Only a running or waiting workflow can be stopped.' });
    expect(registry.requestStop).not.toHaveBeenCalled();
  });

  it('releases wait and withdraws only recorded approval IDs when stopping a waiting run', async () => {
    const abandon = vi.fn(async () => 1);
    const abandonIds = vi.fn(async (ids: readonly string[]) => ids.length);
    const waiting = record({
      stage: 'error',
      runId: RUN_ID,
      wait: waitFixture(['step-a', 'step-b']),
    });
    const { app, registry } = api(waiting, runDirectory(), fakeTerminal(), process.platform, [], () => ({
      abandon,
      abandonIds,
    }));

    const response = await app.request(`${BASE}/stop`, stopBody());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requested: true, approvalWithdrawal: 'confirmed' });
    expect(registry.clearWait).toHaveBeenCalledWith(
      { workspace: 'repo', runKey: 'blog-writing-4', runId: RUN_ID },
      STOPPED_WHILE_WAITING,
      { stoppedByUser: true },
    );
    expect(abandonIds).toHaveBeenCalledWith(['apr-0', 'apr-1']);
    expect(abandon).not.toHaveBeenCalled();
    expect(registry.requestStop).not.toHaveBeenCalled();
  });

  it('skips blind session-wide abandon on legacy waits without recorded approval IDs', async () => {
    const abandon = vi.fn(async () => 1);
    const abandonIds = vi.fn(async (ids: readonly string[]) => ids.length);
    const legacyWait = waitFixture(['step-a']);
    legacyWait.entries = legacyWait.entries.map(({ approvalIds: _drop, ...rest }) => rest as never);
    const waiting = record({
      stage: 'error',
      runId: RUN_ID,
      wait: legacyWait,
    });
    const { app } = api(waiting, runDirectory(), fakeTerminal(), process.platform, [], () => ({
      abandon,
      abandonIds,
    }));

    const response = await app.request(`${BASE}/stop`, stopBody());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requested: true, approvalWithdrawal: 'unconfirmed' });
    expect(abandon).not.toHaveBeenCalled();
    expect(abandonIds).not.toHaveBeenCalled();
  });

  it('forwards approvals through createWorkflowApi to stop a waiting run for its owner', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const authorityHome = new WorkflowRegistryService(runtime).authorityId;
    const abandonIds = vi.fn(async (ids: readonly string[]) => ids.length);
    await writeWorkflowRun(runtime, authorityHome, {
      workspace: 'repo',
      stage: 'error',
      runKey: 'wait-run',
      record: {
        runId: RUN_ID,
        env: { PO_SESSION_ID: 'owner-1' },
        wait: waitFixture(['step-wait-1'], 'review'),
      },
    });
    const app = createWorkflowApi(
      runtime,
      undefined,
      async () => authorityHome,
      () => ({ abandon: vi.fn(), abandonIds }),
    ).start({
      scope: 'session',
      sessionId: 'owner-1',
      homeDirectory: home,
      environment: { WORKFLOW_MCP_HOME: home },
      onNotice: () => undefined,
    });
    const response = await app.fetch(new Request('http://hub/runs/repo/wait-run/stop', stopBody()));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requested: true, approvalWithdrawal: 'confirmed' });
    expect(abandonIds).toHaveBeenCalledWith(['apr-0']);
    app.close();
  });

  it('passes on why the engine refused the request', async () => {
    const { app, registry } = api(record({ runId: RUN_ID }));
    vi.mocked(registry.requestStop).mockRejectedValueOnce(new Error('Running workflow is stale: repo/blog-writing-4'));

    const response = await app.request(`${BASE}/stop`, stopBody());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Running workflow is stale: repo/blog-writing-4' });
  });
});

describe('workflow hub api: artifacts', () => {
  it('lists the declared entries first, with what is on disk beside them', async () => {
    const runDir = runDirectory({ 'research.md': 'facts', 'context.md': 'the prompt' });
    const { app } = api(
      record({
        runDirectory: {
          description: 'Drafts and evidence.',
          entries: [
            { path: 'research.md', kind: 'file', description: 'Verified facts.', 'produced-by': ['research'] },
            { path: 'post.md', kind: 'file', description: 'The article.', 'produced-by': ['finalize'] },
          ],
        },
      } as Partial<WorkflowRunRecord>),
      runDir,
    );
    const listed = (await (await app.request(`${BASE}/artifacts`)).json()) as WorkflowArtifactsResponse;
    expect(listed.description).toBe('Drafts and evidence.');
    expect(listed.artifacts.map((entry) => [entry.path, entry.state, entry.declared])).toEqual([
      ['research.md', 'written', true],
      ['post.md', 'pending', true],
      ['context.md', 'written', false],
    ]);
    expect(listed.artifacts[0]?.size).toBe(5);
  });

  it('lazily lists folder children and rejects traversal and external symlinks', async () => {
    const runDir = runDirectory();
    fs.mkdirSync(path.join(runDir, 'bin'));
    fs.writeFileSync(path.join(runDir, 'bin', 'result.md'), 'result');
    const outside = runDirectory({ 'secret.md': 'secret' });
    fs.symlinkSync(outside, path.join(runDir, 'escape'));
    const { app } = api(record(), runDir);
    const root = (await (await app.request(`${BASE}/artifacts`)).json()) as WorkflowArtifactsResponse;
    expect(root.artifacts.find((entry) => entry.path === 'bin')?.kind).toBe('directory');
    expect(root.artifacts.some((entry) => entry.path === 'bin/result.md')).toBe(false);
    const children = (await (await app.request(`${BASE}/artifacts?directory=bin`)).json()) as WorkflowArtifactsResponse;
    expect(children.artifacts.map((entry) => entry.path)).toEqual(['bin/result.md']);
    expect((await app.request(`${BASE}/artifacts?directory=../`)).status).toBe(400);
    expect((await app.request(`${BASE}/artifacts?directory=escape`)).status).toBe(400);
    expect((await app.request(`${BASE}/artifacts/escape/secret.md`)).status).toBe(400);
    expect((await app.request(`${BASE}/artifacts?directory=bin/result.md`)).status).toBe(409);
  });

  it('reads one text artifact with the media type used by its renderer', async () => {
    const { app } = api(record(), runDirectory({ 'post.md': '# title' }));
    const response = await app.request(`${BASE}/artifacts/post.md`);
    expect(response.status).toBe(200);
    const artifact = (await response.json()) as WorkflowArtifactContentResponse;
    expect(artifact).toMatchObject({ text: '# title', mimeType: 'text/markdown', truncated: false });
  });

  it('streams binary media with range and download headers', async () => {
    const { app } = api(record(), runDirectory({ 'clip.mp4': 'abcdef' }));
    const response = await app.request(`${BASE}/artifacts/clip.mp4?raw=1`, { headers: { range: 'bytes=1-3' } });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('content-range')).toBe('bytes 1-3/6');
    expect(await response.text()).toBe('bcd');
    const version = response.headers.get('etag')!;
    const next = await app.request(`${BASE}/artifacts/clip.mp4?raw=1`, {
      headers: { range: 'bytes=3-5', 'if-match': version },
    });
    expect(next.status).toBe(206);
    expect(await next.text()).toBe('def');
    expect(
      (
        await app.request(`${BASE}/artifacts/clip.mp4?raw=1`, {
          headers: { range: 'bytes=0-1', 'if-match': '"changed"' },
        })
      ).status,
    ).toBe(412);
    for (const range of ['bytes=0-1,3-4', 'bytes=-0', 'bytes=99-100', 'bad'])
      expect((await app.request(`${BASE}/artifacts/clip.mp4?raw=1`, { headers: { range } })).status).toBe(416);
  });

  it('keeps HTML preview text sandboxable and forces raw navigation to download', async () => {
    const { app } = api(record(), runDirectory({ 'report.html': '<h1>Report</h1>' }));
    const metadata = (await (
      await app.request(`${BASE}/artifacts/report.html`)
    ).json()) as WorkflowArtifactContentResponse;
    expect(metadata).toMatchObject({ mimeType: 'text/html', text: '<h1>Report</h1>' });
    const raw = await app.request(`${BASE}/artifacts/report.html?raw=1`);
    expect(raw.headers.get('content-disposition')).toContain('attachment');
    expect(raw.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('returns metadata without corrupting binary content as text', async () => {
    const { app } = api(record(), runDirectory({ 'brief.pdf': '%PDF-binary' }));
    const artifact = (await (
      await app.request(`${BASE}/artifacts/brief.pdf`)
    ).json()) as WorkflowArtifactContentResponse;
    expect(artifact.mimeType).toBe('application/pdf');
    expect(artifact.text).toBeUndefined();
  });

  it.each([
    ['image.png', 'image/png'],
    ['slides.pdf', 'application/pdf'],
    ['recording.mp3', 'audio/mpeg'],
    ['demo.webm', 'video/webm'],
    ['metrics.csv', 'text/csv'],
    ['data.json', 'application/json'],
  ])('classifies %s for its browser preview', async (filename, mimeType) => {
    const { app } = api(record(), runDirectory({ [filename]: 'content' }));
    const artifact = (await (
      await app.request(`${BASE}/artifacts/${filename}`)
    ).json()) as WorkflowArtifactContentResponse;
    expect(artifact.mimeType).toBe(mimeType);
  });
  it('answers 404 for a declared artifact no job has written yet', async () => {
    const { app } = api(record(), runDirectory());
    expect((await app.request(`${BASE}/artifacts/post.md`)).status).toBe(404);
  });

  // The path is supplied verbatim, so without this check the route would read
  // any file the hub process can reach.
  it('refuses a path that resolves outside the run directory', async () => {
    const { app } = api(record(), runDirectory({ 'post.md': 'x' }));
    const escaped = await app.request(`${BASE}/artifacts/..%2F..%2Fetc%2Fpasswd`);
    expect(escaped.status).toBe(400);
  });

  it("lists a path's sealed versions and reads an old one from its immutable bytes", async () => {
    const runDir = runDirectory();
    const store = createTestWorkflowStore();
    await store.admitRun({
      authorityId: 'test',
      workspaceId: 'repo',
      runKey: 'blog-writing-4',
      runId: 'run-1',
      launcherSessionId: 'launcher',
      attemptId: 'attempt-1',
      requestHash: 'hash-1',
      ownerSessionId: 'owner',
      configuration: {},
    });
    const runtime = createTestWorkflowRuntime({
      cwd: runDir,
      homeDirectory: runDir,
      temporaryDirectory: runDir,
      baseEnvironment: {},
      workflowStore: store,
    });
    const content = new WorkflowContentService(runtime);
    const run = { runId: 'run-1', runDir };
    fs.writeFileSync(path.join(runDir, 'post.md'), '# draft');
    const [draft] = await content.seal(run, [{ path: 'post.md', kind: 'file' }], { job: 'write', step: 'Draft' });
    fs.writeFileSync(path.join(runDir, 'post.md'), '# final');
    await content.seal(run, [{ path: 'post.md', kind: 'file' }], { job: 'edit', step: 'Polish' });
    const app = createWorkflowHubApi({
      runtime,
      registry: fakeRegistry(record(), runDir),
      terminal: fakeTerminal() as never,
      now: () => 1_000,
    });

    const history = (await (await app.request(`${BASE}/versions/post.md`)).json()) as WorkflowArtifactVersionsResponse;
    expect(history.versions.map(({ seq, job, step, swept }) => ({ seq, job, step, swept }))).toEqual([
      { seq: 1, job: 'write', step: 'Draft', swept: false },
      { seq: 2, job: 'edit', step: 'Polish', swept: false },
    ]);
    const old = (await (
      await app.request(`${BASE}/version/${draft!.versionId}`)
    ).json()) as WorkflowArtifactContentResponse;
    expect(old).toMatchObject({ path: 'post.md', text: '# draft', mimeType: 'text/markdown', truncated: false });
    expect((await app.request(`${BASE}/version/not-a-version`)).status).toBe(404);

    // The sealed bytes are private state: only the version routes read them.
    const listing = (await (await app.request(`${BASE}/artifacts`)).json()) as WorkflowArtifactsResponse;
    expect(listing.artifacts.some((entry) => entry.path.startsWith('.workflow'))).toBe(false);
    expect((await app.request(`${BASE}/artifacts/${draft!.objectKey}`)).status).toBe(403);

    await store.markArtifactVersionsSwept([draft!.versionId]);
    expect((await app.request(`${BASE}/version/${draft!.versionId}`)).status).toBe(410);
  });
});

describe('workflow hub api: launch', () => {
  const LAUNCH = { method: 'POST', body: JSON.stringify({ workflowPath: '/tmp/build.workflow.yml', runner: 'runA' }) };

  it('launches into the mounting session and answers what the launch reported', async () => {
    const launch = vi.fn(async () => ({ text: 'Run key: run-1' }));
    const app = createWorkflowHubApi({
      runtime: runtimeFor(runDirectory()),
      registry: fakeRegistry(record(), runDirectory()),
      terminal: fakeTerminal() as never,
      launch,
    });

    const response = await app.request('/launch', LAUNCH);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: 'Run key: run-1' });
    expect(launch).toHaveBeenCalledWith({ workflowPath: '/tmp/build.workflow.yml', runner: 'runA' });
  });

  it('keeps the host-admitted member separate from all request claims', async () => {
    const launch = vi.fn(async () => ({ text: 'Registered' }));
    const mount = createWorkflowApi(runtimeFor(runDirectory()), launch).start({ scope: 'session', onNotice: () => {} });
    const claims = { workflowPath: '/tmp/build.workflow.yml', enablingMember: { subject: 'claim' } };
    const request = () =>
      new Request('http://po.local/launch', {
        method: 'POST',
        body: JSON.stringify(claims),
        headers: { 'x-po-api-caller-federation': JSON.stringify({ principal: { subject: 'claim' } }) },
      });
    const member = { issuer: 'https://po.test', subject: 'verified', org: 'org' };
    try {
      expect((await mount.fetch(request())).status).toBe(200);
      expect((await mount.fetch(request(), member)).status).toBe(200);
      expect(launch.mock.calls).toEqual([[claims], [claims, member]]);
    } finally {
      mount.close();
    }
  });
  it('refuses a mount with no session runtime to launch into', async () => {
    const app = createWorkflowHubApi({
      runtime: runtimeFor(runDirectory()),
      registry: fakeRegistry(record(), runDirectory()),
      terminal: fakeTerminal() as never,
    });

    const response = await app.request('/launch', LAUNCH);

    expect(response.status).toBe(409);
  });
});

const LOCAL_CALLER = {
  'x-po-api-caller-locality': 'local',
  'x-po-api-caller-step-up': 'not-required',
};

describe('workflow hub api: open run directory', () => {
  it.each(['running', 'completed', 'error'] as const)(
    'opens the current %s folder without accepting a client path',
    async (stage) => {
      const { app, runDir, shellExec } = api(record({ stage }), runDirectory(), fakeTerminal(), 'darwin');
      const response = await app.request(`${BASE}/open-directory`, {
        method: 'POST',
        headers: LOCAL_CALLER,
        body: JSON.stringify({ path: '/etc' }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ opened: true });
      expect(shellExec).toHaveBeenLastCalledWith(
        ['/usr/bin/open', '-a', 'Finder', runDir],
        expect.objectContaining({ cwd: runDir, env: {}, inheritEnv: false, timeout: 5 }),
        expect.anything(),
      );
    },
  );

  it('refuses remote and unstamped callers before resolving a folder', async () => {
    const { app, registry } = api();
    const read = vi.spyOn(registry, 'readRunByKey');
    for (const headers of [
      {},
      {
        'x-po-api-caller-locality': 'remote',
        'x-po-api-caller-device-id': 'device',
        'x-po-api-caller-step-up': 'verified',
      },
    ]) {
      expect((await app.request(`${BASE}/open-directory`, { method: 'POST', headers })).status).toBe(403);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses missing and unsafe identities', async () => {
    const { app } = api();
    for (const key of ['missing', '..%2Fetc']) {
      expect(
        (await app.request(`http://hub/runs/repo/${key}/open-directory`, { method: 'POST', headers: LOCAL_CALLER }))
          .status,
      ).toBe(404);
    }
  });

  it('reports unsupported platforms and missing directories', async () => {
    const runDir = runDirectory();
    const linux = api(record(), runDir, fakeTerminal(), 'linux');
    expect((await linux.app.request(`${BASE}/open-directory`, { method: 'POST', headers: LOCAL_CALLER })).status).toBe(
      409,
    );
    fs.rmSync(runDir, { recursive: true });
    const mac = api(record(), runDir, fakeTerminal(), 'darwin');
    expect((await mac.app.request(`${BASE}/open-directory`, { method: 'POST', headers: LOCAL_CALLER })).status).toBe(
      409,
    );
  });

  it('returns the opener error to the reader', async () => {
    const { app, shellExec } = api(record(), runDirectory(), fakeTerminal(), 'darwin');
    shellExec.mockRejectedValueOnce(new Error('Finder could not be opened'));
    const response = await app.request(`${BASE}/open-directory`, { method: 'POST', headers: LOCAL_CALLER });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Finder could not be opened' });
  });
});

describe('finite native screen snapshots', () => {
  it('returns a bounded snapshot without taking or dropping the keyboard lease', async () => {
    const { app } = api(
      record(),
      runDirectory(),
      fakeTerminal({ screen: () => Promise.resolve(Array.from({ length: 60 }, () => 'x'.repeat(5000))) }),
    );
    const control = (await (
      await app.request(`${BASE}/control`, { method: 'POST', body: '{}' })
    ).json()) as WorkflowControlResponse;
    const response = await app.request(`${BASE}/screen`);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = (await response.json()) as { lines: string[]; truncated: boolean };
    expect(body.lines).toHaveLength(48);
    expect(body.lines.every((line) => line.length === 4096)).toBe(true);
    expect(body.truncated).toBe(true);
    expect(
      (await app.request(`${BASE}/keys`, { method: 'POST', body: JSON.stringify({ token: control.token, data: 'y' }) }))
        .status,
    ).toBe(204);
  });
  it('preserves registry path guards and unreadable terminal capabilities', async () => {
    const { app, terminal } = api(
      record(),
      runDirectory(),
      fakeTerminal({ capabilities: () => ({ readable: false, writable: false, resizable: false }) }),
    );
    expect((await app.request('http://hub/runs/repo/..%2Fetc/screen')).status).toBe(404);
    const snapshot = (await (await app.request(`${BASE}/screen`)).json()) as {
      lines: string[];
      capabilities: { readable: boolean };
    };
    expect(snapshot.lines).toEqual([]);
    expect(snapshot.capabilities.readable).toBe(false);
    expect(terminal.write).not.toHaveBeenCalled();
  });
});

it('re-reads the session catalog after a workflow is written outside an agent tool call', async () => {
  const cwd = runDirectory();
  const app = createWorkflowApi(runtimeFor(cwd)).start({
    scope: 'session',
    sessionId: 'session-1',
    cwd,
    homeDirectory: cwd,
    environment: {},
    onNotice: () => undefined,
  });
  const read = () => app.fetch(new Request('http://hub/catalog'));
  expect(await (await read()).json()).toEqual({ cwd, workflows: [] });
  fs.writeFileSync(
    path.join(cwd, 'fresh.workflow.yml'),
    'name: Fresh\njobs:\n  smoke:\n    steps:\n      - run: echo marker\n',
  );
  const response = await read();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    cwd,
    workflows: [{ name: 'Fresh', relativePath: 'fresh.workflow.yml' }],
  });
  fs.rmSync(cwd, { recursive: true });
  const unavailable = await read();
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: 'The workflow catalog could not be read.' });
  app.close();
});

it('labels requests with fixed operations, never workspace, run or artifact parameters', async () => {
  const runDir = runDirectory();
  const app = createWorkflowApi(runtimeFor(runDir)).start({
    scope: 'host',
    homeDirectory: runDir,
    environment: {},
    onNotice: () => undefined,
  });
  for (const [url, method, operation] of [
    ['/runs/SECRET/SECRET/artifacts', 'GET', 'artifacts'],
    ['/runs/SECRET/SECRET/artifacts/SECRET.md', 'GET', 'artifact'],
    ['/runs/SECRET/SECRET/stop', 'POST', 'stop'],
    ['/runs/SECRET/SECRET/pause', 'POST', 'pause'],
    ['/runs/SECRET/SECRET/resume', 'POST', 'resume'],
    ['/SECRET', 'GET', 'other'],
  ]) {
    await app.fetch(new Request(`http://hub${url}`, { method }));
    expect(requestSpans).toHaveBeenLastCalledWith('po_workflow.request', { operation }, expect.any(Function));
  }
  app.close();
});

it('resolves a session mount home through the effective artifact root before the reconstructed path', async () => {
  const home = runDirectory();
  const resolveHome = vi.fn(async () => path.join(home, 'effective', 'workflow'));
  const app = createWorkflowApi(runtimeFor(home), undefined, resolveHome).start({
    scope: 'session',
    sessionId: 'session-1',
    homeDirectory: home,
    environment: { WORKFLOW_MCP_HOME: home },
    onNotice: () => undefined,
  });
  await app.fetch(new Request('http://hub/step-runs/step-1'));
  expect(resolveHome).toHaveBeenCalledWith('session-1');
  app.close();
});

describe('step runs', () => {
  const stepEvent = (id: string) => ({
    type: 'step',
    status: 'completed',
    job: 'pair',
    step: 'left step',
    ref: { kind: 'session', id },
    at: new Date(0).toISOString(),
  });
  const now = vi.fn(() => 1_000);
  const start = (runtime: WorkflowRuntimeContext, home: string, sessionId?: string) =>
    createWorkflowApi(runtime, undefined, undefined, undefined, now).start({
      scope: sessionId === undefined ? 'host' : 'session',
      ...(sessionId === undefined ? {} : { sessionId }),
      homeDirectory: home,
      environment: { WORKFLOW_MCP_HOME: home },
      onNotice: () => undefined,
    });

  it('answers a finished run a session was a step of, and none it was not', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const mine = { workspace: 'repo', stage: 'completed' as const, runKey: 'mine', progress: [stepEvent('step-1')] };
    await writeWorkflowRun(runtime, home, mine);
    await writeWorkflowRun(runtime, home, { ...mine, runKey: 'other', progress: [stepEvent('step-2')] });
    const app = start(runtime, home);
    const response = await app.fetch(new Request('http://hub/step-runs/step-1'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as WorkflowStepRunsResponse;
    expect(body.runs.map((run) => run.runKey)).toEqual(['mine']);
    expect(now).toHaveBeenCalledOnce();
    app.close();
  });

  it('lets a session mount read only its own step runs', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    await writeWorkflowRun(runtime, home, {
      workspace: 'repo',
      stage: 'completed',
      runKey: 'mine',
      progress: [stepEvent('step-1')],
    });
    const app = start(runtime, home, 'step-1');
    expect((await app.fetch(new Request('http://hub/step-runs/step-2'))).status).toBe(403);
    expect((await app.fetch(new Request('http://hub/step-runs/step-1'))).status).toBe(200);
    expect((await app.fetch(new Request('http://hub/step-runs/bad%2Fid'))).status).toBe(400);
    app.close();
  });
});

describe('workflow hub api: pause and resume', () => {
  const start = (runtime: WorkflowRuntimeContext, home: string, sessionId?: string) =>
    createWorkflowApi(runtime, undefined, async () => new WorkflowRegistryService(runtime).authorityId).start({
      scope: sessionId === undefined ? 'host' : 'session',
      ...(sessionId === undefined ? {} : { sessionId }),
      homeDirectory: home,
      environment: {},
      onNotice: () => undefined,
    });

  const post = (
    app: ReturnType<typeof start>,
    runKey: string,
    pathSegment: 'pause' | 'resume',
    body?: Record<string, unknown>,
  ) =>
    app.fetch(
      new Request(`http://hub/runs/repo/${encodeURIComponent(runKey)}/${pathSegment}`, {
        method: 'POST',
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  it('returns 404 when the run does not exist', async () => {
    const home = runDirectory();
    const app = start(runtimeFor(home), home, 'owner-1');
    expect((await post(app, 'missing', 'pause')).status).toBe(404);
    expect((await post(app, 'missing', 'resume')).status).toBe(404);
    app.close();
  });

  it('hides foreign runs (404) on a session mount and rejects non-owner pause/resume with 403', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const registry = new WorkflowRegistryService(runtime);
    const created = await registry.createRun({
      workspace: 'repo',
      displayName: 'live',
      dryRun: false,
      workflowPath: '/tmp/wf.yml',
      env: { PO_SESSION_ID: 'owner-1' },
    });
    const sessionApp = start(runtime, home, 'other-session');
    expect((await post(sessionApp, created.runKey, 'pause')).status).toBe(404);
    expect((await post(sessionApp, created.runKey, 'resume')).status).toBe(404);
    sessionApp.close();

    const hubWithSession = createWorkflowHubApi({ runtime, registry, sessionId: 'other-session' });
    expect(
      (
        await hubWithSession.fetch(
          new Request(`http://hub/runs/repo/${encodeURIComponent(created.runKey)}/pause`, { method: 'POST' }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await hubWithSession.fetch(
          new Request(`http://hub/runs/repo/${encodeURIComponent(created.runKey)}/resume`, { method: 'POST' }),
        )
      ).status,
    ).toBe(403);
  });

  it('returns 409 when expectedRunId mismatches or the run is not paused', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const registry = new WorkflowRegistryService(runtime);
    const created = await registry.createRun({
      workspace: 'repo',
      displayName: 'live',
      dryRun: false,
      workflowPath: '/tmp/wf.yml',
      env: { PO_SESSION_ID: 'owner-1' },
    });
    const app = start(runtime, home, 'owner-1');
    expect((await post(app, created.runKey, 'pause', { expectedRunId: 'stale-id' })).status).toBe(409);
    expect((await post(app, created.runKey, 'resume', { expectedRunId: 'stale-id' })).status).toBe(409);
    expect((await post(app, created.runKey, 'resume')).status).toBe(400);
    expect((await post(app, created.runKey, 'resume', { expectedRunId: created.runId })).status).toBe(409);
    app.close();
  });

  it('pauses a running run and resumes it once paused for the owning session', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const registry = new WorkflowRegistryService(runtime);
    const created = await registry.createRun({
      workspace: 'repo',
      displayName: 'live',
      dryRun: false,
      workflowPath: '/tmp/wf.yml',
      env: { PO_SESSION_ID: 'owner-1' },
    });
    const app = start(runtime, home, 'owner-1');

    const pauseResponse = await post(app, created.runKey, 'pause', {
      reason: 'check output',
      expectedRunId: created.runId,
    });
    expect(pauseResponse.status).toBe(200);
    await expect(pauseResponse.json()).resolves.toEqual({ requested: true });
    expect((await registry.readRunByKey('repo', 'running', created.runKey)).executionState).toBe('pause_requested');

    const paused = await registry.readRunByKey('repo', 'running', created.runKey);
    await registry.updateExecutionState(created, 'paused', {
      ...paused.executionCursor,
      executionGeneration: 1,
      phase: 'step',
      resumeMode: 'replay-current',
    });

    const resumeResponse = await post(app, created.runKey, 'resume', { expectedRunId: created.runId });
    expect(resumeResponse.status).toBe(200);
    await expect(resumeResponse.json()).resolves.toEqual({ requested: true });
    expect((await registry.readRunByKey('repo', 'running', created.runKey)).executionState).toBe('resume_requested');
    app.close();
  });
});

describe('malformed JSON bodies', () => {
  it('rejects malformed and non-object JSON bodies with 400 on every route', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const registry = new WorkflowRegistryService(runtime);
    const created = await registry.createRun({
      workspace: 'repo',
      displayName: 'live',
      dryRun: false,
      workflowPath: '/tmp/wf.yml',
      env: { PO_SESSION_ID: 'owner-1' },
    });
    const launch = vi.fn(async () => ({ text: 'Launched', runKey: 'launched', runId: 'run-2', workspace: 'repo' }));
    const app = createWorkflowHubApi({ runtime, registry, sessionId: 'owner-1', launch });
    const runBase = `http://hub/runs/repo/${encodeURIComponent(created.runKey)}`;
    const expectedError = { error: 'Request body must be a valid JSON object.' };

    const targets: Array<{ url: string; method: 'POST' | 'DELETE' }> = [
      { url: `${runBase}/control`, method: 'POST' },
      { url: `${runBase}/keys`, method: 'POST' },
      { url: `${runBase}/resize`, method: 'POST' },
      { url: `${runBase}/stop`, method: 'POST' },
      { url: `${runBase}/pause`, method: 'POST' },
      { url: `${runBase}/resume`, method: 'POST' },
      { url: `${runBase}/steer`, method: 'POST' },
      { url: 'http://hub/launch', method: 'POST' },
      { url: runBase, method: 'DELETE' },
    ];

    for (const target of targets) {
      const response = await app.fetch(
        new Request(target.url, {
          method: target.method,
          headers: { 'content-type': 'application/json' },
          body: '{not json',
        }),
      );
      expect(response.status, `${target.method} ${target.url}`).toBe(400);
      await expect(response.json()).resolves.toEqual(expectedError);
    }

    for (const badBody of ['[]', '"text"', '123', 'null', 'true']) {
      const response = await app.fetch(
        new Request('http://hub/launch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: badBody,
        }),
      );
      expect(response.status, `launch body=${badBody}`).toBe(400);
      await expect(response.json()).resolves.toEqual(expectedError);
    }
    expect(launch).not.toHaveBeenCalled();
  });

  it('still treats an absent or blank body as an empty object', async () => {
    const home = runDirectory();
    const runtime = runtimeFor(home);
    const registry = new WorkflowRegistryService(runtime);
    const launch = vi.fn(async () => ({ text: 'Launched', runKey: 'launched', runId: 'run-2', workspace: 'repo' }));
    const app = createWorkflowHubApi({ runtime, registry, sessionId: 'owner-1', launch });

    const empty = await app.fetch(new Request('http://hub/launch', { method: 'POST' }));
    expect(empty.status).toBe(200);
    const blank = await app.fetch(new Request('http://hub/launch', { method: 'POST', body: '   ' }));
    expect(blank.status).toBe(200);
    expect(launch).toHaveBeenNthCalledWith(1, {});
    expect(launch).toHaveBeenNthCalledWith(2, {});
  });
});
