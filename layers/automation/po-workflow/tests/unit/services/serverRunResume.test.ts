import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { APPROVAL_ROOT_SERVICE } from '@agimon-ai/po-approval';
import type { PoHeadlessExecutionContext, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_RUNS_CONTRACT } from '@agimon-ai/po-core/workflow';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';

import { WORKFLOW_LAUNCHER_SESSION_ENV, WORKFLOW_SESSION_PROVENANCE } from '../../../src/constants/workflow';
import { findResumableRuns, resumeRuns } from '../../../src/services/runResume';
import { createWorkflowServerRuntime } from '../../../src/services/serverRuntime';
import { sessionWorkflowHome } from '../../../src/services/workflowArtifacts';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { contractId, fakeScope } from '../../helpers/fakeScope';
import { createTestWorkflowRuntime, patchRunState } from '../../helpers/workflowRuntime';

const TEST_TIMEOUT_MS = 30_000;
const launcher = vi.hoisted(() => ({ recover: vi.fn(), dispose: vi.fn(async () => undefined) }));
vi.mock('../../../src/services/serverLaunch', () => ({ createServerLauncher: () => launcher }));
vi.mock('@agimon-ai/po-core/telemetry', () => ({
  createPoTelemetry: () => ({ recordEvent: vi.fn(), recordWarning: vi.fn(), recordError: vi.fn(), shutdown: vi.fn() }),
}));

