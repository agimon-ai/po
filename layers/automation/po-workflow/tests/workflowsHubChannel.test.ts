import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { createHeadlessHub } from '@agimon-ai/po-core/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations from '../generated/migrations';
import { WorkflowParserService } from '../src/services/WorkflowParserService';
import { WorkflowRegistryService } from '../src/services/WorkflowRegistryService';
import { presentWorkflowRuns, runBelongsToSession, runLaunchedBySession } from '../src/services/workflowRuns';
import { createWorkflowsChannel } from '../src/services/workflowsHubChannel';
import { PoDbWorkflowStoreService } from '../src/services/workflowStore';
import { type ReadWorkflowRunsOptions, readWorkflowRuns } from '../src/services/workflowWatcher';
import { closeTestWorkflowStore, createTestWorkflowRuntime, createTestWorkflowStore } from './helpers/workflowRuntime';
import { moveWorkflowRun, writeWorkflowRun } from './support/workflowRuns';

// One runtime per home, so fixtures and reads share its workflow store.
const runtimes = new Map<string, ReturnType<typeof createTestWorkflowRuntime>>();
function runtimeFor(home: string) {
  let runtime = runtimes.get(home);
  if (runtime === undefined) {
    runtime = createTestWorkflowRuntime({
      cwd: home,
      homeDirectory: home,
      temporaryDirectory: home,
      baseEnvironment: {},
    });
    runtimes.set(home, runtime);
  }
  return runtime;
}

let cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function freshHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-wfchan-'));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

interface FakeHost extends PoHubChannelHost {
  published: Array<{ sessionId: string; payload: unknown }>;
  emit(sessionId: string, payload: unknown): void;
}

function fakeHost(scopes: PoHubSessionScope[]): FakeHost {
  const published: FakeHost['published'] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const key = (sessionId: string): string => `workflow_runs:${sessionId}`;
  return {
    published,
    sessions: () => scopes,
    directEvents: {
      publish: (frameType, sessionId, payload) => {
        for (const listener of listeners.get(`${frameType}:${sessionId}`) ?? []) listener(payload);
      },
      subscribe: (frameType, sessionId, listener) => {
        const eventKey = `${frameType}:${sessionId}`;
        const current = listeners.get(eventKey) ?? new Set<(payload: unknown) => void>();
        current.add(listener);
        listeners.set(eventKey, current);
        return () => {
          current.delete(listener);
          if (current.size === 0) listeners.delete(eventKey);
        };
      },
      close: () => listeners.clear(),
    },
    emit: (sessionId, payload) => {
      for (const listener of listeners.get(key(sessionId)) ?? []) listener(payload);
    },
    publish: (sessionId, payload) => published.push({ sessionId, payload }),
    requestSessionApi: () => Promise.resolve(Response.json({ error: 'not implemented' }, { status: 501 })),
    onNotice: () => undefined,
  };
}

async function payloadForSession(home: string, sessionId: string) {
  const parsed = (await readWorkflowRuns(runtimeFor(home), { homeDir: home })).filter((run) =>
    runBelongsToSession(run, sessionId),
  );
  return {
    runs: presentWorkflowRuns(
      parsed.map((run) => run.view),
      Date.now(),
    ),
  };
}

function runsOf(payload: unknown): Array<Record<string, unknown>> {
  return (payload as { runs: Array<Record<string, unknown>> }).runs;
}

