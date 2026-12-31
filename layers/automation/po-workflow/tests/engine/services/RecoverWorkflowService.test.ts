import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Schema as S } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkflowRunRecordSchema, type WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { NativeTerminalService } from '../../../src/services/NativeTerminalService';
import { RecoverWorkflowService } from '../../../src/services/RecoverWorkflowService';
import type { RecoverWorkflowHooks } from '../../../src/services/RecoverWorkflowService/types';
import type { RunWorkflowService } from '../../../src/services/RunWorkflowService';
import type { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import type { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function createService(hooks: RecoverWorkflowHooks = {}) {
  const runDir = fs.mkdtempSync(join(tmpdir(), 'workflow-recovery-fence-'));
  directories.push(runDir);
  const killPanes = vi.spyOn(NativeTerminalService.prototype, 'killRunPanes').mockResolvedValue(undefined);
  const record = {
    displayName: 'auth-run',
    dryRun: false,
    env: { AGIFLOW_JOB_ID: 'job-1', PO_SESSION_ID: 'session-that-died' },
    failedJob: 'build',
    runKey: 'auth-run',
    runId: crypto.randomUUID(),
    stage: 'error',
    startedAt: '2026-01-01T00:00:00.000Z',
    workflowPath: '/repo/automations/auth.workflow.yml',
    workspace: 'agiflow',
  } as WorkflowRunRecord;
  const claim = {
    claimId: 'claim-1',
    claimedAt: '2026-01-01T00:00:00.000Z',
    runId: record.runId,
    pid: process.pid,
  };
  const registry = {
    adoptRunRecoveryClaim: vi.fn().mockResolvedValue(claim),
    claimRunRecovery: vi.fn().mockImplementation(async (_workspace, _runKey, ownerSessionId?: string) => ({
      ...claim,
      ownerSessionId,
    })),
    runDirectoryFor: vi.fn().mockReturnValue(runDir),
    readRunByKey: vi.fn().mockResolvedValue(record),
    readRunFixContent: vi.fn().mockResolvedValue(''),
    readProgress: vi.fn().mockResolvedValue([]),
    releaseRunRecoveryClaim: vi.fn().mockResolvedValue(undefined),
    runRef: vi.fn().mockReturnValue(undefined),
  } as unknown as WorkflowRegistryService;
  const run = vi.fn().mockResolvedValue({ exitCode: 0, output: [] });
  const prepareAllocation = vi.fn(async () => undefined);
  const runner = { run, prepareAllocation } as unknown as RunWorkflowService;
  const parser = {
    parseWorkflowFile: vi.fn().mockReturnValue({ jobs: { build: {} } }),
    resolveJobOrder: vi.fn().mockReturnValue(['build']),
  } as unknown as WorkflowParserService;
  const service = new RecoverWorkflowService(runtime, registry, runner, parser, undefined, hooks);
  return { record, registry, run, service, runDir, killPanes, prepareAllocation };
}

const baseRuntime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});
const runtime = { ...baseRuntime, workflowHost: { ...baseRuntime.workflowHost } };

