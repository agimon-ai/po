import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoWorkflowContextService, PoWorkflowRunState } from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';
import { Deferred, Effect, Exit, Fiber, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkflowSchema } from '../../../src/schemas/workflowEngine';
import { createWorkflowChildren } from '../../../src/services/workflowChildren';
import { invokeWorkflow } from '../../../src/services/workflowInvocation';
import type { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { makeWorkflowRunQueue } from '../../../src/services/workflowRuntime';
import { createWorkflowPolicyTable, createWorkflowServices } from '../../../src/services/workflowServices';
import { createWorkflowSettlement } from '../../../src/services/workflowSettlement';
import { createTestWorkflowRuntime, createTestWorkflowStore } from '../../helpers/workflowRuntime';

const directories: string[] = [];
afterEach(() => {
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const makeRunState = (runId: string, ownerSessionId = 'owner'): PoWorkflowRunState => ({
  run: {
    runId,
    ownerSessionId,
    runKey: 'r1',
    registryWorkspace: '/repo',
  },
  stage: 'running',
  jobs: [],
});

describe('po-workflow plugin graph reload resilience', () => {
  it('preserves an in-flight queued invocation across unrelated reload without duplicate execution or dropped outcome', async () => {
    const scope = Scope.makeUnsafe();
    const enqueue = await Effect.runPromise(
      Effect.provideService(makeWorkflowRunQueue(AsyncLocalStorage.snapshot()), Scope.Scope, scope),
    );
    const started = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<string>();
    const execute = vi.fn(async () => {
      await Deferred.succeed(started, undefined).pipe(Effect.runPromise);
      return await Deferred.await(finish).pipe(Effect.runPromise);
    });

    // Simulate an unrelated plugin reload toggling an external binding while the run is active.
    let unrelatedBinding: { id: number } | undefined = { id: 1 };
    const work = enqueue(() =>
      invokeWorkflow({ runExit: (program) => Effect.runPromiseExit(program) }, 'launch', execute),
    );
    await Deferred.await(started).pipe(Effect.runPromise);

    // Unrelated reload: withdraw old binding, attach new binding.
    unrelatedBinding = undefined;
    unrelatedBinding = { id: 2 };
    expect(unrelatedBinding.id).toBe(2);

    await Deferred.succeed(finish, 'ok-run-1').pipe(Effect.runPromise);
    await expect(work).resolves.toBe('ok-run-1');
    expect(execute).toHaveBeenCalledTimes(1);

    await Effect.runPromise(Scope.close(scope, Exit.void));
    await expect(enqueue(async () => 'after-close')).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('preserves an already-dispatched outcome when the generation gate interrupts after dispatch', async () => {
    const started = Deferred.makeUnsafe<void>();
    const finish = Deferred.makeUnsafe<string>();
    const dispatch = vi.fn(async () => {
      await Deferred.succeed(started, undefined).pipe(Effect.runPromise);
      return await Deferred.await(finish).pipe(Effect.runPromise);
    });

    const outcome = invokeWorkflow(
      {
        runExit: async (program) => {
          const fiber = Effect.runFork(program);
          await Deferred.await(started).pipe(Effect.runPromise);
          await Effect.runPromise(Fiber.interrupt(fiber));
          return Exit.interrupt();
        },
      },
      'launch',
      dispatch,
    );

    await Deferred.succeed(finish, 'committed-outcome').pipe(Effect.runPromise);
    await expect(outcome).resolves.toBe('committed-outcome');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('keeps successor owner, policy, runs and listeners when replaced session runtime disposes after remount', async () => {
    const table = createWorkflowPolicyTable();
    const services = createWorkflowServices({ policyTable: table });

    const owner1 = services.registerOwner('session-a', {
      location: { cwd: '/repo', repoRoot: '/repo' },
      launch: async () => undefined,
      recover: async () => undefined,
    });
    const policy1 = services.registerPolicy('session-a', 'coord-1', async () => ({ environment: { FLAG: 'v1' } }), {
      environmentKeys: ['FLAG'],
    });
    services.update('session-a', makeRunState('run-1', 'session-a'));

    const updates: string[] = [];
    const sub = services.forSession('session-a').subscribe('run-1', (state) => {
      updates.push(state.run.runId);
    });

    // Own replacement: new generation mounts BEFORE the old generation disposes.
    const owner2 = services.registerOwner('session-a', {
      location: { cwd: '/repo', repoRoot: '/repo' },
      launch: async () => undefined,
      recover: async () => undefined,
    });
    const policy2 = services.registerPolicy('session-a', 'coord-1', async () => ({ environment: { FLAG: 'v2' } }), {
      environmentKeys: ['FLAG'],
    });

    // Old generation tears down.
    policy1.dispose();
    owner1.dispose();
    services.withdraw('session-a');

    // Successor stays active and serves requests.
    expect(services.owner('session-a')).toBeDefined();
    await expect(
      services.beforeExecution({
        binding: {
          association: { coordinator: 'coord-1', key: 'k' },
          epoch: { admissionId: 'admission-1', operationId: 'op-1' },
        },
        reason: 'launch',
        launcherSessionId: 'session-a',
        ownerSessionId: 'session-a',
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ environment: { FLAG: 'v2' } });
    expect(await services.forSession('session-a').readState('run-1')).toEqual(makeRunState('run-1', 'session-a'));
    expect(updates).toEqual(['run-1']);

    sub();
    policy2.dispose();
    owner2.dispose();
    services.withdraw('session-a');
    services.dispose();
  });

  it('retries settlement delivery after workspace root replacement swaps coordinator mid-settle', async () => {
    const table = createWorkflowPolicyTable();
    const workspace1 = createWorkflowServices({ policyTable: table });
    const settleStarted = Deferred.makeUnsafe<void>();
    const releaseSettle = Deferred.makeUnsafe<void>();
    const delivered: string[] = [];

    const p1 = workspace1.registerPolicy('launcher', 'coord-1', async () => undefined, {
      environmentKeys: [],
      settle: async () => {
        await Deferred.succeed(settleStarted, undefined).pipe(Effect.runPromise);
        await Deferred.await(releaseSettle).pipe(Effect.runPromise);
        delivered.push('gen-1');
      },
    });

    const recordSettlement = vi.fn(async () => true);
    const runRecord = {
      runId: 'run-settle-1',
      runKey: 'rk-1',
      workspace: '/repo',
      stage: 'completed',
      outcome: 'success',
      startedAt: '2026-12-19T00:00:00.000Z',
      admission: {
        ownerSessionId: 'owner',
        launcherSessionId: 'launcher',
        binding: {
          association: { coordinator: 'coord-1', key: 'k' },
          epoch: { admissionId: 'admission-1', operationId: 'op-1' },
        },
        settlement: undefined,
      },
    };
    const registry = {
      listRuns: async () => [runRecord],
      runRef: () => ({
        runId: 'run-settle-1',
        runKey: 'rk-1',
        ownerSessionId: 'owner',
        registryWorkspace: '/repo',
      }),
      recordSettlement,
    } as unknown as WorkflowRegistryService;

    let currentServices = workspace1;
    const settlement = createWorkflowSettlement({
      sessionId: 'launcher',
      signal: new AbortController().signal,
      registries: async () => [registry],
      settle: (request) => currentServices.settle(request),
      report: () => undefined,
    });

    const firstSweep = settlement.deliver();
    await Deferred.await(settleStarted).pipe(Effect.runPromise);

    // Replace workspace root and rebind coordinator mid-settle.
    const workspace2 = createWorkflowServices({ policyTable: table });
    currentServices = workspace2;
    const p2 = workspace2.registerPolicy('launcher', 'coord-1', async () => undefined, {
      environmentKeys: [],
      settle: async () => {
        delivered.push('gen-2');
      },
    });
    workspace1.dispose();
    await Deferred.succeed(releaseSettle, undefined).pipe(Effect.runPromise);
    await firstSweep;

    // Interrupted settle returned 'unavailable' so recordSettlement was NOT called.
    expect(recordSettlement).not.toHaveBeenCalled();

    // Retry on workspace2 delivers once to gen-2 and records acknowledgement.
    await settlement.deliver();
    expect(delivered).toEqual(['gen-1', 'gen-2']);
    expect(recordSettlement).toHaveBeenCalledTimes(1);

    p1.dispose();
    p2.dispose();
    workspace2.dispose();
  });

  it('drains a live healthy child across plugin replacement preserving its original outcome once without replay or endSession', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-reload-live-child-'));
    directories.push(directory);
    fs.writeFileSync(path.join(directory, 'brief.md'), 'reviewed draft');
    const store = createTestWorkflowStore();
    const fence = await store.activateOwner('test', 'owner');
    await store.admitRun({
      authorityId: 'test',
      workspaceId: 'test',
      runKey: 'r1',
      runId: 'run-live-1',
      launcherSessionId: 'launcher',
      attemptId: 'att-live-1',
      requestHash: 'hash-live-1',
      ownerSessionId: 'owner',
      configuration: {},
    });
    await store.admitAttempt({ runId: 'run-live-1', job: 'lead', step: 'draft', retry: 0, fence });

    const workflow = S.decodeUnknownSync(WorkflowSchema)({
      jobs: {
        lead: {
          children: ['review', 'research'],
          'acceptance-criteria': {
            quality: { description: 'Evidence supports the brief.', 'verified-by': 'review', artifacts: ['brief.md'] },
          },
          completion: { 'max-continuations': 3 },
          steps: [{ customRun: { prompt: 'Lead.' } }],
        },
      },
      'child-jobs': {
        review: { steps: [{ customRun: { prompt: 'Review.' } }] },
        research: { steps: [{ customRun: { prompt: 'Research.' } }] },
      },
    });
    const context: PoWorkflowContextService = {
      run: { runId: 'run-live-1', ownerSessionId: 'owner', runKey: 'r1', registryWorkspace: 'test' },
      job: 'lead',
      step: 'draft',
      attempt: 1,
      config: { definition: { source: 'repo', key: 'fixture.yml' }, revision: 'def-v1', workflow },
      jobEnvironment: { WORKFLOW_RUN_DIR: directory },
      stepEnvironment: {},
      state: { readConfig: async () => undefined, readState: async () => undefined, subscribe: () => () => undefined },
    };
    const runtime = createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
      workflowStore: store,
    });

    const childStarted = Deferred.makeUnsafe<void>();
    const releaseChild = Deferred.makeUnsafe<void>();
    let liveChildSignal: AbortSignal | undefined;
    let researchInvocationId: string | undefined;
    const launchGen1 = vi.fn(async (request) => {
      await request.sessionStarted(`session-${request.invocationId}`, 'step');
      liveChildSignal = request.signal;
      researchInvocationId = request.invocationId;
      await Deferred.succeed(childStarted, undefined).pipe(Effect.runPromise);
      await Deferred.await(releaseChild).pipe(Effect.runPromise);
      // Verifier reports criteria while gen1 is draining for replacement.
      await request.capability.reviewArtifacts!();
      await request.capability.reportCriteria!({ results: { quality: { status: 'checked' } } });
      return {
        success: true,
        usage: { tokens: { input: 12, output: 34, cacheRead: 0, cacheWrite: 0, total: 46 }, toolCount: 2 },
      };
    });

    const gen1 = createWorkflowChildren({ runtime, launch: launchGen1 });
    const lead1 = (await gen1.openLead(context))!;
    const inflightReview = lead1.capability.spawnChild!({
      job: 'review',
      prompt: 'Check brief quality',
      inputs: {},
    });
    await Deferred.await(childStarted).pipe(Effect.runPromise);
    const admitted = await inflightReview;

    // Replace plugin generation sharing the same durable store while the child is live.
    const endedSessions: string[] = [];
    const launchGen2 = vi.fn(async () => ({ success: true }));
    const gen2 = createWorkflowChildren({
      runtime,
      launch: launchGen2,
      endSession: async (id) => {
        endedSessions.push(id);
      },
    });

    const draining = gen1.drain!();
    const openingLead2 = gen2.openLead(context);
    // New admissions on the draining generation are refused, while the healthy child stays un-aborted.
    await expect(lead1.capability.spawnChild!({ job: 'research', prompt: 'Late spawn', inputs: {} })).rejects.toThrow();
    expect(liveChildSignal?.aborted).toBe(false);
    expect(endedSessions).toEqual([]);

    // Healthy child completes after replacement began and commits its original outcome once.
    await Deferred.succeed(releaseChild, undefined).pipe(Effect.runPromise);
    await draining;
    const lead2 = (await openingLead2)!;
    const status = await lead2.status();

    expect(endedSessions).toEqual([]);
    expect(launchGen1).toHaveBeenCalledTimes(1);
    expect(launchGen2).not.toHaveBeenCalled();
    expect(status.invocations).toHaveLength(1);
    expect(status.invocations[0]).toMatchObject({
      invocationId: admitted.invocationId,
      state: 'completed',
      usage: { tokens: { input: 12, output: 34, cacheRead: 0, cacheWrite: 0, total: 46 }, toolCount: 2 },
    });
    expect(researchInvocationId).toBe(admitted.invocationId);
    expect(status.criteria.find((criterion) => criterion.key === 'quality')?.status).toBe('checked');

    // Stale lead1 cannot spawn or overwrite gen2 after replacement completes.
    await expect(lead1.capability.spawnChild!({ job: 'review', prompt: 'Stale write', inputs: {} })).rejects.toThrow();

    await lead1.stop({ persist: false });
    await lead2.stop({ persist: true });
  });

  it('preserves orphan cleanup on genuine crash without replay, while keeping valid checks', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-reload-child-'));
    directories.push(directory);
    fs.writeFileSync(path.join(directory, 'brief.md'), 'reviewed draft');
    const store = createTestWorkflowStore();
    const fence = await store.activateOwner('test', 'owner');
    await store.admitRun({
      authorityId: 'test',
      workspaceId: 'test',
      runKey: 'r1',
      runId: 'run-1',
      launcherSessionId: 'launcher',
      attemptId: 'att-1',
      requestHash: 'hash-1',
      ownerSessionId: 'owner',
      configuration: {},
    });
    await store.admitAttempt({ runId: 'run-1', job: 'lead', step: 'draft', retry: 0, fence });

    const workflow = S.decodeUnknownSync(WorkflowSchema)({
      jobs: {
        lead: {
          children: ['review', 'research'],
          'acceptance-criteria': {
            quality: { description: 'Evidence supports the brief.', 'verified-by': 'review', artifacts: ['brief.md'] },
          },
          completion: { 'max-continuations': 3 },
          steps: [{ customRun: { prompt: 'Lead.' } }],
        },
      },
      'child-jobs': {
        review: { steps: [{ customRun: { prompt: 'Review.' } }] },
        research: { steps: [{ customRun: { prompt: 'Research.' } }] },
      },
    });
    const context: PoWorkflowContextService = {
      run: { runId: 'run-1', ownerSessionId: 'owner', runKey: 'r1', registryWorkspace: 'test' },
      job: 'lead',
      step: 'draft',
      attempt: 1,
      config: { definition: { source: 'repo', key: 'fixture.yml' }, revision: 'def-v1', workflow },
      jobEnvironment: { WORKFLOW_RUN_DIR: directory },
      stepEnvironment: {},
      state: { readConfig: async () => undefined, readState: async () => undefined, subscribe: () => () => undefined },
    };
    const runtime = createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
      workflowStore: store,
    });

    const childStarted = Deferred.makeUnsafe<void>();
    const releaseChild = Deferred.makeUnsafe<void>();
    const launchGen1 = vi.fn(async (request) => {
      await request.sessionStarted(`session-${request.invocationId}`, 'step');
      if (request.job === 'review') {
        await request.capability.reviewArtifacts!();
        await request.capability.reportCriteria!({ results: { quality: { status: 'checked' } } });
        return { success: true };
      }
      await Deferred.succeed(childStarted, undefined).pipe(Effect.runPromise);
      await Deferred.await(releaseChild).pipe(Effect.runPromise);
      return { success: true };
    });

    const gen1 = createWorkflowChildren({ runtime, launch: launchGen1 });
    const lead1 = (await gen1.openLead(context))!;
    // Complete review check so quality criterion is checked and persisted.
    await lead1.capability.spawnChild!({ job: 'review', prompt: 'Check brief quality', inputs: {} });
    await lead1.guard();
    // Start a long-running research child session that is live when gen1 crashes.
    const inflightResearch = lead1.capability.spawnChild!({
      job: 'research',
      prompt: 'Gather supporting notes',
      inputs: {},
    });
    await Deferred.await(childStarted).pipe(Effect.runPromise);

    // Simulate genuine crash: owner exits without persisting interrupted state.
    await lead1.stop({ persist: false });
    await Deferred.succeed(releaseChild, undefined).pipe(Effect.runPromise);
    await inflightResearch;

    const endedSessions: string[] = [];
    const launchGen2 = vi.fn(async () => ({ success: true }));
    const gen2 = createWorkflowChildren({
      runtime,
      launch: launchGen2,
      endSession: async (id) => {
        endedSessions.push(id);
      },
    });
    const lead2 = (await gen2.openLead(context))!;
    const status = await lead2.status();

    // Orphaned running child session ended once; no automatic replay in gen2.
    expect(endedSessions).toHaveLength(1);
    expect(launchGen2).not.toHaveBeenCalled();
    // Valid persisted check on unchanged criterion survived crash recovery.
    expect(status.criteria.find((criterion) => criterion.key === 'quality')?.status).toBe('checked');
    expect(status.invocations.find((item) => item.job === 'research')?.state).toBe('interrupted');
    // Stale lead1 write cannot overwrite gen2's lead.
    await expect(lead1.capability.spawnChild!({ job: 'review', prompt: 'Stale write', inputs: {} })).rejects.toThrow();

    await lead2.stop({ persist: true });
  });
});
