import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoWorkflowSettlementRequest } from '@agimon-ai/po-core/workflow';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { WorkflowAdmissionMetadata } from '../../../src/schemas/workflowEngine';
import { RecoverWorkflowService } from '../../../src/services/RecoverWorkflowService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createWorkflowServices } from '../../../src/services/workflowServices';
import {
  createWorkflowSettlement,
  owedSettlement,
  type WorkflowSettlementDelivery,
} from '../../../src/services/workflowSettlement';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const LAUNCHER = 'launcher';
const COORDINATOR = 'claims';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-settlement-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const home = join(directory, 'registry');
  const runtime = createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: { WORKFLOW_MCP_HOME: home, PATH: '/usr/bin:/bin' },
  });
  const workflowPath = join(directory, 'test.workflow.yml');
  writeFileSync(workflowPath, 'name: Settlement\njobs:\n  check:\n    steps:\n      - run: "true"\n');
  const registry = new WorkflowRegistryService(runtime, home);
  const delivered: PoWorkflowSettlementRequest[] = [];
  let delivery: WorkflowSettlementDelivery | Error = 'delivered';
  const report = vi.fn();
  const settlement = createWorkflowSettlement({
    sessionId: LAUNCHER,
    signal: new AbortController().signal,
    registries: async () => [registry],
    settle: async (request) => {
      if (delivery instanceof Error) throw delivery;
      if (delivery === 'delivered') delivered.push(request);
      return delivery;
    },
    report,
  });
  const run = async (
    stage: 'completed' | 'error',
    outcome: 'success' | 'failed' | 'interrupted',
    bound = true,
    launcherSessionId = LAUNCHER,
  ) => {
    const admissionId = randomUUID();
    const admission: WorkflowAdmissionMetadata = {
      attemptId: randomUUID(),
      admissionId,
      ownerSessionId: 'owner',
      launcherSessionId,
      reason: 'launch',
      ...(bound
        ? {
            binding: {
              association: { coordinator: COORDINATOR, key: 'job-1' },
              epoch: { admissionId, operationId: randomUUID() },
            },
          }
        : {}),
    };
    const handle = await registry.createRun({
      displayName: `settle-${randomUUID().slice(0, 8)}`,
      dryRun: false,
      workflowPath,
      admission,
      env: { PO_SESSION_ID: 'owner' },
    });
    await registry.finalizeRun(handle, { stage, outcome, ...(stage === 'error' ? { failedJob: 'check' } : {}) });
    return registry.readRunByKey(handle.workspace, stage, handle.runKey);
  };
  const reread = (record: Awaited<ReturnType<typeof run>>) =>
    registry.readRunByKey(record.workspace, record.stage, record.runKey);
  return {
    runtime,
    registry,
    settlement,
    delivered,
    report,
    run,
    reread,
    setDelivery: (next: WorkflowSettlementDelivery | Error) => {
      delivery = next;
    },
  };
}

describe('owed settlement', () => {
  it('owes the terminal outcome of a bound run only', async () => {
    const f = fixture();
    expect(owedSettlement(await f.run('completed', 'success'))).toBe('success');
    expect(owedSettlement(await f.run('error', 'failed'))).toBe('failed');
    expect(owedSettlement(await f.run('error', 'interrupted'))).toBe('interrupted');
    expect(owedSettlement(await f.run('completed', 'success', false))).toBeUndefined();
  });
});

