import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoHostContributionActivation } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { WORKFLOW_SESSION_PROVENANCE } from '../../../src/constants/workflow';
import { createWorkflowHostContribution, sweepWorkflowRestarts } from '../../../src/services/restartSweep';
import * as workflowInvocation from '../../../src/services/workflowInvocation';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { WORKFLOW_REGISTRY_OBSERVER_CONTRACT } from '../../../src/services/WorkflowRunObserverService/types';
import { WORKFLOW_LAUNCHER_SESSIONS } from '../../../src/services/workflowServices';
import type { LauncherSessions } from '../../../src/services/workflowServices/type';
import type { WorkflowJsonObject, WorkflowStorePort } from '../../../src/services/workflowStore/type';
import * as workflowTelemetry from '../../../src/services/workflowTelemetry';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const TEST_TIMEOUT_MS = 30_000;

async function saveDynamicRun(
  store: WorkflowStorePort,
  authorityId: string,
  recordId: string,
  ownerSessionId: string,
  status: 'running' | 'interrupted',
  state: WorkflowJsonObject = { roots: [] },
) {
  await store.createDynamicRun({
    recordId,
    authorityId,
    ownerSessionId,
    source: 'x',
    sourceHash: 'hash',
    state,
    revision: 3,
  });
  if (status !== 'running') await store.updateDynamicRun({ recordId, status, state, revision: 3 });
}