describe('the workflows hub channel', () => {
  it('seeds the full definition and overlays progress without losing future or nested steps', async () => {
    const home = freshHome();
    const workflowPath = path.join(home, 'release.workflow.yaml');
    fs.writeFileSync(
      workflowPath,
      JSON.stringify({
        name: 'Release',
        pre: { steps: [{ name: 'prepare', run: 'true' }] },
        jobs: {
          publish: { needs: ['build'], steps: [{ name: 'ship', run: 'true' }] },
          '.base': { steps: [{ run: 'true' }] },
          build: {
            extends: '.base',
            preJob: { steps: [{ name: 'before build', run: 'true' }] },
            steps: [{ name: 'checks', parallel: [{ name: 'unit', run: 'true' }, { run: 'true' }] }],
            postJob: { steps: [{ name: 'after build', run: 'true' }] },
          },
        },
        post: { steps: [{ name: 'cleanup', run: 'true' }] },
      }),
    );
    const at = new Date().toISOString();
    const fixture = {
      workspace: 'default',
      stage: 'running' as const,
      record: { workflowPath, env: { PO_SESSION_ID: 'owner' } },
    };
    await writeWorkflowRun(runtimeFor(home), home, { ...fixture, runKey: 'not-started' });
    await writeWorkflowRun(runtimeFor(home), home, {
      ...fixture,
      runKey: 'moving',
      progress: [
        { type: 'job', status: 'completed', job: 'pre', at },
        { type: 'step', status: 'completed', job: 'pre', step: 'prepare', at },
        { type: 'job', status: 'running', job: 'build', index: 0, total: 2, at },
        {
          type: 'step',
          status: 'running',
          job: 'build',
          step: 'unit',
          group: 'checks',
          ref: { kind: 'session', id: 'child' },
          at,
        },
      ],
    });
    const runs = await readWorkflowRuns(runtimeFor(home), { homeDir: home });
    const moving = runs.find((run) => run.view.runKey === 'moving')!.view;
    expect(moving.jobs.map((job) => [job.name, job.status])).toEqual([
      ['pre', 'completed'],
      ['build', 'running'],
      ['publish', 'pending'],
      ['post', 'pending'],
    ]);
    expect(moving.jobs[1]?.steps).toEqual([
      { name: 'before build', status: 'pending' },
      { name: 'step 1', status: 'pending' },
      { name: 'unit', status: 'running', group: 'checks', ref: { kind: 'session', id: 'child' }, startedAt: at },
      { name: 'checks 2', status: 'pending', group: 'checks' },
      { name: 'after build', status: 'pending' },
    ]);
    expect(moving.position).toEqual({ job: 'build', step: 'unit', index: 0, total: 2 });
    expect(
      runs.find((run) => run.view.runKey === 'not-started')?.view.jobs.every((job) => job.status === 'pending'),
    ).toBe(true);

    fs.unlinkSync(workflowPath);
    const fallback = (await readWorkflowRuns(runtimeFor(home), { homeDir: home })).find(
      (run) => run.view.runKey === 'moving',
    )!.view;
    expect(fallback.jobs.map((job) => job.name)).toEqual(['pre', 'build']);
    expect(fallback.jobs[1]?.steps[0]?.ref?.id).toBe('child');
  });

  it('seeds owned runs once and accepts lifecycle updates through direct events', async () => {
    const home = freshHome();
    const scope = { sessionId: 'owner', cwd: '/nowhere' };
    const host = fakeHost([scope]);
    await writeWorkflowRun(runtimeFor(home), home, {
      workspace: 'default',
      stage: 'running',
      runKey: 'mine',
      record: { env: { PO_SESSION_ID: 'owner' } },
      progress: [{ type: 'job', status: 'running', job: 'build', index: 0, total: 1, at: new Date().toISOString() }],
    });
    await writeWorkflowRun(runtimeFor(home), home, {
      workspace: 'default',
      stage: 'running',
      runKey: 'foreign',
      record: { env: { PO_SESSION_ID: 'someone-else' } },
    });

    const source = createWorkflowsChannel({ read: () => readWorkflowRuns(runtimeFor(home), { homeDir: home }) }).start(
      host,
    );
    cleanups.push(() => source.close());
    source.sessionAdded?.(scope);
    await vi.waitFor(() => expect(source.payloadFor(scope)).toBeDefined());

    expect(host.published).toHaveLength(1);
    expect(host.published[0]?.sessionId).toBe('owner');
    expect(runsOf(host.published[0]?.payload).map((run) => run.runKey)).toEqual(['mine']);
    expect(runsOf(source.payloadFor(scope)).map((run) => run.runKey)).toEqual(['mine']);

    await moveWorkflowRun(runtimeFor(home), home, { workspace: 'default', runKey: 'mine' }, 'error', {
      outcome: 'failed',
      errorMessage: 'boom',
      failedJob: 'build',
      finishedAt: new Date().toISOString(),
    });
    host.emit('owner', await payloadForSession(home, 'owner'));

    expect(runsOf(source.payloadFor(scope))[0]).toMatchObject({ errorMessage: 'boom', failedJob: 'build' });
    expect(host.published).toHaveLength(2);
  });

  it('keeps two sessions isolated in one repository', async () => {
    const home = freshHome();
    const first = { sessionId: 'first', cwd: '/workspace' };
    const second = { sessionId: 'second', cwd: '/workspace' };
    const host = fakeHost([first, second]);
    await writeWorkflowRun(runtimeFor(home), home, {
      workspace: 'default',
      stage: 'running',
      runKey: 'first-run',
      record: { env: { PO_SESSION_ID: 'first' } },
    });
    await writeWorkflowRun(runtimeFor(home), home, {
      workspace: 'default',
      stage: 'running',
      runKey: 'second-run',
      record: { env: { PO_SESSION_ID: 'second' } },
    });

    const source = createWorkflowsChannel({ read: () => readWorkflowRuns(runtimeFor(home), { homeDir: home }) }).start(
      host,
    );
    cleanups.push(() => source.close());
    source.sessionAdded?.(first);
    source.sessionAdded?.(second);
    await vi.waitFor(() => {
      expect(source.payloadFor(first)).toBeDefined();
      expect(source.payloadFor(second)).toBeDefined();
    });

    expect(runsOf(source.payloadFor(first)).map((run) => run.runKey)).toEqual(['first-run']);
    expect(runsOf(source.payloadFor(second)).map((run) => run.runKey)).toEqual(['second-run']);
    for (const entry of host.published) {
      const expected = entry.sessionId === 'first' ? 'first-run' : 'second-run';
      expect(runsOf(entry.payload).map((run) => run.runKey)).toEqual([expected]);
    }
  });

  it('lists the runs a session handed to its workflow sessions, live and after they are released', async () => {
    const home = freshHome();
    const parent = { sessionId: 'parent', cwd: '/workspace' };
    const child = { sessionId: 'child', cwd: '/workspace' };
    const host = fakeHost([parent, child]);
    await writeWorkflowRun(runtimeFor(home), home, {
      workspace: 'default',
      stage: 'running',
      runKey: 'handed-run',
      record: { env: { PO_SESSION_ID: 'child', PO_WORKFLOW_LAUNCHER_SESSION_ID: 'parent' } },
    });
    await writeWorkflowRun(runtimeFor(home), home, {
      workspace: 'default',
      stage: 'completed',
      runKey: 'released-run',
      record: { env: { PO_SESSION_ID: 'gone', PO_WORKFLOW_LAUNCHER_SESSION_ID: 'parent' }, outcome: 'success' },
    });

    const source = createWorkflowsChannel({ read: () => readWorkflowRuns(runtimeFor(home), { homeDir: home }) }).start(
      host,
    );
    cleanups.push(() => source.close());
    source.sessionAdded?.(parent);
    source.sessionAdded?.(child);
    await vi.waitFor(() => {
      expect(source.payloadFor(parent)).toBeDefined();
      expect(source.payloadFor(child)).toBeDefined();
    });

    // The registry seeds both, the released workflow session's run included.
    expect(
      runsOf(source.payloadFor(parent))
        .map((run) => String(run.runKey))
        .sort((left, right) => left.localeCompare(right)),
    ).toEqual(['handed-run', 'released-run']);
    expect(runsOf(source.payloadFor(child)).map((run) => run.runKey)).toEqual(['handed-run']);
    expect(runsOf(source.payloadFor(parent)).find((run) => run.runKey === 'handed-run')).toMatchObject({
      ownerSessionId: 'child',
      ownerLive: true,
      launcherSessionId: 'parent',
    });
    expect(runsOf(source.payloadFor(parent)).find((run) => run.runKey === 'released-run')).toMatchObject({
      ownerSessionId: 'gone',
      ownerLive: false,
    });

    // The owner's live update reaches its launcher without the launcher publishing anything.
    const update = runsOf(source.payloadFor(child)).map((run) => ({ ...run, position: { job: 'build' } }));
    host.emit('child', { runs: update });
    expect(runsOf(source.payloadFor(parent)).find((run) => run.runKey === 'handed-run')).toMatchObject({
      position: { job: 'build' },
    });

    // The launcher's own update keeps the handed runs beside its own.
    host.emit('parent', { runs: [] });
    expect(
      runsOf(source.payloadFor(parent))
        .map((run) => String(run.runKey))
        .sort((left, right) => left.localeCompare(right)),
    ).toEqual(['handed-run', 'released-run']);

    // A launcher lists what it launched too; the board shows the run once, as its owner last reported it.
    const stale = runsOf(source.payloadFor(child)).map((run) => ({ ...run, position: undefined }));
    host.emit('parent', { runs: stale });
    const handed = runsOf(source.payloadFor(parent)).filter((run) => run.runKey === 'handed-run');
    expect(handed).toHaveLength(1);
    expect(handed[0]).toMatchObject({ position: { job: 'build' } });
    // A removed workflow session's rows stay with its launcher, and ownerLive flips to false.
    source.sessionRemoved?.('child');
    const afterRemoval = runsOf(source.payloadFor(parent)).find((run) => run.runKey === 'handed-run');
    expect(afterRemoval).toMatchObject({ runKey: 'handed-run', ownerLive: false });
  });

  it('gives a step session only the run its step ran in, apart from its own runs', () => {
    const scopes = ['owner', 'step', 'other'].map((sessionId) => ({ sessionId, cwd: '/w' }));
    const host = fakeHost(scopes);
    const source = createWorkflowsChannel({ read: () => [] }).start(host);
    cleanups.push(() => source.close());
    const run = (runKey: string, stepSession: string, startedAt = '2026-11-13T00:00:00.000Z') => ({
      runKey,
      workspace: 'default',
      displayName: runKey,
      workflowPath: `/w/${runKey}.workflow.yml`,
      stage: 'running',
      startedAt,
      ownerSessionId: 'owner',
      jobs: [
        {
          name: 'brief',
          phase: 'job',
          status: 'running',
          steps: [{ name: 'lead', status: 'running', ref: { kind: 'session', id: stepSession } }],
        },
      ],
    });
    source.sessionAdded?.(scopes[0]!);
    host.emit('owner', { runs: [run('briefs', 'step'), run('unrelated', 'someone-else')] });
    // A step session that joins after its owner reported takes the owner's live run straight away.
    source.sessionAdded?.(scopes[1]!);
    source.sessionAdded?.(scopes[2]!);
    host.emit('step', { runs: [] });
    host.emit('other', { runs: [] });

    const stepPayload = source.payloadFor(scopes[1]!) as { runs: unknown[]; parentRuns?: Array<{ runKey: string }> };
    expect(stepPayload.runs).toEqual([]);
    expect(stepPayload.parentRuns?.map((entry) => entry.runKey)).toEqual(['briefs']);
    expect(source.payloadFor(scopes[2]!)).not.toHaveProperty('parentRuns');
    expect(source.payloadFor(scopes[0]!)).not.toHaveProperty('parentRuns');

    // The owner's later reports keep reaching the step.
    host.emit('owner', { runs: [{ ...run('briefs', 'step'), position: { job: 'brief' } }] });
    expect((source.payloadFor(scopes[1]!) as { parentRuns: unknown[] }).parentRuns).toMatchObject([
      { runKey: 'briefs', position: { job: 'brief' } },
    ]);
    // A retry that records a new session for the step drops the old step session's parent.
    host.emit('owner', { runs: [run('briefs', 'retried-step')] });
    expect(source.payloadFor(scopes[1]!)).not.toHaveProperty('parentRuns');
  });

  it('seeds a step session from a released owner’s durable run', async () => {
    const home = freshHome();
    const at = new Date().toISOString();
    await writeWorkflowRun(runtimeFor(home), home, {
      workspace: 'default',
      stage: 'completed',
      runKey: 'done-run',
      record: { env: { PO_SESSION_ID: 'gone-owner' }, outcome: 'success' },
      progress: [
        { type: 'job', status: 'running', job: 'brief', at },
        { type: 'step', status: 'running', job: 'brief', step: 'lead', at, ref: { kind: 'session', id: 'step' } },
        { type: 'step', status: 'completed', job: 'brief', step: 'lead', at },
      ],
    });
    const step = { sessionId: 'step', cwd: '/w' };
    const host = fakeHost([step]);
    const source = createWorkflowsChannel({ read: () => readWorkflowRuns(runtimeFor(home), { homeDir: home }) }).start(
      host,
    );
    cleanups.push(() => source.close());
    source.sessionAdded?.(step);
    await vi.waitFor(() => expect(source.payloadFor(step)).toBeDefined());
    const payload = source.payloadFor(step) as { runs: unknown[]; parentRuns?: Array<{ runKey: string }> };
    expect(payload.runs).toEqual([]);
    expect(payload.parentRuns?.map((entry) => entry.runKey)).toEqual(['done-run']);
  });
  it('routes a workflow session update to its launcher through a real hub', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const host = {
      runtime: { exited: new Promise<number>(() => undefined) },
      preparePackages: async () => undefined,
      activatePackages: async () => undefined,
      canDispatch: () => true,
      onPresentationFrame: () => () => undefined,
      respondToExtensionUi: () => false,
      dispose: vi.fn(async () => undefined),
    } as never;
    hub.registerChannel(createWorkflowsChannel({ read: () => [] }));
    hub.registerChannel(createWorkflowsChannel({ read: () => [] }), { scope: 'workspace', workspaceId: 'ws' });
    hub.register({ id: 'parent', name: 'parent', cwd: '/w', createdAt: 'now', workspaceId: 'ws', host } as never);
    hub.register({ id: 'child', name: 'child', cwd: '/w', createdAt: 'now', workspaceId: 'ws', host } as never);
    const run = {
      runKey: 'handed',
      workspace: 'default',
      displayName: 'Handed',
      workflowPath: '/w/handed.workflow.yml',
      stage: 'running',
      startedAt: new Date().toISOString(),
      ownerSessionId: 'child',
      launcherSessionId: 'parent',
      jobs: [],
    };
    hub.directEvents.publish('workflow_runs', 'child', { runs: [run] });
    expect(hub.channelFrames('parent')).toEqual([
      {
        type: 'workflow_runs',
        sessionId: 'parent',
        payload: { runs: [{ ...run, ownerLive: true, canControl: false }] },
      },
    ]);
    await hub.close();
  });
});

