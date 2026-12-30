import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { gateApproval, type PoApprovalRequest, type PoApprovalService } from '@agimon-ai/po-core/approval';
import { createPoDb } from '@agimon-ai/po-db';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STOPPED_WHILE_WAITING } from '../../../src/constants/workflow';
import { stopParkedRuns } from '../../../src/services/runResume';
import { createWorkflowNamespace } from '../../../src/services/workflowNamespace';
import { createWorkflowOperations } from '../../../src/services/workflowOperations';
import type { WorkflowOperationsOptions } from '../../../src/services/workflowOperations/type';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { PO_SESSION_ENV, parseWorkflowRunRecord } from '../../../src/services/workflowRuns';
import type { WorkflowFence, WorkflowJsonObject, WorkflowStorePort } from '../../../src/services/workflowStore/type';
import { openWorkflowStore } from '../../helpers/workflowDatabase';
import { createTestWorkflowRuntime, patchRunRecord } from '../../helpers/workflowRuntime';

const DEAD_PID = 4_000_000;
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** The registry's own store and fence, for fixtures that write past its validation as an older writer would. */
function storeOf(registry: WorkflowRegistryService) {
  return registry as unknown as { store: WorkflowStorePort; fence(): Promise<WorkflowFence> };
}

/** The audit payloads of every repair applied to a run, oldest first. */
async function repairs(registry: WorkflowRegistryService, runId: string) {
  const events = await storeOf(registry).store.eventsAfter(runId, 0);
  return events
    .filter((event) => event.kind === 'repair')
    .map((event) => event.payload as Record<string, unknown> & { files: Record<string, string> });
}

async function fixture(
  pid = DEAD_PID,
  held = false,
  help = false,
  overrides: (registry: WorkflowRegistryService, home: string) => Partial<WorkflowOperationsOptions> = () => ({}),
) {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-repair-'));
  directories.push(directory);
  const home = join(directory, 'registry');
  const runtime = createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: { WORKFLOW_MCP_HOME: home },
  });
  const registry = new WorkflowRegistryService(runtime, home);
  const handle = await registry.createRun({
    displayName: 'stuck',
    dryRun: false,
    pid,
    env: { PO_SESSION_ID: 'owner' },
    workflowPath: join(directory, 'test.yml'),
    configuration: {
      workflow: {
        jobs: {
          lead: {
            'acceptance-criteria': {
              quality: {
                description: 'Evidence supports the brief.',
                'verified-by': 'review',
                artifacts: ['brief.md'],
              },
              tone: { description: 'Tone matches the new brief.', 'verified-by': 'review' },
            },
          },
        },
      },
      revision: 'definition-v2',
    },
  });
  const operations = createWorkflowOperations({
    runtime,
    sessionId: 'owner',
    dispatcher: false,
    assertAvailable: vi.fn(),
    waitForReadiness: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => []),
    controls: new Map(),
    ownHome: home,
    registries: vi.fn(async () => new Map([[registry, home]])),
    isLiveOwner: () => false,
    holdsRun: vi.fn(() => held),
    isHelpActive: () => help,
    launch: vi.fn(),
    recover: vi.fn(),
    evidenceRequested: vi.fn(),
    ...overrides(registry, home),
  } as unknown as WorkflowOperationsOptions);
  return { registry, handle, operations, home };
}

