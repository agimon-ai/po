/**
 * E2E tests for RunWorkflowService
 *
 * Tests the service end-to-end by running workflows directly
 * against real workflow YAML fixtures.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

import { load as parseYaml } from 'js-yaml';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { RecoverWorkflowService } from '../../../src/services/RecoverWorkflowService';
import {
  createEmbeddedRunWorkflowService,
  RunWorkflowService,
  type WorkflowRunRegistration,
} from '../../../src/services/RunWorkflowService';
import type { Logger } from '../../../src/services/workflowEngine/type';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime, createTestWorkflowStore } from '../../helpers/workflowRuntime';

const FIXTURES_DIR = resolve(import.meta.dirname, '../fixtures');
const REPO_ROOT = resolve(import.meta.dirname, '../../../../../..');
const INTERRUPTED_EXIT_CODE = 130;
const INTERRUPT_SIGNAL: NodeJS.Signals = 'SIGINT';
const HANGUP_SIGNAL: NodeJS.Signals = 'SIGHUP';
const INTERRUPT_DELAY_MS = 100;
const INTERRUPT_MESSAGE = 'Interrupted';
const INTERACTIVE_WORKFLOW_FILE = 'interactive-run.yml';
const INTERACTIVE_WORKFLOW_NAME = 'Interactive Run';
const INTERACTIVE_OUTPUT = 'interactive-mode';
const NON_INTERACTIVE_OUTPUT = 'non-interactive-mode';
const CODEX_AGENT_OUTPUT = 'codex-agent-mode';
const CLAUDE_AGENT_OUTPUT = 'claude-agent-mode';
const DEFAULT_AGENT_OUTPUT = 'default-agent-mode';
const TIMEOUT_COMMAND_SLEEP_SECONDS = 1;
const TIMEOUT_OUTPUT = 'step timed out after';
const TIMEOUT_STEP_MINUTES = 0.001;
const TIMEOUT_WORKFLOW_FILE = 'timeout-run.yml';
const TIMEOUT_WORKFLOW_NAME = 'Timeout Run';
const TEST_TIMEOUT_MS = 30_000;
const FIX_RESTART_FROM_LOG = 'Restarting from job';
const FIX_DETECTED_LOG = 'fix.md detected';
const FIX_WORKFLOW_FILE = 'fix-restart.yml';
const FIX_WORKFLOW_NAME = 'Fix Restart';
const DEFINITION_CHANGED_MESSAGE =
  "The workflow definition changed since this run was approved. Recover the run to accept the edit, or launch a fresh run. A run with role assignments, or one launched into another session's checkout, accepts an edit only in Help mode.";
const JOB_DESCRIPTION_LOG = 'Execute the plan';
const WORKFLOW_HOME_ENV = 'WORKFLOW_MCP_HOME';
const ORIGINAL_WORKFLOW_HOME = process.env[WORKFLOW_HOME_ENV];
const TEST_WORKFLOW_HOME = resolve(tmpdir(), `workflow-mcp-home-${process.pid}-${Date.now()}`);

process.env[WORKFLOW_HOME_ENV] = TEST_WORKFLOW_HOME;

// Every runtime in this file shares one registry home, so it shares that home's run database too.
const WORKFLOW_STORE = createTestWorkflowStore();

// Each construction admits just the host facts exercised by these tests.
function createRuntime() {
  return createTestWorkflowRuntime({
    cwd: REPO_ROOT,
    workflowStore: WORKFLOW_STORE,
    homeDirectory: TEST_WORKFLOW_HOME,
    temporaryDirectory: tmpdir(),
    baseEnvironment: {
      HOME: TEST_WORKFLOW_HOME,
      WORKFLOW_MCP_HOME: TEST_WORKFLOW_HOME,
      PATH: process.env.PATH,
      CMUX_SURFACE_ID: process.env.CMUX_SURFACE_ID,
      CMUX_WORKSPACE_ID: process.env.CMUX_WORKSPACE_ID,
      TMUX_PANE: process.env.TMUX_PANE,
      WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID,
      WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID,
      WORKFLOW_LAUNCHER_ORIGIN_PANE_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_PANE_ID,
      WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID,
      WORKFLOW_LAUNCHER_TYPE: process.env.WORKFLOW_LAUNCHER_TYPE,
      WORKFLOW_TMUX_SESSION_NAME: process.env.WORKFLOW_TMUX_SESSION_NAME,
      WORKFLOW_STATUS_FILE: process.env.WORKFLOW_STATUS_FILE,
    },
  });
}

// Silent logger to capture output without printing during tests
function createSilentLogger() {
  return {
    info: () => {},
    error: () => {},
    warn: () => {},
  };
}

describe('RunWorkflowService E2E', () => {
  let service: RunWorkflowService;

  beforeEach(() => {
    service = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime() });
  });
  const tempDir = resolve(tmpdir(), `workflow-mcp-tests-${process.pid}-${Date.now()}`);

  beforeAll(() => {
    mkdirSync(tempDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(TEST_WORKFLOW_HOME, { recursive: true, force: true });
    if (ORIGINAL_WORKFLOW_HOME === undefined) {
      delete process.env[WORKFLOW_HOME_ENV];
    } else {
      process.env[WORKFLOW_HOME_ENV] = ORIGINAL_WORKFLOW_HOME;
    }
  });

  function createTempWorkflow(name: string, content: string): string {
    const workflowPath = resolve(tempDir, name);
    writeFileSync(workflowPath, content, 'utf-8');
    return workflowPath;
  }

  it('does not execute jobs or post steps when the host refuses registration authority', async () => {
    const marker = resolve(tempDir, 'registration-refused-marker');
    const steps = `steps:\n  - run: touch ${JSON.stringify(marker)}`;
    const workflowPath = createTempWorkflow(
      'registration-authority.yml',
      `name: Registration authority\njobs:\n  job:\n    ${steps.replaceAll('\n', '\n    ')}\npost:\n  ${steps.replaceAll('\n', '\n  ')}\n`,
    );
    const onRegistered = vi.fn();
    let refuse!: () => void;
    const authorizeRegistration = vi.fn(
      (_runId: string, _fingerprint: string) =>
        new Promise<void>((_resolve, reject) => {
          refuse = () => reject(new Error('Authority revoked'));
        }),
    );
    const refused = expect(service.run({ workflowPath, authorizeRegistration, onRegistered })).rejects.toThrow(
      'Authority revoked',
    );
    try {
      await vi.waitFor(() =>
        expect(authorizeRegistration).toHaveBeenCalledExactlyOnceWith(
          expect.any(String),
          expect.stringMatching(/^[a-f0-9]{64}$/),
        ),
      );
      expect(onRegistered).not.toHaveBeenCalled();
      expect(existsSync(marker)).toBe(false);
    } finally {
      refuse?.();
      await refused;
    }
    expect(onRegistered).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  });

  it('carries the registered run ID in process to pre, job and post executors', async () => {
    const block = (indent: string) =>
      `${indent}steps:\n${indent}  - run: echo test\n${indent}    env:\n${indent}      WORKFLOW_RUN_ID: forged\n`;
    const workflowPath = createTempWorkflow(
      'registered-step-run.yml',
      `name: Registered step run\npre:\n${block('  ')}jobs:\n  test:\n${block('    ')}post:\n${block('  ')}`,
    );
    const executed: (string | undefined)[] = [];
    service = new RunWorkflowService(createSilentLogger(), {
      runtime: createRuntime(),
      stepExecutor: {
        async command(request) {
          executed.push(request.runId);
          return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => undefined };
        },
      },
    });
    let runId: string | undefined;
    const result = await service.run({
      workflowPath,
      onRegistered: (run) => {
        runId = run.runId;
      },
    });
    expect(result.exitCode).toBe(0);
    expect(runId).toEqual(expect.any(String));
    expect(runId).not.toBe('forged');
    expect(executed).toEqual([runId, runId, runId]);
  });

  /** A run key's content root, shared by every generation. */
  function runDirectory(workspace: string, runKey: string): Promise<string> {
    return new WorkflowRegistryService(createRuntime()).runDirectoryFor({ workspace, runKey });
  }

  /** The latest generation's record, which must be in `stage`. */
  function readRecord(workspace: string | undefined, stage: 'running' | 'completed' | 'error', runKey: string) {
    return new WorkflowRegistryService(createRuntime()).readRunByKey(workspace, stage, runKey);
  }

  /** The latest generation's progress log, earlier generations first, read from the run database. */
  async function readRunProgress(workspace: string, runKey: string) {
    const registry = new WorkflowRegistryService(createRuntime());
    const [state] = await registry.inspectRunState(workspace, runKey);
    if (!state) return [];
    const record = await registry.readRunByKey(workspace, state.stage, runKey);
    return (await registry.readProgress(record.runId)) as unknown as Array<{
      type: string;
      status: string;
      job: string;
      step?: string;
      reason?: string;
      ref?: { kind: string; id: string };
    }>;
  }

  /** Every sealed write of the run's lineage, oldest first, as job, step and state. */
  async function readWrites(workspace: string, stage: 'completed' | 'error', runKey: string) {
    const record = await readRecord(workspace, stage, runKey);
    return (await WORKFLOW_STORE.listArtifactVersions(record.runId ?? '')).map((version) => ({
      path: version.path,
      sha: version.sha,
      ...version.writer,
    }));
  }
  /** Replace the latest generation's stored record, as a person-approved repair would. */
  async function rewriteRecord(
    registry: WorkflowRegistryService,
    record: WorkflowRunRecord,
    changes: Partial<WorkflowRunRecord>,
  ): Promise<void> {
    const [state] = await registry.inspectRunState(record.workspace, record.runKey);
    await registry.repairRunState({
      workspace: record.workspace,
      runKey: record.runKey,
      stage: record.stage,
      revision: state!.revision,
      reason: 'test fixture',
      record: { ...record, ...changes },
    });
  }

  async function cleanupRegistryRun(workspace: string, runKey: string): Promise<void> {
    rmSync(await runDirectory(workspace, runKey), { recursive: true, force: true });
  }

  async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(filePath)) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for file: ${filePath}`);
  }

  function safeRunName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-|-$/g, '');
  }

  describe('run (dry-run mode)', () => {
    it(
      'should write the assembled workflow with fully injected job prompts',
      async () => {
        const workflowPath = createTempWorkflow(
          'dry-run-assembled-workflow.yml',
          `name: Dry Run Assembled Workflow
system-prompt: |
  Shared workflow guidance for \${{ inputs.scope }}.
on:
  workflow_dispatch:
    inputs:
      scope:
        default: core
jobs:
  planning:
    description: Prepare the implementation plan.
    runs-on: ubuntu-latest
    steps:
      - name: Plan
        run: echo "plan"
  development:
    description: Implement the approved plan.
    needs: planning
    runs-on: ubuntu-latest
    system-prompt: |
      Job-specific development guidance.
    steps:
      - name: Develop
        run: echo "develop"
`,
        );

        const result = await service.run({ workflowPath, dryRun: true });
        const artifactMatch = result.output.match(/Assembled workflow: (.+assembled-workflow\.yml)/);
        expect(artifactMatch).toBeTruthy();
        const artifactPath = artifactMatch![1];

        try {
          const artifact = parseYaml(readFileSync(artifactPath, 'utf-8')) as {
            jobs: Record<
              string,
              {
                'system-prompt': string;
                'x-dry-run-prompt-variants': Array<{ matrix: Record<string, string>; prompt: string }>;
              }
            >;
            'x-dry-run': { 'selected-job-order': string[] };
          };

          expect(artifact['x-dry-run']['selected-job-order']).toEqual(['planning', 'development']);
          expect(artifact.jobs.planning['system-prompt']).toContain('Job key: planning');
          expect(artifact.jobs.planning['system-prompt']).toContain('Shared workflow guidance for core.');
          expect(artifact.jobs.development['system-prompt']).toContain('Job key: planning');
          expect(artifact.jobs.development['system-prompt']).toContain('Job key: development');
          expect(artifact.jobs.development['system-prompt']).toContain('Job-specific development guidance.');
          expect(artifact.jobs.development['x-dry-run-prompt-variants']).toHaveLength(1);
        } finally {
          rmSync(dirname(artifactPath), { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "runs a stored workflow's steps in the session directory, not in the stored set's folder",
      async () => {
        const library = resolve(tempDir, 'stored-org');
        mkdirSync(library, { recursive: true });
        const out = resolve(tempDir, 'stored-cwd.txt');
        const workflowPath = resolve(library, 'stored.workflow.yml');
        writeFileSync(workflowPath, `name: Stored\njobs:\n  where:\n    steps:\n      - run: pwd > '${out}'\n`);
        const stored = new RunWorkflowService(createSilentLogger(), {
          runtime: { ...createRuntime(), library: [{ source: 'org', directory: library }] },
        });
        const result = await stored.run({ workflowPath, name: safeRunName('stored-cwd') });
        expect(result.exitCode).toBe(0);
        expect(realpathSync(readFileSync(out, 'utf8').trim())).toBe(realpathSync(REPO_ROOT));
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should dry-run a simple workflow and list steps',
      async () => {
        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
          dryRun: true,
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('Test Workflow');
        expect(result.output).toContain('echo-job');
        expect(result.output).toContain('dependent-job');
        expect(result.output).toContain('Echo greeting');
        expect(result.output).toContain('dry');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should dry-run with input overrides',
      async () => {
        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
          dryRun: true,
          inputs: { greeting: 'HelloE2E' },
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('HelloE2E');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should dry-run a single job with --job',
      async () => {
        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
          dryRun: true,
          job: 'echo-job',
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('echo-job');
        expect(result.output).not.toContain('dependent-job');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should dry-run a matrix workflow and expand combos',
      async () => {
        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'matrix-workflow.yml'),
          dryRun: true,
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('matrix-job');
        expect(result.output).toContain('target=api');
        expect(result.output).toContain('target=app');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should resolve job dependencies in correct order',
      async () => {
        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
          dryRun: true,
          job: 'dependent-job',
        });

        expect(result.exitCode).toBe(0);
        // dependent-job needs echo-job, so both should appear
        expect(result.output).toContain('echo-job');
        expect(result.output).toContain('dependent-job');
        // Job order line should list echo-job before dependent-job
        const orderMatch = result.output.match(/Job order: (.+)/);
        expect(orderMatch).toBeTruthy();
        const jobOrder = orderMatch![1];
        expect(jobOrder.indexOf('echo-job')).toBeLessThan(jobOrder.indexOf('dependent-job'));
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('run (live execution)', () => {
    it('flushes telemetry only after the enclosing run span has ended', async () => {
      const calls: string[] = [];
      const logger: Logger = {
        ...createSilentLogger(),
        async runInSpan(name, _attributes, work) {
          try {
            return await work();
          } finally {
            calls.push(`ended:${name}`);
          }
        },
        async flush() {
          calls.push('flush');
        },
      };
      const result = await new RunWorkflowService(logger, { runtime: createRuntime() }).run({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        job: 'echo-job',
      });
      expect(result.exitCode).toBe(0);
      expect(calls).toContain('ended:workflow.run');
      expect(calls.indexOf('flush')).toBeGreaterThan(calls.indexOf('ended:workflow.run'));
    });
    it(
      'should execute a simple workflow successfully',
      async () => {
        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
          job: 'echo-job',
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('Workflow completed successfully');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should return non-zero exit code for failing workflows',
      async () => {
        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'failing-workflow.yml'),
        });

        expect(result.exitCode).not.toBe(0);
        expect(result.output).toContain('fail');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should continue on error even when an earlier failed run generated the same readable words',
      async () => {
        const words = vi.spyOn(WorkflowParserService.prototype, 'generateHumanReadableId').mockReturnValue('warm-sage');
        const workflowPath = resolve(FIXTURES_DIR, 'failing-workflow.yml');
        try {
          expect((await service.run({ workflowPath })).exitCode).not.toBe(0);
          const result = await service.run({ workflowPath, continueOnError: true });
          expect(result.exitCode).toBe(0);
          expect(result.output).toContain('continue-on-error');
        } finally {
          words.mockRestore();
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should use interactiveRun when interactive mode is enabled',
      async () => {
        const workflowPath = createTempWorkflow(
          INTERACTIVE_WORKFLOW_FILE,
          `name: ${INTERACTIVE_WORKFLOW_NAME}