it('Home deduplicates owner and launcher generations and records child data owners', () => {
  const owner = { sessionId: 'owner', cwd: '/repo' };
  const launcher = { sessionId: 'launcher', cwd: '/repo' };
  const host = fakeHost([owner, launcher]);
  const source = createWorkflowsChannel({ read: () => [] }).start(host);
  source.sessionAdded!(owner);
  source.sessionAdded!(launcher);
  host.emit('owner', {
    runs: [
      {
        runId: 'generation',
        runKey: 'key',
        workspace: '/repo',
        displayName: 'Build',
        workflowPath: '/private/file',
        stage: 'error',
        startedAt: '2026-01-01T00:00:00Z',
        ownerSessionId: 'owner',
        launcherSessionId: 'launcher',
        jobs: [
          {
            name: 'job',
            phase: 'job',
            status: 'failed',
            steps: [{ name: 'step', status: 'failed', ref: { kind: 'session', id: 'child' } }],
          },
        ],
      },
    ],
  });
  const owned = source.homeFor!(owner).entities[0]!;
  expect(owned).toMatchObject({ kind: 'failure', sessionId: 'owner', relatedSessionIds: [] });
  expect(source.homeFor!(launcher).entities[0]!.id).toBe(owned.id);
  expect(owned.id).not.toContain('/repo');
  source.close();
});