describe('workflow activation across store wrappers', () => {
  it('keeps writing a run after another store on the same database activates', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-repair-'));
    directories.push(directory);
    const home = join(directory, 'registry');
    const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
    // The host root and a session root each open their own store over the process's one database.
    const registryOnOwnStore = async () =>
      new WorkflowRegistryService(
        createTestWorkflowRuntime({
          cwd: directory,
          homeDirectory: directory,
          temporaryDirectory: directory,
          baseEnvironment: { WORKFLOW_MCP_HOME: home },
          workflowStore: await openWorkflowStore({ db }),
        }),
        home,
      );
    const createRun = (registry: WorkflowRegistryService, displayName: string) =>
      registry.createRun({
        displayName,
        dryRun: false,
        pid: DEAD_PID,
        env: { PO_SESSION_ID: 'owner' },
        workflowPath: join(directory, 'test.yml'),
        configuration: { workflow: { jobs: {} }, revision: 'definition-v1' },
      });
    try {
      const host = await registryOnOwnStore();
      const session = await registryOnOwnStore();
      const failed = await createRun(host, 'stuck');
      await patchRunRecord(host, failed.runId, {});
      const other = await createRun(session, 'other');
      await patchRunRecord(session, other.runId, {});

      await host.finalizeRun(failed, { stage: 'error', outcome: 'failed', exitCode: 1 });
      expect(await host.readRunRecordById(failed.runId)).toMatchObject({ stage: 'error' });
    } finally {
      await db.close();
    }
  });
});
describe('workflow run repair', () => {
  it('inspects an invalid run record and repairs it into error', async () => {
    const test = await fixture();
    const original = await test.registry.readRunRecordById(test.handle.runId);
    // The registry refuses to write an invalid record, so write past it as a crashed or older writer would.
    const writer = storeOf(test.registry);
    const stored = (await writer.store.readRun(test.handle.runId))!;
    await writer.store.updateRun({
      runId: stored.runId,
      expectedRevision: stored.revision,
      fence: await writer.fence(),
      state: { ...stored.state, record: { ...original, dryRun: 'no' } } as WorkflowJsonObject,
    });
    expect(await test.registry.listRuns('default')).toEqual([]);

    const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    expect(state).toMatchObject({ stage: 'running', home: test.home });
    expect(state!.files['run.json']).toContain('"dryRun": "no"');
    expect(state!.recordError).toBeDefined();

    const repaired = await test.operations.repairRun({
      runKey: 'stuck',
      workspace: 'default',
      stage: 'running',
      revision: state!.revision,
      reason: 'run record was corrupted by a crash',
      record: { ...original, stage: 'error', outcome: 'interrupted', exitCode: 130 },
    });
    expect(repaired).toMatchObject({ stage: 'error', record: { stage: 'error' } });
    expect((await test.registry.listRuns('default')).map((run) => run.stage)).toEqual(['error']);
  });

  it('refuses a stale revision, an identity change, a move into running and an invalid record', async () => {
    const test = await fixture();
    await test.registry.finalizeRun(test.handle, { stage: 'error', outcome: 'failed', exitCode: 1 });
    const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    const base = { runKey: 'stuck', workspace: 'default', stage: 'error' as const, reason: 'test' };
    await expect(test.operations.repairRun({ ...base, revision: 'old', fix: 'x' })).rejects.toThrow('inspect it again');
    for (const record of [
      { ...state!.record, runKey: 'other' },
      { ...state!.record, stage: 'running' },
      { ...state!.record, dryRun: 'no' },
    ]) {
      await expect(test.operations.repairRun({ ...base, revision: state!.revision, record })).rejects.toThrow();
    }
    const [after] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    expect(after!.revision).toBe(state!.revision);
  });

  it('rewrites fix.md, clears a stale claim and lifts the fix budget while Help mode is on', async () => {
    const test = await fixture(DEAD_PID, false, true);
    await test.registry.finalizeRun(test.handle, {
      stage: 'error',
      outcome: 'failed',
      exitCode: 1,
      fixLoopCycle: 5,
    });
    await test.registry.claimRunRecovery('default', 'stuck');
    const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    expect(state!.files['recovery-claim.json']).toBeDefined();
    const { fixLoopCycle: _spent, ...record } = state!.record!;
    const repaired = await test.operations.repairRun({
      runKey: 'stuck',
      workspace: 'default',
      stage: 'error',
      revision: state!.revision,
      reason: 'person unblocked triage',
      record,
      fix: '---\nrestart-from: research\n---\nRetry research.\n',
      remove: ['recovery-claim.json'],
    });
    expect(repaired.files['fix.md']).toContain('restart-from: research');
    expect(repaired.files['recovery-claim.json']).toBeUndefined();
    expect(repaired.record).not.toHaveProperty('fixLoopCycle');
  });

  it('refuses to lower a budget or change fix-loop env through repairRun while Help mode is off', async () => {
    const test = await fixture();
    await test.registry.finalizeRun(test.handle, { stage: 'error', outcome: 'failed', exitCode: 1, fixLoopCycle: 5 });
    const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    const base = { runKey: 'stuck', workspace: 'default', stage: 'error' as const, revision: state!.revision };
    const { fixLoopCycle: _spent, ...withoutBudget } = state!.record!;
    for (const record of [
      withoutBudget,
      { ...state!.record, fixLoopCycle: 1 },
      { ...state!.record, env: { ...state!.record!.env, FIX_LOOP_MAX_CYCLES: '9' } },
      { ...state!.record, env: { ...state!.record!.env, WORKFLOW_FIX_LOOP_DISABLED: '1' } },
    ])
      await expect(test.operations.repairRun({ ...base, reason: 'lift', record })).rejects.toThrow(
        'Lowering a workflow budget needs Help mode.',
      );
    // A repair that leaves the budget alone still works without Help.
    await expect(
      test.operations.repairRun({ ...base, reason: 'retry', record: { ...state!.record, fixLoopCycle: 6 } }),
    ).resolves.toMatchObject({ record: { fixLoopCycle: 6 } });
    // Spent recoveries are a budget too: raising them works without Help, lowering them does not.
    const [counted] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    await test.operations.repairRun({
      ...base,
      revision: counted!.revision,
      reason: 'count',
      record: { ...counted!.record, recoveries: 2 },
    });
    const [spent] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    const { recoveries: _recoveries, ...reset } = spent!.record!;
    await expect(
      test.operations.repairRun({ ...base, revision: spent!.revision, reason: 'reset', record: reset }),
    ).rejects.toThrow('Lowering a workflow budget needs Help mode.');
  });

  describe('helpRepair', () => {
    const lead = (overrides: Record<string, unknown> = {}) => ({
      version: 1,
      revision: 'definition-v1',
      lead: 'lead',
      generation: 'g1',
      continuations: 3,
      maxContinuations: 3,
      definitions: {
        quality: { description: 'Evidence supports the brief.', verifiedBy: 'review' },
        tone: { description: 'Tone matches the old brief.', verifiedBy: 'review' },
      },
      accepted: true,
      notifiedInvocations: [],
      countFailuresFrom: 0,
      stepSessions: {},
      criteria: {
        quality: { status: 'checked', manifest: { 'brief.md': 'bytes' } },
        tone: { status: 'checked', manifest: { 'brief.md': 'bytes' } },
      },
      ...overrides,
    });
    // Recomputing keeps the unchanged criterion and asks for a fresh check of the edited one.
    const reapproved = {
      revision: 'definition-v2',
      accepted: false,
      definitions: {
        quality: { description: 'Evidence supports the brief.', verifiedBy: 'review' },
        tone: { description: 'Tone matches the new brief.', verifiedBy: 'review' },
      },
      criteria: { quality: { status: 'checked', manifest: { 'brief.md': 'bytes' } }, tone: { status: 'unchecked' } },
    };
    async function failedRun(help = true, held = false) {
      const test = await fixture(DEAD_PID, held, help);
      await test.registry.finalizeRun(test.handle, {
        stage: 'error',
        outcome: 'failed',
        exitCode: 1,
        fixLoopCycle: 4,
      });
      const { store } = storeOf(test.registry);
      const runId = test.handle.runId;
      const writeLead = async (state: Record<string, unknown>) => {
        const current = await store.readLead(runId, 'lead');
        await store.writeLead({
          runId,
          lead: 'lead',
          expectedRevision: current?.revision ?? 0,
          state,
          invocations: [],
        });
      };
      const storedLead = () => store.readLead(runId, 'lead');
      await writeLead(lead());
      const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
      const base = {
        runKey: 'stuck',
        workspace: 'default',
        stage: 'error' as const,
        revision: state!.revision,
        reason: 'person lowered the budget',
      };
      return { ...test, writeLead, storedLead, base };
    }

    it('lowers both budgets, recomputes the lead revision and keeps a backup, all without approval', async () => {
      const test = await failedRun();
      const repaired = await test.operations.helpRepair({
        ...test.base,
        fixLoopCycle: 0,
        continuations: { lead: 0 },
        recomputeRevision: true,
      });
      expect(repaired.recordError).toBeUndefined();
      expect(repaired).toMatchObject({ stage: 'error', home: test.home });
      expect(repaired.record).not.toHaveProperty('fixLoopCycle');
      expect(await test.storedLead()).toMatchObject({ revision: 2, state: lead({ continuations: 0, ...reapproved }) });
      const [backup, ...more] = await repairs(test.registry, test.handle.runId);
      expect(more).toEqual([]);
      expect(backup).toMatchObject({ reason: 'person lowered the budget', leads: { lead: lead() } });
      expect(backup!.files['run.json']).toContain('"fixLoopCycle": 4');
    });

    it('recomputes the revision of every lead when no continuation is named', async () => {
      const test = await failedRun();
      await test.operations.helpRepair({ ...test.base, recomputeRevision: true });
      expect((await test.storedLead())!.state).toEqual(lead(reapproved));
    });

    it('allows approved repair outside Help mode but refuses on a stale revision, or while this server still executes the run', async () => {
      const off = await failedRun(false);
      await off.operations.helpRepair({ ...off.base, fixLoopCycle: 0 });
      const stale = await failedRun();
      await expect(stale.operations.helpRepair({ ...stale.base, revision: 'old', fixLoopCycle: 0 })).rejects.toThrow(
        'inspect it again',
      );
      const held = await failedRun(true, true);
      await expect(held.operations.helpRepair({ ...held.base, fixLoopCycle: 0 })).rejects.toThrow(
        'still executing in this server',
      );
      for (const test of [stale, held]) {
        expect((await test.storedLead())!.revision).toBe(1);
        expect(await repairs(test.registry, test.handle.runId)).toEqual([]);
      }
    });

    it('refuses a live recovery, a missing or unparseable lead and negative values before any write', async () => {
      const test = await failedRun();
      await expect(test.operations.helpRepair({ ...test.base, continuations: { other: 0 } })).rejects.toThrow(
        'No managed lead state exists for lead "other"',
      );
      await expect(async () => test.operations.helpRepair({ ...test.base, fixLoopCycle: -1 })).rejects.toThrow();
      await expect(async () =>
        test.operations.helpRepair({ ...test.base, continuations: { lead: -1 } }),
      ).rejects.toThrow();
      await expect(async () =>
        test.operations.helpRepair({ ...test.base, continuations: { lead: 0.5 } }),
      ).rejects.toThrow();
      await expect(test.operations.helpRepair(test.base)).rejects.toThrow('Nothing to repair');
      await test.writeLead({ version: 2, lead: 'lead' });
      await expect(test.operations.helpRepair({ ...test.base, continuations: { lead: 0 } })).rejects.toThrow(
        'Managed lead state for "lead" is unreadable',
      );
      await test.writeLead(lead());
      const claim = await test.registry.claimRunRecovery('default', 'stuck');
      await test.registry.adoptRunRecoveryClaim('default', 'stuck', claim.claimId);
      const [adopted] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
      await expect(
        test.operations.helpRepair({ ...test.base, revision: adopted!.revision, fixLoopCycle: 0 }),
      ).rejects.toThrow('is being recovered by');
      expect(await test.storedLead()).toMatchObject({ revision: 3, state: lead() });
      expect(await repairs(test.registry, test.handle.runId)).toEqual([]);
    });
  });

  it('refuses a run this server still executes, even with force', async () => {
    const test = await fixture(DEAD_PID, true);
    const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    await expect(
      test.operations.repairRun({
        runKey: 'stuck',
        workspace: 'default',
        stage: 'running',
        revision: state!.revision,
        reason: 'hung',
        force: true,
      }),
    ).rejects.toThrow('still executing in this server');
  });

  it('refuses a running run with a live process unless forced', async () => {
    const test = await fixture(process.pid);
    const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    expect(state!.pidAlive).toBe(true);
    const input = {
      runKey: 'stuck',
      workspace: 'default',
      stage: 'running' as const,
      revision: state!.revision,
      reason: 'hung',
      remove: ['pause-request.json' as const],
    };
    await expect(test.operations.repairRun(input)).rejects.toThrow('live process');
    await expect(test.operations.repairRun({ ...input, force: true })).resolves.toMatchObject({ stage: 'running' });
  });

  it.each(['approve', 'stale'] as const)(
    'keeps an unattended owner repair unchanged pending review and handles %s safely',
    async (decision) => {
      const test = await fixture();
      await test.registry.finalizeRun(test.handle, { stage: 'error', outcome: 'failed', exitCode: 1 });
      const [before] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
      const namespace = createWorkflowNamespace({
        sessionId: 'owner',
        cwd: '/',
        operations: test.operations,
        assertAvailable: vi.fn(),
      });
      const input = {
        runKey: 'stuck',
        workspace: 'default',
        stage: 'error' as const,
        revision: before!.revision,
        reason: 'person reviewed recovery',
        fix: 'Saved repair instructions.\n',
      };
      const submitted: PoApprovalRequest[] = [];
      const service: PoApprovalService = {
        submit: async (request) => {
          submitted.push(request);
          return { id: 'repair-approval' };
        },
        registerExecutor: () => () => undefined,
      };
      const receipt = await gateApproval({
        policy: namespace.approval!.repairRun!,
        operation: { kind: 'codemode', name: 'workflow.repairRun' },
        input,
        arguments: input,
        sessionId: 'owner',
        toolCallId: 'repair',
        caller: 'main',
        interaction: 'unattended',
        service,
      });
      expect(receipt).toMatchObject({ ok: false, pending: true });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ sessionId: 'owner', input });
      expect(await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' })).toEqual([before]);
      expect(await repairs(test.registry, test.handle.runId)).toEqual([]);
      if (decision === 'stale') writeFileSync(join(before!.runDir, 'fix.md'), 'Changed after request.\n');
      const members = namespace.bind({
        sessionId: submitted[0]!.sessionId,
        caller: 'main',
        interaction: 'interactive',
        signal: new AbortController().signal,
        toolCallId: 'approval:repair-approval',
        onDispose: () => undefined,
      });
      const repair = members.repairRun as (saved: unknown) => Promise<unknown>;
      if (decision === 'stale') {
        await expect(repair(submitted[0]!.input)).rejects.toThrow('inspect it again');
        expect(readFileSync(join(before!.runDir, 'fix.md'), 'utf8')).toBe('Changed after request.\n');
        expect(await repairs(test.registry, test.handle.runId)).toEqual([]);
      } else {
        await expect(repair(submitted[0]!.input)).resolves.toMatchObject({ files: { 'fix.md': input.fix } });
        expect(await repairs(test.registry, test.handle.runId)).toHaveLength(1);
      }
    },
  );

  it('gates repairRun on a person and describes each material record change', async () => {
    const test = await fixture();
    const namespace = createWorkflowNamespace({
      sessionId: 'owner',
      cwd: '/',
      operations: test.operations,
      assertAvailable: vi.fn(),
    });
    expect(Object.keys(namespace.approval ?? {})).toEqual(['steer', 'recover', 'helpRepair', 'repairRun', 'abandon']);
    const policy = namespace.approval!.repairRun!;
    expect(policy.requirement).toBe('human');
    const [state] = await test.operations.inspectRun({ runKey: 'stuck', workspace: 'default' });
    const description = await policy.describe({
      runKey: 'stuck',
      workspace: 'default',
      stage: 'running',
      revision: state!.revision,
      reason: 'crash',
      record: { ...state!.record, stage: 'error', env: { TOKEN: 'secret-value' } },
    });
    expect(description.source).toBe('Workflow');
    expect(description.details).toEqual(
      expect.arrayContaining([
        { label: 'stage', value: '"running" → "error"' },
        { label: 'env', value: '{"PO_SESSION_ID":"owner"} → {"TOKEN":"secret-value"}' },
      ]),
    );
    expect(namespace.declarations).toContain('repairRun(');
  });

  it('gates abandon on a person and says the run can never be recovered', async () => {
    const test = await fixture();
    const namespace = createWorkflowNamespace({
      sessionId: 'owner',
      cwd: '/',
      operations: test.operations,
      assertAvailable: vi.fn(),
    });
    const policy = namespace.approval!.abandon!;
    expect(policy.requirement).toBe('human');
    await test.registry.finalizeRun(test.handle, { stage: 'error', outcome: 'failed', exitCode: 1 });
    const resolved = await policy.resolve!([{ runKey: 'stuck' }]);
    expect(resolved).toEqual([{ runKey: 'stuck', workspace: 'default', expectedRunId: test.handle.runId }]);
    const description = await policy.describe(resolved[0]);
    expect(description.title).toContain('stuck');
    expect(description.details).toEqual([
      { label: 'Run', value: 'stuck' },
      { label: 'Workspace', value: 'default' },
      { label: 'Job', value: 'No job recorded' },
      { label: 'Last error', value: 'No cause recorded' },
      { label: 'Lock held', value: 'No' },
    ]);
    expect(description.summary).toContain('never be recovered');
    await expect(policy.describe({ runKey: '' })).rejects.toThrow();
    expect(namespace.declarations).toContain('abandon(');
  });
});

