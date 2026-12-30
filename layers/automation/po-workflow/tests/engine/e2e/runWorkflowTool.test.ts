import { rmSync } from 'node:fs';
/**
 * E2E tests for RunWorkflowTool
 *
 * Tests the MCP tool end-to-end by executing real workflows
 * through the tool interface and verifying CallToolResult shape.
 */
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { RunWorkflowService } from '../../../src/services/RunWorkflowService';
import { RunWorkflowTool } from '../../../src/services/RunWorkflowTool';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const FIXTURES_DIR = resolve(fileURLToPath(new URL('../fixtures', import.meta.url)));
const WORKFLOW_HOME_ENV = 'WORKFLOW_MCP_HOME';
const ORIGINAL_WORKFLOW_HOME = process.env[WORKFLOW_HOME_ENV];
const TEST_WORKFLOW_HOME = resolve(tmpdir(), `workflow-mcp-tool-home-${process.pid}-${Date.now()}`);
const WORKFLOW_HOME = resolve(TEST_WORKFLOW_HOME, 'workspaces');

process.env[WORKFLOW_HOME_ENV] = TEST_WORKFLOW_HOME;

// Silent logger to avoid noise during tests
const silentLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
};

function getSchemaProperties(definition: { inputSchema: { properties?: unknown } }): Record<string, unknown> {
  return (definition.inputSchema.properties ?? {}) as Record<string, unknown>;
}

function getResultText(result: { content: Array<{ type: string; text?: string }> }): string {
  const firstContent = result.content[0];
  expect(firstContent?.type).toBe('text');
  return firstContent?.text ?? '';
}

const runtime = createTestWorkflowRuntime({
  cwd: FIXTURES_DIR,
  homeDirectory: TEST_WORKFLOW_HOME,
  temporaryDirectory: tmpdir(),
  baseEnvironment: { PATH: process.env.PATH, WORKFLOW_MCP_HOME: TEST_WORKFLOW_HOME },
});