it('Home includes only live waiting step session IDs in relatedSessionIds', () => {
  const owner = { sessionId: 'owner', cwd: '/repo' };
  const liveStep = { sessionId: 'step-live', cwd: '/repo' };
  const host = fakeHost([owner, liveStep]);
  const source = createWorkflowsChannel({ read: () => [] }).start(host);
  source.sessionAdded!(owner);
  source.sessionAdded!(liveStep);
  host.emit('owner', {
    runs: [
      {
        runId: 'wait-gen',
        runKey: 'wait-key',
        workspace: '/repo',
        displayName: 'Deploy',
        workflowPath: '/private/file',
        stage: 'error',
        waiting: true,
        startedAt: '2026-01-01T00:00:00Z',
        ownerSessionId: 'owner',
        launcherSessionId: 'launcher',
        jobs: [
          {
            name: 'deploy',
            phase: 'job',
            status: 'running',
            steps: [
              { name: 'approve', status: 'running', ref: { kind: 'session', id: 'step-live' } },
              { name: 'old', status: 'completed', ref: { kind: 'session', id: 'step-dormant' } },
            ],
          },
        ],
      },
    ],
  });
  const entity = source.homeFor!(owner).entities[0]!;
  expect(entity).toMatchObject({
    kind: 'paused',
    detail: 'approval needed',
    sessionId: 'owner',
    relatedSessionIds: ['step-live'],
  });
  source.close();
});