describe('parked runs', () => {
  /** A run parked on one undecided request, with the queue answering `states` for its step session. */
  async function parked(states: string[]) {
    const approvals = {
      unsettled: vi.fn(async () => states.map((state, index) => ({ id: `a${index}`, state }))),
      detachIfPending: vi.fn(async () => false),
      abandon: vi.fn(async () => 1),
      abandonIds: vi.fn(async (ids: readonly string[]) => ids.length),
    };
    const recover = vi.fn(async () => ({ message: 'Recovery started.' }));
    const test = await fixture(DEAD_PID, false, false, (registry, home) => ({
      approvals: () => approvals,
      recover,
      snapshot: async () =>
        (await registry.listRuns('default')).map((record) => ({
          ...parseWorkflowRunRecord(JSON.stringify(record))!,
          registryHome: home,
        })),
    }));
    await test.registry.finalizeRun(test.handle, {
      stage: 'error',
      outcome: 'interrupted',
      exitCode: 130,
      wait: {
        epoch: 'epoch-1',
        parkedRunId: test.handle.runId,
        job: 'lead',
        jobAttempt: 1,
        matrixIndex: 0,
        entries: [{ slot: 'steps/0', stepName: 'Review', sessionId: 'step-1', approvalIds: ['a0'], timeoutAttempt: 0 }],
      },
    });
    return { ...test, approvals, recover };
  }

  it('refuses to recover a parked run until something it waits on is decided', async () => {
    const waiting = await parked(['pending']);
    await expect(waiting.operations.recover({ runKey: 'stuck', workspace: 'default' })).rejects.toThrow(
      `waits for the person's approval at "Review"`,
    );
    expect(waiting.recover).not.toHaveBeenCalled();

    const decided = await parked(['approved']);
    await decided.operations.recover({ runKey: 'stuck', workspace: 'default' });
    expect(decided.recover).toHaveBeenCalledTimes(1);
  });

  it('stops a parked run by clearing its wait and taking back what its steps asked for', async () => {
    const test = await parked(['pending']);

    await test.operations.stop({ runKey: 'stuck', workspace: 'default', expectedRunId: test.handle.runId });
    const record = await test.registry.readRunByKey('default', 'error', 'stuck');
    expect(record.wait).toBeUndefined();
    expect(record.errorMessage).toBe("Stopped while waiting for the person's approval.");
    expect(test.approvals.abandonIds).toHaveBeenCalledWith(['a0']);
    expect(test.approvals.abandon).not.toHaveBeenCalled();
  });

  it('refuses to stop a parked run that a resume has already claimed, leaving its wait and requests alone', async () => {
    const test = await parked(['approved']);
    const claim = await test.registry.claimRunRecovery('default', 'stuck', 'owner');

    await expect(
      test.operations.stop({ runKey: 'stuck', workspace: 'default', expectedRunId: test.handle.runId }),
    ).rejects.toThrow('Workflow recovery is already claimed');
    expect((await test.registry.readRunByKey('default', 'error', 'stuck')).wait).toBeDefined();
    expect(test.approvals.abandonIds).not.toHaveBeenCalled();
    expect(test.approvals.abandon).not.toHaveBeenCalled();

    await test.registry.releaseRunRecoveryClaim('default', 'stuck', claim.claimId);
  });

  it("stops a parked run once its workflow session is removed, and leaves other sessions' runs alone", async () => {
    const test = await parked(['pending']);
    const owner = (await test.registry.readRunByKey('default', 'error', 'stuck')).env?.[PO_SESSION_ENV];
    expect(owner).toEqual(expect.any(String));

    await stopParkedRuns(test.registry, 'another-session', test.approvals, STOPPED_WHILE_WAITING);
    expect((await test.registry.readRunByKey('default', 'error', 'stuck')).wait).toBeDefined();

    await stopParkedRuns(test.registry, owner!, test.approvals, STOPPED_WHILE_WAITING);
    const record = await test.registry.readRunByKey('default', 'error', 'stuck');
    expect(record.wait).toBeUndefined();
    expect(record.errorMessage).toBe(STOPPED_WHILE_WAITING);
    expect(test.approvals.abandonIds).toHaveBeenCalledExactlyOnceWith(['a0']);
    expect(test.approvals.abandon).not.toHaveBeenCalled();
  });
});