describe('settlement delivery', () => {
  it('falls back to mounted registries and skips unreadable registries after bounded retries', async () => {
    const f = fixture();
    const broken = fixture();
    const done = await f.run('completed', 'success');
    const error = new Error('read failed');
    const registries = vi.fn(async () => {
      throw error;
    });
    const list = vi.spyOn(broken.registry, 'listRuns').mockRejectedValue(error);
    const settle = vi.fn(async () => 'delivered' as const);
    const settlement = createWorkflowSettlement({
      sessionId: LAUNCHER,
      signal: new AbortController().signal,
      registries,
      mountedRegistries: () => [broken.registry, f.registry],
      settle,
      report: f.report,
    });
    await settlement.deliver();
    expect(registries).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2);
    expect(f.report).toHaveBeenCalledWith(error, 'settlement_discovery');
    expect(f.report).toHaveBeenCalledWith(error, 'settlement_list_runs', broken.registry.authorityId);
    expect(settle).toHaveBeenCalledOnce();
    expect(owedSettlement(await f.reread(done))).toBeUndefined();
  });

  it('retries only acknowledgement after delivery, including across coalesced and later sweeps', async () => {
    const f = fixture();
    const done = await f.run('completed', 'success');
    const error = new Error('write failed');
    const save = vi.spyOn(f.registry, 'recordSettlement').mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    await Promise.all([f.settlement.deliver(), f.settlement.deliver()]);
    expect(save).toHaveBeenCalledTimes(2);
    expect(f.report).toHaveBeenCalledWith(error, 'settlement_persist', done.runId);
    expect(owedSettlement(await f.reread(done))).toBe('success');
    await f.settlement.deliver();
    expect(f.delivered).toHaveLength(1);
    expect(owedSettlement(await f.reread(done))).toBeUndefined();
  });

  it('does not repeat uncertain delivery during a coalesced sweep or block unrelated runs', async () => {
    const f = fixture();
    const failed = await f.run('error', 'failed');
    const done = await f.run('completed', 'success');
    const settle = vi.fn(async (request: PoWorkflowSettlementRequest) => {
      if (request.run.runId === failed.runId) throw new Error('uncertain');
      return 'delivered' as const;
    });
    const settlement = createWorkflowSettlement({
      sessionId: LAUNCHER,
      signal: new AbortController().signal,
      registries: async () => [f.registry],
      settle,
      report: f.report,
    });
    await Promise.all([settlement.deliver(), settlement.deliver()]);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(owedSettlement(await f.reread(failed))).toBe('failed');
    expect(owedSettlement(await f.reread(done))).toBeUndefined();
  });

  it('delivers each outcome once with its binding and failed job, then marks it delivered', async () => {
    const f = fixture();
    const failed = await f.run('error', 'failed');
    await f.settlement.deliver();
    await f.settlement.deliver();
    expect(f.delivered).toHaveLength(1);
    expect(f.delivered[0]).toMatchObject({
      outcome: 'failed',
      failedJob: 'check',
      binding: { association: { coordinator: COORDINATOR, key: 'job-1' } },
      launcherSessionId: LAUNCHER,
      run: { runId: failed.runId, runKey: failed.runKey },
    });
    expect((await f.reread(failed)).admission?.settlement).toMatchObject({ outcome: 'failed', delivered: true });
  });

  it('keeps a settlement owed while the coordinator is not loaded and delivers it once it is', async () => {
    const f = fixture();
    const done = await f.run('completed', 'success');
    f.setDelivery('unavailable');
    await f.settlement.deliver();
    expect(owedSettlement(await f.reread(done))).toBe('success');
    f.setDelivery('delivered');
    await f.settlement.deliver();
    expect(f.delivered.map((request) => request.outcome)).toEqual(['success']);
    expect(owedSettlement(await f.reread(done))).toBeUndefined();
  });

  it('keeps a settlement owed and reports it when the coordinator throws', async () => {
    const f = fixture();
    const done = await f.run('completed', 'success');
    const error = new Error('release refused');
    f.setDelivery(error);
    await f.settlement.deliver();
    expect(f.report).toHaveBeenCalledWith(error, 'settlement_delivery', done.runId);
    expect(owedSettlement(await f.reread(done))).toBe('success');
  });

  it('marks a coordinator without a settle hook as delivered so it is not retried forever', async () => {
    const f = fixture();
    const done = await f.run('completed', 'success');
    f.setDelivery('unsupported');
    await f.settlement.deliver();
    expect(owedSettlement(await f.reread(done))).toBeUndefined();
  });

  it('leaves runs launched by another session to that session', async () => {
    const f = fixture();
    const foreign = await f.run('completed', 'success', true, 'other-session');
    await f.settlement.deliver();
    expect(f.delivered).toEqual([]);
    expect(owedSettlement(await f.reread(foreign))).toBe('success');
  });
});