describe('workflow startup sweep', () => {
  it('publishes observation and launcher revival from the same elected host offer', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-host-offer-'));
    const abort = new AbortController();
    try {
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      });
      const provide = vi.fn(async (_contract: unknown, _value: unknown) => async () => undefined);
      const dormant = () => [{ sessionId: 'launcher', workspaceId: 'default', name: 'Launcher' }];
      const revive = vi.fn(async () => 'revived' as const);
      const dispose = await createWorkflowHostContribution(runtime).activate({
        signal: abort.signal,
        provide,
        host: { context: { sessionService: { dormant, revive } } },
      } as unknown as PoHostContributionActivation);
      try {
        expect(provide.mock.calls.map(([contract]) => contract)).toEqual([
          WORKFLOW_REGISTRY_OBSERVER_CONTRACT,
          WORKFLOW_LAUNCHER_SESSIONS,
        ]);
        const launchers = provide.mock.calls[1]?.[1] as LauncherSessions;
        expect(launchers.dormant()).toEqual(dormant());
        await expect(launchers.revive('launcher', { automatic: true })).resolves.toBe('revived');
        expect(revive).toHaveBeenCalledExactlyOnceWith('launcher', { automatic: true });
      } finally {
        abort.abort();
        await dispose?.();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('reads an authority once for several owners and stops before reviving the next owner', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-sweep-cancel-'));
    const controller = new AbortController();
    try {
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      });
      const registry = new WorkflowRegistryService(runtime, join(directory, 'registry'));
      for (const id of ['first', 'second']) {
        const handle = await registry.createRun({
          displayName: id,
          dryRun: false,
          // Only the owning session can validate this binding after revival.
          environmentBinding: { environmentId: 'default', generation: 1 },
          workflowPath: join(directory, 'test.yml'),
          pid: 99_999_999,
          env: { PO_SESSION_ID: id },
        });
        await registry.markResumable(handle, 'host_shutdown');
        await registry.finalizeRun(handle, { stage: 'error', outcome: 'interrupted' });
      }
      const revive = vi.fn(async () => {
        controller.abort();
        return 'not_found';
      });
      const list = vi.spyOn(WorkflowRegistryService.prototype, 'listRuns');
      try {
        let ready = false;
        const awaitDispatchReady = vi.fn(async () => {
          ready = true;
        });
        await sweepWorkflowRestarts(
          {
            ...runtime,
            awaitDispatchReady,
            invocation: {
              runExit(program, options) {
                expect(ready).toBe(true);
                return Effect.runPromiseExit(program, options);
              },
            },
          },
          {
            signal: controller.signal,
            host: { context: { sessionService: { revive } } },
          } as unknown as PoHostContributionActivation,
          vi.fn(),
        );
        expect(awaitDispatchReady).toHaveBeenCalledTimes(1);
        expect(list).toHaveBeenCalledTimes(1);
        expect(revive).toHaveBeenCalledTimes(1);
      } finally {
        list.mockRestore();
      }
      expect((await registry.listRuns()).filter((run) => run.resume)).toHaveLength(2);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it.each(['revived', 'paused', 'not_found'] as const)(
    '%s revives a workflow session that owns both YAML and dynamic runs',
    async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), 'workflow-restart-sweep-'));
      try {
        const home = join(directory, 'registry');
        const runtime = createTestWorkflowRuntime({
          cwd: directory,
          homeDirectory: directory,
          temporaryDirectory: directory,
          baseEnvironment: {},
        });
        const registry = new WorkflowRegistryService(runtime, home);
        const workflowPath = join(directory, 'test.yml');
        writeFileSync(workflowPath, 'name: Restart\njobs:\n  check:\n    steps:\n      - run: echo check\n');
        const crash = await registry.createRun({
          displayName: 'crash',
          dryRun: false,
          workflowPath,
          pid: 99_999_999,
          env: { PO_SESSION_ID: 'owner' },
        });
        await registry.updateExecutionCursor(crash, { job: 'check', phase: 'job' });
        const clean = await registry.createRun({
          displayName: 'clean',
          dryRun: false,
          workflowPath,
          pid: 99_999_999,
          env: { PO_SESSION_ID: 'owner' },
        });
        await registry.markResumable(clean, 'host_shutdown');
        await registry.finalizeRun(clean, { stage: 'error', outcome: 'interrupted', exitCode: 130 });
        const store = runtime.workflowStore!()!;
        await saveDynamicRun(store, registry.authorityId, 'record', 'owner', 'interrupted');
        const revive = vi.fn(async () => outcome);
        const notice = vi.fn();
        await sweepWorkflowRestarts(
          runtime,
          {
            signal: new AbortController().signal,
            host: {
              context: {
                sessionService: {
                  revive,
                  dormant: () => [{ sessionId: 'owner', sessionProvenance: WORKFLOW_SESSION_PROVENANCE }],
                },
              },
            },
          } as unknown as PoHostContributionActivation,
          notice,
        );
        expect(revive).toHaveBeenCalledExactlyOnceWith('owner', { automatic: true });
        const runs = await registry.listRuns();
        if (outcome === 'not_found') {
          expect(runs).toHaveLength(2);
          expect(runs.every((run) => run.stage === 'error' && run.outcome === 'interrupted' && !run.resume)).toBe(true);
          expect(runs.find((run) => run.runId === crash.runId)?.failedJob).toBe('check');
          expect((await store.readDynamicRun('record'))?.status).toBe('stopped');
        } else {
          expect(runs.find((run) => run.runId === crash.runId)?.stage).toBe('running');
          expect(runs.find((run) => run.runId === clean.runId)?.resume).toBeDefined();
          expect(await store.readDynamicRun('record')).toMatchObject({ status: 'interrupted', revision: 3 });
          if (outcome === 'paused') expect(notice).toHaveBeenCalledWith(expect.stringContaining('paused'));
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'isolates bad records and owners, skips workflow sessions, and honors abort',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'workflow-restart-sweep-'));
      try {
        const home = join(directory, 'registry');
        const runtime = createTestWorkflowRuntime({
          cwd: directory,
          homeDirectory: directory,
          temporaryDirectory: directory,
          baseEnvironment: {},
        });
        // The store must know the home before the sweep reads its dynamic records. This run has no owner to revive.
        const registry = new WorkflowRegistryService(runtime, home);
        await registry.createRun({
          displayName: 'ownerless',
          workspace: 'repo',
          workflowPath: join(directory, 'ownerless.workflow.yml'),
          dryRun: false,
          env: {},
          inputs: {},
          prompt: '',
        });
        for (const id of ['bad', 'child', 'good', 'later', 'corrupt'])
          await saveDynamicRun(
            runtime.workflowStore!()!,
            registry.authorityId,
            id,
            id,
            'running',
            id === 'corrupt' ? { roots: 'damaged' } : { roots: [] },
          );
        const controller = new AbortController();
        const revive = vi.fn(async (id: string) => {
          if (id === 'bad') throw new Error('owner unavailable');
          if (id === 'good') controller.abort();
          return 'revived' as const;
        });
        const notice = vi.fn();
        const activation = {
          signal: controller.signal,
          host: {
            context: {
              sessionService: {
                revive,
                dormant: () => [{ sessionId: 'child', sessionProvenance: WORKFLOW_SESSION_PROVENANCE }],
              },
            },
          },
        } as unknown as PoHostContributionActivation;
        await sweepWorkflowRestarts(runtime, activation, notice);
        expect(revive.mock.calls.map(([id]) => id)).toEqual(['bad', 'good']);
        expect(notice).toHaveBeenCalledWith(expect.stringContaining('owner unavailable'));
        revive.mockClear();
        await sweepWorkflowRestarts(runtime, activation, notice);
        expect(revive).not.toHaveBeenCalled();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it('reports sanitized warning when aborting the host restart sweep fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-host-abort-error-'));
    const abort = new AbortController();
    const recordWarning = vi.fn(async () => undefined);
    const shutdown = vi.fn(async () => undefined);
    const originalBoundary = workflowInvocation.runWorkflowBoundary;
    const boundarySpy = vi.spyOn(workflowInvocation, 'runWorkflowBoundary').mockImplementation((...args) => {
      if (args[1] === 'restart_sweep.abort') return Promise.reject(new Error('secret abort detail'));
      return originalBoundary(...args);
    });
    const telemetrySpy = vi.spyOn(workflowTelemetry, 'createWorkflowTelemetry').mockReturnValue({
      recordWarning,
      shutdown,
    } as unknown as ReturnType<typeof workflowTelemetry.createWorkflowTelemetry>);
    try {
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      });
      const provide = vi.fn(async () => async () => undefined);
      const dispose = await createWorkflowHostContribution(runtime).activate({
        signal: abort.signal,
        provide,
        host: { context: { sessionService: { dormant: () => [], revive: vi.fn(async () => 'revived' as const) } } },
      } as unknown as PoHostContributionActivation);
      try {
        abort.abort();
        await vi.waitFor(() => expect(recordWarning).toHaveBeenCalledOnce());
        const [eventName, error] = recordWarning.mock.calls[0] as unknown as [string, Error];
        expect(eventName).toBe('po_workflow.restart_sweep');
        expect(error.message).toBe('Workflow restart abort failed (Error).');
        expect(error.message).not.toContain('secret abort detail');
      } finally {
        await dispose?.();
      }
    } finally {
      boundarySpy.mockRestore();
      telemetrySpy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
