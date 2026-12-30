import { describe, expect, it, vi } from 'vitest';

import type { WorkflowProgressEvent } from '../../../src/schemas/workflowEngine';
import {
  currentWorkflowPosition,
  PROGRESS_EVENT_KIND,
  readWorkflowProgress,
  readWorkflowProgressFrom,
  summarizeWorkflowProgress,
  WorkflowProgressService,
} from '../../../src/services/WorkflowProgressService';
import type { WorkflowStorePort } from '../../../src/services/workflowStore/type';
import { createTestWorkflowStore } from '../../helpers/workflowRuntime';

const SCOPE = { authorityId: 'session-a', workspaceId: 'default' };

async function admit(store: WorkflowStorePort): Promise<string> {
  const result = await store.admitRun({
    ...SCOPE,
    runKey: 'blog',
    launcherSessionId: 'launcher',
    attemptId: crypto.randomUUID(),
    requestHash: 'hash',
    ownerSessionId: 'owner',
    configuration: { name: 'blog' },
  });
  if (result.status !== 'admitted') throw new Error(`Expected admission, got ${result.status}`);
  return result.run.runId;
}

async function finish(store: WorkflowStorePort, runId: string): Promise<void> {
  const fence = await store.activateOwner(SCOPE.authorityId, 'host');
  const run = (await store.readRun(runId))!;
  await store.updateRun({ runId, expectedRevision: run.revision, fence, lifecycle: 'completed' });
}

async function recorder() {
  const store = createTestWorkflowStore();
  const runId = await admit(store);
  const onRecorded = vi.fn();
  const service = new WorkflowProgressService(
    { store, runId, onRecorded, reportFailure: vi.fn() },
    () => '2026-01-01T00:00:00.000Z',
  );
  return { store, runId, service, onRecorded };
}

describe('WorkflowProgressService', () => {
  it('records one progress event per transition and tells the sink', async () => {
    const { store, runId, service, onRecorded } = await recorder();

    await service.jobStarted('implement', 2, 7);
    await service.stepStarted('implement', 'nx build', 0, 4);
    await service.stepFinished('implement', 'nx build', 'completed');
    await service.jobFinished('implement', 'completed');

    // Admission records its own lifecycle event first; progress follows it in the same log.
    const events = (await store.eventsAfter(runId, 0)).filter((event) => event.kind === PROGRESS_EVENT_KIND);
    expect(events).toHaveLength(4);
    expect(events[0].payload).toEqual({
      at: '2026-01-01T00:00:00.000Z',
      index: 2,
      job: 'implement',
      status: 'running',
      total: 7,
      type: 'job',
    });
    expect(onRecorded).toHaveBeenCalledTimes(4);
  });

  it('records a failure reason so a reader need not open the log', async () => {
    const { store, runId, service } = await recorder();

    await service.jobFinished('verify', 'failed', 'Workflow failed at job "verify"');

    expect(await readWorkflowProgress(store, runId)).toMatchObject([
      { reason: 'Workflow failed at job "verify"', status: 'failed' },
    ]);
  });

  // A dry run has no run, and the caller should not have to branch.
  it('records nothing without a sink', async () => {
    await expect(new WorkflowProgressService(undefined).jobStarted('implement', 0, 1)).resolves.toBeUndefined();
  });

  // Progress is commentary on the run, never a precondition for it. A busy
  // database must not turn a passing workflow into a failing one.
  it('never throws when the store refuses the event', async () => {
    const store = {
      appendEvent: vi.fn(async () => {
        throw new Error('SQLITE_BUSY');
      }),
    } as unknown as WorkflowStorePort;
    const onRecorded = vi.fn();
    const reportFailure = vi.fn();
    const service = new WorkflowProgressService({ store, runId: 'run', onRecorded, reportFailure });

    await expect(service.jobStarted('implement', 0, 1)).resolves.toBeUndefined();
    expect(onRecorded).not.toHaveBeenCalled();
    expect(reportFailure).toHaveBeenCalledWith('Workflow run run progress record failed: SQLITE_BUSY\n');
  });
});

