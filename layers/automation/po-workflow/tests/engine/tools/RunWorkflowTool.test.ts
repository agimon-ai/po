import { tmpdir } from 'node:os';

import { describe, expect, it, vi } from 'vitest';
/**
 * RunWorkflowTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Test input validation
 * - Verify ToolResult structure
 * - Check both success and error paths
 * - Mock external dependencies and services
 */

import { RunWorkflowService } from '../../../src/services/RunWorkflowService';
import { RunWorkflowTool } from '../../../src/services/RunWorkflowTool';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

type TextContent = { type: 'text'; text: string };

const runtime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});

describe('RunWorkflowTool', () => {
  it('should have correct metadata', () => {
    const tool = new RunWorkflowTool(new RunWorkflowService(undefined, { runtime }));
    const definition = tool.getDefinition();
    const inputSchema = definition.inputSchema as {
      required?: string[];
      properties: Record<string, { type?: string }>;
    };

    expect(definition.name).toBe('run_workflow');
    expect(definition.description).toContain('Run a GitHub Actions workflow file locally');
    expect(inputSchema).toBeDefined();
    expect(inputSchema.required).toContain('workflowPath');
  });

  it('should omit cliAgent from input schema', () => {
    const tool = new RunWorkflowTool(new RunWorkflowService(undefined, { runtime }));
    const definition = tool.getDefinition();
    const properties = (definition.inputSchema as { properties: Record<string, { type: string }> }).properties;

    expect(properties.cliAgent).toBeUndefined();
    expect(properties.keepWorktree).toBeUndefined();
  });

  it('should include runner in input schema', () => {
    const tool = new RunWorkflowTool(new RunWorkflowService(undefined, { runtime }));
    const definition = tool.getDefinition();
    const properties = (definition.inputSchema as { properties: Record<string, { type: string }> }).properties;

    expect(properties.runner).toBeDefined();
    expect(properties.runner.type).toBe('string');
  });

  it('should refuse the retired cliAgent input', async () => {
    const mockService = {
      run: vi.fn().mockResolvedValue({ exitCode: 0, output: 'ok' }),
    } as unknown as RunWorkflowService;

    const tool = new RunWorkflowTool(mockService);
    const result = await tool.execute({ workflowPath: 'test.yml', cliAgent: 'codex' } as never);

    expect(result.isError).toBe(true);
    expect(mockService.run).not.toHaveBeenCalled();
  });

  it('should pass runner to service', async () => {
    const mockService = {
      run: vi.fn().mockResolvedValue({ exitCode: 0, output: 'ok' }),
    } as unknown as RunWorkflowService;

    const tool = new RunWorkflowTool(mockService);
    await tool.execute({ workflowPath: 'test.yml', runner: 'ollama' });

    expect(mockService.run).toHaveBeenCalledWith(expect.objectContaining({ runner: 'ollama' }));
  });

  it('should reject retired selectors even alongside runner', async () => {
    const mockService = {
      run: vi.fn().mockResolvedValue({ exitCode: 0, output: 'ok' }),
    } as unknown as RunWorkflowService;

    const tool = new RunWorkflowTool(mockService);
    const result = await tool.execute({ workflowPath: 'test.yml', runner: 'ollama', cliAgent: 'codex' } as never);
    const payload = result.content[0] as TextContent;

    expect(result.isError).toBe(true);
    expect(payload.text).toContain('cliAgent');
    expect(mockService.run).not.toHaveBeenCalled();
  });

  it('should execute successfully with mocked service', async () => {
    const mockService = {
      run: vi.fn().mockResolvedValue({ exitCode: 0, output: 'Workflow completed' }),
    } as unknown as RunWorkflowService;

    const tool = new RunWorkflowTool(mockService);
    const result = await tool.execute({ workflowPath: '.github/workflows/test.yml' });
    const payload = result.content[0] as TextContent;

    expect(result.content).toBeDefined();
    expect(payload.type).toBe('text');
    expect(result.isError).toBeFalsy();
    expect(mockService.run).toHaveBeenCalledWith(
      expect.objectContaining({ workflowPath: '.github/workflows/test.yml' }),
    );
  });

  it('should return error for failed workflows', async () => {
    const mockService = {
      run: vi.fn().mockResolvedValue({ exitCode: 1, output: 'Step failed' }),
    } as unknown as RunWorkflowService;

    const tool = new RunWorkflowTool(mockService);
    const result = await tool.execute({ workflowPath: '.github/workflows/test.yml' });
    const payload = result.content[0] as TextContent;

    expect(result.isError).toBe(true);
    expect(payload.text).toContain('Workflow failed');
  });

  it('should handle thrown errors gracefully', async () => {
    const mockService = {
      run: vi.fn().mockRejectedValue(new Error('spawn failed')),
    } as unknown as RunWorkflowService;

    const tool = new RunWorkflowTool(mockService);
    const result = await tool.execute({ workflowPath: 'nonexistent.yml' });
    const payload = result.content[0] as TextContent;

    expect(result.isError).toBe(true);
    expect(payload.text).toContain('spawn failed');
  });
});