describe('RecoverWorkflowService env ownership', () => {
  it.each([false, true])('fences panes and service groups before replay (PID reused: %s)', async (reused) => {
    const harness = createService();
    vi.mocked(harness.registry.readProgress).mockResolvedValue([
      {
        at: '2026-01-01T00:00:00.000Z',
        type: 'step',
        status: 'running',
        job: 'build',
        step: 'shell',
        ref: { kind: 'pane', id: '/tmp/legacy.sock' },
      },
    ]);
    fs.writeFileSync(
      join(harness.runDir, 'services.json'),
      JSON.stringify([
        { name: 'api', pid: 43210, pgid: 43210, startedAt: 'Mon Jan 1 00:00:00 2026', command: 'serve' },
      ]),
    );
    const events: string[] = [];
    vi.mocked(harness.registry.adoptRunRecoveryClaim).mockImplementation(async () => {
      events.push('adopt');
      return { claimId: 'claim-1', claimedAt: '', runId: harness.record.runId, pid: 1 };
    });
    harness.killPanes.mockImplementation(async () => {
      events.push('panes');
    });
    vi.spyOn(runtime.workflowHost, 'inspectProcesses').mockReturnValue(
      `${reused ? 'Tue Jan  2' : 'Mon Jan  1'} 00:00:00 2026 serve`,
    );
    vi.spyOn(runtime.workflowHost, 'signal').mockImplementation((_pid, signal) => {
      if (signal === 'SIGKILL') events.push('services');
    });
    harness.run.mockImplementation(async () => {
      events.push('replay');
      return { exitCode: 0 };
    });
    await harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow' });
    expect(events).toEqual(reused ? ['adopt', 'panes', 'replay'] : ['adopt', 'panes', 'services', 'replay']);
    expect(harness.killPanes).toHaveBeenCalledWith(harness.record.runId, ['/tmp/legacy.sock']);
  });

  it('carries the saved code-mode requirement into recovery', async () => {
    const { record, service, run } = createService();
    record.configuration = { revision: 'saved', workflow: { jobs: { build: {} } }, requireCodeMode: true };
    await service.recover({ runKey: 'auth-run', workspace: 'agiflow' });
    expect(run.mock.calls[0]?.[0].recovery.requireCodeMode).toBe(true);
  });

  it('does not construct a native terminal when no panes or services were recorded', async () => {
    const harness = createService();
    const terminal = vi.spyOn(runtime.workflowHost, 'createTerminal').mockImplementation(() => {
      throw new Error('Native terminal unavailable');
    });
    await harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow' });
    expect(terminal).not.toHaveBeenCalled();
    expect(harness.run).toHaveBeenCalledOnce();
  });

  it('releases the claim and never enters replay if a pane cannot be killed', async () => {
    const harness = createService();
    vi.mocked(harness.registry.readProgress).mockResolvedValue([
      {
        at: '2026-01-01T00:00:00.000Z',
        type: 'step',
        status: 'running',
        job: 'build',
        step: 'shell',
        ref: { kind: 'pane', id: '/tmp/failed.sock' },
      },
    ]);
    harness.killPanes.mockRejectedValueOnce(new Error('kill failed'));
    await expect(harness.service.recover({ runKey: 'auth-run' })).rejects.toThrow('kill failed');
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.registry.releaseRunRecoveryClaim).toHaveBeenCalled();
  });

  // Recovery replays the run in the recovering process. Left with the failed
  // record's stamp, the session that just recovered a run could not see, follow,
  // or stop it: it would be orphaned the moment it started.
  it('stamps the recovering session onto the replayed run', async () => {
    const harness = createService();

    await harness.service.recoverForSession({ runKey: 'auth-run', workspace: 'agiflow' }, 'session-alive');

    expect(harness.registry.adoptRunRecoveryClaim).toHaveBeenCalledWith('agiflow', 'auth-run', 'claim-1');
    expect(harness.run.mock.calls[0][0]).toMatchObject({
      env: {
        // Replaced, so ownership follows the session doing the recovering...
        PO_SESSION_ID: 'session-alive',
        // ...while everything the workflow itself needs survives untouched.
        AGIFLOW_JOB_ID: 'job-1',
      },
      recovery: { claimId: 'claim-1', runKey: 'auth-run' },
    });
  });

  it('counts only a real recovery its owner chose, and lets only a roleless run from its checkout adopt an edit', async () => {
    const replay = async (
      patch: Partial<WorkflowRunRecord>,
      { byOwner = true, dryRun = false, owner }: { byOwner?: boolean; dryRun?: boolean; owner?: string } = {},
    ) => {
      const harness = createService({ byOwner });
      Object.assign(harness.record, { recoveries: 1, workflowPath: join(tmpdir(), 'auth.workflow.yml'), ...patch });
      const input = { runKey: 'auth-run', workspace: 'agiflow', ...(dryRun ? { dryRun } : {}) };
      if (owner === undefined) await harness.service.recover(input);
      else await harness.service.recoverForSession(input, owner);
      return (harness.run.mock.calls[0]![0] as { recovery: Record<string, unknown> }).recovery;
    };
    expect(await replay({})).toMatchObject({ recoveries: 2, adoptDefinition: true });
    // A restart, an approval wake or a coordinator's replay is not the owner's choice.
    const resumed = await replay({}, { byOwner: false });
    expect(resumed).toMatchObject({ recoveries: 1 });
    expect(resumed).not.toHaveProperty('adoptDefinition');
    // A dry run changes nothing, so it spends nothing.
    expect(await replay({}, { dryRun: true })).toMatchObject({ recoveries: 1 });
    // A run whose saved definition declares roles keeps it, even without an allocation.
    const roleBound = { revision: 'r', workflow: { jobs: { build: { identity: { roles: ['writer'] } } } } };
    expect(await replay({ configuration: roleBound as never })).not.toHaveProperty('adoptDefinition');
    // A run handed to another session's checkout ran its launcher's copy, not the file at its path.
    const handed = { ownerSessionId: 'owner', launcherSessionId: 'launcher', attemptId: 'a', admissionId: 'b' };
    expect(await replay({ admission: handed as never }, { owner: 'owner' })).not.toHaveProperty('adoptDefinition');
    // Only a repository file: one outside this checkout, or in a stored set, keeps the saved copy.
    expect(await replay({ workflowPath: '/elsewhere/auth.workflow.yml' })).not.toHaveProperty('adoptDefinition');
    const stored = join(tmpdir(), 'stored-set');
    const library = createService({ byOwner: true });
    Object.assign(library.record, { workflowPath: join(stored, 'auth.workflow.yml') });
    await new RecoverWorkflowService(
      { ...runtime, library: [{ source: 'org', directory: stored }] },
      library.registry,
      { run: library.run, prepareAllocation: library.prepareAllocation } as unknown as RunWorkflowService,
      { parseWorkflowFile: () => ({ jobs: { build: {} } }), resolveJobOrder: () => ['build'] } as never,
      undefined,
      { byOwner: true },
    ).recover({ runKey: 'auth-run', workspace: 'agiflow' });
    expect((library.run.mock.calls[0]![0] as { recovery: object }).recovery).not.toHaveProperty('adoptDefinition');
  });

  it('reads the edit-check setting once, so the preflight and the run judge an edit alike', async () => {
    const harness = createService();
    let checkEdits = true;
    const policy = vi.fn(async () => {
      const value = { checkEdits, source: 'host' as const };
      checkEdits = !checkEdits;
      return value;
    });
    const recoverySettings = () =>
      ({
        shared: true,
        files: () => ({ host: 'h' }),
        policy,
        refresh: async () => ({ refreshed: 0, failed: [] }),
      }) as never;
    const service = new RecoverWorkflowService(
      { ...runtime, recoverySettings },
      harness.registry,
      { run: harness.run, prepareAllocation: harness.prepareAllocation } as unknown as RunWorkflowService,
      { parseWorkflowFile: () => ({ jobs: { build: {} } }), resolveJobOrder: () => ['build'] } as never,
    );
    await service.recover({ runKey: 'auth-run', workspace: 'agiflow' });
    expect(policy).toHaveBeenCalledTimes(1);
    const editPolicy = { checkEdits: true, source: 'host' };
    expect((harness.prepareAllocation.mock.calls[0] as unknown[])[0]).toMatchObject({ recovery: { editPolicy } });
    expect(harness.run.mock.calls[0]![0]).toMatchObject({ recovery: { editPolicy } });
  });

  // An in-process step is refused unless its run's config is registered, so a
  // replay that never told the host it registered failed on its first step.
  it('reports the replay registration to the host hooks', async () => {
    const harness = createService();
    const onRegistered = vi.fn();
    const service = new RecoverWorkflowService(
      runtime,
      harness.registry,
      { run: harness.run, prepareAllocation: harness.prepareAllocation } as unknown as RunWorkflowService,
      { parseWorkflowFile: () => ({ jobs: { build: {} } }), resolveJobOrder: () => ['build'] } as never,
      undefined,
      { onRegistered },
    );
    harness.run.mockImplementation(async (input) => {
      input.onRegistered({ runKey: 'auth-run', runId: 'new-run', workspace: 'agiflow' });
      return { exitCode: 0 };
    });

    await service.recoverForSession({ runKey: 'auth-run', workspace: 'agiflow' }, 'session-alive');

    expect(onRegistered).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'new-run' }),
      expect.objectContaining({ workflowPath: '/repo/automations/auth.workflow.yml', job: 'build' }),
    );
  });

  it('takes delegated CLI ownership only from an adopted registry claim', async () => {
    const harness = createService();
    vi.mocked(harness.registry.adoptRunRecoveryClaim).mockResolvedValue({
      claimId: 'claim-1',
      claimedAt: '2026-01-01T00:00:00.000Z',
      runId: harness.record.runId,
      ownerSessionId: 'session-alive',
      pid: process.pid,
    });

    await harness.service.recover({
      recoveryClaimId: 'claim-1',
      runKey: 'auth-run',
      workspace: 'agiflow',
    });

    expect(harness.registry.adoptRunRecoveryClaim).toHaveBeenCalledWith('agiflow', 'auth-run', 'claim-1');
    expect(harness.run.mock.calls[0][0]).toMatchObject({
      env: {
        AGIFLOW_JOB_ID: 'job-1',
        PO_SESSION_ID: 'session-alive',
      },
      recovery: { claimId: 'claim-1', runKey: 'auth-run' },
    });
  });

  // The plain CLI and MCP server have no session to attribute a run to when no
  // explicit recovering-session stamp is present.
  it('replays the recorded environment verbatim without the option', async () => {
    const harness = createService();

    await harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow' });

    expect(harness.run.mock.calls[0][0].env).toBe(harness.record.env);
  });

  it('releases the atomic claim when adoption fails', async () => {
    const harness = createService();
    vi.mocked(harness.registry.adoptRunRecoveryClaim).mockRejectedValueOnce(new Error('adoption failed'));

    await expect(harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow' })).rejects.toThrow(
      'adoption failed',
    );

    expect(harness.registry.releaseRunRecoveryClaim).toHaveBeenCalledWith('agiflow', 'auth-run', 'claim-1');
  });

  it('refuses a claim for another generation before touching the current run', async () => {
    const harness = createService();
    vi.mocked(harness.registry.adoptRunRecoveryClaim).mockResolvedValueOnce({
      claimId: 'claim-1',
      claimedAt: '',
      runId: 'another-generation',
    });
    await expect(harness.service.recover({ runKey: 'auth-run', recoveryClaimId: 'claim-1' })).rejects.toThrow(
      'Workflow recovery generation changed after claiming.',
    );
    expect(harness.registry.runDirectoryFor).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
    expect(harness.registry.releaseRunRecoveryClaim).toHaveBeenCalledWith('agiflow', 'auth-run', 'claim-1');
  });
  it('releases the atomic claim when validation or replay fails', async () => {
    const harness = createService();
    harness.run.mockRejectedValue(new Error('replay failed'));

    await expect(harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow' })).rejects.toThrow(
      'replay failed',
    );

    expect(harness.registry.releaseRunRecoveryClaim).toHaveBeenCalledWith('agiflow', 'auth-run', 'claim-1');
  });

  it('does not claim or adopt a supplied capability when only printing a dry-run recovery', async () => {
    const harness = createService();

    await harness.service.recover({
      dryRun: true,
      recoveryClaimId: 'claim-1',
      runKey: 'auth-run',
      workspace: 'agiflow',
    });

    expect(harness.registry.claimRunRecovery).not.toHaveBeenCalled();
    expect(harness.registry.adoptRunRecoveryClaim).not.toHaveBeenCalled();
    expect(harness.run.mock.calls[0][0]).toMatchObject({
      dryRun: true,
      recovery: { claimId: undefined, runKey: 'auth-run' },
    });
  });

  it('does not claim or adopt when the failed record already has dry-run mode', async () => {
    const harness = createService();
    harness.record.dryRun = true;

    await harness.service.recover({
      recoveryClaimId: 'claim-1',
      runKey: 'auth-run',
      workspace: 'agiflow',
    });

    expect(harness.registry.claimRunRecovery).not.toHaveBeenCalled();
    expect(harness.registry.adoptRunRecoveryClaim).not.toHaveBeenCalled();
    expect(harness.run.mock.calls[0][0]).toMatchObject({
      dryRun: true,
      recovery: { claimId: undefined, runKey: 'auth-run' },
    });
  });
});

