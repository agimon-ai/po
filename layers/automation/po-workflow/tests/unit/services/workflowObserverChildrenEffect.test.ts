import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import type { PoWorkflowContextService } from '@agimon-ai/po-core/workflow';
import { Schema as S } from 'effect';
import { Clock, Deferred, Effect, Exit, Scope, SynchronizedRef } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkflowSchema, type WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { createWorkflowChildren, makeWorkflowLiveLeadsRegistry } from '../../../src/services/workflowChildren';
import type { WorkflowInvocation } from '../../../src/services/workflowInvocation';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { WorkflowRunObserverService } from '../../../src/services/WorkflowRunObserverService';
import {
  createTestWorkflowRuntime,
  createTestWorkflowStore,
  closeTestWorkflowStore,
  seedRunRecord,
} from '../../helpers/workflowRuntime';

const WORKSPACE = 'observer-effect-tests';

function runRecord(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    displayName: 'auth',
    dryRun: false,
    runId: '22222222-2222-4222-8222-222222222222',
    runKey: 'auth-run',
    stage: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    workflowPath: '/repo/auth.workflow.yml',
    workspace: WORKSPACE,
    ...overrides,
  };
}

describe('WorkflowRunObserverService (Effect & TestClock)', () => {
  let home: string;
  let runtime: ReturnType<typeof createTestWorkflowRuntime>;
  let registry: WorkflowRegistryService;

  beforeEach(() => {
    home = resolve(
      tmpdir(),
      `workflow-observer-fx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(home, { recursive: true });
    runtime = createTestWorkflowRuntime({
      cwd: tmpdir(),
      homeDirectory: tmpdir(),
      temporaryDirectory: tmpdir(),
      baseEnvironment: {},
    });
    registry = new WorkflowRegistryService(runtime, home);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('coalesces notification bursts and schedules spaced periodic sweeps under TestClock', async () => {
    let notify: (() => void) | undefined;
    const listRuns = vi.spyOn(registry, 'listRuns');

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const scope = Scope.makeUnsafe();
          const observer = new WorkflowRunObserverService(registry, {
            debounceMs: 200,
            reconcileIntervalMs: 1_000,
            watch: (_dir, onChange) => {
              notify = onChange;
              return { close: () => undefined };
            },
          });

          yield* Effect.provideService(
            Effect.provideService(observer.startEffect(), Scope.Scope, scope),
            Clock.Clock,
            clock,
          );
          expect(listRuns).toHaveBeenCalledTimes(1);

          // Burst of 5 notifications should coalesce into 1 sweep after debounceMs.
          for (let i = 0; i < 5; i++) notify?.();
          yield* clock.adjust(100);
          expect(listRuns).toHaveBeenCalledTimes(1);

          yield* clock.adjust(100);
          expect(listRuns).toHaveBeenCalledTimes(2);

          // First periodic sweep fires at t = 1_000ms.
          yield* clock.adjust(800);
          expect(listRuns).toHaveBeenCalledTimes(3);

          // Second periodic sweep fires at t = 2_000ms (spaced 1_000ms).
          yield* clock.adjust(999);
          expect(listRuns).toHaveBeenCalledTimes(3);
          yield* clock.adjust(1);
          expect(listRuns).toHaveBeenCalledTimes(4);

          // Closing scope interrupts both fibers so advancing TestClock does nothing further.
          yield* Scope.close(scope, Exit.void);
          yield* clock.adjust(5_000);
          expect(listRuns).toHaveBeenCalledTimes(4);
        }),
      ),
    );
  });

  it('routes start and refresh through injected invocation boundary', async () => {
    const operations: unknown[] = [];
    const invocation: WorkflowInvocation = {
      runExit: (effect, options) => {
        operations.push(options);
        return Effect.runPromiseExit(effect);
      },
    };
    const observer = new WorkflowRunObserverService(registry, {
      debounceMs: 0,
      reconcileIntervalMs: 0,
      invocation,
      watch: () => ({ close: () => undefined }),
    });
    const seen: string[] = [];
    observer.on('runStarted', (event) => seen.push(event.runKey));

    try {
      await observer.start();
      const record = runRecord();
      mkdirSync(await registry.runDirectoryFor({ runKey: record.runKey, workspace: record.workspace }), {
        recursive: true,
      });
      await seedRunRecord(registry, record);
      await observer.refresh();

      expect(seen).toEqual(['auth-run']);
      // start + loop + refresh all cross the injected invocation boundary
      expect(operations.length).toBeGreaterThanOrEqual(3);
    } finally {
      observer.dispose();
    }
  });
});

describe('workflowChildren (scoped SynchronizedRef registry & invocation boundary)', () => {
  let directory: string;
  let store: ReturnType<typeof createTestWorkflowStore>;

  beforeEach(() => {
    directory = resolve(
      tmpdir(),
      `workflow-children-fx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(directory, { recursive: true });
    store = createTestWorkflowStore();
  });

  afterEach(async () => {
    await store.listRuns({ authorityId: 'test' }).catch(() => undefined);
    await closeTestWorkflowStore(store);
    rmSync(directory, { recursive: true, force: true });
  });

  it('clears scoped WorkflowLiveLeadsRegistry on scope close', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = Scope.makeUnsafe();
        const registry = yield* Effect.provideService(makeWorkflowLiveLeadsRegistry, Scope.Scope, scope);
        yield* SynchronizedRef.set(
          registry.byStore,
          new Map([[store, new Map([['run\0lead', { generation: 'g1', drain: async () => undefined }]])]]),
        );
        expect((yield* SynchronizedRef.get(registry.byStore)).size).toBe(1);

        yield* Scope.close(scope, Exit.void);
        expect((yield* SynchronizedRef.get(registry.byStore)).size).toBe(0);
      }),
    );
  });

  it('drains predecessor live lead across injected registry and routes operations through invocation', async () => {
    const runId = 'run-fx-1';
    writeFileSync(resolve(directory, 'out.txt'), 'ok');
    const fence = await store.activateOwner('test', 'owner');
    await store.admitRun({
      authorityId: 'test',
      workspaceId: 'test',
      runKey: 'r1',
      runId,
      launcherSessionId: 'launcher',
      attemptId: 'att-fx-1',
      requestHash: 'hash-fx-1',
      ownerSessionId: 'owner',
      configuration: {},
    });
    await store.admitAttempt({ runId, job: 'lead', step: 'draft', retry: 0, fence });
    const workflow = S.decodeUnknownSync(WorkflowSchema)({
      jobs: {
        lead: {
          children: ['review'],
          'acceptance-criteria': {
            ok: { description: 'Looks good.', 'verified-by': 'review', artifacts: ['out.txt'] },
          },
          steps: [{ customRun: { prompt: 'Lead.' } }],
        },
      },
      'child-jobs': {
        review: { steps: [{ customRun: { prompt: 'Review.' } }] },
      },
    });
    const context: PoWorkflowContextService = {
      run: { runId, ownerSessionId: 'owner', runKey: 'r1', registryWorkspace: 'test' },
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

    const scope = Scope.makeUnsafe();
    const liveLeads = await Effect.runPromise(Effect.provideService(makeWorkflowLiveLeadsRegistry, Scope.Scope, scope));
    let boundaryCalls = 0;
    const invocation: WorkflowInvocation = {
      runExit: (effect) => {
        boundaryCalls += 1;
        return Effect.runPromiseExit(effect);
      },
    };

    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const gen1 = createWorkflowChildren({
      runtime,
      liveLeads,
      invocation,
      launch: async (request) => {
        await request.sessionStarted('s1', 'step');
        Deferred.doneUnsafe(started, Exit.void);
        await Effect.runPromise(Deferred.await(release));
        return { success: true };
      },
    });
    const gen2 = createWorkflowChildren({
      runtime,
      liveLeads,
      invocation,
      launch: async () => ({ success: true }),
    });

    try {
      const lead1 = (await gen1.openLead(context))!;
      await lead1.capability.spawnChild!({ job: 'review', prompt: 'Check', inputs: {} });
      await Effect.runPromise(Deferred.await(started));

      const opening2 = gen2.openLead(context);
      expect(boundaryCalls).toBeGreaterThan(0);

      Deferred.doneUnsafe(release, Exit.void);
      const lead2 = (await opening2)!;
      await lead2.stop({ persist: true });
      await lead1.stop({ persist: false });
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});