it('Home projects wakeBlocked as red failure and stoppedByUser as calm completed', () => {
  const owner = { sessionId: 'owner', cwd: '/repo' };
  const host = fakeHost([owner]);
  const channel = createWorkflowsChannel({ read: () => [] });
  const source = channel.start(host);
  source.sessionAdded!(owner);
  host.emit('owner', {
    runs: [
      {
        workspace: 'repo',
        runKey: 'wake-blocked-run',
        displayName: 'Deploy',
        stage: 'error',
        outcome: 'failed',
        wakeBlocked: true,
        startedAt: new Date(1000).toISOString(),
        jobs: [],
      },
      {
        workspace: 'repo',
        runKey: 'stopped-run',
        displayName: 'Release',
        stage: 'error',
        outcome: 'failed',
        stoppedByUser: true,
        errorMessage: 'Stopped by user',
        startedAt: new Date(2000).toISOString(),
        jobs: [],
      },
    ],
  });
  const entities = source.homeFor!(owner).entities;
  expect(entities.find((item) => item.title === 'Deploy')).toMatchObject({
    kind: 'failure',
    detail: 'could not resume after approval',
  });
  expect(entities.find((item) => item.title === 'Release')).toMatchObject({
    kind: 'completed',
  });
  expect(entities.find((item) => item.title === 'Release')?.detail).toBeUndefined();
  source.close();
});

