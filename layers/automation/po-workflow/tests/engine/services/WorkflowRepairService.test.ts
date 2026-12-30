import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
/**
 * WorkflowRepairService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { WorkflowRepairService } from '../../../src/services/WorkflowRepairService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const runtime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});

describe('WorkflowRepairService', () => {
  const service = new WorkflowRepairService(runtime);
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { force: true, recursive: true })));
  });

  async function createRunDir(): Promise<string> {
    const runDir = await mkdtemp(resolve(tmpdir(), 'workflow-repair-'));
    tempDirs.push(runDir);
    return runDir;
  }

  it('should archive exact fix content and allocate the next numeric issue ID', async () => {
    const runDir = await createRunDir();
    await mkdir(resolve(runDir, 'issues', '003'), { recursive: true });
    await mkdir(resolve(runDir, 'issues', 'notes'), { recursive: true });
    const fixContent = '---\nrestart-from: build\n---\nPreserve trailing space.  \n\n';

    const repair = await service.createRepair({
      emittingJob: 'verify',
      fixContent,
      fixCycle: 1,
      jobOrder: ['build', 'render', 'verify'],
      restartFrom: 'build',
      runDir,
    });

    expect(repair.repairId).toBe('004');
    expect(repair.scopeJobs).toEqual(['build', 'render', 'verify']);
    expect(repair.verificationJob).toBe('verify');
    expect(await readFile(resolve(runDir, repair.issueFile), 'utf-8')).toBe(fixContent);
    expect(await service.readRepair(runDir, repair.repairId)).toEqual(repair);
  });

  it('should record fallback routing and reject forward repair scopes', async () => {
    const runDir = await createRunDir();
    const fallback = await service.createRepair({
      emittingJob: 'verify',
      fixContent: 'Missing frontmatter',
      fixCycle: 1,
      jobOrder: ['build', 'development', 'verify'],
      runDir,
    });
    const rejected = await service.createRepair({
      emittingJob: 'build',
      fixContent: '---\nrestart-from: verify\n---\nInvalid forward route\n',
      fixCycle: 2,
      jobOrder: ['build', 'verify'],
      restartFrom: 'verify',
      runDir,
    });
    const unknownAtEmitter = await service.createRepair({
      emittingJob: 'context-intake',
      fixContent: '---\nrestart-from: development\n---\nInvalid unavailable route\n',
      fixCycle: 3,
      invalidTarget: 'development',
      jobOrder: ['context-intake'],
      runDir,
    });

    expect(fallback.routingFallback).toEqual({
      reason: 'missing',
      resolvedTarget: 'development',
    });
    expect(fallback.scopeJobs).toEqual(['development', 'verify']);
    expect(rejected.status).toBe('rejected');
    expect(rejected.scopeJobs).toEqual([]);
    expect(rejected.rejectedAt).toBeDefined();
    expect(unknownAtEmitter.status).toBe('rejected');
    expect(unknownAtEmitter.routingFallback).toEqual({
      reason: 'unknown',
      requestedTarget: 'development',
      resolvedTarget: 'context-intake',
    });
    expect(unknownAtEmitter.scopeJobs).toEqual([]);
  });

  it('should track scoped job attempts and resolve recovery from the first incomplete job', async () => {
    const runDir = await createRunDir();
    let repair = await service.createRepair({
      emittingJob: 'verify',
      fixContent: '---\nrestart-from: build\n---\nRepair it\n',
      fixCycle: 1,
      jobOrder: ['build', 'render', 'verify'],
      restartFrom: 'build',
      runDir,
    });

    expect(service.resolveRecoveryStart(repair)).toBe('build');
    repair = await service.activateRepair(runDir, repair);
    repair = await service.startJob(runDir, repair, 'build', 'workflow-run-id');
    repair = await service.finishJob(runDir, repair, 'build', 'completed');
    expect(service.resolveRecoveryStart(repair)).toBe('render');

    repair = await service.startJob(runDir, repair, 'render', 'workflow-run-id');
    repair = await service.finishJob(runDir, repair, 'render', 'failed');
    expect(service.resolveRecoveryStart(repair)).toBe('render');
    expect(repair.jobs[1].attempts[0]).toMatchObject({
      attempt: 1,
      status: 'failed',
      workflowRunId: 'workflow-run-id',
    });
  });

  it('should mark jumped-over scope jobs as skipped without recording an attempt', async () => {
    const runDir = await createRunDir();
    let repair = await service.createRepair({
      emittingJob: 'verify',
      fixContent: '---\nrestart-from: build\n---\nRebuild the bundle.\n',
      fixCycle: 1,
      jobOrder: ['build', 'lint', 'render', 'verify'],
      restartFrom: 'build',
      runDir,
    });

    repair = await service.startJob(runDir, repair, 'build');
    repair = await service.finishJob(runDir, repair, 'build', 'completed');
    repair = await service.skipJobs(runDir, repair, ['lint', 'render']);

    expect(repair.jobs.map((job) => job.status)).toEqual(['completed', 'skipped', 'skipped', 'pending']);
    expect(repair.jobs[1].attempts).toEqual([]);
    expect(await service.readRepair(runDir, repair.repairId)).toEqual(repair);
  });

  it('should reject skipping a job outside the repair scope', async () => {
    const runDir = await createRunDir();
    const repair = await service.createRepair({
      emittingJob: 'verify',
      fixContent: '---\nrestart-from: render\n---\nRe-render.\n',
      fixCycle: 1,
      jobOrder: ['build', 'render', 'verify'],
      restartFrom: 'render',
      runDir,
    });

    await expect(service.skipJobs(runDir, repair, ['build'])).rejects.toThrow(
      `Job "build" is outside repair ${repair.repairId} scope`,
    );
  });

  it('should resume recovery past skipped scope jobs', async () => {
    const runDir = await createRunDir();
    let repair = await service.createRepair({
      emittingJob: 'verify',
      fixContent: '---\nrestart-from: build\n---\nRebuild the bundle.\n',
      fixCycle: 1,
      jobOrder: ['build', 'lint', 'verify'],
      restartFrom: 'build',
      runDir,
    });

    repair = await service.startJob(runDir, repair, 'build');
    repair = await service.finishJob(runDir, repair, 'build', 'completed');
    repair = await service.skipJobs(runDir, repair, ['lint']);

    // The repair chose to pass over "lint", so recovery has to land on the
    // verifier rather than undoing that decision.
    expect(service.resolveRecoveryStart(repair)).toBe('verify');

    repair = await service.startJob(runDir, repair, 'verify');
    repair = await service.finishJob(runDir, repair, 'verify', 'failed');
    expect(service.resolveRecoveryStart(repair)).toBe('verify');
  });

  it('should resolve and supersede repairs without changing their issue content', async () => {
    const runDir = await createRunDir();
    const content = '---\nrestart-from: check\n---\nOriginal request\n';
    const first = await service.createRepair({
      emittingJob: 'check',
      fixContent: content,
      fixCycle: 1,
      jobOrder: ['check'],
      restartFrom: 'check',
      runDir,
    });
    const second = await service.createRepair({
      emittingJob: 'check',
      fixContent: '---\nrestart-from: check\n---\nSecond request\n',
      fixCycle: 2,
      jobOrder: ['check'],
      restartFrom: 'check',
      runDir,
    });

    const superseded = await service.supersedeRepair(runDir, first, second.repairId);
    const resolved = await service.resolveRepair(runDir, second);

    expect(superseded).toMatchObject({ status: 'superseded', supersededBy: '002' });
    expect(resolved.status).toBe('resolved');
    expect(await readFile(resolve(runDir, first.issueFile), 'utf-8')).toBe(content);
  });
});
