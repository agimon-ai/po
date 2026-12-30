import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
/**
 * E2E tests for TriggerService
 *
 * Tests user_prompt and agent_decision trigger handling
 * including context file management and prompt propagation.
 */
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Workflow } from '../../../src/schemas/workflowEngine';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import { TriggerService } from '../../../src/services/TriggerService';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const FIXTURES_DIR = resolve(import.meta.dirname, '../fixtures');
const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');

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

const runtime = createTestWorkflowRuntime({
  cwd: REPO_ROOT,
  homeDirectory: homedir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: { PATH: process.env.PATH },
});

describe('TriggerService E2E', () => {
  const TEST_RUN_NAME = 'test-trigger-e2e';
  const contextDir = resolve(homedir(), '.workflow-mcp', TEST_RUN_NAME);
  const contextFile = resolve(contextDir, 'context.md');

  beforeEach(() => {
    if (existsSync(contextDir)) {
      rmSync(contextDir, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    if (existsSync(contextDir)) {
      rmSync(contextDir, { recursive: true, force: true });
    }
  });

  describe('handleUserPrompt', () => {
    it('should return true for workflows without user_prompt trigger', async () => {
      const { logger } = createSilentLogger();
      const parser = new WorkflowParserService(runtime);
      const stepRunner = new StepRunnerService(runtime, parser, logger);
      const trigger = new TriggerService(runtime, stepRunner, logger);

      const workflow: Workflow = {
        on: { workflow_dispatch: {} },
        jobs: { test: { steps: [{ run: 'echo hi' }] } },
      };

      const ok = await trigger.handleUserPrompt(workflow, null, {}, false);
      expect(ok).toBe(true);
    });

    it('accepts a CLI prompt into USER_PROMPT without writing a context file', async () => {
      const { logger } = createSilentLogger();
      const parser = new WorkflowParserService(runtime);
      const stepRunner = new StepRunnerService(runtime, parser, logger);
      const trigger = new TriggerService(runtime, stepRunner, logger);

      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'user-prompt-workflow.yml'));
      const workflowEnv: Record<string, string> = { CONTEXT_FILE: contextFile };

      const ok = await trigger.handleUserPrompt(workflow, 'My test prompt', workflowEnv, false);

      expect(ok).toBe(true);
      expect(workflowEnv.USER_PROMPT).toBe('My test prompt');
      expect(existsSync(contextFile)).toBe(false);
    });

    it('never reads a context file back as the prompt', async () => {
      const { logger } = createSilentLogger();
      const parser = new WorkflowParserService(runtime);
      const stepRunner = new StepRunnerService(runtime, parser, logger);
      const trigger = new TriggerService(runtime, stepRunner, logger);

      mkdirSync(contextDir, { recursive: true });
      writeFileSync(contextFile, 'Pre-existing context content', 'utf-8');

      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'user-prompt-workflow.yml'));
      const workflowEnv: Record<string, string> = { CONTEXT_FILE: contextFile };

      const ok = await trigger.handleUserPrompt(workflow, null, workflowEnv, true);

      expect(ok).toBe(true);
      expect(workflowEnv.USER_PROMPT).not.toBe('Pre-existing context content');
      expect(readFileSync(contextFile, 'utf-8')).toBe('Pre-existing context content');
    });

    it('should generate placeholder prompt in dry-run when no input', async () => {
      const { logger, lines } = createSilentLogger();
      const parser = new WorkflowParserService(runtime);
      const stepRunner = new StepRunnerService(runtime, parser, logger);
      const trigger = new TriggerService(runtime, stepRunner, logger);

      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'user-prompt-workflow.yml'));
      const workflowEnv: Record<string, string> = { CONTEXT_FILE: contextFile };

      const ok = await trigger.handleUserPrompt(workflow, null, workflowEnv, true);

      expect(ok).toBe(true);
      expect(lines.some((l) => l.includes('dry'))).toBe(true);
    });

    it('should retain an interrupt delivered before prompt activation', async () => {
      const { logger } = createSilentLogger();
      const parser = new WorkflowParserService(runtime);
      const stepRunner = new StepRunnerService(runtime, parser, logger);
      const trigger = new TriggerService(runtime, stepRunner, logger);
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'user-prompt-workflow.yml'));

      trigger.abortActivePrompt('SIGINT');

      await expect(trigger.handleUserPrompt(workflow, null, {}, false)).rejects.toMatchObject({
        signal: 'SIGINT',
      });
    });

    it('should clear retained prompt interruption for a new run', async () => {
      const { logger } = createSilentLogger();
      const parser = new WorkflowParserService(runtime);
      const stepRunner = new StepRunnerService(runtime, parser, logger);
      const trigger = new TriggerService(runtime, stepRunner, logger);
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'user-prompt-workflow.yml'));
      const workflowEnv: Record<string, string> = {};

      trigger.abortActivePrompt('SIGINT');
      trigger.resetInterruption();

      await expect(trigger.handleUserPrompt(workflow, 'next run', workflowEnv, false)).resolves.toBe(true);
      expect(workflowEnv.USER_PROMPT).toBe('next run');
    });
  });

  describe('handleAgentDecision', () => {
    it('should return true for workflows without agent_decision trigger', async () => {
      const { logger } = createSilentLogger();
      const parser = new WorkflowParserService(runtime);
      const stepRunner = new StepRunnerService(runtime, parser, logger);
      const trigger = new TriggerService(runtime, stepRunner, logger);

      const workflow: Workflow = {
        on: { workflow_dispatch: {} },
        jobs: { test: { steps: [{ run: 'echo hi' }] } },
      };

      const ok = await trigger.handleAgentDecision(
        workflow,
        {},
        new Map(),
        new Map(),
        { dryRun: false, continueOnError: false, workflowDir: REPO_ROOT },
        null,
      );
      expect(ok).toBe(true);
    });
  });
});