it('perConnection projection strips prompt and wakeBlockedReason on non-owner/read-only connections and scopes parentRuns', () => {
  const owner = { sessionId: 'owner', cwd: '/repo' };
  const launcher = { sessionId: 'launcher', cwd: '/repo' };
  const step = { sessionId: 'step-1', cwd: '/repo' };
  const host = fakeHost([owner, launcher, step]);
  const channel = createWorkflowsChannel({ read: () => [] });
  expect(channel.perConnection).toBe(true);
  const source = channel.start(host);
  source.sessionAdded!(owner);
  source.sessionAdded!(launcher);
  source.sessionAdded!(step);
  host.emit('owner', {
    runs: [
      {
        runId: 'gen-1',
        runKey: 'k1',
        workspace: '/repo',
        displayName: 'Release',
        workflowDescription: 'Ships a release.',
        workflowPath: '/repo/release.yml',
        stage: 'error',
        wakeBlocked: true,
        wakeBlockedReason: 'Secret policy mismatch',
        prompt: 'Deploy with token XYZ',
        errorMessage: 'Internal stack',
        startedAt: new Date().toISOString(),
        ownerSessionId: 'owner',
        launcherSessionId: 'launcher',
        jobs: [
          {
            name: 'ship',
            phase: 'job',
            status: 'failed',
            steps: [
              { name: 'build', status: 'completed', ref: { kind: 'session', id: 'step-1' } },
              { name: 'secret-step', status: 'failed', ref: { kind: 'session', id: 'step-2' } },
            ],
          },
        ],
      },
    ],
  });
  const ownerInteractive = source.payloadFor(owner, {
    connectionId: 'c1',
    canInteract: (id) => id === 'owner',
  }) as { runs: Array<Record<string, unknown>> };
  expect(ownerInteractive.runs[0]?.canControl).toBe(true);
  expect(ownerInteractive.runs[0]?.prompt).toBe('Deploy with token XYZ');
  expect(ownerInteractive.runs[0]?.wakeBlockedReason).toBe('Secret policy mismatch');

  const ownerReadOnly = source.payloadFor(owner, {
    connectionId: 'c2',
    canInteract: () => false,
  }) as { runs: Array<Record<string, unknown>> };
  expect(ownerReadOnly.runs[0]?.canControl).toBe(false);
  expect(ownerReadOnly.runs[0]?.prompt).toBeUndefined();
  expect(ownerReadOnly.runs[0]?.wakeBlockedReason).toBeUndefined();

  const launcherView = source.payloadFor(launcher, {
    connectionId: 'c3',
    canInteract: () => true,
  }) as { runs: Array<Record<string, unknown>> };
  expect(launcherView.runs[0]?.canControl).toBe(false);
  expect(launcherView.runs[0]?.prompt).toBeUndefined();
  expect(launcherView.runs[0]?.wakeBlockedReason).toBeUndefined();

  const stepView = source.payloadFor(step, {
    connectionId: 'c4',
    canInteract: () => true,
  }) as {
    parentRuns?: Array<{
      canControl?: boolean;
      prompt?: string;
      errorMessage?: string;
      jobs: Array<{ steps: Array<{ name: string }> }>;
    }>;
  };
  expect(stepView.parentRuns?.[0]?.canControl).toBe(false);
  expect(stepView.parentRuns?.[0]?.prompt).toBeUndefined();
  expect(stepView.parentRuns?.[0]?.errorMessage).toBeUndefined();
  expect(stepView.parentRuns?.[0]?.jobs[0]?.steps.map((s) => s.name)).toEqual(['build']);
  source.close();
});

it('Home maps explicit interrupted and stale outcomes without inferring stalls', () => {
  const scope = { sessionId: 'owner', cwd: '/repo' };
  const host = fakeHost([scope]);
  const source = createWorkflowsChannel({ read: () => [] }).start(host);
  source.sessionAdded!(scope);
  const run = {
    runKey: 'key',
    workspace: '/repo',
    displayName: 'Build',
    workflowPath: '',
    stage: 'completed',
    startedAt: '2000-01-01',
    jobs: [],
  };
  host.emit('owner', { runs: [{ ...run, stage: 'running', outcome: 'interrupted', stale: true }] });
  expect(source.homeFor!(scope).entities[0]?.kind).toBe('blocked');
  for (const stage of ['completed', 'error'] as const) {
    host.emit('owner', { runs: [{ ...run, stage, outcome: 'interrupted' }] });
    expect(source.homeFor!(scope).entities[0]?.kind).toBe('paused');
  }
  host.emit('owner', { runs: [{ ...run, stage: 'error', outcome: 'interrupted', stoppedByUser: true }] });
  expect(source.homeFor!(scope).entities[0]?.kind).toBe('completed');
  host.emit('owner', { runs: [{ ...run, stage: 'running', stale: true, staleReason: 'Executor is gone' }] });
  expect(source.homeFor!(scope).entities[0]).toMatchObject({ kind: 'blocked', detail: 'Executor is gone' });
  host.emit('owner', { runs: [{ ...run, stage: 'running' }] });
  expect(source.homeFor!(scope).entities[0]?.kind).toBe('running');
  // Mutate after publication so this tests Home traversal, not normal channel presentation.
  const runs = [{ ...run, jobs: [] as unknown[] }];
  host.emit('owner', { runs });
  runs.length = 1001;
  Object.defineProperty(runs, 1000, {
    configurable: true,
    get: () => {
      throw new Error('traversed run');
    },
  });
  expect(source.homeFor!(scope)).toEqual({ coverage: 'partial', entities: [] });
  runs.length = 1;
  for (const oversized of ['jobs', 'steps']) {
    const entries = Array.from({ length: 1001 }, () => ({ steps: [] }));
    Object.defineProperty(entries, 1000, {
      get: () => {
        throw new Error('traversed nested entry');
      },
    });
    runs[0]!.jobs = oversized === 'jobs' ? entries : [{ steps: entries }];
    expect(source.homeFor!(scope)).toEqual({ coverage: 'partial', entities: [] });
  }
  source.close();
});

