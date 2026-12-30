import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
/**
 * E2E tests for StepRunnerService
 *
 * Tests step execution including shell commands, env interpolation,
 * working directories, dry-run mode, and error handling.
 */
/// <reference types="node" />
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { WorkflowInterruptedError } from '../../../src/dataTypes/workflowInterruptedErrors';
import type { Step } from '../../../src/schemas/workflowEngine';
import type { StepOutcomeBinding } from '../../../src/services/StepDecisionService';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import type { InterpolationContext, StepRunBinding, StepRunOptions } from '../../../src/services/workflowEngine/type';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime, patchRunState } from '../../helpers/workflowRuntime';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const TEST_TIMEOUT_MS = 15_000;
const SIGTERM_IGNORING_CHILD = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
const INTERRUPT_SIGNAL = 'SIGINT' as const;
const INTERRUPT_TRIGGER_DELAY_MS = 250;
const INTERRUPT_STEP_NAME = 'Piped long-running step';
const INTERRUPT_STEP_COMMAND = 'sleep 30 | cat >/dev/null';
const TIMED_OUT_LOG_FRAGMENT = 'step timed out after';
const TIMEOUT_STEP_NAME = 'Timeout step';
const TIMEOUT_STEP_COMMAND = 'sleep 1';
const TIMEOUT_STEP_MINUTES = 0.001;
const INVALID_TIMEOUT_LOG_FRAGMENT = 'invalid timeout-minutes for';
const INVALID_TIMEOUT_RETRIES_LOG_FRAGMENT = 'invalid timeout-retries for';
const RETRY_LOG_FRAGMENT = 'retrying step after timeout';
const TIMEOUT_RETRIES_STEP_NAME = 'Timeout retries step';
const ORPHAN_STEP_NAME = 'Background orphan test';
const ORPHAN_STEP_COMMAND = '(sleep 300 &); echo "main-done"';
const PIPELINE_ORPHAN_STEP_NAME = 'Pipeline orphan test';
const PIPELINE_ORPHAN_STEP_COMMAND = '{ (sleep 300 &); echo "pipeline-done"; } | head -1';
const PIPELINE_ORPHAN_OUTPUT_FRAGMENT = 'pipeline-done';
const FAILING_ORPHAN_STEP_NAME = 'Failing orphan test';
const FAILING_ORPHAN_STEP_COMMAND = '(sleep 300 &); exit 1';
const PROCESS_EXIT_POLL_INTERVAL_MS = 50;
const PROCESS_EXIT_WAIT_TIMEOUT_MS = 2_000;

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

function defaultContext(overrides?: Partial<InterpolationContext>): InterpolationContext {
  return {
    inputs: new Map(),
    matrix: {},
    secrets: new Map(),
    env: {},
    ...overrides,
  };
}

function defaultOptions(overrides?: Partial<StepRunOptions>): StepRunOptions {
  return {
    dryRun: false,
    continueOnError: false,
    workflowDir: REPO_ROOT,
    ...overrides,
  };
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

async function waitForProcessExit(processId: number): Promise<void> {
  const deadline = Date.now() + PROCESS_EXIT_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!isProcessAlive(processId)) {
      return;
    }

    await new Promise((resolveWait) => setTimeout(resolveWait, PROCESS_EXIT_POLL_INTERVAL_MS));
  }
}

function readProcessId(filePath: string): number {
  return Number(readFileSync(filePath, 'utf-8').trim());
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const entryPath = join(dir, entry);
    const stats = statSync(entryPath);
    if (stats.isDirectory()) {
      files.push(...collectSourceFiles(entryPath));
      continue;
    }

    if (entryPath.endsWith('.ts')) {
      files.push(entryPath);
    }
  }

  return files;
}

