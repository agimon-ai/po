import { tmpdir } from 'node:os';

import { describe, expect, it, vi } from 'vitest';

import { RecoverWorkflowService } from '../../../src/services/RecoverWorkflowService';
import { RecoverWorkflowTool } from '../../../src/services/RecoverWorkflowTool';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

type TextContent = { type: 'text'; text: string };

const runtime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});

describe('RecoverWorkflowTool', () => {
  it('should have correct metadata', () => {
    const tool = new RecoverWorkflowTool(new RecoverWorkflowService(runtime));
    const definition = tool.getDefinition();
    const inputSchema = definition.inputSchema as {
      properties: Record<string, { type?: string }>;
      required?: string[];
    };

    expect(definition.name).toBe('recover_workflow');
    expect(definition.description).toContain('Recover a failed workflow run');
    expect(inputSchema.required).toContain('runKey');
    expect(inputSchema.properties.workspace).toBeDefined();
    expect(inputSchema.properties.job).toBeDefined();
    expect(inputSchema.properties.runner).toBeDefined();
    expect(inputSchema.properties.dryRun).toBeDefined();
  });

  it('should delegate recovery to the service', async () => {
    const mockService = {
      recover: vi.fn().mockResolvedValue({ exitCode: 0, output: 'recovered-output' }),
    } as unknown as RecoverWorkflowService;
    const tool = new RecoverWorkflowTool(mockService);

    const result = await tool.execute({ runKey: 'failed-run', workspace: 'default' });
    const payload = result.content[0] as TextContent;

    expect(result.isError).toBeFalsy();
    expect(payload.text).toBe('recovered-output');
    expect(mockService.recover).toHaveBeenCalledWith({ runKey: 'failed-run', workspace: 'default' });
  });

  it('should return tool errors for failed recoveries', async () => {
    const mockService = {
      recover: vi.fn().mockResolvedValue({ exitCode: 1, output: 'still failing' }),
    } as unknown as RecoverWorkflowService;
    const tool = new RecoverWorkflowTool(mockService);

    const result = await tool.execute({ runKey: 'failed-run' });
    const payload = result.content[0] as TextContent;

    expect(result.isError).toBe(true);
    expect(payload.text).toBe('still failing');
  });

  it('should handle thrown errors gracefully', async () => {
    const mockService = {
      recover: vi.fn().mockRejectedValue(new Error('missing metadata')),
    } as unknown as RecoverWorkflowService;
    const tool = new RecoverWorkflowTool(mockService);

    const result = await tool.execute({ runKey: 'failed-run' });
    const payload = result.content[0] as TextContent;

    expect(result.isError).toBe(true);
    expect(payload.text).toContain('missing metadata');
  });
});
