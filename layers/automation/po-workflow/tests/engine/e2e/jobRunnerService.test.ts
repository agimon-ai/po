import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
/**
 * E2E tests for JobRunnerService
 *
 * Tests job execution with matrix expansion, retries, context loading,
 * and environment merging against real workflow fixtures.
 */
import { tmpdir } from 'os';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkflowInterruptedError, WorkflowParkedError } from '../../../src/dataTypes/workflowInterruptedErrors';
import type { Job } from '../../../src/schemas/workflowEngine';
import { JobRunnerService } from '../../../src/services/JobRunnerService';
import { RunDirectoryService } from '../../../src/services/RunDirectoryService';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime, createTestWorkflowStore } from '../../helpers/workflowRuntime';

const TEST_FILE_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(TEST_FILE_DIR, '../fixtures');
const REPO_ROOT = resolve(TEST_FILE_DIR, '../../../../..');
const TEMP_DIR_PREFIX = `${tmpdir()}/workflow-job-runner-`;

function createSilentLogger() {
  const lines: string[] = [];
  return {
    logger: {
      info: (msg: string) => lines.push(msg),
      error: (msg: string) => lines.push(msg),
      warn: (msg: string) => lines.push(msg),
    },
    lines,
  };
}

function createServices(logger: ReturnType<typeof createSilentLogger>['logger']) {
  const parser = new WorkflowParserService(createRuntime());
  const stepRunner = new StepRunnerService(createRuntime(), parser, logger);
  const jobRunner = new JobRunnerService(createRuntime(), parser, stepRunner, logger);
  return { parser, stepRunner, jobRunner };
}

function createJobContext(
  workflowEnv: Record<string, string>,
  allJobs: Record<string, Job>,
  inputs = new Map<string, string>(),
) {
  return {
    inputs,
    secrets: new Map<string, string>(),
    workflowEnv,
    jobOrder: Object.keys(allJobs),
    allJobs,
  };
}