on:
  workflow_dispatch:
jobs:
  choose-command:
    runs-on: ubuntu-latest
    steps:
      - name: Choose mode
        run: echo "${NON_INTERACTIVE_OUTPUT}"
        interactiveRun: |
          test "$WORKFLOW_JOB_NAME" = "choose-command" &&
          test "$WORKFLOW_STEP_DISPLAY" = "choose-command > Choose mode" &&
          echo "${INTERACTIVE_OUTPUT}"
`,
        );

        const result = await service.run({
          workflowPath,
        } as Parameters<typeof service.run>[0]);

        expect(result.exitCode).toBe(0);
        expect(result.output).not.toContain(NON_INTERACTIVE_OUTPUT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should use the exact runner match from a run command map',
      async () => {
        const workflowPath = createTempWorkflow(
          'agent-specific-run.yml',
          `name: Agent Specific Run
on:
  workflow_dispatch:
jobs:
  choose-command:
    runs-on: ubuntu-latest
    steps:
      - name: Choose agent command
        run:
          claude-code: echo "${CLAUDE_AGENT_OUTPUT}"
          codex: echo "${CODEX_AGENT_OUTPUT}"
`,
        );

        const result = await service.run({
          workflowPath,
          runner: 'codex',
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain(CODEX_AGENT_OUTPUT);
        expect(result.output).not.toContain(CLAUDE_AGENT_OUTPUT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should use the workflow runner default from a run command map',
      async () => {
        const workflowPath = createTempWorkflow(
          'workflow-runner-default.yml',
          `name: Workflow Runner Default
runner: codex
on:
  workflow_dispatch:
jobs:
  choose-command:
    runs-on: ubuntu-latest
    steps:
      - name: Choose agent command
        run:
          claude-code: echo "${CLAUDE_AGENT_OUTPUT}"
          codex: echo "${CODEX_AGENT_OUTPUT}"
`,
        );

        const result = await service.run({
          workflowPath,
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain(CODEX_AGENT_OUTPUT);
        expect(result.output).not.toContain(CLAUDE_AGENT_OUTPUT);
        expect(result.output).toContain('Runner:    codex');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should let an explicit runner override the workflow runner default',
      async () => {
        const workflowPath = createTempWorkflow(
          'workflow-runner-override.yml',
          `name: Workflow Runner Override
runner: claude-code
on:
  workflow_dispatch:
jobs:
  choose-command:
    runs-on: ubuntu-latest
    steps:
      - name: Choose agent command
        run:
          claude-code: echo "${CLAUDE_AGENT_OUTPUT}"
          codex: echo "${CODEX_AGENT_OUTPUT}"
`,
        );

        const result = await service.run({
          workflowPath,
          runner: 'codex',
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain(CODEX_AGENT_OUTPUT);
        expect(result.output).not.toContain(CLAUDE_AGENT_OUTPUT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should use codex from run when ollama is defined in interactiveRun',
      async () => {
        const workflowPath = createTempWorkflow(
          'agent-specific-mixed-run.yml',
          `name: Agent Specific Mixed Run
on:
  workflow_dispatch:
jobs:
  choose-command:
    runs-on: ubuntu-latest
    steps:
      - name: Choose agent command
        interactiveRun:
          ollama: echo "${CLAUDE_AGENT_OUTPUT}"
        run:
          codex: echo "${CODEX_AGENT_OUTPUT}"
`,
        );

        const result = await service.run({
          workflowPath,
          runner: 'codex',
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain(CODEX_AGENT_OUTPUT);
        expect(result.output).not.toContain(CLAUDE_AGENT_OUTPUT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should run a plain string command with an explicit runner',
      async () => {
        const workflowPath = createTempWorkflow(
          'agent-fallback-string.yml',
          `name: Agent Fallback String
on:
  workflow_dispatch:
jobs:
  choose-command:
    runs-on: ubuntu-latest
    steps:
      - name: Choose best match
        run: echo "${DEFAULT_AGENT_OUTPUT}"
`,
        );

        const result = await service.run({
          workflowPath,
          runner: 'codex',
        });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain(DEFAULT_AGENT_OUTPUT);
        expect(result.output).not.toContain(CLAUDE_AGENT_OUTPUT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should fail when an explicit runner is missing from mapped commands',
      async () => {
        const workflowPath = createTempWorkflow(
          'agent-fallback-first-map.yml',
          `name: Agent Fallback First Map
on:
  workflow_dispatch:
jobs:
  choose-command:
    runs-on: ubuntu-latest
    steps:
      - name: Choose best available match
        run:
          claude-code: echo "${CLAUDE_AGENT_OUTPUT}"
          codex: echo "${CODEX_AGENT_OUTPUT}"
`,
        );

        const result = await service.run({
          workflowPath,
          runner: 'unknown-agent',
        });

        expect(result.exitCode).toBe(1);
        expect(result.output).toContain('runner "unknown-agent" not found');
        expect(result.output).not.toContain(CODEX_AGENT_OUTPUT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should fail workflows when a step exceeds timeout-minutes',
      async () => {
        const workflowPath = createTempWorkflow(
          TIMEOUT_WORKFLOW_FILE,
          `name: ${TIMEOUT_WORKFLOW_NAME}
on:
  workflow_dispatch:
jobs:
  timeout-job:
    runs-on: ubuntu-latest
    steps:
      - name: Timeout
        run: sleep ${TIMEOUT_COMMAND_SLEEP_SECONDS}
        timeout-minutes: ${TIMEOUT_STEP_MINUTES}
`,
        );

        const result = await service.run({
          workflowPath,
        });

        expect(result.exitCode).not.toBe(0);
        expect(result.output).toContain(TIMEOUT_OUTPUT);
      },
      TEST_TIMEOUT_MS,
    );

    /** A workflow whose first job rewrites the YAML; the rewrite inserts a job and changes the second. */
    function writeSelfEditingWorkflow(): string {
      const workflowPath = resolve(tempDir, `reload-between-jobs-${Date.now()}.yml`);
      const updatedWorkflow = `name: Reload Between Jobs
on:
  workflow_dispatch:
jobs:
  first:
    runs-on: ubuntu-latest
    steps:
      - name: First
        run: echo "first-ran"
  inserted:
    needs: first
    runs-on: ubuntu-latest
    steps:
      - name: Inserted
        run: echo "inserted-ran"
  second:
    needs: inserted
    runs-on: ubuntu-latest
    steps:
      - name: Second
        run: echo "updated-second"
`;
      const encodedUpdatedWorkflow = Buffer.from(updatedWorkflow, 'utf-8').toString('base64');
      writeFileSync(
        workflowPath,
        `name: Reload Between Jobs
on:
  workflow_dispatch:
jobs:
  first:
    runs-on: ubuntu-latest
    steps:
      - name: Rewrite workflow
        run: |
          node <<'NODE'
          require("node:fs").writeFileSync(${JSON.stringify(workflowPath)}, Buffer.from("${encodedUpdatedWorkflow}", "base64").toString("utf8"));
          NODE
          echo "first-ran"
  second:
    needs: first
    runs-on: ubuntu-latest
    steps:
      - name: Second
        run: echo "old-second"
`,
        'utf-8',
      );
      return workflowPath;
    }

    it(
      'should reload workflow yaml before running each job while Help mode is on',
      async () => {
        const workflowPath = writeSelfEditingWorkflow();

        const result = await service.run({ workflowPath, helpActive: () => true });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('Workflow file reloaded; job order: first -> inserted -> second');
        expect(result.output).toContain('inserted-ran');
        expect(result.output).toContain('updated-second');
        expect(result.output).not.toContain('old-second');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should fail a run whose workflow yaml is edited mid-run while Help mode is off',
      async () => {
        const workspace = 'definition-gate-tests';
        const runKey = `mid-run-edit-${Date.now()}`;
        await cleanupRegistryRun(workspace, runKey);
        const workflowPath = writeSelfEditingWorkflow();

        const result = await service.run({ workflowPath, name: runKey, workspace, helpActive: () => false });

        expect(result.exitCode).toBe(1);
        expect(result.output).toContain(DEFINITION_CHANGED_MESSAGE);
        expect(result.output).not.toContain('inserted-ran');
        expect(result.output).not.toContain('old-second');
        const record = await new WorkflowRegistryService(createRuntime()).readRunByKey(workspace, 'error', runKey);
        expect(record).toMatchObject({ failedJob: 'second', failureReason: DEFINITION_CHANGED_MESSAGE });
        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should refuse the next reload once Help mode is switched off mid-run',
      async () => {
        const helpOff = resolve(tempDir, `help-off-${Date.now()}`);
        const workflowPath = resolve(tempDir, `help-switch-${Date.now()}.yml`);
        const rewrite = (marker: string) =>
          `node -e 'const fs=require("node:fs");const p=${JSON.stringify(workflowPath)};fs.writeFileSync(p,fs.readFileSync(p,"utf8").replace(/MARK: [a-z0-9-]+/,"MARK: ${marker}"))'`;
        writeFileSync(
          workflowPath,
          `name: Help Switch
env:
  MARK: v0
on:
  workflow_dispatch:
jobs:
  first:
    runs-on: ubuntu-latest
    steps:
      - name: Edit under Help
        run: |
          ${rewrite('edit-1')}
          echo "first-ran"
  second:
    needs: first
    runs-on: ubuntu-latest
    steps:
      - name: Help turns off, then edit
        run: |
          touch ${JSON.stringify(helpOff)}
          ${rewrite('edit-2')}
          echo "second-ran"
  third:
    needs: second
    runs-on: ubuntu-latest
    steps:
      - name: Third
        run: echo "third-ran"
`,
        );

        const result = await service.run({ workflowPath, helpActive: () => !existsSync(helpOff) });

        expect(result.exitCode).toBe(1);
        expect(result.output).toContain('second-ran');
        expect(result.output).toContain(DEFINITION_CHANGED_MESSAGE);
        expect(result.output).not.toContain('third-ran');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should finalize successful runs under the requested workspace',
      async () => {
        const workspace = 'agiflow';
        const runKey = 'workspace-success-run';
        await cleanupRegistryRun(workspace, runKey);

        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
          dryRun: true,
          name: runKey,
          workspace,
        });

        expect(result.exitCode).toBe(0);
        expect(await readRecord(workspace, 'completed', runKey)).toMatchObject({
          stage: 'completed',
          workspace: 'agiflow',
        });

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should materialize and record the declared run directory structure',
      async () => {
        const workspace = 'agiflow';
        const runKey = 'declarative-run-directory';
        const workflowPath = createTempWorkflow(
          'declarative-run-directory.yml',
          `name: Declarative Run Directory
run-directory:
  description: Durable workflow handoffs.
  entries:
    - path: intake/target.json
      kind: file
      description: Resolved task target.
      produced-by: [context-intake]
      initial-content: |
        {}
    - path: validation/evidence
      kind: directory
      description: Validation evidence.