describe('StepRunnerService E2E', () => {
  describe('terminal input boundaries', () => {
    it('should not install global raw-mode or keypress interception', () => {
      const sourceRoot = resolve(REPO_ROOT, 'layers/automation/po-workflow/src');
      const source = collectSourceFiles(sourceRoot)
        .map((filePath) => readFileSync(filePath, 'utf-8'))
        .join('\n');
      const packageJson = readFileSync(resolve(REPO_ROOT, 'layers/automation/po-workflow/package.json'), 'utf-8');

      expect(source).not.toContain('setRawMode');
      expect(source).not.toContain('emitKeypressEvents');
      expect(source).not.toContain("stdin.on('keypress");
      expect(source).not.toContain('stdin.on("keypress');
      expect(packageJson).not.toContain('node-pty');
    });
  });

  describe('runStep (live execution)', () => {
    it(
      'should execute a simple echo command',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { name: 'Echo test', run: 'echo "step-runner-test"' };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
        expect(lines.some((l) => l.includes('step-runner-test'))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should return false for a failing command',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { name: 'Failing step', run: 'exit 1' };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should continue on error when step has continue-on-error',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { name: 'Fail with continue', run: 'exit 1', 'continue-on-error': true };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should continue on error when options.continueOnError is set',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { name: 'Fail with global continue', run: 'exit 1' };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions({ continueOnError: true }));

        expect(ok).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should interpolate env vars in step run command',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { name: 'Interpolated', run: 'echo "${{ inputs.greeting }}"' };
        const ctx = defaultContext({ inputs: new Map([['greeting', 'HelloFromStep']]) });
        const ok = await runner.runStep(step, ctx, defaultOptions());

        expect(ok).toBe(true);
        expect(lines.some((l) => l.includes('HelloFromStep'))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should pass step env vars to the subprocess',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: 'Step with env',
          run: 'echo "MY_STEP_VAR=$MY_STEP_VAR"',
          env: { MY_STEP_VAR: 'step-env-value' },
        };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
        expect(lines.some((l) => l.includes('MY_STEP_VAR=step-env-value'))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should scope nested MCP runtimes to the workflow checkout',
      async () => {
        const workflowDir = mkdtempSync(join(tmpdir(), 'step-runner-project-path-'));
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        try {
          const step: Step = { name: 'Workspace identity', run: 'printf "PROJECT_PATH=%s\\n" "$PROJECT_PATH"' };
          const ok = await runner.runStep(step, defaultContext(), defaultOptions({ workflowDir }));

          expect(ok).toBe(true);
          expect(lines).toContain(`PROJECT_PATH=${workflowDir}`);
        } finally {
          rmSync(workflowDir, { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should skip known GitHub actions',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { uses: 'actions/checkout@v4' };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
        expect(lines.some((l) => l.includes('skip'))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should warn for unsupported custom actions',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { uses: 'custom/unknown-action@v1' };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
        expect(lines.some((l) => l.includes('Unsupported action'))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should return true for steps with no run or uses',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { name: 'Empty step' };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it('should reject a step when interruption arrives before process activation', async () => {
      const { logger } = createSilentLogger();
      const parser = new WorkflowParserService(createRuntime());
      const runner = new StepRunnerService(createRuntime(), parser, logger);

      runner.stopActiveStep(INTERRUPT_SIGNAL);

      await expect(
        runner.runStep({ name: 'Never started', run: 'sleep 30' }, defaultContext(), defaultOptions()),
      ).rejects.toBeInstanceOf(WorkflowInterruptedError);
    });

    it(
      'should interrupt piped commands by stopping the full process group',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: INTERRUPT_STEP_NAME,
          run: INTERRUPT_STEP_COMMAND,
        };

        const interruptTimer = setTimeout(() => {
          runner.stopActiveStep(INTERRUPT_SIGNAL);
        }, INTERRUPT_TRIGGER_DELAY_MS);

        try {
          await expect(runner.runStep(step, defaultContext(), defaultOptions())).rejects.toBeInstanceOf(
            WorkflowInterruptedError,
          );
        } finally {
          clearTimeout(interruptTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should fail a step when timeout-minutes is exceeded',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: TIMEOUT_STEP_NAME,
          run: TIMEOUT_STEP_COMMAND,
          'timeout-minutes': TIMEOUT_STEP_MINUTES,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(false);
        expect(lines.some((line) => line.includes(TIMED_OUT_LOG_FRAGMENT))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should continue when a timed out step uses continue-on-error',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: TIMEOUT_STEP_NAME,
          run: TIMEOUT_STEP_COMMAND,
          'continue-on-error': true,
          'timeout-minutes': TIMEOUT_STEP_MINUTES,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
        expect(lines.some((line) => line.includes(TIMED_OUT_LOG_FRAGMENT))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should fail a step when timeout-minutes is invalid',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: TIMEOUT_STEP_NAME,
          run: TIMEOUT_STEP_COMMAND,
          'timeout-minutes': 0,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(false);
        expect(lines.some((line) => line.includes(INVALID_TIMEOUT_LOG_FRAGMENT))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    describe('terminal ownership', () => {
      /**
       * Pretend this process is attached to a terminal, so the repair path is
       * live. Under vitest `isTTY` is false and both runners would skip it for
       * the wrong reason, which would pass whatever the flag did.
       */
      function withStubbedTty(run: () => Promise<void>): () => Promise<void> {
        return async () => {
          const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
          const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
          Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
          Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
          try {
            await run();
          } finally {
            if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty);
            else delete (process.stdin as { isTTY?: boolean }).isTTY;
            if (stdoutTty) Object.defineProperty(process.stdout, 'isTTY', stdoutTty);
            else delete (process.stdout as { isTTY?: boolean }).isTTY;
          }
        };
      }

      const RESET_SEQUENCE = '\x1b[0m\x1b[?25h\x1b[?1049l';

      it(
        'should not reset a terminal it does not own after an interactive step',
        withStubbedTty(async () => {
          // Inside the Pi extension that reset leaves the alternate screen the
          // TUI is drawing on, which reads to the user as a broken session.
          const { logger } = createSilentLogger();
          const parser = new WorkflowParserService(createRuntime());
          const runner = new StepRunnerService(createRuntime(), parser, logger, undefined, false);
          const writes: string[] = [];
          const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
            writes.push(String(chunk));
            return true;
          });

          try {
            const step: Step = { name: 'Embedded interactive', interactiveRun: 'true' };
            const ok = await runner.runStep(step, defaultContext(), defaultOptions());

            expect(ok).toBe(true);
          } finally {
            write.mockRestore();
          }

          expect(writes.join('')).not.toContain(RESET_SEQUENCE);
        }),
        TEST_TIMEOUT_MS,
      );

      it(
        'should still reset its own terminal after an interactive step',
        withStubbedTty(async () => {
          // The CLI half of the contract: it owns the terminal, so it is the one
          // that has to put it back after a TUI agent has drawn over it.
          const { logger } = createSilentLogger();
          const parser = new WorkflowParserService(createRuntime());
          const runner = new StepRunnerService(createRuntime(), parser, logger);
          const writes: string[] = [];
          const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
            writes.push(String(chunk));
            return true;
          });

          try {
            const step: Step = { name: 'Owned interactive', interactiveRun: 'true' };
            const ok = await runner.runStep(step, defaultContext(), defaultOptions());

            expect(ok).toBe(true);
          } finally {
            write.mockRestore();
          }

          expect(writes.join('')).toContain(RESET_SEQUENCE);
        }),
        TEST_TIMEOUT_MS,
      );

      it(
        'should run an ordinary step without the host stdin',
        async () => {
          // stdin is `ignore` when embedded, so a step that reads it gets EOF
          // rather than sitting on the host's keyboard swallowing keystrokes.
          const { logger, lines } = createSilentLogger();
          const parser = new WorkflowParserService(createRuntime());
          const runner = new StepRunnerService(createRuntime(), parser, logger, undefined, false);

          const step: Step = { name: 'Embedded stdin read', run: 'cat; echo "drained"' };
          const ok = await runner.runStep(step, defaultContext(), defaultOptions());

          expect(ok).toBe(true);
          expect(lines.some((line) => line.includes('drained'))).toBe(true);
        },
        TEST_TIMEOUT_MS,
      );
    });

    it(
      'should replay a step after a cooperative pause and resume',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-pause-replay-'));
        const countPath = join(tempDir, 'count');
        const run = await createBoundRun('pause-replay');
        const step: Step = {
          name: 'Replayable pause',
          run: `n=$(cat ${countPath} 2>/dev/null || echo 0); echo $((n + 1)) > ${countPath}; sleep 2`,
        };
        const pauseTimer = setTimeout(() => {
          void requestPause(run);
        }, INTERRUPT_TRIGGER_DELAY_MS);
        try {
          await Promise.all([
            expect(runner.runStep(step, defaultContext(), defaultOptions({ run }))).resolves.toBe(true),
            resumeOncePaused(run),
          ]);
          expect(readFileSync(countPath, 'utf-8').trim()).toBe('2');
          expect((await readRecord(run)).executionState).toBe('running');
        } finally {
          clearTimeout(pauseTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should let a protected step finish before pausing',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-pause-protected-'));
        const markerPath = join(tempDir, 'marker');
        const run = await createBoundRun('pause-protected');
        const step: Step = {
          name: 'Protected pause',
          run: `echo finished > ${markerPath}; sleep 1`,
          'pause-policy': 'protected',
        };
        const pauseTimer = setTimeout(() => {
          void requestPause(run);
        }, INTERRUPT_TRIGGER_DELAY_MS);
        try {
          await Promise.all([
            expect(runner.runStep(step, defaultContext(), defaultOptions({ run }))).resolves.toBe(true),
            resumeOncePaused(run),
          ]);
          expect(readFileSync(markerPath, 'utf-8').trim()).toBe('finished');
          expect((await readRecord(run)).executionState).toBe('running');
        } finally {
          clearTimeout(pauseTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should let a protected step failure win over a pause request',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const run = await createBoundRun('pause-protected-failure');
        const step: Step = {
          name: 'Protected failing pause',
          run: 'sleep 0.2; exit 2',
          'pause-policy': 'protected',
        };
        const pauseTimer = setTimeout(() => {
          void requestPause(run);
        }, INTERRUPT_TRIGGER_DELAY_MS);

        try {
          await expect(runner.runStep(step, defaultContext(), defaultOptions({ run }))).resolves.toBe(false);
          expect((await readRecord(run)).executionState).toBe('running');
        } finally {
          clearTimeout(pauseTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should ignore a stop request for another run generation',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const run = await createBoundRun('stale-stop-request');
        await patchRunState(run.registry, run.handle.runId, (state) => {
          state.stop = {
            requestedAt: new Date().toISOString(),
            runId: '01d81da5-9f42-42f4-93b7-c117d57ee705',
            schemaVersion: 1,
          };
        });
        const step: Step = { name: 'Stale stop request', run: 'exit 0' };

        await expect(runner.runStep(step, defaultContext(), defaultOptions({ run }))).resolves.toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should interrupt an interactive step when a stop request is written',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const run = await createBoundRun('stop-request');
        const step: Step = { name: 'Interactive stop request', interactiveRun: 'sleep 5' };
        const stopTimer = setTimeout(() => {
          void requestStop(run);
        }, INTERRUPT_TRIGGER_DELAY_MS);

        try {
          await expect(runner.runStep(step, defaultContext(), defaultOptions({ run }))).rejects.toBeInstanceOf(
            WorkflowInterruptedError,
          );
        } finally {
          clearTimeout(stopTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should clean up interactive child processes after natural completion',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-interactive-status-orphan-'));
        const childPidPath = join(tempDir, 'child.pid');
        const script = [
          'const { spawn } = require("node:child_process");',
          'const { writeFileSync } = require("node:fs");',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
          'setTimeout(() => process.exit(0), 1500);',
          'setInterval(() => {}, 1000);',
        ].join('');
        const step: Step = {
          name: 'Interactive status child cleanup',
          interactiveRun: `node -e ${JSON.stringify(script)}`,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());
        const childPid = readProcessId(childPidPath);
        await waitForProcessExit(childPid);

        expect(ok).toBe(true);
        expect(isProcessAlive(childPid)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should clean up interactive child processes after a stop request',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-interactive-stop-orphan-'));
        const childPidPath = join(tempDir, 'child.pid');
        const run = await createBoundRun('interactive-stop-orphan');
        const script = [
          'const { spawn } = require("node:child_process");',
          'const { writeFileSync } = require("node:fs");',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
          'setInterval(() => {}, 1000);',
        ].join('');
        const step: Step = {
          name: 'Interactive stop child cleanup',
          interactiveRun: `node -e ${JSON.stringify(script)}`,
        };
        const stopTimer = setTimeout(() => {
          void requestStop(run);
        }, INTERRUPT_TRIGGER_DELAY_MS);

        try {
          await expect(runner.runStep(step, defaultContext(), defaultOptions({ run }))).rejects.toBeInstanceOf(
            WorkflowInterruptedError,
          );
          const childPid = readProcessId(childPidPath);
          await waitForProcessExit(childPid);
          expect(isProcessAlive(childPid)).toBe(false);
        } finally {
          clearTimeout(stopTimer);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should force kill interactive child processes that ignore SIGTERM',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-interactive-force-orphan-'));
        const childPidPath = join(tempDir, 'child.pid');
        const childScript = SIGTERM_IGNORING_CHILD;
        const script = [
          'const { spawn } = require("node:child_process");',
          'const { writeFileSync } = require("node:fs");',
          `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore" });`,
          `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
          'setTimeout(() => process.exit(0), 1500);',
          'setInterval(() => {}, 1000);',
        ].join('');
        const step: Step = {
          name: 'Interactive force child cleanup',
          interactiveRun: `node -e ${JSON.stringify(script)}`,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());
        const childPid = readProcessId(childPidPath);
        await waitForProcessExit(childPid);

        expect(ok).toBe(true);
        expect(isProcessAlive(childPid)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should reap a detached descendant spawned by an interactive step after natural completion',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-interactive-detached-orphan-'));
        const mainPidPath = join(tempDir, 'main.pid');
        const childPidPath = join(tempDir, 'child.pid');
        // A descendant that detaches into its own session/process group and
        // ignores SIGTERM would escape a one-shot pid-tree snapshot. The runner
        // must still reap it via process-group termination.
        const childScript = SIGTERM_IGNORING_CHILD;
        const script = [
          'const { spawn } = require("node:child_process");',
          'const { writeFileSync } = require("node:fs");',
          `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore", detached: true });`,
          `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
          `writeFileSync(${JSON.stringify(mainPidPath)}, String(process.pid));`,
          'setTimeout(() => process.exit(0), 1500);',
          'process.on("SIGTERM", () => {});',
          'setInterval(() => {}, 1000);',
        ].join('');
        const step: Step = {
          name: 'Interactive detached descendant cleanup',
          interactiveRun: `node -e ${JSON.stringify(script)}`,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());
        const mainPid = readProcessId(mainPidPath);
        const childPid = readProcessId(childPidPath);
        await waitForProcessExit(mainPid);
        await waitForProcessExit(childPid);

        expect(ok).toBe(true);
        expect(isProcessAlive(mainPid)).toBe(false);
        expect(isProcessAlive(childPid)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should reap a tracked descendant after its immediate parent exits',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-interactive-reparented-orphan-'));
        const childPidPath = join(tempDir, 'child.pid');
        const parentExitPath = join(tempDir, 'parent-exited');
        const run = await createBoundRun('interactive-reparented-orphan');
        const childScript = SIGTERM_IGNORING_CHILD;
        const parentScript = [
          'const { spawn } = require("node:child_process");',
          'const { writeFileSync } = require("node:fs");',
          `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore", detached: true });`,
          'child.unref();',
          `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
          `setTimeout(() => { writeFileSync(${JSON.stringify(parentExitPath)}, "exited"); process.exit(0); }, 1_500);`,
        ].join('');
        const script = [
          'const { spawn } = require("node:child_process");',
          `spawn(process.execPath, ["-e", ${JSON.stringify(parentScript)}], { stdio: "ignore" });`,
          'setInterval(() => {}, 1000);',
        ].join('');
        const step: Step = {
          name: 'Interactive reparented descendant cleanup',
          interactiveRun: `node -e ${JSON.stringify(script)}`,
        };
        const stopTimer = setTimeout(() => {
          void requestStop(run);
        }, 2_200);
        let childPid: number | null = null;

        onTestFinished(() => {
          clearTimeout(stopTimer);
          if (childPid !== null && isProcessAlive(childPid)) {
            try {
              process.kill(childPid, 'SIGKILL');
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            }
          }
        });
        await expect(runner.runStep(step, defaultContext(), defaultOptions({ run }))).rejects.toBeInstanceOf(
          WorkflowInterruptedError,
        );
        childPid = readProcessId(childPidPath);
        await waitForProcessExit(childPid);
        expect(readFileSync(parentExitPath, 'utf-8')).toBe('exited');
        expect(isProcessAlive(childPid)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should reap a descendant spawned after the initial process-tree snapshot',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const tempDir = mkdtempSync(join(tmpdir(), 'workflow-interactive-late-orphan-'));
        const mainPidPath = join(tempDir, 'main.pid');
        const childPidPath = join(tempDir, 'child.pid');
        // The main interactive process ignores SIGTERM, signals completion, then
        // only spawns its long-lived child AFTER a delay — so the child is absent
        // from the runner's first process-tree snapshot. The re-walking reaper
        // must still discover and kill it before the next job starts.
        const childScript = SIGTERM_IGNORING_CHILD;
        const script = [
          'const { spawn } = require("node:child_process");',
          'const { writeFileSync } = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          `writeFileSync(${JSON.stringify(mainPidPath)}, String(process.pid));`,
          'setTimeout(() => process.exit(0), 1500);',
          'setTimeout(() => {',
          `  const child = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore" });`,
          `  writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
          '}, 300);',
          'setInterval(() => {}, 1000);',
        ].join('');
        const step: Step = {
          name: 'Interactive late descendant cleanup',
          interactiveRun: `node -e ${JSON.stringify(script)}`,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());
        const mainPid = readProcessId(mainPidPath);
        const childPid = readProcessId(childPidPath);
        await waitForProcessExit(mainPid);
        await waitForProcessExit(childPid);

        expect(ok).toBe(true);
        expect(isProcessAlive(mainPid)).toBe(false);
        expect(isProcessAlive(childPid)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should write an interactive-completion forensic record on natural completion',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runDir = mkdtempSync(join(tmpdir(), 'workflow-interactive-reap-log-'));
        const runner = new StepRunnerService(createRuntime({ WORKFLOW_RUN_DIR: runDir }), parser, logger);
        const previousRunDir = process.env.WORKFLOW_RUN_DIR;
        process.env.WORKFLOW_RUN_DIR = runDir;
        const step: Step = {
          name: 'Interactive forensic record',
          interactiveRun: 'true',
        };

        try {
          const ok = await runner.runStep(step, defaultContext(), defaultOptions());
          expect(ok).toBe(true);

          const logPath = join(runDir, 'interactive-reap.json');
          const records = JSON.parse(readFileSync(logPath, 'utf-8')) as Array<{
            stepName: string;
            completionSource: string;
            statusFileSignaled: boolean;
            survivors: unknown[];
          }>;
          const record = records.find((entry) => entry.stepName === 'Interactive forensic record');
          expect(record).toBeDefined();
          expect(record?.completionSource).toBe('natural-exit');
          expect(record).not.toHaveProperty('statusFileSignaled');
          expect(record?.survivors).toEqual([]);
        } finally {
          if (previousRunDir === undefined) {
            delete process.env.WORKFLOW_RUN_DIR;
          } else {
            process.env.WORKFLOW_RUN_DIR = previousRunDir;
          }
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should expose workflow job and step labels to interactive commands',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const step: Step = {
          name: "Check job's active step",
          interactiveRun: [
            'test "$WORKFLOW_STEP_NAME" = "Check job\'s active step"',
            'test "$WORKFLOW_STEP_DISPLAY" = "plan > Check job\'s active step"',
          ].join(' && '),
        };

        const ok = await runner.runStep(
          step,
          defaultContext({
            env: {
              WORKFLOW_JOB_NAME: 'plan',
            },
          }),
          defaultOptions(),
        );

        expect(ok).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should expose required artifact baselines to interactive commands',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);
        const runDir = mkdtempSync(join(tmpdir(), 'workflow-step-artifacts-'));
        const capturedPath = join(runDir, 'captured-artifacts.json');
        const step: Step = {
          name: 'Capture artifact baseline',
          artifacts: ['validation/report.md'],
          interactiveRun: `printf '%s' "$WORKFLOW_STEP_ARTIFACTS" > "${capturedPath}" && mkdir -p "${runDir}/validation" && echo done > "${runDir}/validation/report.md"`,
        };

        const ok = await runner.runStep(
          step,
          defaultContext({
            env: {
              WORKFLOW_JOB_NAME: 'check',
              WORKFLOW_RUN_DIR: runDir,
            },
          }),
          defaultOptions(),
        );

        expect(ok).toBe(true);
        expect(JSON.parse(readFileSync(capturedPath, 'utf-8'))).toEqual([{ path: 'validation/report.md' }]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "should fail an interactive step that ends without its artifacts, and remind it of its job's outputs",
      async () => {
        const { logger } = createSilentLogger();
        const runner = new StepRunnerService(createRuntime(), new WorkflowParserService(createRuntime()), logger);
        const runDir = mkdtempSync(join(tmpdir(), 'workflow-step-artifacts-'));
        const capturedPath = join(runDir, 'captured-artifacts.json');
        const onFailure = vi.fn();

        const ok = await runner.runStep(
          {
            name: 'Forget the report',
            artifacts: ['validation/report.md'],
            interactiveRun: `printf '%s' "$WORKFLOW_STEP_ARTIFACTS" > "${capturedPath}"`,
          },
          defaultContext({ env: { WORKFLOW_JOB_NAME: 'check', WORKFLOW_RUN_DIR: runDir } }),
          {
            ...defaultOptions(),
            onFailure,
            jobOutputs: [{ path: 'summary.md', fingerprint: 'job-start', job: 'check' }],
          },
        );

        expect(ok).toBe(false);
        // The job's output rides along with the step's own artifact, at its job-start fingerprint.
        expect(JSON.parse(readFileSync(capturedPath, 'utf-8'))).toEqual([
          { path: 'validation/report.md' },
          { path: 'summary.md', fingerprint: 'job-start', job: 'check' },
        ]);
        // Only the step's own artifact fails it; the job checks its outputs once it ends.
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('validation/report.md (missing)'));
        expect(onFailure).not.toHaveBeenCalledWith(expect.stringContaining('summary.md'));
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('timeout-retries', () => {
    it(
      'should retry a timed-out step according to timeout-retries count',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: TIMEOUT_RETRIES_STEP_NAME,
          run: TIMEOUT_STEP_COMMAND,
          'timeout-minutes': TIMEOUT_STEP_MINUTES,
          'timeout-retries': 1,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(false);
        const retryLines = lines.filter((line) => line.includes(RETRY_LOG_FRAGMENT));
        expect(retryLines).toHaveLength(1);
        expect(retryLines[0]).toContain('attempt 2/2');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should skip retries when timeout-retries is 0',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: TIMEOUT_RETRIES_STEP_NAME,
          run: TIMEOUT_STEP_COMMAND,
          'timeout-minutes': TIMEOUT_STEP_MINUTES,
          'timeout-retries': 0,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(false);
        expect(lines.some((line) => line.includes(RETRY_LOG_FRAGMENT))).toBe(false);
        expect(lines.some((line) => line.includes(TIMED_OUT_LOG_FRAGMENT))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should fail when timeout-retries is invalid',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: TIMEOUT_RETRIES_STEP_NAME,
          run: TIMEOUT_STEP_COMMAND,
          'timeout-minutes': TIMEOUT_STEP_MINUTES,
          'timeout-retries': -1 as unknown as number,
        };

        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(false);
        expect(lines.some((line) => line.includes(INVALID_TIMEOUT_RETRIES_LOG_FRAGMENT))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('process group cleanup', () => {
    it(
      'should clean up orphaned background processes when the main command exits',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        // Spawn a background process that would outlive the main command,
        // then pipe through cat to simulate the claude | format-stream pattern.
        // Without cleanup, the background process keeps the pipe open and the step hangs.
        const step: Step = {
          name: ORPHAN_STEP_NAME,
          run: ORPHAN_STEP_COMMAND,
        };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should clean up background processes in a pipeline',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        // Simulate the real pattern: main command pipes through a formatter,
        // with a background process that could keep the pipe alive
        const step: Step = {
          name: PIPELINE_ORPHAN_STEP_NAME,
          run: PIPELINE_ORPHAN_STEP_COMMAND,
        };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(true);
        expect(lines.some((l) => l.includes(PIPELINE_ORPHAN_OUTPUT_FRAGMENT))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'should clean up background processes even when the main command fails',
      async () => {
        const { logger } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = {
          name: FAILING_ORPHAN_STEP_NAME,
          run: FAILING_ORPHAN_STEP_COMMAND,
        };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions());

        expect(ok).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('runStep (dry-run mode)', () => {
    it(
      'should log step info without executing in dry-run',
      async () => {
        const { logger, lines } = createSilentLogger();
        const parser = new WorkflowParserService(createRuntime());
        const runner = new StepRunnerService(createRuntime(), parser, logger);

        const step: Step = { name: 'Dry run step', run: 'echo "should-not-execute"' };
        const ok = await runner.runStep(step, defaultContext(), defaultOptions({ dryRun: true }));

        expect(ok).toBe(true);
        expect(lines.some((l) => l.includes('dry'))).toBe(true);
        expect(lines.some((l) => l.includes('Dry run step'))).toBe(true);
        expect(lines.some((l) => l.includes('echo'))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  });
});

function createRuntime(environment: Readonly<Record<string, string | undefined>> = {}) {
  return createTestWorkflowRuntime({
    cwd: REPO_ROOT,
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { ...process.env, ...environment },
  });
}

/** A live registry run the step runner observes for stop and pause controls. */
async function createBoundRun(runKey: string): Promise<StepRunBinding> {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-step-controls-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const runtime = createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: {},
  });
  const registry = new WorkflowRegistryService(runtime, join(directory, 'registry'));
  const handle = await registry.createRun({
    displayName: runKey,
    dryRun: false,
    workflowPath: join(directory, 'workflow.yml'),
    pid: process.pid,
  });
  return { registry, handle };
}

function readRecord(run: StepRunBinding) {
  return run.registry.readRunRecordById(run.handle.runId);
}

function requestStop(run: StepRunBinding) {
  return run.registry.requestStop(run.handle.workspace, run.handle.runKey, undefined, run.handle.runId);
}

function requestPause(run: StepRunBinding) {
  return run.registry.requestPause(run.handle.workspace, run.handle.runKey, undefined, run.handle.runId);
}

async function resumeOncePaused(run: StepRunBinding): Promise<void> {
  await vi.waitFor(async () => expect((await readRecord(run)).executionState).toBe('paused'), {
    interval: 25,
    timeout: TEST_TIMEOUT_MS,
  });
  await run.registry.requestResume(run.handle.workspace, run.handle.runKey, run.handle.runId);
}

describe('admitted step runtime and async control races', () => {
  it.each(['guard failure', 'timeout'])('does not let a complete decision bypass managed %s', async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), 'managed-decision-'));
    const runtime = createRuntime();
    const { logger, lines } = createSilentLogger();
    let stop: () => void = () => undefined;
    const pending = new Promise<{ exitCode: number }>((resolveStop) => {
      stop = () => resolveStop({ exitCode: 0 });
    });
    const executor = {
      custom: async (request: { outcome?: StepOutcomeBinding }) => {
        await request.outcome?.bind('managed-session');
        await request.outcome?.record('managed-session', { kind: 'complete' });
        return {
          completionGuarded: true,
          completion:
            kind === 'timeout' ? pending : Promise.resolve({ error: new Error('Outstanding accuracy criterion') }),
          stop: async () => stop(),
        };
      },
    };
    try {
      const runner = new StepRunnerService(
        runtime,
        new WorkflowParserService(runtime),
        logger,
        undefined,
        false,
        executor,
      );
      const ok = await runner.runStep(
        {
          name: 'Managed',
          customRun: { prompt: 'work' },
          'timeout-minutes': 0.001,
          'timeout-retries': 0,
          'continue-on-error': true,
        },
        defaultContext({
          env: {
            WORKFLOW_RUN_DIR: directory,
            WORKFLOW_JOB_NAME: 'brief',
          },
        }),
        defaultOptions({ continueOnError: true }),
      );
      expect(ok).toBe(false);
      expect(lines.join('\n')).toContain(kind === 'timeout' ? 'timed out' : 'Outstanding accuracy criterion');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('keeps concurrent runs isolated from ambient environment changes after admission', async () => {
    const first = createRuntime({ ADMITTED_VALUE: 'first', AMBIENT_ONLY: undefined });
    const second = createRuntime({ ADMITTED_VALUE: 'second', AMBIENT_ONLY: undefined });
    vi.stubEnv('ADMITTED_VALUE', 'server');
    vi.stubEnv('AMBIENT_ONLY', 'server-secret');
    try {
      const firstLog = createSilentLogger();
      const secondLog = createSilentLogger();
      const firstRunner = new StepRunnerService(first, new WorkflowParserService(first), firstLog.logger);
      const secondRunner = new StepRunnerService(second, new WorkflowParserService(second), secondLog.logger);
      const step = { run: 'printf "%s/%s\\n" "$ADMITTED_VALUE" "${AMBIENT_ONLY-unset}"' };
      expect(
        await Promise.all([
          firstRunner.runStep(step, defaultContext(), defaultOptions()),
          secondRunner.runStep(step, defaultContext(), defaultOptions()),
        ]),
      ).toEqual([true, true]);
      expect(firstLog.lines.some((line) => line.includes('first/unset'))).toBe(true);
      expect(secondLog.lines.some((line) => line.includes('second/unset'))).toBe(true);
      expect([...firstLog.lines, ...secondLog.lines].some((line) => line.includes('server-secret'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not provision or honour retired status-file completion for an interactive execution', async () => {
    const runtime = createRuntime({ WORKFLOW_STATUS_FILE: '/retired/parent.status' });
    const { logger } = createSilentLogger();
    const runner = new StepRunnerService(runtime, new WorkflowParserService(runtime), logger, undefined, false, {
      command: async (request: { env: Record<string, string> }) => {
        expect(request.env.WORKFLOW_STATUS_FILE).toBeUndefined();
        return { completion: Promise.resolve({ exitCode: 7 }), stop: vi.fn() };
      },
    });
    expect(await runner.runStep({ interactiveRun: 'host-owned-command' }, defaultContext(), defaultOptions())).toBe(
      false,
    );
  });
});