describe('JobRunnerService E2E', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    'settles every parallel runner and preserves authored failure priority (interrupted: %s)',
    async (interrupt) => {
      const { jobRunner, stepRunner } = createServices(createSilentLogger().logger);
      const fork = stepRunner.fork.bind(stepRunner);
      const release = vi.spyOn(stepRunner, 'release');
      const interrupted = new WorkflowInterruptedError({ signal: 'SIGINT' });
      const names = ['first', 'second', 'last'];
      let notify!: () => void;
      const ready = new Promise<void>((resolveReady) => {
        notify = resolveReady;
      });
      const started = new Set<string>();
      vi.spyOn(stepRunner, 'fork').mockImplementation((name) => {
        const runner = fork(name);
        vi.spyOn(runner, 'runStep').mockImplementation(async () => {
          started.add(name);
          if (started.size === names.length) notify();
          if (name === 'first') await ready;
          if (interrupt && name === 'last') throw interrupted;
          throw new WorkflowParkedError({
            steps: [{ stepName: name, sessionId: name, approvalIds: [name], timeoutAttempt: 0 }],
          });
        });
        return runner;
      });
      const jobs = { checks: { steps: [{ parallel: names.map((name) => ({ name, run: 'true' })) }] } };
      const result = jobRunner.runJob('checks', jobs.checks, createJobContext({}, jobs), {
        dryRun: false,
        continueOnError: false,
        workflowDir: REPO_ROOT,
        maxRetries: 1,
      });
      if (interrupt) await expect(result).rejects.toBe(interrupted);
      else
        await expect(result).rejects.toMatchObject({
          wait: { entries: names.map((stepName, index) => ({ stepName, slot: 'steps/0/' + String(index) })) },
        });
      expect(release).toHaveBeenCalledTimes(names.length);
    },
  );

  describe('runJob (simple job)', () => {
    it('should execute a simple echo job successfully', async () => {
      const { logger, lines } = createSilentLogger();
      const { parser, jobRunner } = createServices(logger);
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));

      const ok = await jobRunner.runJob(
        'echo-job',
        workflow.jobs['echo-job'],
        createJobContext({ TEST_VAR: 'hello-world' }, workflow.jobs, new Map([['greeting', 'E2EHello']])),
        { dryRun: false, continueOnError: false, workflowDir: REPO_ROOT, maxRetries: 1 },
      );

      expect(ok).toBe(true);
      expect(lines.some((l) => l.includes('echo-job'))).toBe(true);
      expect(lines.some((l) => l.includes('completed'))).toBe(true);
    }, 30_000);

    it('should fail for a job with a failing step', async () => {
      const { logger, lines } = createSilentLogger();
      const { parser, jobRunner } = createServices(logger);
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'failing-workflow.yml'));

      const ok = await jobRunner.runJob('fail-job', workflow.jobs['fail-job'], createJobContext({}, workflow.jobs), {
        dryRun: false,
        continueOnError: false,
        workflowDir: REPO_ROOT,
        maxRetries: 1,
      });

      expect(ok).toBe(false);
      expect(lines.some((l) => l.includes('failed'))).toBe(true);
    }, 30_000);

    it('should guide the job, and fail it when it does not write what it produces', async () => {
      const { logger, lines } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const runDir = resolve(workflowDir, 'run');
      const promptPath = resolve(workflowDir, 'prompt.txt');
      const runDirectory = {
        description: 'Durable workflow handoff files.',
        entries: [
          {
            path: 'implementation/report.md',
            kind: 'file' as const,
            description: 'Implementation result and remaining risks.',
            'produced-by': ['build'],
          },
        ],
      };
      const jobs = {
        build: {
          steps: [
            {
              run: `node -e "require('node:fs').writeFileSync(process.argv[1], process.env.JOB_SYSTEM_PROMPT)" ${promptPath}`,
            },
          ],
        },
      };

      tempDirs.push(workflowDir);
      await new RunDirectoryService(createRuntime()).materialize(runDir, runDirectory);

      const failures: string[] = [];
      const ok = await jobRunner.runJob(
        'build',
        jobs.build,
        {
          ...createJobContext({ WORKFLOW_RUN_DIR: runDir }, jobs),
          runDirectory,
          onFailed: (reason: string) => failures.push(reason),
        },
        { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1, run: await bindRun(workflowDir) },
      );

      const prompt = readFileSync(promptPath, 'utf-8');
      const reason = 'job "build" did not write what it produces: implementation/report.md (not written by any step)';
      expect(ok).toBe(false);
      expect(prompt).toContain('implementation/report.md');
      expect(prompt).toContain('Implementation result and remaining risks.');
      expect(prompt).not.toContain('workflow-mcp');
      expect(lines.some((line) => line.includes(reason))).toBe(true);
      expect(failures).toEqual([reason]);

      // A step that writes it, even after the others, is the job's write.
      const writing = {
        steps: [
          ...jobs.build.steps,
          {
            run: 'mkdir -p "$WORKFLOW_RUN_DIR/implementation" && echo done > "$WORKFLOW_RUN_DIR/implementation/report.md"',
          },
        ],
      };
      await expect(
        jobRunner.runJob(
          'build',
          writing,
          { ...createJobContext({ WORKFLOW_RUN_DIR: runDir }, { build: writing }), runDirectory },
          { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1, run: await bindRun(workflowDir) },
        ),
      ).resolves.toBe(true);
    }, 30_000);

    it('should pass a retry or rerun that keeps the output it already wrote, until another job changes it', async () => {
      const { logger, lines } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      tempDirs.push(workflowDir);
      const runDir = resolve(workflowDir, 'run');
      const runDirectory = {
        description: 'Durable workflow handoff files.',
        entries: [
          { path: 'report.md', kind: 'file' as const, description: 'The build report.', 'produced-by': ['build'] },
        ],
      };
      // The report is written once; the first attempt then fails after writing it.
      const build = {
        steps: [
          { run: 'test -s "$WORKFLOW_RUN_DIR/report.md" || echo built > "$WORKFLOW_RUN_DIR/report.md"' },
          {
            run: 'test -f "$WORKFLOW_RUN_DIR/retried" || { touch "$WORKFLOW_RUN_DIR/retried"; exit 1; }',
          },
        ],
      };
      const service = new RunDirectoryService(createRuntime());
      await service.materialize(runDir, runDirectory);
      const context = { ...createJobContext({ WORKFLOW_RUN_DIR: runDir }, { build }), runDirectory };
      const run = await bindRun(workflowDir);
      const options = { dryRun: false, continueOnError: false, workflowDir, maxRetries: 2, run };

      // The retry keeps the report its first attempt wrote.
      await expect(jobRunner.runJob('build', build, context, options)).resolves.toBe(true);
      // A later run that skips the work it already did passes too.
      await expect(jobRunner.runJob('build', build, context, options)).resolves.toBe(true);

      // Once another job changes the report, the build must write it again.
      writeFileSync(resolve(runDir, 'report.md'), 'reviewed\n');
      await service.recordWrites({ runId: run.handle.runId, runDir }, runDirectory.entries, {
        job: 'review',
        step: 'Review',
      });
      await expect(jobRunner.runJob('build', build, context, { ...options, maxRetries: 1 })).resolves.toBe(false);
      expect(
        lines.some((line) =>
          line.includes(
            'job "build" did not write what it produces: report.md (last written by job "review", step "Review")',
          ),
        ),
      ).toBe(true);
    }, 30_000);

    it('should credit what a step wrote before its process stopped to that step, not to nobody', async () => {
      const { logger } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      tempDirs.push(workflowDir);
      const runDir = resolve(workflowDir, 'run');
      const runDirectory = {
        description: 'Durable workflow handoff files.',
        entries: [
          { path: 'report.md', kind: 'file' as const, description: 'The build report.', 'produced-by': ['build'] },
        ],
      };
      // The recovered job keeps the report rather than writing it again.
      const build = { steps: [{ name: 'Write report', run: 'test -s "$WORKFLOW_RUN_DIR/report.md"' }] };
      const service = new RunDirectoryService(createRuntime());
      await service.materialize(runDir, runDirectory);
      const context = { ...createJobContext({ WORKFLOW_RUN_DIR: runDir }, { build }), runDirectory };
      const run = await bindRun(workflowDir);
      const { registry, handle } = run;
      const options = { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1, run };

      // The process stopped while the step was running, after it wrote the report.
      const progress = registry.progressFor(handle.runId);
      await progress.jobStarted('build', 0, 1);
      await progress.stepStarted('build', 'Write report', 0, 1);
      writeFileSync(resolve(runDir, 'report.md'), 'built\n');

      await expect(jobRunner.runJob('build', build, context, options)).resolves.toBe(true);
      expect(
        (await service.readWrites(handle.runId)).filter((record) => record.path === 'report.md').at(-1),
      ).toMatchObject({
        job: 'build',
        step: 'Write report',
      });

      // Once the step has ended, a change made outside it, such as a person's fix between runs, is nobody's,
      // and it leaves the job the last writer: it is not another job's output.
      writeFileSync(resolve(runDir, 'report.md'), 'edited\n');
      await expect(jobRunner.runJob('build', build, context, options)).resolves.toBe(true);
      const edited = (await service.readWrites(handle.runId)).filter((record) => record.path === 'report.md').at(-1);
      expect(edited?.job).toBeUndefined();
    }, 30_000);

    it('should show only reached jobs as valid repair targets', async () => {
      const { logger } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const runDir = resolve(workflowDir, 'run');
      const promptPath = resolve(workflowDir, 'prompt.txt');
      const jobs: Record<string, Job> = {
        planning: {
          description: 'Prepare the implementation plan.',
          steps: [],
        },
        development: {
          description: 'Implement the planned behavior.',
          steps: [
            {
              run: `node -e "require('node:fs').writeFileSync(process.argv[1], process.env.JOB_SYSTEM_PROMPT)" ${promptPath}`,
            },
          ],
        },
        verification: {
          description: 'Verify the completed implementation.',
          steps: [],
        },
      };

      tempDirs.push(workflowDir);

      const ok = await jobRunner.runJob(
        'development',
        jobs.development,
        createJobContext({ WORKFLOW_RUN_DIR: runDir }, jobs),
        { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1 },
      );

      const prompt = readFileSync(promptPath, 'utf-8');
      expect(ok).toBe(true);
      expect(prompt).toContain('Job key: planning');
      expect(prompt).toContain('Description: Prepare the implementation plan.');
      expect(prompt).toContain('Job key: development');
      expect(prompt).toContain('Description: Implement the planned behavior.');
      expect(prompt).toContain('restart-from: development');
      expect(prompt).not.toContain('status: stop');
      expect(prompt).not.toContain('if required dependencies are unmet');
      expect(prompt).not.toContain('verification');
      expect(prompt).not.toContain('Verify the completed implementation.');
    }, 30_000);

    it('should tell a job that only fix.md fails it and how much fix budget is left', async () => {
      const { logger } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const runDir = resolve(workflowDir, 'run');
      const promptPath = resolve(workflowDir, 'prompt.txt');
      const jobs: Record<string, Job> = {
        qa: {
          description: 'Review the final video.',
          steps: [
            {
              run: `node -e "require('node:fs').writeFileSync(process.argv[1], process.env.JOB_SYSTEM_PROMPT)" ${promptPath}`,
            },
          ],
        },
      };

      tempDirs.push(workflowDir);

      const ok = await jobRunner.runJob(
        'qa',
        jobs.qa,
        { ...createJobContext({ WORKFLOW_RUN_DIR: runDir }, jobs), fixLoop: { cycle: 3, maxCycles: 3 } },
        { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1 },
      );

      const prompt = readFileSync(promptPath, 'utf-8');
      expect(ok).toBe(true);
      // An agent that believes the budget is spent must still raise fix.md;
      // otherwise the runner records the rejected job as a success.
      expect(prompt).toContain('fix.md is the only way you can fail this job');
      expect(prompt).toContain('raised 3 of 3 allowed fix cycles');
      expect(prompt).toContain('even when you believe the fix budget is exhausted');
      expect(prompt).toContain('use restart-from: qa');
    }, 30_000);

    it('should not expose a workflow repair triage prompt to a fallback repair job', async () => {
      const { logger } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const runDir = resolve(workflowDir, 'run');
      const outputPath = resolve(workflowDir, 'repair-prompt.json');
      const jobs: Record<string, Job> = {
        development: {
          steps: [
            {
              run: `node -e "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ shared: process.env.WORKFLOW_ACTIVE_REPAIR_PROMPT ?? null, prompt: process.env.JOB_SYSTEM_PROMPT }))" ${outputPath}`,
            },
          ],
        },
      };

      tempDirs.push(workflowDir);

      const ok = await jobRunner.runJob(
        'development',
        jobs.development,
        {
          ...createJobContext(
            {
              WORKFLOW_RUN_DIR: runDir,
              WORKFLOW_ACTIVE_REPAIR_ID: '001',
              WORKFLOW_ACTIVE_REPAIR_DIR: resolve(runDir, 'issues', '001'),
              WORKFLOW_ACTIVE_REPAIR_FILE: resolve(runDir, 'issues', '001', 'repair.json'),
              WORKFLOW_ACTIVE_ISSUE_FILE: resolve(runDir, 'issues', '001', 'issue.md'),
              WORKFLOW_ACTIVE_REPAIR_PROMPT: 'Private workflow triage policy.',
            },
            jobs,
          ),
          activeRepairIssue: 'Install the unavailable external SDK.',
          allowRepairTerminalStop: true,
        },
        { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1 },
      );

      const output = JSON.parse(readFileSync(outputPath, 'utf-8'));
      expect(ok).toBe(true);
      expect(output.shared).toBeNull();
      expect(output.prompt).toContain('Install the unavailable external SDK.');
      expect(output.prompt).toContain('status: stop');
      expect(output.prompt).not.toContain('Private workflow triage policy.');
    }, 30_000);

    it('should offer forward jump targets to a repair-scope job before the verifier', async () => {
      const { logger } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const runDir = resolve(workflowDir, 'run');
      const promptPath = resolve(workflowDir, 'prompt.txt');
      const jobs: Record<string, Job> = {
        development: {
          description: 'Implement the planned behavior.',
          steps: [
            {
              run: `node -e "require('node:fs').writeFileSync(process.argv[1], process.env.JOB_SYSTEM_PROMPT)" ${promptPath}`,
            },
          ],
        },
        integration: {
          description: 'Run the integration suite.',
          steps: [],
        },
        verification: {
          description: 'Verify the completed implementation.',
          steps: [],
        },
      };

      tempDirs.push(workflowDir);

      const ok = await jobRunner.runJob(
        'development',
        jobs.development,
        {
          ...createJobContext(
            {
              WORKFLOW_RUN_DIR: runDir,
              WORKFLOW_ACTIVE_REPAIR_ID: '001',
              WORKFLOW_ACTIVE_REPAIR_DIR: resolve(runDir, 'issues', '001'),
              WORKFLOW_ACTIVE_REPAIR_FILE: resolve(runDir, 'issues', '001', 'repair.json'),
              WORKFLOW_ACTIVE_ISSUE_FILE: resolve(runDir, 'issues', '001', 'issue.md'),
            },
            jobs,
          ),
          activeRepairVerificationJob: 'verification',
        },
        { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1 },
      );

      const prompt = readFileSync(promptPath, 'utf-8');
      expect(ok).toBe(true);
      expect(prompt).toContain('proceed-to: verification');
      expect(prompt).toContain('Job key: integration');
      expect(prompt).toContain('Description: Run the integration suite.');
      expect(prompt).toContain('fix.md — it always takes precedence over proceed.md');
    }, 30_000);

    it('should not offer forward jump targets to the job that raised the repair', async () => {
      const { logger } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const runDir = resolve(workflowDir, 'run');
      const promptPath = resolve(workflowDir, 'prompt.txt');
      const jobs: Record<string, Job> = {
        development: { description: 'Implement the planned behavior.', steps: [] },
        verification: {
          description: 'Verify the completed implementation.',
          steps: [
            {
              run: `node -e "require('node:fs').writeFileSync(process.argv[1], process.env.JOB_SYSTEM_PROMPT)" ${promptPath}`,
            },
          ],
        },
      };

      tempDirs.push(workflowDir);

      const ok = await jobRunner.runJob(
        'verification',
        jobs.verification,
        {
          ...createJobContext(
            {
              WORKFLOW_RUN_DIR: runDir,
              WORKFLOW_ACTIVE_REPAIR_ID: '001',
              WORKFLOW_ACTIVE_REPAIR_DIR: resolve(runDir, 'issues', '001'),
              WORKFLOW_ACTIVE_REPAIR_FILE: resolve(runDir, 'issues', '001', 'repair.json'),
              WORKFLOW_ACTIVE_ISSUE_FILE: resolve(runDir, 'issues', '001', 'issue.md'),
            },
            jobs,
          ),
          activeRepairVerificationJob: 'verification',
        },
        { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1 },
      );

      const prompt = readFileSync(promptPath, 'utf-8');
      expect(ok).toBe(true);
      expect(prompt).toContain('This job is part of active repair 001');
      // The run-directory guidance still names the file; what must be absent is
      // the instruction to write one.
      expect(prompt).not.toContain('proceed-to:');
    }, 30_000);

    it('should not mention forward jumps for a job outside any repair', async () => {
      const { logger } = createSilentLogger();
      const { jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const runDir = resolve(workflowDir, 'run');
      const promptPath = resolve(workflowDir, 'prompt.txt');
      const jobs: Record<string, Job> = {
        development: {
          description: 'Implement the planned behavior.',
          steps: [
            {
              run: `node -e "require('node:fs').writeFileSync(process.argv[1], process.env.JOB_SYSTEM_PROMPT)" ${promptPath}`,
            },
          ],
        },
        verification: { description: 'Verify the completed implementation.', steps: [] },
      };

      tempDirs.push(workflowDir);

      const ok = await jobRunner.runJob(
        'development',
        jobs.development,
        createJobContext({ WORKFLOW_RUN_DIR: runDir }, jobs),
        { dryRun: false, continueOnError: false, workflowDir, maxRetries: 1 },
      );

      const prompt = readFileSync(promptPath, 'utf-8');
      expect(ok).toBe(true);
      expect(prompt).not.toContain('proceed-to:');
    }, 30_000);
  });

  describe('runJob (matrix)', () => {
    it('should execute all matrix combinations', async () => {
      const { logger, lines } = createSilentLogger();
      const { parser, jobRunner } = createServices(logger);
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'matrix-workflow.yml'));

      const ok = await jobRunner.runJob(
        'matrix-job',
        workflow.jobs['matrix-job'],
        createJobContext({}, workflow.jobs),
        { dryRun: false, continueOnError: false, workflowDir: REPO_ROOT, maxRetries: 1 },
      );

      expect(ok).toBe(true);
      expect(lines.some((l) => l.includes('target=api'))).toBe(true);
      expect(lines.some((l) => l.includes('target=app'))).toBe(true);
    }, 30_000);
  });

  describe('runJob (dry-run)', () => {
    it('should dry-run a job without executing commands', async () => {
      const { logger, lines } = createSilentLogger();
      const { parser, jobRunner } = createServices(logger);
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));

      const ok = await jobRunner.runJob(
        'echo-job',
        workflow.jobs['echo-job'],
        createJobContext({}, workflow.jobs, new Map([['greeting', 'DryRunGreeting']])),
        { dryRun: true, continueOnError: false, workflowDir: REPO_ROOT, maxRetries: 1 },
      );

      expect(ok).toBe(true);
      expect(lines.some((l) => l.includes('echo-job'))).toBe(true);
      expect(lines.some((l) => l.includes('dry'))).toBe(true);
      expect(lines.some((l) => l.includes('DryRunGreeting'))).toBe(true);
    }, 30_000);
  });

  describe('runJob (retries)', () => {
    it('should retry a failing job up to maxRetries', async () => {
      const { logger, lines } = createSilentLogger();
      const { parser, jobRunner } = createServices(logger);
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'failing-workflow.yml'));

      const ok = await jobRunner.runJob('fail-job', workflow.jobs['fail-job'], createJobContext({}, workflow.jobs), {
        dryRun: false,
        continueOnError: false,
        workflowDir: REPO_ROOT,
        maxRetries: 2,
      });

      expect(ok).toBe(false);
      // Should show retry attempt
      expect(lines.some((l) => l.includes('attempt 2/2'))).toBe(true);
      expect(lines.some((l) => l.includes('failed after 2 attempts'))).toBe(true);
    }, 30_000);
  });

  describe('runJob (job hooks)', () => {
    it('should run preJob and postJob steps with the same WORKFLOW_JOB_ID', async () => {
      const { logger } = createSilentLogger();
      const { parser, jobRunner } = createServices(logger);
      const workflowDir = mkdtempSync(TEMP_DIR_PREFIX);
      const workflowPath = resolve(workflowDir, 'job-hooks.yml');
      const hookLogPath = resolve(workflowDir, 'job-hooks.log');

      tempDirs.push(workflowDir);
      writeFileSync(
        workflowPath,
        `name: Job Hooks
on:
  workflow_dispatch:
jobs:
  lifecycle:
    preJob:
      steps:
        - name: record pre
          run: printf "pre:%s:%s\\n" "$WORKFLOW_JOB_ID" "$PROCESS_REGISTRY_TAG" >> job-hooks.log
    steps:
      - name: record main
        run: printf "main:%s:%s\\n" "$WORKFLOW_JOB_ID" "$PROCESS_REGISTRY_TAG" >> job-hooks.log
    postJob:
      steps:
        - name: record post
          run: printf "post:%s:%s\\n" "$WORKFLOW_JOB_ID" "$PROCESS_REGISTRY_TAG" >> job-hooks.log
`,
        'utf-8',
      );

      const workflow = await parser.parseWorkflowFile(workflowPath);
      const ok = await jobRunner.runJob('lifecycle', workflow.jobs['lifecycle'], createJobContext({}, workflow.jobs), {
        dryRun: false,
        continueOnError: false,
        workflowDir,
        maxRetries: 1,
      });

      const logLines = readFileSync(hookLogPath, 'utf-8').trim().split('\n');
      const [prePhase, preWorkflowJobId, preProcessRegistryTag] = logLines[0].split(':');
      const [mainPhase, mainWorkflowJobId, mainProcessRegistryTag] = logLines[1].split(':');
      const [postPhase, postWorkflowJobId, postProcessRegistryTag] = logLines[2].split(':');

      expect(ok).toBe(true);
      expect(logLines).toHaveLength(3);
      expect(prePhase).toBe('pre');
      expect(mainPhase).toBe('main');
      expect(postPhase).toBe('post');
      expect(preWorkflowJobId).toMatch(/^[0-9a-f-]{36}$/);
      expect(mainWorkflowJobId).toMatch(/^[0-9a-f-]{36}$/);
      expect(postWorkflowJobId).toMatch(/^[0-9a-f-]{36}$/);
      expect(preWorkflowJobId).toBe(preProcessRegistryTag);
      expect(mainWorkflowJobId).toBe(mainProcessRegistryTag);
      expect(postWorkflowJobId).toBe(postProcessRegistryTag);
      expect(preWorkflowJobId).toBe(mainWorkflowJobId);
      expect(mainWorkflowJobId).toBe(postWorkflowJobId);
    }, 30_000);
  });
});

/** One store for the file, so jobs, registries and run-directory checks see the same runs. */
const store = createTestWorkflowStore();

function createRuntime() {
  return createTestWorkflowRuntime({
    cwd: REPO_ROOT,
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { ...process.env },
    workflowStore: store,
  });
}

/** Writes are sealed in a bound run's lineage, so a job that checks its outputs needs one. */
async function bindRun(workflowDir: string) {
  const registry = new WorkflowRegistryService(createRuntime(), resolve(workflowDir, 'home'));
  const handle = await registry.createRun({
    displayName: `run-${crypto.randomUUID()}`,
    workspace: 'repo',
    workflowPath: resolve(workflowDir, 'example.workflow.yml'),
    dryRun: false,
    env: {},
    inputs: {},
    prompt: '',
  });
  return { registry, handle };
}