describe('abandon', () => {
  it('records the abandon, settles it as abandoned and refuses recovery', async () => {
    const f = fixture();
    const failed = await f.run('error', 'failed');
    await f.settlement.deliver();
    const run = f.registry.runRef(failed)!;
    await f.settlement.abandon(f.registry, run);
    expect(f.delivered.map((request) => request.outcome)).toEqual(['failed', 'abandoned']);
    expect((await f.reread(failed)).admission?.settlement).toMatchObject({ outcome: 'abandoned', delivered: true });
    const recovery = new RecoverWorkflowService(f.runtime, f.registry);
    await expect(recovery.prepareRecovery({ workspace: failed.workspace, runKey: failed.runKey })).rejects.toThrow(
      'abandoned',
    );
  });

  it('keeps an abandon owed until the coordinator can release it', async () => {
    const f = fixture();
    const failed = await f.run('error', 'interrupted');
    f.setDelivery('unavailable');
    await f.settlement.abandon(f.registry, f.registry.runRef(failed)!);
    expect(owedSettlement(await f.reread(failed))).toBe('abandoned');
    f.setDelivery('delivered');
    await f.settlement.deliver();
    expect(f.delivered.map((request) => request.outcome)).toEqual(['abandoned']);
  });

  it('refuses a run that holds no lock', async () => {
    const f = fixture();
    const failed = await f.run('error', 'failed', false);
    await expect(f.settlement.abandon(f.registry, f.registry.runRef(failed)!)).rejects.toThrow('holds no lock');
  });
});

describe('recovered generation', () => {
  it('keeps the association but owes its own settlement', async () => {
    const f = fixture();
    const failed = await f.run('error', 'failed');
    await f.settlement.deliver();
    const recovery = new RecoverWorkflowService(f.runtime, f.registry);
    const replay = await recovery.prepareRecovery({ workspace: failed.workspace, runKey: failed.runKey });
    expect(replay.admission?.binding?.association).toEqual({ coordinator: COORDINATOR, key: 'job-1' });
    expect(replay.admission?.binding?.epoch.operationId).not.toBe(failed.admission?.binding?.epoch.operationId);
    expect(replay.admission).not.toHaveProperty('settlement');
  });
});

describe('settle routing', () => {
  const request = (signal = new AbortController().signal): PoWorkflowSettlementRequest => ({
    binding: {
      association: { coordinator: COORDINATOR, key: 'job-1' },
      epoch: { admissionId: randomUUID(), operationId: randomUUID() },
    },
    run: { runId: 'run', runKey: 'key', ownerSessionId: 'owner', registryWorkspace: 'default' },
    outcome: 'success',
    ownerSessionId: 'owner',
    launcherSessionId: LAUNCHER,
    signal,
  });

  it('reaches only the coordinator its launcher session registered', async () => {
    const services = createWorkflowServices();
    expect(await services.settle(request())).toBe('unavailable');
    const settle = vi.fn(async () => undefined);
    services.registerPolicy('other-session', COORDINATOR, async () => undefined, { environmentKeys: [], settle });
    expect(await services.settle(request())).toBe('unavailable');
    const handle = services.registerPolicy(LAUNCHER, COORDINATOR, async () => undefined, {
      environmentKeys: [],
      settle,
    });
    expect(await services.settle(request())).toBe('delivered');
    expect(settle).toHaveBeenCalledOnce();
    handle.dispose();
    services.registerPolicy(LAUNCHER, COORDINATOR, async () => undefined, { environmentKeys: [] });
    expect(await services.settle(request())).toBe('unsupported');
  });

  it('does not confirm delivery to a coordinator replaced mid-call', async () => {
    const services = createWorkflowServices();
    let replace = (): void => undefined;
    const handle = services.registerPolicy(LAUNCHER, COORDINATOR, async () => undefined, {
      environmentKeys: [],
      settle: async () => replace(),
    });
    replace = () => {
      handle.dispose();
      services.registerPolicy(LAUNCHER, COORDINATOR, async () => undefined, { environmentKeys: [] });
    };
    expect(await services.settle(request())).toBe('unavailable');
  });
});