jobs:
  context-intake:
    steps:
      # The job produces the target, so it must write it: here, the same content again.
      - run: test -f "$WORKFLOW_RUN_DIR/intake/target.json" && printf '{}\\n' > "$WORKFLOW_RUN_DIR/intake/target.json"
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        const result = await service.run({ workflowPath, name: runKey, workspace });
        const runDir = await runDirectory(workspace, runKey);
        const record = await readRecord(workspace, 'completed', runKey);

        expect(result.exitCode).toBe(0);
        expect(readFileSync(resolve(runDir, 'intake/target.json'), 'utf-8')).toBe('{}\n');
        expect(existsSync(resolve(runDir, 'validation/evidence'))).toBe(true);
        expect(record.runDirectory?.description).toBe('Durable workflow handoffs.');
        expect(record.runDirectory?.entries).toHaveLength(2);

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should let explicit workspace override workflow YAML workspace metadata',
      async () => {
        const workflowPath = createTempWorkflow(
          'workspace-override.yml',
          `name: Workspace Override
workspace: boomlink
on:
  workflow_dispatch:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - name: Echo
        run: echo "ok"
`,
        );
        const runKey = 'workspace-override-run';
        await cleanupRegistryRun('agiflow', runKey);
        await cleanupRegistryRun('boomlink', runKey);

        const result = await service.run({
          workflowPath,
          dryRun: true,
          name: runKey,
          workspace: 'agiflow',
        });

        expect(result.exitCode).toBe(0);
        expect(await readRecord('agiflow', 'completed', runKey)).toBeDefined();
        await expect(readRecord('boomlink', 'completed', runKey)).rejects.toThrow('not found');

        await cleanupRegistryRun('agiflow', runKey);
        await cleanupRegistryRun('boomlink', runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should move failed runs into the error stage',
      async () => {
        const workspace = 'boomlink';
        const runKey = 'workspace-failed-run';
        await cleanupRegistryRun(workspace, runKey);

        const result = await service.run({
          workflowPath: resolve(FIXTURES_DIR, 'failing-workflow.yml'),
          name: runKey,
          workspace,
        });

        expect(result.exitCode).not.toBe(0);
        expect(await readRecord(workspace, 'error', runKey)).toMatchObject({ stage: 'error', outcome: 'failed' });

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('run (error cases)', () => {
    it('should fail for nonexistent workflow file', async () => {
      await expect(service.run({ workflowPath: '/nonexistent/workflow.yml' })).rejects.toThrow('not found');
    }, 30_000);
  });

  describe('run (signal handling)', () => {
    it(
      'should return exit code 130 when interrupted during user prompt collection',
      async () => {
        const workflowPath = createTempWorkflow(
          'interrupt-prompt.yml',
          `name: Interrupt Prompt
on:
  user_prompt:
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - name: Never reached
        run: echo "unreachable"
`,
        );

        const interruptTimer = setTimeout(() => {
          service.interrupt(INTERRUPT_SIGNAL);
        }, INTERRUPT_DELAY_MS);

        try {
          const result = await service.run({ workflowPath });
          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain(INTERRUPT_MESSAGE);
        } finally {
          clearTimeout(interruptTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should return exit code 130 when interrupted during agent_decision',
      async () => {
        const workflowPath = createTempWorkflow(
          'interrupt-agent-decision.yml',
          `name: Interrupt Agent Decision
on:
  agent_decision:
    steps:
      - name: Decide
        run: sleep 30
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - name: Never reached
        run: echo "unreachable"
`,
        );

        const interruptTimer = setTimeout(() => {
          service.interrupt(INTERRUPT_SIGNAL);
        }, INTERRUPT_DELAY_MS);

        try {
          const result = await service.run({ workflowPath });
          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain(INTERRUPT_MESSAGE);
        } finally {
          clearTimeout(interruptTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should return exit code 130 when interrupted during a running step',
      async () => {
        const workflowPath = createTempWorkflow(
          'interrupt-step.yml',
          `name: Interrupt Step
on:
  workflow_dispatch:
jobs:
  wait:
    runs-on: ubuntu-latest
    steps:
      - name: Long step
        run: sleep 30
`,
        );

        const interruptTimer = setTimeout(() => {
          service.interrupt(INTERRUPT_SIGNAL);
        }, INTERRUPT_DELAY_MS);

        try {
          const result = await service.run({ workflowPath });
          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain(INTERRUPT_MESSAGE);
        } finally {
          clearTimeout(interruptTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    // A run hosted in a terminal pane receives SIGHUP, not SIGINT, when that
    // pane is torn down. Without a listener Node takes the default action and
    // dies immediately, leaving the active step's descendants unreaped.
    it(
      'should shut down cleanly when its terminal hangs up mid-step',
      async () => {
        const workflowPath = createTempWorkflow(
          'hangup-step.yml',
          `name: Hangup Step
on:
  workflow_dispatch:
jobs:
  wait:
    runs-on: ubuntu-latest
    steps:
      - name: Long step
        run: sleep 120
`,
        );

        // Signals are not deliverable to the service inside a vitest worker, so
        // assert the two halves that make a hangup survivable: the run installs
        // a SIGHUP listener at all, and a hangup drives the interrupted path.
        let hangupListenersDuringRun = 0;
        const hangupTimer = setTimeout(() => {
          hangupListenersDuringRun = process.listenerCount(HANGUP_SIGNAL);
          service.interrupt(HANGUP_SIGNAL);
        }, INTERRUPT_DELAY_MS);

        try {
          const result = await service.run({ workflowPath });
          expect(hangupListenersDuringRun).toBeGreaterThan(0);
          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain(INTERRUPT_MESSAGE);
        } finally {
          clearTimeout(hangupTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should return exit code 130 when interrupted during a ready-check wait',
      async () => {
        const workflowPath = createTempWorkflow(
          'interrupt-ready-check.yml',
          `name: Interrupt Ready Check
on:
  workflow_dispatch:
pre:
  services:
    - name: waiting-service
      run: sleep 30
      ready-check: false
      ready-timeout: 30
jobs:
  noop:
    runs-on: ubuntu-latest
    steps:
      - name: Never reached
        run: echo "unreachable"
`,
        );

        const interruptTimer = setTimeout(() => {
          service.interrupt(INTERRUPT_SIGNAL);
        }, INTERRUPT_DELAY_MS);

        try {
          const result = await service.run({ workflowPath });
          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain(INTERRUPT_MESSAGE);
        } finally {
          clearTimeout(interruptTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('checkout isolation', () => {
    it('refuses a removed worktree block before any job runs', async () => {
      const result = service.run({
        workflowPath: resolve(FIXTURES_DIR, 'removed-worktree-block.yml'),
        name: `removed-worktree-${Date.now()}`,
      });

      await expect(result).rejects.toThrow('`worktree:` was removed. Declare `isolation: checkout`');
    }, 30_000);

    it('runs a declared checkout isolation in the launching checkout without creating one', async () => {
      const workspace = 'isolation-tests';
      const name = `isolation-checkout-${Date.now()}`;
      const workflowPath = createTempWorkflow(
        'isolation-checkout.yml',
        `name: Isolation Checkout
on:
  workflow_dispatch:
isolation: checkout
jobs:
  build:
    steps:
      - run: echo "isolated-run-done"
`,
      );

      try {
        const result = await service.run({ workflowPath, name, workspace });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('isolated-run-done');
        const registry = new WorkflowRegistryService(createRuntime());
        const record = await registry.readRunByKey(workspace, 'completed', name);
        expect(record.worktreePath).toBeUndefined();
        expect(record.worktreeBranch).toBeUndefined();
      } finally {
        await cleanupRegistryRun(workspace, name);
      }
    }, 30_000);
  });

  describe('fix.md restart-from', () => {
    it(
      'should let workflow-defined repair triage stop a pending repair',
      async () => {
        const workspace = 'terminal-fix-tests';
        const runKey = `terminal-fix-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'terminal-fix.yml',
          `name: Terminal Fix
on:
  workflow_dispatch:
repair:
  description: Check whether the pending repair can proceed.
  runs-on: ubuntu-latest
  system-prompt: Workflow-defined repair triage prompt.
  steps:
    - name: Stop for unmet dependencies
      run: |
        case "$JOB_SYSTEM_PROMPT" in
          *"Workflow-defined repair triage prompt."*) ;;
          *) exit 1 ;;
        esac
        case "$JOB_SYSTEM_PROMPT" in
          *"Original dependency check failed."*) ;;
          *) exit 1 ;;
        esac
        printf '%s\\n' '---' 'status: stop' '---' 'Required dependency is unavailable.' > "$WORKFLOW_RUN_DIR/fix.md"
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Request repair
        run: |
          printf '%s\\n' '---' 'restart-from: development' '---' 'Original dependency check failed.' > "$WORKFLOW_RUN_DIR/fix.md"
  verification:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Must not run
        run: echo "verification-ran"
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({ workflowPath, name: runKey, workspace });

          expect(result.exitCode).toBe(1);
          expect(result.output).toContain('Job "repair-triage" completed');
          expect(result.output).toContain('Terminal fix requested after "repair-triage" with status "stop".');
          expect(result.output).not.toContain('job verification');

          const registry = new WorkflowRegistryService(createRuntime());
          const record = await registry.readRunByKey(workspace, 'error', runKey);
          expect(record).toMatchObject({
            failedJob: 'repair-triage',
            outcome: 'failed',
          });
          expect(existsSync(resolve(await runDirectory(workspace, runKey), 'fix.md'))).toBe(true);
          // Triage is in the progress log like any phase, so a reader does not see it running forever.
          const triageJob = (await readRunProgress(workspace, runKey))
            .filter((event) => event.type === 'job' && event.job === 'repair-triage')
            .map((event) => event.status);
          expect(triageJob).toEqual(['running', 'completed']);

          const recovery = new RecoverWorkflowService(
            createRuntime(),
            registry,
            new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
          );
          await expect(recovery.recover({ runKey, workspace })).rejects.toThrow(
            'has a terminal fix request and cannot be recovered',
          );
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should route an unauthorized terminal stop through the normal repair loop',
      async () => {
        const workspace = 'unauthorized-terminal-fix-tests';
        const runKey = `unauthorized-terminal-fix-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'unauthorized-terminal-fix.yml',
          `name: Unauthorized Terminal Fix
env:
  FIX_LOOP_MAX_CYCLES: 1
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Request repair once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/repair-requested" ]; then
            touch "$WORKFLOW_RUN_DIR/repair-requested"
            printf '%s\\n' '---' 'status: stop' 'restart-from: development' '---' 'Add missing integration coverage.' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({ workflowPath, name: runKey, workspace });

          expect(result.exitCode).toBe(0);
          expect(result.output).toContain(
            'Ignored unauthorized terminal stop after "development"; processing fix.md as a repair.',
          );
          expect(result.output).toContain('Restarting from job "development"');
          expect(result.output).not.toContain('Terminal fix requested after "development" with status "stop".');

          const registry = new WorkflowRegistryService(createRuntime());
          const record = await registry.readRunByKey(workspace, 'completed', runKey);
          expect(record).toMatchObject({
            outcome: 'success',
          });
          expect(existsSync(resolve(await runDirectory(workspace, runKey), 'fix.md'))).toBe(false);
          expect(existsSync(resolve(await runDirectory(workspace, runKey), 'issues', '001', 'issue.md'))).toBe(true);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should inject the fix and authorize terminal stop in a fallback repair job',
      async () => {
        const workspace = 'fallback-terminal-fix-tests';
        const runKey = `fallback-terminal-fix-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'fallback-terminal-fix.yml',
          `name: Fallback Terminal Fix
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Repair or request repair
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/repair-requested" ]; then
            touch "$WORKFLOW_RUN_DIR/repair-requested"
            printf '%s\\n' '---' 'restart-from: development' '---' 'Install the unavailable external SDK.' > "$WORKFLOW_RUN_DIR/fix.md"
          else
            case "$JOB_SYSTEM_PROMPT" in
              *"Install the unavailable external SDK."*"status: stop"*) ;;
              *) exit 1 ;;
            esac
            printf '%s\\n' '---' 'status: stop' '---' 'The external SDK cannot be installed.' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({ workflowPath, name: runKey, workspace });

          expect(result.exitCode).toBe(1);
          expect(result.output).toContain('Restarting from job "development"');
          expect(result.output).toContain('Terminal fix requested after "development" with status "stop".');

          const registry = new WorkflowRegistryService(createRuntime());
          const record = await registry.readRunByKey(workspace, 'error', runKey);
          expect(record).toMatchObject({
            failedJob: 'development',
            outcome: 'failed',
          });

          const recovery = new RecoverWorkflowService(
            createRuntime(),
            registry,
            new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
          );
          await expect(recovery.recover({ runKey, workspace })).rejects.toThrow(
            'has a terminal fix request and cannot be recovered',
          );
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should select the first matching job key from fix content without case sensitivity',
      async () => {
        const workflowPath = createTempWorkflow(
          'fix-best-match.yml',
          `name: Fix Best Match
env:
  FIX_LOOP_MAX_CYCLES: 1
on:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: echo "build-ran"
  build-assets:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - name: Build assets
        run: echo "build-assets-ran"
  development:
    needs: build-assets
    runs-on: ubuntu-latest
    steps:
      - name: Develop
        run: echo "development-ran"
  verify:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Write fix once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' 'The BUILD-ASSETS job must regenerate its output.' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );

        const result = await service.run({ workflowPath });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('Restarting from job "build-assets"');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should restart from the job specified in fix.md restart-from frontmatter',
      async () => {
        const workflowPath = createTempWorkflow(
          FIX_WORKFLOW_FILE,
          `name: ${FIX_WORKFLOW_NAME}
on:
  workflow_dispatch:
jobs:
  build:
    description: ${JOB_DESCRIPTION_LOG}
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: echo "build-done"
  check:
    description: Run checks
    runs-on: ubuntu-latest
    needs: build
    steps:
      - name: Write fix
        run: |
          mkdir -p "$WORKFLOW_RUN_DIR"
          printf '%s\\n' '---' 'restart-from: check' '---' 'Re-run checks' > "$WORKFLOW_RUN_DIR/fix.md"
  verify:
    runs-on: ubuntu-latest
    needs: check
    steps:
      - name: Verify
        run: echo "verify-done"
`,
        );

        const result = await service.run({ workflowPath });

        expect(result.output).toContain(FIX_DETECTED_LOG);
        expect(result.output).toContain(`${FIX_RESTART_FROM_LOG} "check"`);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should append only the active repair reference to context',
      async () => {
        const workflowPath = createTempWorkflow(
          'fix-request-append-prompt.yml',
          `name: Fix Request Append Prompt
env:
  CONTEXT_FILE: .workflow/context.md
  WORKFLOW_FIX_REQUEST_APPEND_PROMPT: |
    Triage the failure before editing.
    Confirm the restart target is still correct.
on:
  user_prompt: {}
jobs:
  repair:
    runs-on: ubuntu-latest
    steps:
      - name: Print context
        run: cat "$WORKFLOW_CONTEXT"
  check:
    runs-on: ubuntu-latest
    needs: repair
    steps:
      - name: Write fix once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' '---' 'restart-from: repair' '---' 'Re-run checks' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );

        const result = await service.run({ workflowPath, prompt: 'Original task prompt' });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('Original task prompt');
        expect(result.output).toContain('## Repair 001 (cycle 1)');
        expect(result.output).toContain('- Issue: issues/001/issue.md');
        expect(result.output).not.toContain('Re-run checks');
        expect(result.output).not.toContain('Additional Fix Instructions');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should archive and reject an invalid fallback that routes after the emitter',
      async () => {
        const workflowPath = createTempWorkflow(
          'fix-invalid-restart.yml',
          `name: Fix Invalid Restart
on:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Write bad fix
        run: |
          mkdir -p "$WORKFLOW_RUN_DIR"
          printf '%s\\n' '---' 'restart-from: nonexistent-job' '---' 'Fix something' > "$WORKFLOW_RUN_DIR/fix.md"
  verify:
    runs-on: ubuntu-latest
    needs: build
    steps:
      - name: Verify
        run: echo "verify"
`,
        );

        const result = await service.run({ workflowPath });

        expect(result.exitCode).toBe(1);
        expect(result.output).toContain('routing used unknown fallback to "verify"');
        expect(result.output).toContain('restart target "nonexistent-job" is not in the workflow job order');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should reject an unknown target that falls back to the emitting job without starting a fix loop',
      async () => {
        const workflowPath = createTempWorkflow(
          'fix-invalid-current-job-fallback.yml',
          `name: Fix Invalid Current Job Fallback
on:
  workflow_dispatch:
jobs:
  context-intake:
    runs-on: ubuntu-latest
    steps:
      - name: Write downstream fix
        run: |
          mkdir -p "$WORKFLOW_RUN_DIR"
          printf '%s\\n' '---' 'restart-from: development' '---' 'Implement downstream' > "$WORKFLOW_RUN_DIR/fix.md"
`,
        );

        const result = await service.run({ workflowPath });

        expect(result.exitCode).toBe(1);
        expect(result.output).toContain('fix.md detected after "context-intake" (cycle 1/');
        expect(result.output).toContain('routing used unknown fallback to "context-intake"');
        expect(result.output).toContain('restart target "development" is not in the workflow job order');
        expect(result.output).not.toContain('Fix loop limit reached');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should honor workflow env override for fix loop max cycles',
      async () => {
        const workspace = 'repair-limit-tests';
        const runKey = `repair-limit-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'fix-loop-max-cycles.yml',
          `name: Fix Loop Max Cycles
env:
  FIX_LOOP_MAX_CYCLES: 1
on:
  workflow_dispatch:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Write recurring fix
        run: |
          count=0
          if [ -f "$WORKFLOW_RUN_DIR/count" ]; then count=$(cat "$WORKFLOW_RUN_DIR/count"); fi
          count=$((count + 1))
          printf '%s' "$count" > "$WORKFLOW_RUN_DIR/count"
          if [ "$count" -le 2 ]; then
            printf '%s\\n' '---' 'restart-from: check' '---' "Repair round $count" > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        const result = await service.run({ workflowPath, name: runKey, workspace });

        expect(result.exitCode).toBe(1);
        expect(result.output).toContain('fix.md detected after "check" (cycle 1/1)');
        expect(result.output).toContain('Fix loop limit reached (1 cycles). Aborting.');
        // The tool output carries the owner's next step, not only the stored record.
        expect(result.output).toContain('Giving budget back needs the person');
        const registry = new WorkflowRegistryService(createRuntime());
        const failedRecord = await registry.readRunByKey(workspace, 'error', runKey);
        expect(failedRecord).toMatchObject({ activeRepairId: '002', fixLoopCycle: 2 });
        expect((await registry.readRunRepair(workspace, 'error', runKey, '001')).status).toBe('superseded');
        expect((await registry.readRunRepair(workspace, 'error', runKey, '002')).status).toBe('pending');

        const recovery = new RecoverWorkflowService(
          createRuntime(),
          registry,
          new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
        );
        const recovered = await recovery.recover({ runKey, workspace });
        expect(recovered.exitCode).toBe(0);
        const completedRecord = await registry.readRunByKey(workspace, 'completed', runKey);
        expect(completedRecord.activeRepairId).toBeUndefined();
        expect((await registry.readRunRepair(workspace, 'completed', runKey, '002')).status).toBe('resolved');

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should resume the fix loop count from run.json when recovering in the same process',
      async () => {
        const workspace = 'repair-limit-tests';
        const runKey = `repair-resume-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'fix-loop-resume.yml',
          `name: Fix Loop Resume
env:
  FIX_LOOP_MAX_CYCLES: 1
on:
  workflow_dispatch:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Always ask for a repair
        run: |
          printf '%s\\n' '---' 'restart-from: check' '---' 'Repair again' > "$WORKFLOW_RUN_DIR/fix.md"
`,
        );
        await cleanupRegistryRun(workspace, runKey);
        const registry = new WorkflowRegistryService(createRuntime());
        const service = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry });
        const recovery = new RecoverWorkflowService(createRuntime(), registry, service);

        expect((await service.run({ workflowPath, name: runKey, workspace })).exitCode).toBe(1);
        expect((await registry.readRunByKey(workspace, 'error', runKey)).fixLoopCycle).toBe(2);

        // The spent budget survives a recovery: the next fix.md is cycle 3, over the limit.
        const unedited = await recovery.recover({ runKey, workspace });
        expect(unedited.exitCode).toBe(1);
        expect(unedited.output).toContain('(cycle 3/1)');
        expect(unedited.output).not.toContain('(cycle 1/1)');

        // Lowering the stored fixLoopCycle gives the budget back to the recovered run.
        const record = await registry.readRunByKey(workspace, 'error', runKey);
        await rewriteRecord(registry, record, { fixLoopCycle: undefined });
        const edited = await recovery.recover({ runKey, workspace });
        expect(edited.output).toContain('(cycle 1/1)');

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should give the fix loop budget back to a recovery after a Help repair lowers it',
      async () => {
        const workspace = 'repair-limit-tests';
        const runKey = `help-repair-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'fix-loop-help-repair.yml',
          `name: Fix Loop Help Repair
env:
  FIX_LOOP_MAX_CYCLES: 1
on:
  workflow_dispatch:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Always ask for a repair
        run: |
          printf '%s\\n' '---' 'restart-from: check' '---' 'Repair again' > "$WORKFLOW_RUN_DIR/fix.md"
`,
        );
        await cleanupRegistryRun(workspace, runKey);
        const registry = new WorkflowRegistryService(createRuntime());
        const service = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry });
        const recovery = new RecoverWorkflowService(createRuntime(), registry, service);

        expect((await service.run({ workflowPath, name: runKey, workspace })).exitCode).toBe(1);
        const [state] = await registry.inspectRunState(workspace, runKey);
        const repaired = await registry.helpRepairRunState({
          workspace,
          runKey,
          stage: 'error',
          revision: state!.revision,
          reason: 'person gave the budget back',
          fixLoopCycle: 0,
        });
        expect(repaired.record).not.toHaveProperty('fixLoopCycle');
        const recovered = await recovery.recover({ runKey, workspace });
        expect(recovered.output).toContain('(cycle 1/1)');

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should recover the saved definition, adopting an edit only in Help mode',
      async () => {
        const workspace = 'definition-gate-tests';
        const allow = resolve(tempDir, `definition-edit-${Date.now()}-allow`);
        const definition = (firstOutput: string) => `name: Definition Edit
on:
  workflow_dispatch:
jobs:
  first:
    runs-on: ubuntu-latest
    steps:
      - name: First
        run: echo "${firstOutput}"
  second:
    needs: first
    runs-on: ubuntu-latest
    steps:
      - name: Second
        run: test -f "${allow}"
`;
        const registry = new WorkflowRegistryService(createRuntime());
        const service = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry });
        let help = false;
        // The workflow files live in tempDir, so recovery runs there: a file outside its checkout keeps the saved copy.
        const checkout = { ...createRuntime(), cwd: tempDir };
        let recovery = new RecoverWorkflowService(checkout, registry, service, undefined, undefined, {
          helpActive: () => help,
        });
        /** Fails a fresh run at `second`, changes its file, then recovers it with `allow` present. */
        const recoverAfter = async (change: (workflowPath: string) => void) => {
          const runKey = `definition-edit-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          const workflowPath = createTempWorkflow(`${runKey}.yml`, definition('first-v1'));
          await cleanupRegistryRun(workspace, runKey);
          rmSync(allow, { force: true });
          expect((await service.run({ workflowPath, name: runKey, workspace })).exitCode).toBe(1);
          const failed = await registry.readRunByKey(workspace, 'error', runKey);
          expect(failed.failedJob).toBe('second');
          change(workflowPath);
          writeFileSync(allow, '');
          expect((await recovery.recover({ runKey, workspace })).exitCode).toBe(0);
          const completed = await registry.readRunByKey(workspace, 'completed', runKey);
          await cleanupRegistryRun(workspace, runKey);
          return {
            before: failed.configuration?.revision,
            after: completed.configuration?.revision,
            recoveries: completed.recoveries,
          };
        };

        // Help off: an edit neither stops the recovery nor runs; the saved definition does.
        const edited = await recoverAfter((path) => writeFileSync(path, definition('first-v2')));
        expect(edited.after).toMatch(/^[a-f0-9]{64}$/);
        expect(edited.after).toBe(edited.before);

        // A deleted file (or stored workflow) is no obstacle either.
        const deleted = await recoverAfter((path) => rmSync(path));
        expect(deleted.after).toBe(deleted.before);

        // Help on: the recovery adopts the edit and the approved revision moves forward.
        help = true;
        const adopted = await recoverAfter((path) => writeFileSync(path, definition('first-v2')));
        expect(adopted.after).toMatch(/^[a-f0-9]{64}$/);
        expect(adopted.after).not.toBe(adopted.before);
        // Neither recovery so far was the owner's choice, so neither is counted.
        expect(adopted.recoveries).toBeUndefined();

        // Help off, chosen by the owner: a roleless run adopts the edit and spends one recovery.
        help = false;
        recovery = new RecoverWorkflowService(checkout, registry, service, undefined, undefined, {
          helpActive: () => help,
          byOwner: true,
        });
        const owned = await recoverAfter((path) => writeFileSync(path, definition('first-v3')));
        expect(owned.after).not.toBe(owned.before);
        expect(owned.recoveries).toBe(1);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should judge an edited prerequisite by the edit-check setting and always refuse a missing restart job',
      async () => {
        const workspace = 'recovery-edit-check-tests';
        const allow = resolve(tempDir, `edit-check-${Date.now()}-allow`);
        const prepMarker = resolve(tempDir, `edit-check-${Date.now()}-prep`);
        const job = (name: string, needs?: string, run = `echo ${name}`) =>
          `  ${name}:\n${needs ? `    needs: ${needs}\n` : ''}    runs-on: ubuntu-latest\n    steps:\n      - name: ${name}\n        run: ${run}\n`;
        const head = 'name: Edit Check\non:\n  workflow_dispatch:\njobs:\n';
        const original = `${head}${job('first')}${job('second', 'first', `test -f "${allow}"`)}`;
        // A new job before the restart point, which the recovery would skip.
        const addedPrerequisite = `${head}${job('first')}${job('prep', 'first', `touch "${prepMarker}"`)}${job('second', 'prep', `test -f "${allow}"`)}`;
        const addedAfter = `${original}${job('third', 'second')}`;
        const renamed = original.replace('  second:', '  verify:');
        const lines: string[] = [];
        const logger = { info: (line: string) => void lines.push(line), error: () => {}, warn: () => {} };
        const registry = new WorkflowRegistryService(createRuntime());
        const service = new RunWorkflowService(logger, { runtime: createRuntime(), registry });
        let checkEdits = true;
        const runtime = {
          ...createRuntime(),
          cwd: tempDir,
          recoverySettings: () => ({
            shared: true,
            files: () => ({ host: 'host.yaml' }),
            policy: async () => ({ checkEdits, source: 'host' as const }),
            refresh: async () => ({ refreshed: 0, failed: [] }),
          }),
        };
        const recovery = new RecoverWorkflowService(runtime, registry, service, undefined, undefined, {
          byOwner: true,
        });
        /** Fails a fresh run at `second`, edits its file, then recovers it with `allow` present. */
        const recoverAfter = async (edited: string, between?: string) => {
          const runKey = `edit-check-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          const workflowPath = createTempWorkflow(`${runKey}.yml`, original);
          await cleanupRegistryRun(workspace, runKey);
          rmSync(allow, { force: true });
          rmSync(prepMarker, { force: true });
          expect((await service.run({ workflowPath, name: runKey, workspace })).exitCode).toBe(1);
          const failed = await registry.readRunByKey(workspace, 'error', runKey);
          writeFileSync(workflowPath, edited);
          writeFileSync(allow, '');
          const prepare = service.prepareAllocation.bind(service);
          const spy = between
            ? vi.spyOn(service, 'prepareAllocation').mockImplementation(async (input) => {
                const admitted = await prepare(input);
                writeFileSync(workflowPath, between);
                return admitted;
              })
            : undefined;
          lines.length = 0;
          try {
            const result = await recovery.recover({ runKey, workspace });
            return { result, failed, refused: undefined, prepRan: existsSync(prepMarker) };
          } catch (error) {
            const still = await registry.readRunByKey(workspace, 'error', runKey);
            // Nothing ran and nothing was spent: the failed generation is untouched.
            expect(still.runId).toBe(failed.runId);
            expect(still.recoveries).toBe(failed.recoveries);
            return { result: undefined, failed, refused: (error as Error).message, prepRan: existsSync(prepMarker) };
          } finally {
            spy?.mockRestore();
            await cleanupRegistryRun(workspace, runKey);
          }
        };

        // Check on: a new prerequisite before the restart job is refused.
        const checked = await recoverAfter(addedPrerequisite);
        expect(checked.refused).toContain('Edit checks are on. The edit changes jobs before "second": prep.');
        expect(checked.prepRan).toBe(false);
        // An edit from the restart job on is fine with the check on.
        expect((await recoverAfter(addedAfter)).result?.exitCode).toBe(0);
        // The restart job must exist whatever the setting.
        expect((await recoverAfter(renamed)).refused).toBe(
          'The edited workflow has no recovery job "second". Nothing ran and no recovery was spent.',
        );
        // An edit that lands after the preflight is caught again before the run registers.
        expect((await recoverAfter(original, addedPrerequisite)).refused).toContain('Edit checks are on.');

        // Check off: the edit is adopted from the restart job, and the skipped job is named.
        checkEdits = false;
        const unchecked = await recoverAfter(addedPrerequisite);
        expect(unchecked.result?.exitCode).toBe(0);
        expect(unchecked.prepRan).toBe(false);
        expect(lines.join('\n')).toContain(
          'Recovered using the edited workflow. Edit checks are off; jobs before "second" were not rerun: prep.',
        );
        expect((await recoverAfter(renamed)).refused).toContain('has no recovery job "second"');

        // A run with an active repair keeps its definition in either mode; an unchanged file still passes.
        const runKey = `edit-check-repair-${Date.now()}`;
        const workflowPath = createTempWorkflow(`${runKey}.yml`, original);
        rmSync(allow, { force: true });
        expect((await service.run({ workflowPath, name: runKey, workspace })).exitCode).toBe(1);
        const failed = await registry.readRunByKey(workspace, 'error', runKey);
        await cleanupRegistryRun(workspace, runKey);
        const repairing = {
          workflowPath,
          recovery: {
            runKey,
            startJob: 'second',
            activeRepairId: 'repair-1',
            adoptDefinition: true,
            approvedRevision: failed.configuration?.revision,
            definition: failed.configuration?.workflow as never,
            editPolicy: { checkEdits: false, source: 'host' as const },
          },
        };
        await expect(service.prepareAllocation(repairing)).resolves.toBeUndefined();
        writeFileSync(workflowPath, addedAfter);
        await expect(service.prepareAllocation(repairing)).rejects.toThrow(
          'Cannot adopt this edit while the run has an active repair. Nothing ran and no recovery was spent.',
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should expose one active repair across its scoped jobs and clear it after verification',
      async () => {
        const workspace = 'repair-scope-tests';
        const runKey = `repair-scope-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'repair-scope.yml',
          `name: Repair Scope
env:
  CONTEXT_FILE: .workflow/context.md
on:
  user_prompt: {}
jobs:
  repair:
    runs-on: ubuntu-latest
    steps:
      - name: Apply repair
        run: |
          if [ -n "$WORKFLOW_ACTIVE_REPAIR_ID" ]; then
            printf '%s\\n' "$WORKFLOW_ACTIVE_REPAIR_ID" "$WORKFLOW_ACTIVE_REPAIR_FILE" "$WORKFLOW_ACTIVE_ISSUE_FILE" > "$WORKFLOW_RUN_DIR/active-repair-env"
            cat "$WORKFLOW_ACTIVE_ISSUE_FILE" > "$WORKFLOW_RUN_DIR/active-issue-copy"
          fi
          touch "$WORKFLOW_RUN_DIR/repaired-artifact"
  verify:
    needs: repair
    runs-on: ubuntu-latest
    steps:
      - name: Verify once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' '---' 'restart-from: repair' '---' 'Regenerate the artifact.' > "$WORKFLOW_RUN_DIR/fix.md"
          else
            test -f "$WORKFLOW_RUN_DIR/repaired-artifact"
            test "$WORKFLOW_ACTIVE_REPAIR_ID" = "001"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        const result = await service.run({
          name: runKey,
          prompt: 'Repair scope test',
          workflowPath,
          workspace,
        });

        expect(result.exitCode).toBe(0);
        const runDir = await runDirectory(workspace, runKey);
        const record = await readRecord(workspace, 'completed', runKey);
        const repair = JSON.parse(readFileSync(resolve(runDir, 'issues', '001', 'repair.json'), 'utf-8'));
        const issue = readFileSync(resolve(runDir, 'issues', '001', 'issue.md'), 'utf-8');
        const context = readFileSync(resolve(runDir, 'context.md'), 'utf-8');

        expect(record.activeRepairId).toBeUndefined();
        expect(repair.status).toBe('resolved');
        expect(repair.scopeJobs).toEqual(['repair', 'verify']);
        expect(repair.jobs.map((job: { status: string }) => job.status)).toEqual(['completed', 'completed']);
        expect(issue).toBe('---\nrestart-from: repair\n---\nRegenerate the artifact.\n');
        expect(readFileSync(resolve(runDir, 'active-issue-copy'), 'utf-8')).toBe(issue);
        expect(context).toContain('## Repair 001 (cycle 1)');
        expect(context).not.toContain('Regenerate the artifact.');
        expect(existsSync(resolve(runDir, 'fix.md'))).toBe(false);

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should allow workflows to disable root fix-loop recycling',
      async () => {
        const workflowPath = createTempWorkflow(
          'fix-loop-disabled.yml',
          `name: Fix Loop Disabled
env:
  WORKFLOW_FIX_LOOP_DISABLED: 'true'
on:
  workflow_dispatch:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Write terminal fix artifact
        run: |
          mkdir -p "$WORKFLOW_RUN_DIR"
          printf '%s\\n' '---' 'restart-from: check' '---' 'Child workflows own this artifact.' > "$WORKFLOW_RUN_DIR/fix.md"
`,
        );
        const runKey = 'fix-loop-disabled-test';
        await cleanupRegistryRun('default', runKey);

        const result = await service.run({ workflowPath, name: runKey });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('fix-loop disabled by WORKFLOW_FIX_LOOP_DISABLED');
        expect(result.output).not.toContain(FIX_DETECTED_LOG);
        expect(existsSync(resolve(await runDirectory('default', runKey), 'fix.md'))).toBe(true);

        await cleanupRegistryRun('default', runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should include previous job descriptions in workflow structure prompt',
      async () => {
        const workflowPath = createTempWorkflow(
          'job-description.yml',
          `name: Job Description Test
on:
  workflow_dispatch:
jobs:
  build:
    description: ${JOB_DESCRIPTION_LOG}
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: echo "build-done"
  dev:
    runs-on: ubuntu-latest
    needs: build
    steps:
      - name: Print prompt
        run: echo "$JOB_SYSTEM_PROMPT"
`,
        );

        const result = await service.run({ workflowPath });

        expect(result.exitCode).toBe(0);
        expect(result.output).toContain(JOB_DESCRIPTION_LOG);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('proceed.md forward jump', () => {
    function readRunLines(runDir: string, name: string): string[] {
      const path = resolve(runDir, name);
      return existsSync(path) ? readFileSync(path, 'utf-8').trim().split('\n').filter(Boolean) : [];
    }

    it(
      'should jump straight back to the job that raised the fix and skip the jobs between',
      async () => {
        const workspace = 'proceed-tests';
        const runKey = `proceed-to-verifier-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'proceed-to-verifier.yml',
          `name: Proceed To Verifier
env:
  CONTEXT_FILE: .workflow/context.md
on:
  user_prompt: {}
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Apply the fix and jump ahead
        run: |
          echo "ran" >> "$WORKFLOW_RUN_DIR/development-runs"
          if [ -n "$WORKFLOW_ACTIVE_REPAIR_ID" ]; then
            printf '%s\\n' '---' 'proceed-to: verification' '---' 'Fix applied; integration is unaffected.' > "$WORKFLOW_RUN_DIR/proceed.md"
          fi
  integration:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Record the run
        run: echo "ran" >> "$WORKFLOW_RUN_DIR/integration-runs"
  verification:
    needs: integration
    runs-on: ubuntu-latest
    steps:
      - name: Verify once
        run: |
          echo "ran" >> "$WORKFLOW_RUN_DIR/verification-runs"
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' '---' 'restart-from: development' '---' 'Rework the development output.' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({
            name: runKey,
            prompt: 'Proceed forward test',
            workflowPath,
            workspace,
          });

          expect(result.exitCode).toBe(0);
          expect(result.output).toContain('Proceeding to job "verification" (skipped: integration)');

          const runDir = await runDirectory(workspace, runKey);
          expect(readRunLines(runDir, 'development-runs')).toHaveLength(2);
          expect(readRunLines(runDir, 'verification-runs')).toHaveLength(2);
          // The whole point: the repair replayed without re-running integration.
          expect(readRunLines(runDir, 'integration-runs')).toHaveLength(1);
          expect(existsSync(resolve(runDir, 'proceed.md'))).toBe(false);

          const repair = JSON.parse(readFileSync(resolve(runDir, 'issues', '001', 'repair.json'), 'utf-8'));
          expect(repair.status).toBe('resolved');
          expect(repair.jobs.map((job: { status: string }) => job.status)).toEqual([
            'completed',
            'skipped',
            'completed',
          ]);

          const progress = await readRunProgress(workspace, runKey);
          expect(progress).toContainEqual(
            expect.objectContaining({ job: 'integration', status: 'skipped', type: 'job' }),
          );

          const context = readFileSync(resolve(runDir, 'context.md'), 'utf-8');
          expect(context.startsWith('Proceed forward test')).toBe(true);
          expect(context).toContain('- Proceeded: "development" -> "verification" (repair 001, skipped: integration)');
          expect(context).toContain('- Status: resolved');

          const record = await new WorkflowRegistryService(createRuntime()).readRunByKey(
            workspace,
            'completed',
            runKey,
          );
          expect(record.activeRepairId).toBeUndefined();
          // The record is the authority; context.md is only rendered from it.
          expect(record.prompt).toBe('Proceed forward test');
          expect(record.proceeds).toEqual([
            { repairId: '001', from: 'development', to: 'verification', skipped: ['integration'] },
          ]);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should jump to a mid-scope job and still run everything from there to the verifier',
      async () => {
        const workspace = 'proceed-tests';
        const runKey = `proceed-to-midscope-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'proceed-to-midscope.yml',
          `name: Proceed To Mid Scope
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Apply the fix and jump to integration
        run: |
          if [ -n "$WORKFLOW_ACTIVE_REPAIR_ID" ]; then
            printf '%s\\n' '---' 'proceed-to: integration' '---' 'Lint has nothing to redo.' > "$WORKFLOW_RUN_DIR/proceed.md"
          fi
  lint:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Record the run
        run: echo "ran" >> "$WORKFLOW_RUN_DIR/lint-runs"
  integration:
    needs: lint
    runs-on: ubuntu-latest
    steps:
      - name: Record the run
        run: echo "ran" >> "$WORKFLOW_RUN_DIR/integration-runs"
  verification:
    needs: integration
    runs-on: ubuntu-latest
    steps:
      - name: Verify once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' '---' 'restart-from: development' '---' 'Rework the development output.' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({ workflowPath, name: runKey, workspace });

          expect(result.exitCode).toBe(0);
          expect(result.output).toContain('Proceeding to job "integration" (skipped: lint)');

          const runDir = await runDirectory(workspace, runKey);
          expect(readRunLines(runDir, 'lint-runs')).toHaveLength(1);
          expect(readRunLines(runDir, 'integration-runs')).toHaveLength(2);

          const repair = JSON.parse(readFileSync(resolve(runDir, 'issues', '001', 'repair.json'), 'utf-8'));
          expect(repair.jobs.map((job: { jobName: string; status: string }) => [job.jobName, job.status])).toEqual([
            ['development', 'completed'],
            ['lint', 'skipped'],
            ['integration', 'completed'],
            ['verification', 'completed'],
          ]);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should ignore proceed.md when no repair is active',
      async () => {
        const workspace = 'proceed-tests';
        const runKey = `proceed-no-repair-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'proceed-no-repair.yml',
          `name: Proceed Without Repair
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Ask to skip ahead
        run: |
          printf '%s\\n' '---' 'proceed-to: verification' '---' 'Nothing to do here.' > "$WORKFLOW_RUN_DIR/proceed.md"
  verification:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Verify
        run: echo "verification-ran"
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({ workflowPath, name: runKey, workspace });

          expect(result.exitCode).toBe(0);
          expect(result.output).toContain(
            'Ignored proceed.md after "development": no repair is active for this job. Continuing in job order.',
          );
          expect(result.output).toContain('verification-ran');
          expect(existsSync(resolve(await runDirectory(workspace, runKey), 'proceed.md'))).toBe(false);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should ignore an unknown proceed target and replay the repair scope in order',
      async () => {
        const workspace = 'proceed-tests';
        const runKey = `proceed-unknown-target-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'proceed-unknown-target.yml',
          `name: Proceed Unknown Target
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Ask for a job that does not exist
        run: |
          if [ -n "$WORKFLOW_ACTIVE_REPAIR_ID" ]; then
            printf '%s\\n' '---' 'proceed-to: nonexistent-job' '---' 'Skip ahead please.' > "$WORKFLOW_RUN_DIR/proceed.md"
          fi
  integration:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Record the run
        run: echo "ran" >> "$WORKFLOW_RUN_DIR/integration-runs"
  verification:
    needs: integration
    runs-on: ubuntu-latest
    steps:
      - name: Verify once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' '---' 'restart-from: development' '---' 'Rework the development output.' > "$WORKFLOW_RUN_DIR/fix.md"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({ workflowPath, name: runKey, workspace });

          expect(result.exitCode).toBe(0);
          expect(result.output).toContain(
            'Ignored proceed.md after "development": "nonexistent-job" is not in the workflow job order. Continuing in job order.',
          );

          const runDir = await runDirectory(workspace, runKey);
          // Rejection falls back to a plain replay, so nothing is dropped.
          expect(readRunLines(runDir, 'integration-runs')).toHaveLength(2);
          const repair = JSON.parse(readFileSync(resolve(runDir, 'issues', '001', 'repair.json'), 'utf-8'));
          expect(repair.jobs.map((job: { status: string }) => job.status)).toEqual([
            'completed',
            'completed',
            'completed',
          ]);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should let fix.md take precedence when a job writes both files',
      async () => {
        const workspace = 'proceed-tests';
        const runKey = `proceed-fix-precedence-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'proceed-fix-precedence.yml',
          `name: Proceed Fix Precedence
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Ask for both once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/asked" ]; then
            touch "$WORKFLOW_RUN_DIR/asked"
            printf '%s\\n' '---' 'restart-from: development' '---' 'Redo the development work.' > "$WORKFLOW_RUN_DIR/fix.md"
            printf '%s\\n' '---' 'proceed-to: verification' '---' 'Also skip ahead.' > "$WORKFLOW_RUN_DIR/proceed.md"
          fi
  verification:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Verify
        run: echo "verification-ran"
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const result = await service.run({ workflowPath, name: runKey, workspace });

          expect(result.exitCode).toBe(0);
          expect(result.output).toContain('fix.md detected after "development"');
          expect(result.output).toContain('Ignored proceed.md after "development": fix.md takes precedence.');
          expect(result.output).not.toContain('Proceeding to job');
          expect(existsSync(resolve(await runDirectory(workspace, runKey), 'proceed.md'))).toBe(false);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should recover at the jump target rather than re-running a skipped job',
      async () => {
        const workspace = 'proceed-tests';
        const runKey = `proceed-recovery-${Date.now()}`;
        const workflowPath = createTempWorkflow(
          'proceed-recovery.yml',
          `name: Proceed Recovery
env:
  MAX_RETRIES: 1
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Apply the fix and jump ahead
        run: |
          if [ -n "$WORKFLOW_ACTIVE_REPAIR_ID" ]; then
            printf '%s\\n' '---' 'proceed-to: verification' '---' 'Integration is unaffected.' > "$WORKFLOW_RUN_DIR/proceed.md"
          fi
  integration:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Record the run
        run: echo "ran" >> "$WORKFLOW_RUN_DIR/integration-runs"
  verification:
    needs: integration
    runs-on: ubuntu-latest
    steps:
      - name: Request a fix, then fail once
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' '---' 'restart-from: development' '---' 'Rework the development output.' > "$WORKFLOW_RUN_DIR/fix.md"
          elif [ ! -f "$WORKFLOW_RUN_DIR/failed-once" ]; then
            touch "$WORKFLOW_RUN_DIR/failed-once"
            exit 1
          else
            echo "verification-recovered"
          fi
`,
        );
        await cleanupRegistryRun(workspace, runKey);

        try {
          const failed = await service.run({ workflowPath, name: runKey, workspace });
          expect(failed.exitCode).toBe(1);

          const registry = new WorkflowRegistryService(createRuntime());
          const failedRecord = await registry.readRunByKey(workspace, 'error', runKey);
          expect(failedRecord.failedJob).toBe('verification');
          expect(failedRecord.activeRepairId).toBe('001');

          const recovery = new RecoverWorkflowService(
            createRuntime(),
            registry,
            new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
          );
          const recovered = await recovery.recover({ runKey, workspace });

          expect(recovered.exitCode).toBe(0);
          expect(recovered.output).toContain('verification-recovered');
          // Recovery resumes at the verifier: "integration" was skipped, not pending.
          expect(recovered.output).not.toContain('job integration');

          const runDir = await runDirectory(workspace, runKey);
          expect(readRunLines(runDir, 'integration-runs')).toHaveLength(1);
          expect((await registry.readRunRepair(workspace, 'completed', runKey, '001')).status).toBe('resolved');
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('failed-run recovery', () => {
    it(
      'should leave the failed registry record and workflow files untouched during recovery dry-run',
      async () => {
        const workspace = 'recovery-tests';
        const runKey = `recover-dry-run-${Date.now()}`;
        const sideEffectPath = resolve(tempDir, `${runKey}-side-effect.txt`);
        await cleanupRegistryRun(workspace, runKey);
        rmSync(sideEffectPath, { force: true });

        const workflowPath = createTempWorkflow(
          'recover-dry-run.yml',
          `name: Recover Dry Run
on:
  workflow_dispatch:
jobs:
  check:
    steps:
      - name: Would mutate
        run: echo "mutated" > "${sideEffectPath}"
`,
        );
        const registry = new WorkflowRegistryService(createRuntime());
        const initial = await registry.createRun({
          displayName: runKey,
          dryRun: false,
          workflowPath,
          workspace,
        });
        await registry.finalizeRun(initial, {
          exitCode: 1,
          failedJob: 'check',
          outcome: 'failed',
          stage: 'error',
        });
        const before = await registry.readRunByKey(workspace, 'error', runKey);

        const recovery = new RecoverWorkflowService(
          createRuntime(),
          registry,
          new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
        );
        const progress = vi.spyOn(registry, 'progressFor');
        const dryRun = await recovery.recover({ dryRun: true, runKey, workspace });
        expect(progress).not.toHaveBeenCalledWith(`dry-run-${runKey}`);

        expect(dryRun.exitCode).toBe(0);
        expect(dryRun.output).toContain('Would mutate');
        expect(await registry.readRunByKey(workspace, 'error', runKey)).toEqual(before);
        expect(existsSync(sideEffectPath)).toBe(false);

        await cleanupRegistryRun(workspace, runKey);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should persist the failed job and recover from that job after running pre steps',
      async () => {
        const workspace = 'recovery-tests';
        const runKey = `recover-basic-${Date.now()}`;
        const preMarkerPath = resolve(tempDir, `${runKey}-pre.txt`);
        const failMarkerPath = resolve(tempDir, `${runKey}-fail.txt`);
        await cleanupRegistryRun(workspace, runKey);
        rmSync(preMarkerPath, { force: true });
        rmSync(failMarkerPath, { force: true });

        const workflowPath = createTempWorkflow(
          'recover-basic.yml',
          `name: Recover Basic
env:
  MAX_RETRIES: 1
on:
  workflow_dispatch:
pre:
  steps:
    - name: Mark pre
      run: echo "pre" >> "${preMarkerPath}"
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: echo "build"
  check:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - name: Fail once
        run: |
          if [ -f "${failMarkerPath}" ]; then
            echo "recovered-check"
          else
            echo "failed" > "${failMarkerPath}"
            exit 1
          fi
`,
        );

        const failed = await service.run({ workflowPath, name: runKey, workspace });
        expect(failed.exitCode).toBe(1);

        const registry = new WorkflowRegistryService(createRuntime());
        const failedRecord = await registry.readRunByKey(workspace, 'error', runKey);
        expect(failedRecord.failedJob).toBe('check');

        const recovery = new RecoverWorkflowService(
          createRuntime(),
          registry,
          new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
        );
        const recovered = await recovery.recover({ runKey, workspace });

        expect(recovered.exitCode).toBe(0);
        expect(recovered.output).toContain('recovered-check');
        expect(recovered.output).not.toContain('job build');
        expect(readFileSync(preMarkerPath, 'utf-8').trim().split('\n')).toHaveLength(2);

        await cleanupRegistryRun(workspace, runKey);
        rmSync(preMarkerPath, { force: true });
        rmSync(failMarkerPath, { force: true });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should preserve the original job scope across repeated active repair recovery',
      async () => {
        const workspace = 'recovery-tests';
        const runKey = `recover-repeated-repair-${Date.now()}`;
        const developmentFailurePath = resolve(tempDir, `${runKey}-development-failed.txt`);
        const fidelityFailurePath = resolve(tempDir, `${runKey}-fidelity-failed.txt`);
        await cleanupRegistryRun(workspace, runKey);
        rmSync(developmentFailurePath, { force: true });
        rmSync(fidelityFailurePath, { force: true });

        const workflowPath = createTempWorkflow(
          'recover-repeated-repair.yml',
          `name: Recover Repeated Repair
env:
  MAX_RETRIES: 1
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Develop or fail the first repair attempt
        run: |
          if [ -n "$WORKFLOW_ACTIVE_REPAIR_ID" ] && [ ! -f "${developmentFailurePath}" ]; then
            touch "${developmentFailurePath}"
            exit 1
          fi
          echo "development-recovered"
  ui-fidelity:
    needs: development
    runs-on: ubuntu-latest
    steps:
      - name: Request repair, fail once, then recover
        run: |
          if [ ! -f "$WORKFLOW_RUN_DIR/fix-written" ]; then
            touch "$WORKFLOW_RUN_DIR/fix-written"
            printf '%s\\n' '---' 'restart-from: development' '---' 'Repair UI fidelity.' > "$WORKFLOW_RUN_DIR/fix.md"
          elif [ ! -f "${fidelityFailurePath}" ]; then
            touch "${fidelityFailurePath}"
            exit 1
          else
            echo "ui-fidelity-recovered"
          fi
`,
        );

        try {
          const initial = await service.run({ workflowPath, name: runKey, workspace });
          expect(initial.exitCode).toBe(1);

          const registry = new WorkflowRegistryService(createRuntime());
          const initialRecord = await registry.readRunByKey(workspace, 'error', runKey);
          expect(initialRecord).toMatchObject({
            activeRepairId: '001',
            failedJob: 'development',
          });

          const recovery = new RecoverWorkflowService(
            createRuntime(),
            registry,
            new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
          );
          const firstRecovery = await recovery.recover({ runKey, workspace });
          expect(firstRecovery.exitCode).toBe(1);

          const firstRecoveryRecord = await registry.readRunByKey(workspace, 'error', runKey);
          expect(firstRecoveryRecord).toMatchObject({
            activeRepairId: '001',
            failedJob: 'ui-fidelity',
          });
          expect(firstRecoveryRecord.job).toBeUndefined();

          const secondRecovery = await recovery.recover({ runKey, workspace });
          expect(secondRecovery.exitCode).toBe(0);
          expect(secondRecovery.output).toContain('ui-fidelity-recovered');
          expect(secondRecovery.output).not.toContain('job development');
        } finally {
          await cleanupRegistryRun(workspace, runKey);
          rmSync(developmentFailurePath, { force: true });
          rmSync(fidelityFailurePath, { force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should let recovery runner override a deprecated cliAgent from the failed run',
      async () => {
        const workspace = 'recovery-tests';
        const runKey = `recover-runner-override-${Date.now()}`;
        const failMarkerPath = resolve(tempDir, `${runKey}-fail.txt`);
        await cleanupRegistryRun(workspace, runKey);
        rmSync(failMarkerPath, { force: true });

        const workflowPath = createTempWorkflow(
          'recover-runner-override.yml',
          `name: Recover Runner Override
env:
  MAX_RETRIES: 1
on:
  workflow_dispatch:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Fail once
        run:
          claude-code: |
            if [ -f "${failMarkerPath}" ]; then
              echo "claude-recovered"
            else
              echo "failed" > "${failMarkerPath}"
              exit 1
            fi
          supported: |
            if [ -f "${failMarkerPath}" ]; then
              echo "codex-recovered"
            else
              echo "failed" > "${failMarkerPath}"
              exit 1
            fi
`,
        );

        try {
          const failed = await service.run({
            workflowPath,
            name: runKey,
            workspace,
            runner: 'claude-code',
          });
          expect(failed.exitCode).toBe(1);

          const registry = new WorkflowRegistryService(createRuntime());
          const failedRecord = await registry.readRunByKey(workspace, 'error', runKey);
          expect(failedRecord.cliAgent).toBeUndefined();
          expect(failedRecord.runner).toBe('claude-code');

          const recovery = new RecoverWorkflowService(
            createRuntime(),
            registry,
            new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
          );
          const recovered = await recovery.recover({ runKey, workspace, runner: 'supported' });

          expect(recovered.exitCode).toBe(0);
          expect(recovered.output).toContain('codex-recovered');
          expect(recovered.output).not.toContain('claude-recovered');
        } finally {
          await cleanupRegistryRun(workspace, runKey);
          rmSync(failMarkerPath, { force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should persist the active job when interrupted during a job',
      async () => {
        const workspace = 'recovery-tests';
        const runKey = `recover-interrupted-${Date.now()}`;
        const checkMarkerPath = resolve(tempDir, `${runKey}-check-started.txt`);
        await cleanupRegistryRun(workspace, runKey);
        rmSync(checkMarkerPath, { force: true });

        const workflowPath = createTempWorkflow(
          'recover-interrupted.yml',
          `name: Recover Interrupted
on:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: echo "build"
  check:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - name: Wait
        run: |
          node -e "require('node:fs').writeFileSync(process.env.CHECK_MARKER, 'started')"
          sleep 5
`,
        );

        try {
          const runPromise = service.run({
            workflowPath,
            name: runKey,
            workspace,
            env: { CHECK_MARKER: checkMarkerPath },
          });
          await waitForFile(checkMarkerPath);
          service.interrupt(INTERRUPT_SIGNAL, {
            phase: 'step_execution',
            source: 'failed-job-metadata-test',
          });
          const result = await runPromise;

          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);

          const registry = new WorkflowRegistryService(createRuntime());
          const record = await registry.readRunByKey(workspace, 'error', runKey);
          expect(record.failedJob).toBe('check');
          expect(record.failureReason).toContain('check');
        } finally {
          rmSync(checkMarkerPath, { force: true });
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should recover from terminal fix.md restart-from metadata',
      async () => {
        const workspace = 'recovery-tests';
        const runKey = `recover-terminal-fix-${Date.now()}`;
        const failMarkerPath = resolve(tempDir, `${runKey}-fail.txt`);
        await cleanupRegistryRun(workspace, runKey);
        rmSync(failMarkerPath, { force: true });

        const workflowPath = createTempWorkflow(
          'recover-terminal-fix.yml',
          `name: Recover Terminal Fix
env:
  MAX_RETRIES: 1
on:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build
        run: echo "build-ran"
  repair:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - name: Repair
        run: echo "repair-ran"
  e2e:
    needs: repair
    runs-on: ubuntu-latest
    steps:
      - name: Fail once
        run: |
          if [ -f "${failMarkerPath}" ]; then
            echo "e2e-recovered"
          else
            echo "failed" > "${failMarkerPath}"
            exit 1
          fi
`,
        );

        try {
          const failed = await service.run({ workflowPath, name: runKey, workspace });
          expect(failed.exitCode).toBe(1);

          const registry = new WorkflowRegistryService(createRuntime());
          const failedRecord = await registry.readRunByKey(workspace, 'error', runKey);
          expect(failedRecord.failedJob).toBe('e2e');

          const errorRunDir = await runDirectory(workspace, runKey);
          writeFileSync(
            resolve(errorRunDir, 'fix.md'),
            ['---', 'restart-from: repair', '---', '', 'Repair before rerunning E2E.', ''].join('\n'),
            'utf-8',
          );

          const recovery = new RecoverWorkflowService(
            createRuntime(),
            registry,
            new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
          );
          const recovered = await recovery.recover({ runKey, workspace });

          expect(recovered.exitCode).toBe(0);
          expect(recovered.output).toContain('repair-ran');
          expect(recovered.output).toContain('e2e-recovered');
          expect(recovered.output).not.toContain('job build');
          expect(existsSync(resolve(await runDirectory(workspace, runKey), 'fix.md'))).toBe(false);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
          rmSync(failMarkerPath, { force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should recover a historical unauthorized terminal stop as a normal repair',
      async () => {
        const workspace = 'recovery-tests';
        const runKey = `recover-unauthorized-terminal-fix-${Date.now()}`;
        const failMarkerPath = resolve(tempDir, `${runKey}-fail.txt`);
        await cleanupRegistryRun(workspace, runKey);
        rmSync(failMarkerPath, { force: true });

        const workflowPath = createTempWorkflow(
          'recover-unauthorized-terminal-fix.yml',
          `name: Recover Unauthorized Terminal Fix
env:
  MAX_RETRIES: 1
on:
  workflow_dispatch:
jobs:
  development:
    runs-on: ubuntu-latest
    steps:
      - name: Fail once
        run: |
          if [ -f "${failMarkerPath}" ]; then
            echo "development-recovered"
          else
            echo "failed" > "${failMarkerPath}"
            exit 1
          fi
`,
        );

        try {
          const failed = await service.run({ workflowPath, name: runKey, workspace });
          expect(failed.exitCode).toBe(1);

          const registry = new WorkflowRegistryService(createRuntime());
          const failedRecord = await registry.readRunByKey(workspace, 'error', runKey);
          expect(failedRecord.failedJob).toBe('development');

          const errorRunDir = await runDirectory(workspace, runKey);
          writeFileSync(
            resolve(errorRunDir, 'fix.md'),
            [
              '---',
              'status: stop',
              'restart-from: development',
              '---',
              '',
              'Add missing integration coverage.',
              '',
            ].join('\n'),
            'utf-8',
          );

          const recovery = new RecoverWorkflowService(
            createRuntime(),
            registry,
            new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
          );
          const recovered = await recovery.recover({ runKey, workspace });

          expect(recovered.exitCode).toBe(0);
          expect(recovered.output).toContain('development-recovered');
        } finally {
          await cleanupRegistryRun(workspace, runKey);
          rmSync(failMarkerPath, { force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it('refuses to recover a run recorded in an engine-owned worktree', async () => {
      const workspace = 'recovery-legacy-worktree-tests';
      const runKey = `legacy-worktree-${Date.now()}`;
      await cleanupRegistryRun(workspace, runKey);

      const workflowPath = createTempWorkflow(
        'recover-legacy-worktree.yml',
        `name: Recover Legacy Worktree
on:
  workflow_dispatch:
jobs:
  check:
    steps:
      - name: Fail
        run: exit 1
`,
      );

      try {
        const failed = await service.run({ workflowPath, name: runKey, workspace });
        expect(failed.exitCode).toBe(1);

        const registry = new WorkflowRegistryService(createRuntime());
        await rewriteRecord(registry, await registry.readRunByKey(workspace, 'error', runKey), {
          worktreePath: resolve(tempDir, 'legacy-worktree'),
          worktreeBranch: 'worktree/legacy',
        });

        const recovery = new RecoverWorkflowService(
          createRuntime(),
          registry,
          new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry }),
        );

        await expect(recovery.recover({ runKey, workspace })).rejects.toThrow(
          'ran in an engine-owned worktree, which is no longer supported. Launch it fresh.',
        );
      } finally {
        await cleanupRegistryRun(workspace, runKey);
      }
    }, 30_000);
  });

  describe('post lifecycle', () => {
    it('should run post cleanup after a successful workflow', async () => {
      const workflowPath = createTempWorkflow(
        'post-success.yml',
        `name: Post Success
on:
  workflow_dispatch:
post:
  steps:
    - name: Cleanup
      run: echo "POST_SUCCESS_MARKER"
jobs:
  test:
    steps:
      - name: Test
        run: echo "job-done"
`,
      );

      const result = await service.run({ workflowPath });

      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('POST_SUCCESS_MARKER');
      expect(result.output).toContain('Cleanup complete');
    });

    it('should run post cleanup after a failed workflow and preserve the failure exit code', async () => {
      const workflowPath = createTempWorkflow(
        'post-failure.yml',
        `name: Post Failure
on:
  workflow_dispatch:
post:
  steps:
    - name: Cleanup
      run: echo "POST_FAILURE_MARKER"
jobs:
  test:
    steps:
      - name: Fail
        run: exit 1
`,
      );

      const result = await service.run({ workflowPath });

      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('POST_FAILURE_MARKER');
    });

    it(
      'should run post cleanup after an interrupted workflow',
      async () => {
        const workflowPath = createTempWorkflow(
          'post-interrupt.yml',
          `name: Post Interrupt
on:
  workflow_dispatch:
post:
  steps:
    - name: Cleanup
      run: echo "POST_INTERRUPT_MARKER"
jobs:
  test:
    steps:
      - name: Wait
        run: sleep 5
`,
        );

        let interruptTimer: ReturnType<typeof setTimeout> | undefined;

        try {
          const runPromise = service.run({ workflowPath });
          interruptTimer = setTimeout(() => {
            service.interrupt(INTERRUPT_SIGNAL, {
              phase: 'step_execution',
              source: 'post-interrupt-test',
            });
          }, INTERRUPT_DELAY_MS);
          const result = await runPromise;

          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain('POST_INTERRUPT_MARKER');
        } finally {
          if (interruptTimer) {
            clearTimeout(interruptTimer);
          }
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should run post cleanup when stopped by stop request',
      async () => {
        const workflowPath = createTempWorkflow(
          'post-stop-request.yml',
          `name: Post Stop Request
on:
  workflow_dispatch:
post:
  steps:
    - name: Cleanup
      run: echo "POST_STOP_REQUEST_MARKER"
jobs:
  test:
    steps:
      - name: Wait
        run: sleep 5
`,
        );
        const registry = new WorkflowRegistryService(createRuntime());
        const runKey = 'stop-request-test';
        await cleanupRegistryRun('default', runKey);
        let stopTimer: ReturnType<typeof setTimeout> | undefined;

        try {
          const runPromise = service.run({ workflowPath, name: runKey });
          stopTimer = setTimeout(() => {
            void registry
              .readRunByKey(undefined, 'running', runKey)
              .then((record) => registry.requestStop(undefined, runKey, 'test stop', record.runId!));
          }, INTERRUPT_DELAY_MS);
          const result = await runPromise;

          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain('POST_STOP_REQUEST_MARKER');
        } finally {
          if (stopTimer) {
            clearTimeout(stopTimer);
          }
          await cleanupRegistryRun('default', runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should pause and resume a running workflow without leaving the running stage',
      async () => {
        const workflowPath = createTempWorkflow(
          'pause-resume-request.yml',
          `name: Pause Resume Request
on:
  workflow_dispatch:
jobs:
  test:
    steps:
      - name: Replayable work
        run: n=$(cat ${resolve(tempDir, 'pause-resume-count')} 2>/dev/null || echo 0); echo $((n + 1)) > ${resolve(tempDir, 'pause-resume-count')}; sleep 2
`,
        );
        const registry = new WorkflowRegistryService(createRuntime());
        const runKey = 'pause-resume-request-test';
        const countPath = resolve(tempDir, 'pause-resume-count');
        await cleanupRegistryRun('default', runKey);

        try {
          const runPromise = service.run({ workflowPath, name: runKey });
          await waitForFile(countPath);
          const runId = (await registry.readRunByKey(undefined, 'running', runKey)).runId!;

          const pauseDeadline = Date.now() + 5_000;
          for (;;) {
            try {
              await registry.requestPause(undefined, runKey, 'inspect pause', runId);
              break;
            } catch (error) {
              // Refused until the run reaches a pausable step; the last refusal fails the test.
              if (Date.now() >= pauseDeadline) throw error;
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
          }

          const pausedDeadline = Date.now() + 5_000;
          while (Date.now() < pausedDeadline) {
            const record = await registry.readRunByKey(undefined, 'running', runKey);
            if (record.executionState === 'paused') break;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }

          const pausedRecord = await registry.readRunByKey(undefined, 'running', runKey);
          expect(pausedRecord.stage).toBe('running');
          expect(pausedRecord.executionState).toBe('paused');
          expect(pausedRecord.executionCursor?.job).toBe('test');
          expect(pausedRecord.executionCursor?.stepName).toBe('Replayable work');
          expect(pausedRecord.executionCursor?.resumeMode).toBe('replay-current');
          expect(await registry.countRunningWorkflows('default')).toBe(1);

          const duplicatePause = await registry.requestPause(undefined, runKey, 'duplicate pause', runId);
          expect(duplicatePause.action).toBe('pause');
          await registry.requestResume(undefined, runKey, runId);

          const result = await runPromise;
          expect(result.exitCode).toBe(0);
          expect(readFileSync(countPath, 'utf-8').trim()).toBe('2');

          const progress = JSON.stringify(await readRunProgress('default', runKey));
          expect(progress).toContain('pause_requested');
          expect(progress).toContain('paused');
          expect(progress).toContain('resumed');
        } finally {
          await cleanupRegistryRun('default', runKey);
          rmSync(countPath, { force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should run post cleanup when stopped by keybinding',
      async () => {
        const workflowPath = createTempWorkflow(
          'post-stop-keybinding.yml',
          `name: Post Stop Keybinding
on:
  workflow_dispatch:
keybindings:
  STOP: Ctrl + Shift + C
post:
  steps:
    - name: Cleanup
      run: echo "POST_STOP_MARKER"
jobs:
  test:
    steps:
      - name: Wait
        run: sleep 5
`,
        );

        let interruptTimer: ReturnType<typeof setTimeout> | undefined;

        try {
          const runPromise = service.run({ workflowPath });
          interruptTimer = setTimeout(() => {
            service.interrupt(INTERRUPT_SIGNAL, { phase: 'step_execution', source: 'keybinding' });
          }, INTERRUPT_DELAY_MS);
          const result = await runPromise;

          expect(result.exitCode).toBe(INTERRUPTED_EXIT_CODE);
          expect(result.output).toContain('POST_STOP_MARKER');
        } finally {
          if (interruptTimer) {
            clearTimeout(interruptTimer);
          }
        }
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('max-workflows capacity check', () => {
    const registryHome = resolve(tmpdir(), `workflow-capacity-tests-${process.pid}`);

    beforeAll(() => {
      mkdirSync(registryHome, { recursive: true });
    });

    afterAll(() => {
      rmSync(registryHome, { recursive: true, force: true });
    });

    it(
      'should throw WorkflowCapacityError when at max-workflows limit',
      async () => {
        const { WorkflowRegistryService } = await import('../../../src/services/WorkflowRegistryService');
        const { WorkflowCapacityError } = await import('../../../src/dataTypes/WorkflowCapacityError');
        const registry = new WorkflowRegistryService(createRuntime(), registryHome);
        const capacityService = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry });
        const workflowPath = createTempWorkflow(
          'capacity-exceeded.yml',
          `name: Capacity Test
max-workflows: 1
jobs:
  echo-job:
    steps:
      - name: Echo
        run: echo "hello"
`,
        );

        const run = await registry.createRun({
          displayName: 'Existing Workflow',
          dryRun: false,
          workflowPath: '/tmp/existing.yml',
          workspace: 'default',
        });

        try {
          await expect(capacityService.run({ workflowPath })).rejects.toThrow(WorkflowCapacityError);
        } finally {
          await registry.finalizeRun(run, { exitCode: 0, outcome: 'success', stage: 'completed' });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should allow run when under max-workflows limit',
      async () => {
        const { WorkflowRegistryService } = await import('../../../src/services/WorkflowRegistryService');
        const registry = new WorkflowRegistryService(createRuntime(), registryHome);
        const capacityService = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime(), registry });
        const workflowPath = createTempWorkflow(
          'capacity-ok.yml',
          `name: Capacity OK
max-workflows: 2
jobs:
  echo-job:
    steps:
      - name: Echo
        run: echo "under capacity"
`,
        );

        const result = await capacityService.run({ workflowPath });

        expect(result.exitCode).toBe(0);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should skip capacity check when max-workflows is not set',
      async () => {
        const workflowPath = createTempWorkflow(
          'no-capacity-limit.yml',
          `name: No Limit
jobs:
  echo-job:
    steps:
      - name: Echo
        run: echo "no limit"
`,
        );

        const result = await service.run({ workflowPath });

        expect(result.exitCode).toBe(0);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('embedded runs', () => {
    it(
      'should record an embedded inline run as native instead of inheriting the host launcher',
      async () => {
        const workflowPath = createTempWorkflow(
          'embedded-launcher-metadata.yml',
          `name: Embedded Launcher Metadata Test
jobs:
  echo-job:
    steps:
      - name: Echo
        run: echo "hello"
`,
        );
        const workspace = 'embedded-launcher-metadata-tests';
        const runKey = 'embedded-launcher-metadata';
        const environment = {
          CMUX_SURFACE_ID: process.env.CMUX_SURFACE_ID,
          CMUX_WORKSPACE_ID: process.env.CMUX_WORKSPACE_ID,
        };
        process.env.CMUX_SURFACE_ID = 'surface-host';
        process.env.CMUX_WORKSPACE_ID = 'workspace-host';

        try {
          const result = await createEmbeddedRunWorkflowService({ runtime: createRuntime() }).run({
            name: runKey,
            workflowPath,
            workspace,
          });
          const record = await readRecord(workspace, 'completed', runKey);

          expect(result.exitCode).toBe(0);
          expect(record.launcher).toEqual({ pid: process.pid, type: 'native' });
        } finally {
          for (const [key, value] of Object.entries(environment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'publishes the parsed configuration actually executed, including a later job reload',
      async () => {
        const workspace = 'embedded-config-tests';
        const runKey = 'embedded-config';
        const workflow = {
          name: 'Config snapshots',
          jobs: {
            first: { env: { WORKFLOW_RUN_ID: 'spoofed-job' }, steps: [{ run: 'first' }] },
            second: { needs: ['first'], steps: [{ run: 'original-second' }] },
          },
        };
        const workflowPath = createTempWorkflow('config-snapshots.yml', JSON.stringify(workflow));
        const snapshots: WorkflowRunRegistration[] = [];
        const commands: string[] = [];
        const runIds: string[] = [];
        try {
          const embedded = createEmbeddedRunWorkflowService({
            runtime: createRuntime(),
            stepExecutor: {
              command: async (request) => {
                commands.push(request.command!);
                runIds.push(request.env.WORKFLOW_RUN_ID!);
                if (request.command === 'first') {
                  workflow.jobs.second.steps[0]!.run = 'updated-second';
                  writeFileSync(workflowPath, JSON.stringify(workflow));
                }
                return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => undefined };
              },
            },
          });
          const result = await embedded.run({
            workflowPath,
            name: runKey,
            workspace,
            helpActive: () => true,
            onRegistered: (registration) => {
              snapshots.push(registration);
              // Subscribers receive a snapshot, not a mutable handle into execution.
              registration.workflow.jobs.first!.steps[0]!.run = 'subscriber-mutation';
            },
            onConfigChanged: (registration) => snapshots.push(registration),
          });
          expect(result.exitCode).toBe(0);
          expect(commands).toEqual(['first', 'updated-second']);
          expect(runIds).toEqual([snapshots[0]!.runId, snapshots[0]!.runId]);
          expect(snapshots[0]!.revision).toMatch(/^[a-f0-9]{64}$/);
          expect(snapshots.at(-1)!.workflow.jobs.second!.steps[0]!.run).toBe('updated-second');
          expect(snapshots.at(-1)!.revision).not.toBe(snapshots[0]!.revision);
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should hand embedded run lines to the host logger and record why a step failed',
      async () => {
        const workflowPath = createTempWorkflow(
          'embedded-failure-reason.yml',
          `name: Embedded Failure Reason Test
jobs:
  build:
    steps:
      - name: Break
        run: exit 7
`,
        );
        const workspace = 'embedded-failure-reason-tests';
        const runKey = 'embedded-failure-reason';
        const lines: string[] = [];
        const logger = {
          info: (message: string) => lines.push(message),
          warn: (message: string) => lines.push(message),
          error: (message: string) => lines.push(message),
        };

        const registrations: { runKey: string; runDir: string }[] = [];
        try {
          const result = await createEmbeddedRunWorkflowService({ runtime: createRuntime() }, logger).run({
            name: runKey,
            workflowPath,
            workspace,
            onRegistered: (run) => registrations.push({ runKey: run.runKey, runDir: run.runDir }),
          });
          const progress = await readRunProgress(workspace, runKey);

          expect(result.exitCode).not.toBe(0);
          expect(registrations).toEqual([{ runKey, runDir: expect.stringContaining(runKey) }]);
          expect(lines.some((line) => line.includes('exited with code 7'))).toBe(true);
          expect(progress).toContainEqual(
            expect.objectContaining({
              type: 'step',
              status: 'failed',
              step: 'Break',
              reason: expect.stringContaining('exited with code 7'),
            }),
          );
        } finally {
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should hold each job to its own write of a shared output, reminding the agent step that ends the job',
      async () => {
        const workflow = (writes: boolean) => `name: Job Outputs
run-directory:
  description: What the jobs leave.
  entries:
    - path: summary.md
      kind: file
      description: The job's summary.
      produced-by: [plan, write]
jobs:
  plan:
    steps:
      - name: Draft
        run: echo draft > "$WORKFLOW_RUN_DIR/summary.md"
  write:
    needs: plan
    steps:
      - name: Plan
        interactiveRun: printf '%s' "$WORKFLOW_STEP_ARTIFACTS" > "$WORKFLOW_RUN_DIR/plan-artifacts.txt"
      - name: Write
        interactiveRun: printf '%s' "$WORKFLOW_STEP_ARTIFACTS" > "$WORKFLOW_RUN_DIR/write-artifacts.txt"${writes ? ' && echo done > "$WORKFLOW_RUN_DIR/summary.md"' : ''}
`;
        const workspace = 'job-outputs-tests';
        const lines: string[] = [];
        const logger = {
          info: (message: string) => lines.push(message),
          warn: (message: string) => lines.push(message),
          error: (message: string) => lines.push(message),
        };
        try {
          const written = await createEmbeddedRunWorkflowService({ runtime: createRuntime() }, logger).run({
            name: 'job-outputs-written',
            workflowPath: createTempWorkflow('job-outputs-written.yml', workflow(true)),
            workspace,
          });
          const runDir = await runDirectory(workspace, 'job-outputs-written');
          expect(written.exitCode).toBe(0);
          // Only the step that ends the job is reminded of its output.
          expect(readFileSync(resolve(runDir, 'plan-artifacts.txt'), 'utf8')).toBe('');
          expect(JSON.parse(readFileSync(resolve(runDir, 'write-artifacts.txt'), 'utf8'))).toEqual([
            expect.objectContaining({ path: 'summary.md', job: 'write', description: "The job's summary." }),
          ]);
          const writers = (await readWrites(workspace, 'completed', 'job-outputs-written'))
            .filter((record) => record.path === 'summary.md')
            .map((record) => record.job && `${record.job} › ${record.step}`);
          expect(writers).toEqual([undefined, 'plan › Draft', 'write › Write']);

          // The file plan wrote does not count for write.
          const missing = await createEmbeddedRunWorkflowService({ runtime: createRuntime() }, logger).run({
            name: 'job-outputs-missing',
            workflowPath: createTempWorkflow('job-outputs-missing.yml', workflow(false)),
            workspace,
          });
          expect(missing.exitCode).not.toBe(0);
          const reason =
            'job "write" did not write what it produces: summary.md (last written by job "plan", step "Draft")';
          expect(lines.some((line) => line.includes(reason))).toBe(true);
          const progress = JSON.stringify(await readRunProgress(workspace, 'job-outputs-missing'));
          expect(progress).toContain(JSON.stringify(reason).slice(1, -1));
          // A host showing the run's error shows why it failed, not only where.
          const record = await readRecord(workspace, 'error', 'job-outputs-missing');
          expect(record.errorMessage).toBe(reason);
        } finally {
          await cleanupRegistryRun(workspace, 'job-outputs-written');
          await cleanupRegistryRun(workspace, 'job-outputs-missing');
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should count a script that writes after the agent step, and a removal, as the job writing',
      async () => {
        const workspace = 'job-outputs-tests';
        try {
          const lines: string[] = [];
          const logger = {
            info: (message: string) => lines.push(message),
            warn: (message: string) => lines.push(message),
            error: (message: string) => lines.push(message),
          };
          const result = await createEmbeddedRunWorkflowService({ runtime: createRuntime() }, logger).run({
            name: 'job-outputs-script',
            workflowPath: createTempWorkflow(
              'job-outputs-script.yml',
              `name: Script Outputs
run-directory:
  description: What the review leaves.
  entries:
    - path: report.md
      kind: file
      description: The rendered report.
      produced-by: [review]
    - path: marker.md
      kind: file
      description: A marker the review must not leave behind.
      produced-by: [review]
jobs:
  review:
    steps:
      - name: Review
        interactiveRun: printf '%s' "$WORKFLOW_STEP_ARTIFACTS" > "$WORKFLOW_RUN_DIR/review-artifacts.txt" && rm "$WORKFLOW_RUN_DIR/marker.md"
      - name: Render
        run: echo rendered > "$WORKFLOW_RUN_DIR/report.md"
`,
            ),
            workspace,
          });
          const runDir = await runDirectory(workspace, 'job-outputs-script');
          expect(result.exitCode, lines.join('\n')).toBe(0);
          // A script ends the job, so the agent step is not held to what that script writes.
          expect(readFileSync(resolve(runDir, 'review-artifacts.txt'), 'utf8')).toBe('');
          const records = await readWrites(workspace, 'completed', 'job-outputs-script');
          expect(records.filter((record) => record.job !== undefined)).toEqual([
            expect.objectContaining({ path: 'marker.md', job: 'review', step: 'Review', sha: 'missing' }),
            expect.objectContaining({ path: 'report.md', job: 'review', step: 'Render' }),
          ]);
        } finally {
          await cleanupRegistryRun(workspace, 'job-outputs-script');
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should persist durable cmux launcher metadata for the inner run',
      async () => {
        const workflowPath = createTempWorkflow(
          'launcher-metadata.yml',
          `name: Launcher Metadata Test
jobs:
  echo-job:
    steps:
      - name: Echo
        run: echo "hello"
`,
        );
        const workspace = 'launcher-metadata-tests';
        const runKey = 'launcher-metadata';
        const environment = {
          CMUX_SURFACE_ID: process.env.CMUX_SURFACE_ID,
          CMUX_WORKSPACE_ID: process.env.CMUX_WORKSPACE_ID,
          WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID,
          WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID,
        };
        process.env.CMUX_SURFACE_ID = 'surface-child';
        process.env.CMUX_WORKSPACE_ID = 'workspace-child';
        process.env.WORKFLOW_LAUNCHER_ORIGIN_SURFACE_ID = 'surface-parent';
        process.env.WORKFLOW_LAUNCHER_ORIGIN_WORKSPACE_ID = 'workspace-parent';
        service = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime() });

        try {
          const result = await service.run({
            name: runKey,
            workflowPath,
            workspace,
          });
          const record = await readRecord(workspace, 'completed', runKey);

          expect(result.exitCode).toBe(0);
          expect(record.launcher).toEqual({
            originSurfaceId: 'surface-parent',
            originWorkspaceId: 'workspace-parent',
            surfaceId: 'surface-child',
            type: 'cmux',
            workspaceId: 'workspace-child',
          });
        } finally {
          for (const [key, value] of Object.entries(environment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should persist durable tmux launcher metadata for the inner run',
      async () => {
        const workflowPath = createTempWorkflow(
          'tmux-launcher-metadata.yml',
          `name: Tmux Launcher Metadata Test
jobs:
  echo-job:
    steps:
      - name: Echo
        run: echo "hello"
`,
        );
        const workspace = 'tmux-launcher-metadata-tests';
        const runKey = 'tmux-launcher-metadata';
        const environment = {
          TMUX_PANE: process.env.TMUX_PANE,
          WORKFLOW_LAUNCHER_ORIGIN_PANE_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_PANE_ID,
          WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID: process.env.WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID,
          WORKFLOW_LAUNCHER_TYPE: process.env.WORKFLOW_LAUNCHER_TYPE,
          WORKFLOW_TMUX_SESSION_NAME: process.env.WORKFLOW_TMUX_SESSION_NAME,
        };
        delete process.env.TMUX_PANE;
        process.env.WORKFLOW_LAUNCHER_ORIGIN_PANE_ID = '%1';
        process.env.WORKFLOW_LAUNCHER_ORIGIN_SESSION_ID = '$1';
        process.env.WORKFLOW_LAUNCHER_TYPE = 'tmux';
        process.env.WORKFLOW_TMUX_SESSION_NAME = 'workflow-tmux-launcher-metadata';
        service = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime() });

        try {
          const result = await service.run({
            name: runKey,
            workflowPath,
            workspace,
          });
          const record = await readRecord(workspace, 'completed', runKey);

          expect(result.exitCode).toBe(0);
          expect(record.launcher).toEqual({
            originPaneId: '%1',
            originSessionId: '$1',
            sessionName: 'workflow-tmux-launcher-metadata',
            type: 'tmux',
          });
        } finally {
          for (const [key, value] of Object.entries(environment)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
          await cleanupRegistryRun(workspace, runKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    // Inside Pi, stdout is the TUI's screen and stdin is its keyboard; inside
    // the stdio MCP server, stdout is the JSON-RPC stream. An embedded run that
    // writes to either corrupts its host.
    //
    // Written as a comparison against the default runner on purpose: asserting
    // only that the embedded run is quiet would also pass if the workflow never
    // logged at all. Running the same workflow both ways proves there was
    // something to suppress.
    it(
      'should keep an embedded run off the host stdout that the default runner writes to',
      async () => {
        const workflowPath = createTempWorkflow(
          'embedded-stdout.yml',
          `name: Embedded Stdout Test
jobs:
  echo-job:
    steps:
      - name: Echo
        run: echo "hello"
`,
        );

        const captureStdout = async (runner: RunWorkflowService) => {
          const written: string[] = [];
          const originalWrite = process.stdout.write.bind(process.stdout);
          process.stdout.write = ((chunk: string | Uint8Array): boolean => {
            written.push(chunk.toString());
            return true;
          }) as typeof process.stdout.write;
          try {
            const result = await runner.run({ workflowPath });
            return { result, written: written.join('') };
          } finally {
            process.stdout.write = originalWrite;
          }
        };

        const embedded = await captureStdout(createEmbeddedRunWorkflowService({ runtime: createRuntime() }));
        const bare = await captureStdout(new RunWorkflowService(undefined, { runtime: createRuntime() }));

        expect(embedded.result.exitCode).toBe(0);
        expect(embedded.written).toBe('');
        // The same workflow through the default runner does reach the terminal,
        // which is exactly what corrupted the Pi TUI.
        expect(bare.written).toContain('hello');
        // Silencing the console must not lose the output; it moves to the value.
        expect(embedded.result.output).toContain('hello');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should write prompt text to the job context verbatim',
      async () => {
        const contextCapturePath = resolve(tempDir, 'prompt-context.txt');
        const workspace = 'prompt-context-tests';
        const runName = `Prompt Context ${Date.now()}`;
        const prompt = [
          'target product: agiflow',
          "product's own blog",
          'quotes "double"',
          'dollar $HOME and ${NOT_EXPANDED}',
          'backtick `uname`',
          'backslash \\',
          'metas ; & | < > ( )',
        ].join('\n');
        rmSync(contextCapturePath, { force: true });
        const workflowPath = createTempWorkflow(
          'prompt-context.yml',
          `name: Prompt Context Test
on:
  user_prompt: {}
env:
  CONTEXT_FILE: .workflow/context.md
  CAPTURE_FILE: ${JSON.stringify(contextCapturePath)}
jobs:
  echo-job:
    context: \${{ env.CONTEXT_FILE }}
    steps:
      - name: Capture context
        run: |
          node -e "require('node:fs').copyFileSync(process.env.WORKFLOW_CONTEXT, process.env.CAPTURE_FILE)"
`,
        );

        const result = await service.run({ workflowPath, prompt, name: runName, workspace });

        expect(result.exitCode).toBe(0);
        expect(readFileSync(contextCapturePath, 'utf-8')).toBe(prompt);

        await cleanupRegistryRun(workspace, safeRunName(runName));
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('status file isolation', () => {
    it(
      'does not leak an inherited WORKFLOW_STATUS_FILE into a non-interactive step',
      async () => {
        const resultFile = resolve(tempDir, 'status-leak-probe.txt');
        rmSync(resultFile, { force: true });
        const workflowPath = createTempWorkflow(
          'status-file-leak.yml',
          `name: Status File Leak Test
jobs:
  probe-job:
    steps:
      - name: Probe
        run: 'printf "%s" "$WORKFLOW_STATUS_FILE" > ${resultFile}'
`,
        );

        // Simulate the runner inheriting a parent workflow/agent's status file.
        const original = process.env.WORKFLOW_STATUS_FILE;
        process.env.WORKFLOW_STATUS_FILE = '/tmp/ambient-parent.status';
        service = new RunWorkflowService(createSilentLogger(), { runtime: createRuntime() });
        try {
          await service.run({ workflowPath });
        } finally {
          if (original === undefined) {
            delete process.env.WORKFLOW_STATUS_FILE;
          } else {
            process.env.WORKFLOW_STATUS_FILE = original;
          }
        }

        // The plain run: step must NOT receive the inherited status file.
        const captured = existsSync(resultFile) ? readFileSync(resultFile, 'utf-8') : '(missing)';
        expect(captured).toBe('');
      },
      TEST_TIMEOUT_MS,
    );
  });

  // The progress log is what every out-of-process observer reads: the Pi
  // overlay's job tree, the footer's one-line position. A dispatch workflow
  // spends its opening minutes in `pre:` claiming its job, so a log that starts
  // at the first job leaves a watcher staring at nothing for exactly the stretch
  // it most wants to see.
  describe('progress log', () => {
    const PHASE_WORKFLOW = `name: Phase Progress Test
on:
  user_prompt:
pre:
  steps:
    - name: Claim the job
      run: echo claiming
jobs:
  main-job:
    steps:
      - name: Do the work
        run: echo working
post:
  steps:
    - name: Release the lock
      run: echo releasing
`;

    function readProgress(workspace: string, _stage: string, runKey: string) {
      return readRunProgress(workspace, runKey);
    }

    it(
      'should record the pre and post phases alongside the jobs between them',
      async () => {
        const workspace = 'progress-phase-tests';
        const runKey = `progress-phases-${Date.now()}`;
        await cleanupRegistryRun(workspace, runKey);
        const workflowPath = createTempWorkflow('progress-phases.yml', PHASE_WORKFLOW);

        const result = await service.run({ workflowPath, name: runKey, workspace, prompt: 'x' });
        expect(result.exitCode).toBe(0);

        const events = await readProgress(workspace, 'completed', runKey);
        const jobEvents = events.filter((event) => event.type === 'job');

        // Order matters: it is the order a reader renders the tree in.
        expect(jobEvents.map((event) => `${event.job}:${event.status}`)).toEqual([
          'pre:running',
          'pre:completed',
          'main-job:running',
          'main-job:completed',
          'post:running',
          'post:completed',
        ]);
        // Steps too, or the running phase expands to an empty group.
        expect(events.some((e) => e.job === 'pre' && e.step === 'Claim the job')).toBe(true);
        expect(events.some((e) => e.job === 'post' && e.step === 'Release the lock')).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'records pane refs for pre and post steps',
      async () => {
        const workspace = 'progress-pane-tests';
        const runKey = `progress-panes-${Date.now()}`;
        const workflowPath = createTempWorkflow('progress-panes.yml', PHASE_WORKFLOW);
        const embedded = new RunWorkflowService(createSilentLogger(), {
          runtime: createRuntime(),
          stepExecutor: {
            command: async ({ stepName }) => ({
              ref: { kind: 'pane', id: `pane-${stepName}`, label: stepName },
              completion: Promise.resolve({ exitCode: 0 }),
              stop: async () => {},
            }),
          },
        });

        const result = await embedded.run({ workflowPath, name: runKey, workspace, prompt: 'x' });
        expect(result.exitCode).toBe(0);
        const events = await readProgress(workspace, 'completed', runKey);
        for (const [job, step] of [
          ['pre', 'Claim the job'],
          ['main-job', 'Do the work'],
          ['post', 'Release the lock'],
        ]) {
          expect(
            events.find((event) => event.job === job && event.step === step && event.ref?.kind === 'pane')?.ref?.id,
          ).toBe(`pane-${step}`);
        }
      },
      TEST_TIMEOUT_MS,
    );
    // A dry run has a run directory like any other run. Recording its steps but
    // not its job transitions folds into a job that never finishes, so a
    // finished run reads as still running forever.
    it(
      'should record job transitions on a dry run, not only steps',
      async () => {
        const workspace = 'progress-phase-tests';
        const runKey = `progress-dry-${Date.now()}`;
        await cleanupRegistryRun(workspace, runKey);
        const workflowPath = createTempWorkflow('progress-dry.yml', PHASE_WORKFLOW);

        await service.run({ workflowPath, name: runKey, workspace, prompt: 'x', dryRun: true });

        const events = await readProgress(workspace, 'completed', runKey);
        expect(events.filter((event) => event.type === 'job').length).toBeGreaterThan(0);
        // Nothing may still look in-flight once the run has settled.
        const unfinished = events
          .filter((event) => event.type === 'job' && event.status === 'running')
          .filter(
            (start) => !events.some((end) => end.type === 'job' && end.job === start.job && end.status !== 'running'),
          );
        expect(unfinished).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should mark a phase failed when one of its steps fails',
      async () => {
        const workspace = 'progress-phase-tests';
        const runKey = `progress-prefail-${Date.now()}`;
        await cleanupRegistryRun(workspace, runKey);
        const workflowPath = createTempWorkflow(
          'progress-prefail.yml',
          `name: Phase Progress Fail Test
on:
  user_prompt:
pre:
  steps:
    - name: Explode
      run: exit 3
jobs:
  main-job:
    steps:
      - name: Never runs
        run: echo nope
`,
        );

        await service.run({ workflowPath, name: runKey, workspace, prompt: 'x' });

        const events = await readProgress(workspace, 'error', runKey);
        expect(events).toContainEqual(expect.objectContaining({ type: 'job', job: 'pre', status: 'failed' }));
        expect(events.some((event) => event.job === 'main-job')).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );
  });
});