describe('legacy workflow records readable, retired execution refused', () => {
  it.each(['claude', 'claude-code', 'codex', 'antigravity'])(
    'reads a legacy %s record but refuses its replay',
    async (cliAgent) => {
      const harness = createService();
      delete harness.record.runId;
      harness.record.cliAgent = cliAgent;
      expect(S.decodeUnknownSync(WorkflowRunRecordSchema)(harness.record).cliAgent).toBe(cliAgent);
      await expect(harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow' })).rejects.toThrow(
        'Retired workflow execution',
      );
      expect(harness.run).not.toHaveBeenCalled();
      expect(harness.registry.claimRunRecovery).not.toHaveBeenCalled();
      expect(harness.registry.releaseRunRecoveryClaim).not.toHaveBeenCalled();
      expect(harness.killPanes).not.toHaveBeenCalled();
    },
  );

  it('keeps runner precedence and never forwards the alias', async () => {
    const harness = createService();
    harness.record.cliAgent = 'codex';
    harness.record.runner = 'supported';
    await harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow' });
    expect(harness.run.mock.calls[0][0].runner).toBe('supported');
    expect(harness.run.mock.calls[0][0]).not.toHaveProperty('cliAgent');
  });

  it('permits an explicit supported override without substituting Pi', async () => {
    const harness = createService();
    harness.record.cliAgent = 'codex';
    await harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow', runner: 'supported' });
    expect(harness.run.mock.calls[0][0].runner).toBe('supported');
    expect(harness.run.mock.calls[0][0]).not.toHaveProperty('cliAgent');
  });

  it('refuses a retired recorded command even with a supported runner', async () => {
    const harness = createService();
    harness.record.command = 'codex';
    await expect(harness.service.recover({ runKey: 'auth-run', workspace: 'agiflow', runner: 'pi' })).rejects.toThrow(
      'Retired workflow execution',
    );
    expect(harness.run).not.toHaveBeenCalled();
  });
});