describe('readWorkflowProgress', () => {
  it('returns nothing when the run never recorded progress', async () => {
    const store = createTestWorkflowStore();
    expect(await readWorkflowProgress(store, await admit(store))).toEqual([]);
  });

  it('skips other event kinds and payloads that are not progress events', async () => {
    const store = createTestWorkflowStore();
    const runId = await admit(store);
    await store.appendEvent(runId, { kind: 'other', payload: { type: 'job', status: 'running', job: 'x', at: 't' } });
    await store.appendEvent(runId, { kind: PROGRESS_EVENT_KIND, payload: { hello: 'world' } });
    await store.appendEvent(runId, {
      kind: PROGRESS_EVENT_KIND,
      payload: { at: 't1', type: 'job', status: 'running', job: 'implement' },
    });

    expect(await readWorkflowProgress(store, runId)).toEqual([
      { at: 't1', type: 'job', status: 'running', job: 'implement' },
    ]);
  });

  it('drains every page when the store caps each read', async () => {
    const backing = createTestWorkflowStore();
    const runId = await admit(backing);
    const service = new WorkflowProgressService({ store: backing, runId, reportFailure: vi.fn() });
    for (let index = 0; index < 3; index += 1) await service.jobStarted(`job-${index}`, index, 3);
    const store = new Proxy(backing, {
      get: (target, member) =>
        member === 'eventsAfter'
          ? (id: string, after: number) => target.eventsAfter(id, after, 1)
          : target[member as keyof WorkflowStorePort],
    });

    expect((await readWorkflowProgress(store, runId)).map((event) => event.job)).toEqual(['job-0', 'job-1', 'job-2']);
  });
});

describe('readWorkflowProgressFrom', () => {
  it('reads only what was recorded since the cursor', async () => {
    const { store, runId, service } = await recorder();
    await service.jobStarted('implement', 0, 2);

    const first = await readWorkflowProgressFrom(store, runId);
    expect(first.events).toHaveLength(1);

    await service.stepStarted('implement', 'nx build', 0, 1);
    const second = await readWorkflowProgressFrom(store, runId, first.cursor);

    // The job event is not reported twice, which is the whole point of the cursor.
    expect(second.events.map((event) => event.step)).toEqual(['nx build']);
    expect(await readWorkflowProgressFrom(store, runId, second.cursor)).toEqual({
      events: [],
      cursor: second.cursor,
    });
  });

  it('folds earlier generations into a recovered run, and never later ones into an earlier run', async () => {
    const store = createTestWorkflowStore();
    const first = await admit(store);
    await new WorkflowProgressService({ store, runId: first, reportFailure: vi.fn() }).jobFinished('plan', 'failed');
    await finish(store, first);
    const second = await admit(store);
    await new WorkflowProgressService({ store, runId: second, reportFailure: vi.fn() }).jobStarted('implement', 1, 2);

    const tail = await readWorkflowProgressFrom(store, second);
    expect(tail.events.map((event) => event.job)).toEqual(['plan', 'implement']);
    // Sequences are per generation, so the cursor keeps one position for each.
    expect(Object.keys(tail.cursor).sort()).toEqual([first, second].sort());
    expect((await readWorkflowProgress(store, first)).map((event) => event.job)).toEqual(['plan']);
  });
});

describe('summarizeWorkflowProgress', () => {
  const events: WorkflowProgressEvent[] = [
    { at: 't1', type: 'job', status: 'running', job: 'plan', index: 0, total: 2 },
    { at: 't2', type: 'step', status: 'running', job: 'plan', step: 'read spec' },
    { at: 't3', type: 'step', status: 'completed', job: 'plan', step: 'read spec' },
    { at: 't4', type: 'job', status: 'completed', job: 'plan' },
    { at: 't5', type: 'job', status: 'running', job: 'implement', index: 1, total: 2 },
    { at: 't6', type: 'step', status: 'running', job: 'implement', step: 'nx build' },
  ];

  it('folds the log into a job tree with later events winning', () => {
    const jobs = summarizeWorkflowProgress(events);

    expect(jobs.map((job) => [job.name, job.status])).toEqual([
      ['plan', 'completed'],
      ['implement', 'running'],
    ]);
    // A step that started and later completed reads as completed, not twice.
    expect(jobs[0].steps).toEqual([{ name: 'read spec', status: 'completed' }]);
  });

  it('reports the job and step the run is on', () => {
    expect(currentWorkflowPosition(summarizeWorkflowProgress(events))).toEqual({
      index: 1,
      job: 'implement',
      step: 'nx build',
      total: 2,
    });
  });

  it('reports no position once every job has finished', () => {
    const finished = summarizeWorkflowProgress([
      ...events,
      { at: 't7', type: 'step', status: 'completed', job: 'implement', step: 'nx build' },
      { at: 't8', type: 'job', status: 'completed', job: 'implement' },
    ]);

    expect(currentWorkflowPosition(finished)).toBeUndefined();
  });

  it('carries a failure through to the job that failed', () => {
    const jobs = summarizeWorkflowProgress([
      { at: 't1', type: 'job', status: 'running', job: 'verify', index: 0, total: 1 },
      { at: 't2', type: 'step', status: 'failed', job: 'verify', step: 'nx test', reason: 'exit 1' },
      { at: 't3', type: 'job', status: 'failed', job: 'verify', reason: 'Workflow failed at job "verify"' },
    ]);

    expect(jobs[0].status).toBe('failed');
    expect(jobs[0].reason).toBe('Workflow failed at job "verify"');
    expect(jobs[0].steps[0]).toEqual({ name: 'nx test', status: 'failed', reason: 'exit 1' });
  });
});