describe('a scoped workflow read', () => {
  const owner = (ownerSessionId: string, launcherSessionId = ownerSessionId) => ({
    admission: {
      attemptId: crypto.randomUUID(),
      admissionId: crypto.randomUUID(),
      reason: 'launch',
      ownerSessionId,
      launcherSessionId,
    },
  });
  const job = (name: string) => [{ type: 'job', status: 'running', job: name, at: '2026-01-01T00:00:00.000Z' }];
  const sorted = (values: readonly string[]) => [...values].sort((left, right) => left.localeCompare(right));
  const keys = (runs: Awaited<ReturnType<typeof readWorkflowRuns>>) => sorted(runs.map((run) => run.view.runKey));

  /** Two registries on one file-backed store, holding every ownership shape a scope must agree on. */
  async function history() {
    const home = freshHome();
    const file = path.join(home, 'workflow.sqlite');
    const store = createTestWorkflowStore(file);
    cleanups.push(() => void closeTestWorkflowStore(store));
    const runtime = createTestWorkflowRuntime({
      cwd: home,
      homeDirectory: home,
      temporaryDirectory: home,
      baseEnvironment: {},
      workflowStore: store,
    });
    const generation = { takenFirst: crypto.randomUUID(), inheritedFirst: crypto.randomUUID() };
    const deleted = crypto.randomUUID();
    const add = (registry: string, runKey: string, record: Record<string, unknown>, progress?: string) =>
      writeWorkflowRun(runtime, registry, {
        workspace: 'default',
        stage: 'running',
        runKey,
        record,
        ...(progress === undefined ? {} : { progress: job(progress) }),
      });
    const own = path.join(home, 'own');
    const delegated = path.join(home, 'delegated');
    /** Ends a generation in the store so its run key can be admitted again. */
    const finish = async (runId: string) => {
      const fence = await store.activateOwner(own, 'host');
      const run = (await store.readRun(runId))!;
      await store.updateRun({ runId, expectedRevision: run.revision, fence, lifecycle: 'completed' });
    };
    await add(own, 'owned', owner('parent'), 'build');
    await add(own, 'legacy', { env: { PO_SESSION_ID: 'parent' } }, 'build');
    await add(own, 'legacy-handed', { env: { PO_SESSION_ID: 'child', PO_WORKFLOW_LAUNCHER_SESSION_ID: 'parent' } });
    // The newest generation decides ownership; an older one owned by this session does not keep the run.
    await add(own, 'taken-over', { runId: generation.takenFirst, ...owner('parent') }, 'first');
    await finish(generation.takenFirst);
    await add(own, 'taken-over', { runId: crypto.randomUUID(), ...owner('other') }, 'second');
    // A kept run whose earlier generation belonged to someone else.
    await add(own, 'inherited', { runId: generation.inheritedFirst, ...owner('other') }, 'plan');
    await finish(generation.inheritedFirst);
    await add(own, 'inherited', { runId: crypto.randomUUID(), ...owner('parent') }, 'implement');
    await add(own, 'deleted', { runId: deleted, ...owner('parent') });
    await finish(deleted);
    await store.tombstoneRun(deleted);
    await add(own, 'unstamped', {});
    await add(delegated, 'handed', owner('child', 'parent'), 'ship');
    await add(delegated, 'foreign', owner('other'), 'elsewhere');
    const read = (scope?: ReadWorkflowRunsOptions['scope']) => readWorkflowRuns(runtime, scope ? { scope } : {});
    const runId = async (runKey: string) => (await read()).find((run) => run.view.runKey === runKey)!.view.runId!;
    /** Rewrites a stored column, as a torn write would. */
    const overwrite = (sql: string, text: string, id: string) => {
      const database = new DatabaseSync(file);
      try {
        database.prepare(sql).run(text, id);
      } finally {
        database.close();
      }
    };
    /** Leaves a run's progress as JSON the store cannot parse. */
    const corrupt = (id: string) =>
      overwrite('UPDATE ' + migrations[0].prefix + '_events SET payload = ? WHERE run_id = ?', '{', id);
    /** Replaces a generation's saved state with raw text. */
    const setState = (id: string, text: string) =>
      overwrite('UPDATE ' + migrations[0].prefix + '_runs SET state = ? WHERE run_id = ?', text, id);
    const registry = () => new WorkflowRegistryService(runtime, own);
    return { read, runId, corrupt, setState, registry, generation };
  }

  function spies() {
    const progress = vi.spyOn(WorkflowRegistryService.prototype, 'readProgress');
    const pages = vi.spyOn(PoDbWorkflowStoreService.prototype, 'eventsAfter');
    const plans = vi.spyOn(WorkflowParserService.prototype, 'parseWorkflowFile');
    cleanups.push(() => {
      progress.mockRestore();
      pages.mockRestore();
      plans.mockRestore();
    });
    return {
      progress: () => progress.mock.calls.map(([runId]) => runId),
      /** Runs whose event pages were read; a kept run reads its earlier generations' pages too. */
      pages: () => sorted([...new Set(pages.mock.calls.map(([runId]) => runId))]),
      plans: () => sorted(plans.mock.calls.map(([file]) => path.basename(String(file), '.workflow.yml'))),
    };
  }

  it('returns what a full read and the ownership filter return', async () => {
    const runs = await history();
    const full = await runs.read();
    expect(keys(full)).toEqual([
      'foreign',
      'handed',
      'inherited',
      'legacy',
      'legacy-handed',
      'owned',
      'taken-over',
      'unstamped',
    ]);
    for (const sessionId of ['parent', 'child', 'other', 'nobody'])
      for (const launched of [false, true])
        expect(await runs.read({ sessionId, launched })).toEqual(
          full.filter(
            (run) => runBelongsToSession(run, sessionId) || (launched && runLaunchedBySession(run, sessionId)),
          ),
        );
    expect(keys(await runs.read({ sessionId: 'parent', launched: false }))).toEqual(['inherited', 'legacy', 'owned']);
    expect(keys(await runs.read({ sessionId: 'parent', launched: true }))).toEqual([
      'handed',
      'inherited',
      'legacy',
      'legacy-handed',
      'owned',
    ]);
  });

  it('reads progress and plans only for the runs it keeps, across registries', async () => {
    const runs = await history();
    // The delegated run lives in the other registry and still survives; the foreign one beside it is skipped.
    const kept = ['handed', 'inherited', 'legacy', 'legacy-handed', 'owned'];
    const runIds = (await runs.read()).filter((run) => kept.includes(run.view.runKey)).map((run) => run.view.runId!);
    const read = spies();
    expect(keys(await runs.read({ sessionId: 'parent', launched: true }))).toEqual(kept);
    expect(sorted(read.progress().map(String))).toEqual(sorted(runIds));
    expect(read.pages()).toEqual(sorted([...runIds, runs.generation.inheritedFirst]));
    expect(read.plans()).toEqual(kept);
  });

  it('keeps the progress a kept run inherited from another session’s generation', async () => {
    const runs = await history();
    const inherited = (await runs.read({ sessionId: 'parent', launched: false })).find(
      (run) => run.view.runKey === 'inherited',
    );
    expect(inherited?.view.jobs.map((entry) => entry.name)).toEqual(['plan', 'implement']);
  });

  it('starts no progress read and no plan for a session with no runs', async () => {
    const runs = await history();
    const read = spies();
    expect(await runs.read({ sessionId: 'nobody', launched: true })).toEqual([]);
    expect(read.progress()).toEqual([]);
    expect(read.pages()).toEqual([]);
    expect(read.plans()).toEqual([]);
  });

  it('fails on unreadable progress only when the read includes it', async () => {
    const foreign = await history();
    foreign.corrupt(await foreign.runId('foreign'));
    expect(keys(await foreign.read({ sessionId: 'parent', launched: true }))).toContain('handed');
    await expect(foreign.read()).rejects.toThrow();

    const kept = await history();
    kept.corrupt(await kept.runId('owned'));
    await expect(kept.read({ sessionId: 'parent', launched: false })).rejects.toThrow();
    await expect(kept.read()).rejects.toThrow();

    const earlier = await history();
    earlier.corrupt(earlier.generation.inheritedFirst);
    await expect(earlier.read({ sessionId: 'parent', launched: false })).rejects.toThrow();
    // The generation's own session no longer holds the run, so its read never reaches that progress.
    expect(keys(await earlier.read({ sessionId: 'other', launched: true }))).toEqual(['foreign', 'taken-over']);
    await expect(earlier.read()).rejects.toThrow();
  });

  it('decodes only current indexed session rows and surfaces corruption to their owner', async () => {
    const runs = await history();
    const foreign = await runs.runId('foreign');
    const takenOver = await runs.runId('taken-over');
    // A prompt mentioning parent is not an ownership match, even when its JSON is corrupt.
    runs.setState(foreign, '{"prompt":"parent"');
    runs.setState(runs.generation.takenFirst, '{"other"');
    expect(keys(await runs.read({ sessionId: 'parent', launched: false }))).toEqual(['inherited', 'legacy', 'owned']);
    expect(keys(await runs.read({ sessionId: 'parent', launched: true }))).toEqual([
      'handed',
      'inherited',
      'legacy',
      'legacy-handed',
      'owned',
    ]);
    await expect(runs.read()).rejects.toThrow();
    await expect(runs.read({ sessionId: 'other', launched: true })).rejects.toThrow();
    runs.setState(foreign, '{}');
    const other = await runs.read({ sessionId: 'other', launched: true });
    expect(other.map((run) => [run.view.runKey, run.view.runId])).toEqual([['taken-over', takenOver]]);
  });

  it('hides a key whose newest generation is invalid instead of showing an older one', async () => {
    const runs = await history();
    const newest = await runs.runId('taken-over');
    // Valid JSON naming parent, but not a run record; the older generation parent owned stays hidden.
    runs.setState(newest, JSON.stringify({ record: { runKey: 'taken-over', owner: 'parent' } }));
    const registry = runs.registry();
    expect((await registry.listRuns()).map((run) => run.runKey)).not.toContain('taken-over');
    expect((await registry.listRunsPage({ pageSize: 100 })).items.map((run) => run.runKey)).not.toContain('taken-over');
    for (const launched of [false, true])
      expect(keys(await runs.read({ sessionId: 'parent', launched }))).not.toContain('taken-over');
  });
});