describe('RunWorkflowTool E2E', () => {
  const service = new RunWorkflowService(silentLogger, { runtime });
  const tool = new RunWorkflowTool(service);

  afterAll(() => {
    rmSync(TEST_WORKFLOW_HOME, { recursive: true, force: true });
    if (ORIGINAL_WORKFLOW_HOME === undefined) {
      delete process.env[WORKFLOW_HOME_ENV];
    } else {
      process.env[WORKFLOW_HOME_ENV] = ORIGINAL_WORKFLOW_HOME;
    }
  });

  describe('getDefinition', () => {
    it('should return valid tool definition with required schema', () => {
      const def = tool.getDefinition();

      expect(def.name).toBe('run_workflow');
      expect(def.description).toBeTruthy();
      expect(def.inputSchema.type).toBe('object');
      expect(def.inputSchema.required).toEqual(['workflowPath']);
      const properties = getSchemaProperties(def);
      expect(properties.workflowPath).toBeDefined();
      expect(properties.runner).toBeDefined();
      expect(properties.cliAgent).toBeUndefined();
      expect(properties.job).toBeDefined();
      expect(properties.inputs).toBeDefined();
      expect(properties.dryRun).toBeDefined();
      expect(properties.workspace).toBeDefined();
    });
  });

  describe('execute (dry-run)', () => {
    it('should return success result for valid workflow', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        dryRun: true,
      });

      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(1);
      expect(getResultText(result)).toContain('Test Workflow');
    }, 30_000);

    it('emits lifecycle events and flushes through the injected logger', async () => {
      const events: Array<{
        name: string;
        attributes?: Record<string, string | number | boolean>;
      }> = [];
      let flushCount = 0;
      const lifecycleService = new RunWorkflowService(
        {
          info: () => {},
          error: () => {},
          warn: () => {},
          event: async (_level, name, options) => {
            events.push({ name, attributes: options?.attributes });
          },
          flush: async () => {
            flushCount += 1;
          },
        },
        { runtime },
      );
      const lifecycleTool = new RunWorkflowTool(lifecycleService);
      const workspace = 'telemetry-test';

      rmSync(resolve(WORKFLOW_HOME, workspace), { recursive: true, force: true });
      const result = await lifecycleTool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        dryRun: true,
        job: 'echo-job',
        name: 'lifecycle-telemetry',
        workspace,
      });

      const started = events.find((event) => event.name === 'workflow.run.started');
      const finished = events.find((event) => event.name === 'workflow.run.finished');
      expect(result.isError).toBeFalsy();
      expect(events.map((event) => event.name)).toEqual(
        expect.arrayContaining([
          'workflow.run.started',
          'workflow.job.started',
          'workflow.step.started',
          'workflow.step.finished',
          'workflow.job.finished',
          'workflow.run.finished',
        ]),
      );
      expect(started?.attributes?.['workflow.run.id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(finished?.attributes?.['workflow.run.id']).toBe(started?.attributes?.['workflow.run.id']);
      expect(finished?.attributes?.['workflow.run.key']).toBe('lifecycle-telemetry');
      expect(finished?.attributes?.['workflow.phase']).toBe('terminal');
      expect(finished?.attributes?.['workflow.outcome']).toBe('success');
      expect(flushCount).toBe(1);

      rmSync(resolve(WORKFLOW_HOME, workspace), { recursive: true, force: true });
    }, 30_000);

    it('should return success for matrix workflow', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'matrix-workflow.yml'),
        dryRun: true,
      });

      expect(result.isError).toBeFalsy();
      expect(getResultText(result)).toContain('matrix-job');
    }, 30_000);

    it('should pass inputs through to workflow', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        dryRun: true,
        inputs: { greeting: 'McpSaysHi' },
      });

      expect(result.isError).toBeFalsy();
      expect(getResultText(result)).toContain('McpSaysHi');
    }, 30_000);

    it('should refuse cliAgent rather than substitute a default runner', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        dryRun: true,
        cliAgent: 'codex',
      } as never);

      expect(result.isError).toBe(true);
      expect(getResultText(result)).toContain('cliAgent');
    }, 30_000);

    it('should accept runner and execute with mapped steps', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        dryRun: true,
        runner: 'codex',
      });

      expect(result.isError).toBeFalsy();
      expect(getResultText(result)).toContain('Test Workflow');
    }, 30_000);

    it('should target a specific job', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        dryRun: true,
        job: 'echo-job',
      });

      expect(result.isError).toBeFalsy();
      const text = getResultText(result);
      expect(text).toContain('echo-job');
      expect(text).not.toContain('dependent-job');
    }, 30_000);

    it('should forward workspace to the workflow registry', async () => {
      const workspace = 'boomlink';
      const runKey = 'tool-workspace-run';

      rmSync(resolve(WORKFLOW_HOME, workspace), { recursive: true, force: true });

      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        dryRun: true,
        name: 'tool-workspace-run',
        workspace,
      });

      expect(result.isError).toBeFalsy();
      const runs = await new WorkflowRegistryService(runtime).listRuns(workspace);
      expect(runs.find((run) => run.runKey === runKey)).toMatchObject({ workspace, stage: 'completed' });

      rmSync(resolve(WORKFLOW_HOME, workspace), { recursive: true, force: true });
    }, 30_000);
  });

  describe('execute (live)', () => {
    it('should execute workflow and return success', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'test-workflow.yml'),
        job: 'echo-job',
      });

      expect(result.isError).toBeFalsy();
      expect(getResultText(result)).toContain('Workflow completed successfully');
    }, 30_000);

    it('should return error result for failing workflow', async () => {
      const result = await tool.execute({
        workflowPath: resolve(FIXTURES_DIR, 'failing-workflow.yml'),
      });

      expect(result.isError).toBe(true);
      expect(getResultText(result)).toContain('Workflow failed');
    }, 30_000);
  });

  describe('execute (error handling)', () => {
    it('should return error for nonexistent workflow', async () => {
      const result = await tool.execute({
        workflowPath: '/nonexistent/workflow.yml',
      });

      expect(result.isError).toBe(true);
    }, 30_000);
  });
});