describe('automatic resume lifecycle', () => {
  it('awaits typed dispatch readiness before recovery and refuses a different environment generation without string-matching retries', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-selection-recovery-'));
    try {
      const binding = { environmentId: 'default', generation: 1 };
      const order: string[] = [];
      const awaitDispatchReady = vi.fn(async () => {
        order.push('ready');
      });
      const current = vi.fn(async () => {
        order.push('current');
        return binding;
      });
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      });
      const registry = new WorkflowRegistryService(
        {
          ...runtime,
          awaitDispatchReady,
          environment: {
            isAvailable: () => true,
            current,
            variables: async () => ({}),
            subscribe: () => () => undefined,
          },
        },
        join(directory, 'registry'),
      );
      await registry.createRun({
        displayName: 'crash',
        dryRun: false,
        workflowPath: join(directory, 'fixture.yml'),
        pid: 99_999_999,
        env: { PO_SESSION_ID: 'owner' },
        environmentBinding: binding,
      });
      expect(await findResumableRuns(registry, 'owner')).toHaveLength(1);
      expect(awaitDispatchReady).toHaveBeenCalledTimes(1);
      expect(current).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['ready', 'current']);

      // Same environmentId with a newer monotonic generation (A -> B -> A) must fail closed.
      current.mockResolvedValue({ ...binding, generation: 2 });
      expect(await findResumableRuns(registry, 'owner')).toEqual([]);
      expect(awaitDispatchReady).toHaveBeenCalledTimes(2);
      expect(current).toHaveBeenCalledTimes(2);

      // A rejected readiness gate fails closed without querying environment.current().
      awaitDispatchReady.mockRejectedValueOnce(new Error('Selection readiness cancelled'));
      expect(await findResumableRuns(registry, 'owner')).toEqual([]);
      expect(awaitDispatchReady).toHaveBeenCalledTimes(3);
      expect(current).toHaveBeenCalledTimes(2);

      // Errors thrown directly from environment.current() fail closed immediately with no retry loop.
      current.mockRejectedValueOnce(new Error('Headless dispatch is blocked until selection is coherently applied'));
      expect(await findResumableRuns(registry, 'owner')).toEqual([]);
      expect(current).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('revalidates environment binding immediately before invoking recover', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-recover-revalidate-'));
    try {
      const binding = { environmentId: 'default', generation: 1 };
      const current = vi
        .fn(async () => binding)
        .mockResolvedValueOnce(binding)
        .mockResolvedValueOnce({ environmentId: 'default', generation: 3 });
      const recover = vi.fn(async () => ({ content: [] }));
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      });
      const registry = new WorkflowRegistryService(
        {
          ...runtime,
          awaitDispatchReady: async () => undefined,
          environment: {
            isAvailable: () => true,
            current,
            variables: async () => ({}),
            subscribe: () => () => undefined,
          },
        },
        join(directory, 'registry'),
      );
      await registry.createRun({
        displayName: 'switched',
        dryRun: false,
        workflowPath: join(directory, 'fixture.yml'),
        pid: 99_999_999,
        env: { PO_SESSION_ID: 'owner' },
        environmentBinding: binding,
      });
      await resumeRuns(registry, 'owner', { recover });
      expect(current).toHaveBeenCalledTimes(2);
      expect(recover).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not auto-resume an interrupted error record with a persisted user stop', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-stopped-recovery-'));
    try {
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      });
      const registry = new WorkflowRegistryService(runtime, join(directory, 'registry'));
      const run = await registry.createRun({
        displayName: 'stopped',
        dryRun: false,
        workflowPath: join(directory, 'fixture.yml'),
        pid: 99_999_999,
        env: { PO_SESSION_ID: 'owner' },
      });
      await registry.updateExecutionCursor(run, { job: 'lead', phase: 'job' });
      await registry.markResumable(run, 'host_shutdown');
      await registry.finalizeRun(run, { stage: 'error', outcome: 'interrupted', exitCode: 130 });
      const resumable = await findResumableRuns(registry, 'owner');
      expect(resumable).toHaveLength(1);
      const record = resumable[0]!;
      await patchRunState(registry, record.runId!, (state) => {
        state.stop = { schemaVersion: 1, runId: record.runId, requestedAt: new Date().toISOString() };
      });
      expect(await findResumableRuns(registry, 'owner')).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['throws', 'refused', 'promoted-failure', 'success', 'crash-success'] as const)(
    'observes automatic recovery outcome: %s',
    async (failure) => {
      const directory = mkdtempSync(join(tmpdir(), 'workflow-resume-lifecycle-'));
      const home = join(directory, 'registry');
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: { WORKFLOW_MCP_HOME: home },
      });
      const workflowPath = join(directory, 'test.yml');
      writeFileSync(workflowPath, 'name: Resume\njobs:\n  check:\n    steps:\n      - run: echo check\n');
      const registry = new WorkflowRegistryService(runtime, home);
      const run = await registry.createRun({
        displayName: 'resume',
        dryRun: false,
        workflowPath,
        pid: 99_999_999,
        env: { PO_SESSION_ID: 'owner', [WORKFLOW_LAUNCHER_SESSION_ENV]: 'parent' },
      });
      await registry.updateExecutionCursor(run, { job: 'check', phase: 'job' });
      const succeeded = failure === 'success' || failure === 'crash-success';
      if (failure !== 'crash-success') {
        await registry.markResumable(run, 'host_shutdown');
        await registry.finalizeRun(run, { stage: 'error', outcome: 'interrupted', exitCode: 130 });
      }
      let rejectRecovery: (error: Error) => void = () => undefined;
      let refuseRecovery: (result: CallToolResult) => void = () => undefined;
      launcher.recover.mockReset().mockImplementation(
        () =>
          new Promise<CallToolResult>((resolve, reject) => {
            rejectRecovery = reject;
            refuseRecovery = resolve;
          }),
      );
      const execution = {
        cwd: directory,
        repoRoot: directory,
        sessionId: 'owner',
        environment: runtime.baseEnvironment,
        sessionContext: { provenance: WORKFLOW_SESSION_PROVENANCE, parentSessionId: 'parent' },
        client: { notify: vi.fn() },
        session: {
          activity: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })),
          appendCustomEntry: vi.fn(async () => undefined),
          admitMessage: vi.fn(async () => undefined),
          appendMessage: vi.fn(async () => undefined),
        },
      } as unknown as PoHeadlessExecutionContext;
      const publishRuns = vi.fn();
      const publishActivity = vi.fn();
      const requestRelease = vi.fn(() => true);
      const host = { context: execution } as PoHeadlessHostService;
      const serverHost = {
        context: {
          environment: execution.environment,
          homeDirectory: directory,
          directEvents: { publish: publishRuns, subscribe: () => () => undefined },
          publishActivity,
          sessionCommunication: {
            subscribe: () => () => undefined,
            onPeerReady: () => () => undefined,
            publish: requestRelease,
          },
        },
      } as unknown as PoServerHostService;
      const plugin = createWorkflowServerRuntime(host, serverHost, runtime);
      try {
        await plugin.onStart();
        await vi.waitFor(() => expect(launcher.recover).toHaveBeenCalledOnce());
        expect(publishActivity.mock.calls.some(([activity]) => activity?.attention === true)).toBe(false);
        if (failure === 'crash-success') {
          expect(publishRuns).toHaveBeenCalledWith(
            expect.any(String),
            'owner',
            expect.objectContaining({ runs: expect.arrayContaining([expect.objectContaining({ stale: true })]) }),
          );
        }
        // A terminal generation is never finalized again, so every later outcome is a new recovery generation.
        const promote = async (outcome: 'success' | 'failed'): Promise<void> => {
          const claim = await registry.claimRunRecovery(run.workspace, run.runKey, 'owner');
          await registry.adoptRunRecoveryClaim(run.workspace, run.runKey, claim.claimId);
          const promoted = await registry.createRun({
            displayName: 'resume',
            dryRun: false,
            workflowPath,
            env: { PO_SESSION_ID: 'owner', [WORKFLOW_LAUNCHER_SESSION_ENV]: 'parent' },
            recoveryClaimId: claim.claimId,
          });
          expect(promoted.runId).not.toBe(run.runId);
          await registry.finalizeRun(
            promoted,
            outcome === 'success'
              ? { stage: 'completed', outcome: 'success', exitCode: 0 }
              : { stage: 'error', outcome: 'failed', failedJob: 'check', exitCode: 1 },
          );
        };
        if (failure === 'throws') rejectRecovery(new Error('Recovery claim lost'));
        else if (failure === 'refused')
          refuseRecovery({ content: [{ type: 'text', text: 'Recovery refused' }], isError: true });
        else {
          await promote(succeeded ? 'success' : 'failed');
          refuseRecovery({ content: [] });
        }
        if (succeeded) {
          await vi.waitFor(() => expect(requestRelease).toHaveBeenCalledOnce());
          expect(publishActivity.mock.calls.some(([activity]) => activity?.attention === true)).toBe(false);
        } else {
          await vi.waitFor(() =>
            expect(publishActivity).toHaveBeenCalledWith(expect.objectContaining({ attention: true }), 'po-workflow'),
          );
          expect(execution.session.appendCustomEntry).toHaveBeenCalled();
          expect(requestRelease).not.toHaveBeenCalled();
          // Even a later success does not release a session whose recovery needed attention.
          await promote('success');
          const refresh = plugin.hooks?.find((hook) => hook.event === 'tool_execution_end');
          await refresh?.handle({} as never, execution);
          expect(requestRelease).not.toHaveBeenCalled();
        }
      } finally {
        await plugin.onDispose();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe('parked owner reopening', () => {
  it.each(['initial', 'replacement', 'rollback'])(
    'handles parked owner reopening after file deletion: %s',
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), 'workflow-reopen-owner-'));
      const environment = { PATH: '/usr/bin:/bin' };
      const runtime = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: environment,
      });
      const workflowPath = join(directory, 'parked.workflow.yml');
      const registry = new WorkflowRegistryService(runtime, sessionWorkflowHome(environment, directory, 'parent'));
      const run = await registry.createRun({
        displayName: 'parked',
        dryRun: false,
        workflowPath,
        env: { PO_SESSION_ID: 'owner', [WORKFLOW_LAUNCHER_SESSION_ENV]: 'parent' },
        configuration: {
          requireCodeMode: true,
          workflow: { name: 'Parked', sessionConfig: { preset: 'dev' }, jobs: { gate: { steps: [] } } },
          revision: 'r1',
        },
      });
      await registry.finalizeRun(run, { stage: 'error', outcome: 'interrupted', exitCode: 130 });
      await patchRunState(registry, run.runId, (state) => {
        state.record.wait = {
          epoch: 'epoch-1',
          parkedRunId: run.runId,
          job: 'gate',
          jobAttempt: 1,
          matrixIndex: 0,
          entries: [{ slot: '0/0', stepName: 'Gate', sessionId: 'step-1', approvalIds: [], timeoutAttempt: 0 }],
        };
      });
      // Nothing on disk: only the saved definition can say which preset the owner reopens in.
      const create = vi.fn(async () => ({ sessionId: 'owner', cwd: directory }));
      const execution = {
        cwd: directory,
        repoRoot: directory,
        sessionId: 'parent',
        environment,
        client: { notify: vi.fn() },
        session: { activity: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })) },
      } as unknown as PoHeadlessExecutionContext;
      const plugin = createWorkflowServerRuntime(
        { context: execution } as PoHeadlessHostService,
        {
          context: {
            environment,
            homeDirectory: directory,
            directEvents: { publish: vi.fn(), subscribe: () => () => undefined },
            sessionService: { create, close: vi.fn(), isLive: () => false },
          },
        } as unknown as PoServerHostService,
        runtime,
      );
      // The person already answered, so the parked run may resume once its owner is back.
      const approvalRoot = { unsettled: async () => [], onChanged: () => () => undefined };
      const stopped = vi.fn();
      const unsettled = vi.fn(async () => [{ state: 'pending' }]);
      const scope = fakeScope({
        [contractId(APPROVAL_ROOT_SERVICE)]:
          scenario === 'initial' ? approvalRoot : { unsettled, onChanged: () => stopped },
      });
      let detach: (() => Promise<void>) | undefined;
      try {
        if (scenario === 'rollback') {
          const provide = scope.provide;
          scope.provide = async (contract, value) => {
            if (contractId(contract) !== contractId(PO_WORKFLOW_RUNS_CONTRACT)) throw new Error('publication failed');
            return provide(contract, value);
          };
          stopped.mockImplementation(() => {
            throw new Error('stop failed');
          });
          await expect(plugin.attach(scope)).rejects.toThrow('publication failed');
          expect(stopped).toHaveBeenCalledOnce();
          expect(scope.provided(contractId(PO_WORKFLOW_RUNS_CONTRACT))).toBeUndefined();
          return;
        }
        detach = await plugin.attach(scope);
        await plugin.onStart();
        if (scenario === 'replacement') {
          await vi.waitFor(() => expect(unsettled).toHaveBeenCalled());
          expect(create).not.toHaveBeenCalled();
          scope.set(contractId(APPROVAL_ROOT_SERVICE), approvalRoot);
          expect(stopped).toHaveBeenCalledOnce();
        }
        await vi.waitFor(() =>
          expect(create).toHaveBeenCalledWith(
            expect.objectContaining({
              reopenSessionId: 'owner',
              requireCodeMode: true,
              selection: expect.objectContaining({ preset: 'dev' }),
            }),
          ),
        );
      } finally {
        await plugin.onDispose();
        await detach?.();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
