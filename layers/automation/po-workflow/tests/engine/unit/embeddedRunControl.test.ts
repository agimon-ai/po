/**
 * `createRunControl` is the surface an embedding host holds, so what matters
 * here is that observation and lifecycle control end up pointed at the same
 * registry. A host reading runs from one store and writing pause requests
 * into another would look like it worked and quietly do nothing.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import * as runners from '../../../src/services/RunWorkflowService';
import { WorkflowControlService } from '../../../src/services/WorkflowControlService';
import type { WorkflowRunControl } from '../../../src/services/workflowEngine';
import { createEmbeddedWorkflowFeature } from '../../../src/services/workflowEngine';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime, patchRunRecord, seedRunRecord } from '../../helpers/workflowRuntime';

const WORKSPACE = 'run-control-tests';
const RUN_KEY = 'auth-run';

describe('createRunControl', () => {
  let home: string;
  let control: WorkflowRunControl | undefined;

  beforeEach(() => {
    home = resolve(tmpdir(), `workflow-run-control-${process.pid}-${Date.now()}`);
    mkdirSync(home, { recursive: true });
  });

  afterEach(() => {
    control?.dispose();
    control = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  it('observes without execution services and creates independent runners on demand', () => {
    const runtime = createTestWorkflowRuntime({
      cwd: home,
      homeDirectory: home,
      temporaryDirectory: home,
      baseEnvironment: {},
    });
    const create = vi.spyOn(runners, 'createEmbeddedRunWorkflowService');
    try {
      const feature = createEmbeddedWorkflowFeature({ runtime });
      control = feature.createRunControl();
      expect(create).not.toHaveBeenCalled();
      expect(feature.runTool).toBe(feature.runTool);
      expect(feature.runService).toBe(feature.runService);
      expect(create).toHaveBeenCalledTimes(1);
      expect(feature.recoverService).not.toBe(feature.runService);
      expect(feature.recoverService).toBe(feature.recoverService);
      expect(create).toHaveBeenCalledTimes(2);
      expect(createEmbeddedWorkflowFeature({ runtime }).runService).not.toBe(feature.runService);
    } finally {
      create.mockRestore();
    }
  });

  async function writeRunningRun(registry: WorkflowRegistryService): Promise<WorkflowRunRecord> {
    const record: WorkflowRunRecord = {
      displayName: 'auth',
      dryRun: false,
      // The real registry always assigns one, and lifecycle control refuses a
      // record without it.
      runId: '11111111-1111-4111-8111-111111111111',
      runKey: RUN_KEY,
      stage: 'running',
      startedAt: new Date().toISOString(),
      workflowPath: '/repo/auth.workflow.yml',
      workspace: WORKSPACE,
    };
    await seedRunRecord(registry, record);
    return record;
  }

  it('observes and controls the same registry the feature was built with', async () => {
    const registry = new WorkflowRegistryService(
      createTestWorkflowRuntime({ cwd: home, homeDirectory: home, temporaryDirectory: home, baseEnvironment: {} }),
      home,
    );
    const feature = createEmbeddedWorkflowFeature({ runtime: registry.runtime, registry });
    await writeRunningRun(registry);

    control = feature.createRunControl({ watch: () => ({ close: () => {} }) });
    const started: string[] = [];
    control.on('runStarted', (event) => started.push(event.runKey));
    await control.start();

    expect(started).toEqual([RUN_KEY]);

    // The request has to land in the run directory the observer is reading, or
    // the running engine will never see it.
    await control.pause(RUN_KEY, '11111111-1111-4111-8111-111111111111', WORKSPACE, 'checking the wiring');
    const paused = await registry.listRuns(WORKSPACE);

    expect(paused).toHaveLength(1);
    expect(paused[0].runKey).toBe(RUN_KEY);
  });

  it('unsubscribes a single handler without affecting the rest', async () => {
    const registry = new WorkflowRegistryService(
      createTestWorkflowRuntime({ cwd: home, homeDirectory: home, temporaryDirectory: home, baseEnvironment: {} }),
      home,
    );
    const feature = createEmbeddedWorkflowFeature({ runtime: registry.runtime, registry });

    control = feature.createRunControl({ watch: () => ({ close: () => {} }) });
    const kept: string[] = [];
    const dropped: string[] = [];
    control.on('runStarted', (event) => kept.push(event.runKey));
    const unsubscribe = control.on('runStarted', (event) => dropped.push(event.runKey));
    await control.start();
    unsubscribe();

    await writeRunningRun(registry);
    await control.refresh();

    expect(kept).toEqual([RUN_KEY]);
    expect(dropped).toEqual([]);
  });

  it.each(['pause', 'resume', 'stop'] as const)(
    'rejects stale run identity before %s can affect a replacement run',
    async (action) => {
      const registry = new WorkflowRegistryService(
        createTestWorkflowRuntime({ cwd: home, homeDirectory: home, temporaryDirectory: home, baseEnvironment: {} }),
        home,
      );
      await writeRunningRun(registry);
      const service = new WorkflowControlService(registry);
      await expect(
        service.request({ action, expectedRunId: 'stale-run-id', runKey: RUN_KEY, workspace: WORKSPACE }),
      ).rejects.toThrow();
      const record = await registry.readRunByKey(WORKSPACE, 'running', RUN_KEY);
      expect(record.executionState).toBeUndefined();
    },
  );

  it('routes pause and stop requests to the identity-pinned registry without losing the reason', async () => {
    const registry = new WorkflowRegistryService(
      createTestWorkflowRuntime({ cwd: home, homeDirectory: home, temporaryDirectory: home, baseEnvironment: {} }),
      home,
    );
    const record = await writeRunningRun(registry);
    const service = new WorkflowControlService(registry);
    const input = {
      expectedRunId: record.runId!,
      runKey: RUN_KEY,
      workspace: WORKSPACE,
      reason: '  checking wiring  ',
    };
    const pause = await service.request({ ...input, action: 'pause' });
    expect(pause).toMatchObject({ runId: record.runId, reason: 'checking wiring' });
    const repeated = await service.request({ ...input, action: 'pause' });
    expect(repeated).toEqual(pause);
    const stop = await service.request({ ...input, action: 'stop' });
    expect(stop).toMatchObject({ runId: record.runId, reason: 'checking wiring' });
  });

  it('routes resume for a paused run and makes repeated resume requests idempotent', async () => {
    const registry = new WorkflowRegistryService(
      createTestWorkflowRuntime({ cwd: home, homeDirectory: home, temporaryDirectory: home, baseEnvironment: {} }),
      home,
    );
    const record = await writeRunningRun(registry);
    const service = new WorkflowControlService(registry);
    const input = { expectedRunId: record.runId!, runKey: RUN_KEY, workspace: WORKSPACE };
    await service.request({ ...input, action: 'pause' });
    await patchRunRecord(registry, record.runId!, { executionState: 'paused' });
    const resume = await service.request({ ...input, action: 'resume' });
    expect(resume).toMatchObject({ action: 'resume', runId: record.runId });
    await expect(service.request({ ...input, action: 'resume' })).resolves.toEqual(resume);
    expect((await registry.readRunByKey(WORKSPACE, 'running', RUN_KEY)).executionState).toBe('resume_requested');
  });
});
