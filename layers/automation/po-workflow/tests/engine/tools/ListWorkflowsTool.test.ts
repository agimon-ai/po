import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ListWorkflowsTool } from '../../../src/services/ListWorkflowsTool';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const tempDirectories: string[] = [];
type TextContent = { type: 'text'; text: string };

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-list-tool-'));
  tempDirectories.push(directory);
  return directory;
}

async function writeWorkflow(root: string, path: string, name: string, tags: string[]): Promise<void> {
  const fullPath = join(root, path);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, `name: ${name}\ntags: [${tags.join(', ')}]\njobs: {}\n`);
}

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

const runtime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});

describe('ListWorkflowsTool', () => {
  it('should expose pagination and tag filter inputs', () => {
    const definition = new ListWorkflowsTool(runtime).getDefinition();
    const inputSchema = definition.inputSchema as {
      properties: Record<string, unknown>;
      required?: string[];
    };

    expect(definition.name).toBe('list_workflows');
    expect(inputSchema.required).toBeUndefined();
    expect(inputSchema.properties.directory).toBeDefined();
    expect(inputSchema.properties.page).toBeDefined();
    expect(inputSchema.properties.pageSize).toBeDefined();
    expect(inputSchema.properties.tags).toBeDefined();
  });

  it('should return filtered workflows with tag facets and clear pagination metadata', async () => {
    const directory = await createTempDirectory();
    await writeWorkflow(directory, 'a.workflow.yml', 'Alpha', ['frontend', 'deploy']);
    await writeWorkflow(directory, 'b.workflow.yml', 'Beta', ['frontend', 'test']);
    await writeWorkflow(directory, 'c.workflow.yml', 'Gamma', ['backend', 'deploy']);
    const tool = new ListWorkflowsTool(runtime);

    const result = await tool.execute({
      directory,
      page: 1,
      pageSize: 1,
      tags: ['FRONTEND'],
    });
    const payload = result.content[0] as TextContent;
    const page = JSON.parse(payload.text) as {
      pagination: {
        currentPage: number;
        hasNextPage: boolean;
        totalPages: number;
        totalWorkflows: number;
      };
      tags: Array<{ count: number; tag: string }>;
      workflows: Array<{ name: string; tags: string[] }>;
    };

    expect(result.isError).toBeFalsy();
    expect(page.pagination).toEqual({
      currentPage: 1,
      hasNextPage: true,
      hasPreviousPage: false,
      pageSize: 1,
      totalPages: 2,
      totalWorkflows: 2,
    });
    expect(page.tags).toEqual([
      { count: 1, tag: 'deploy' },
      { count: 2, tag: 'frontend' },
      { count: 1, tag: 'test' },
    ]);
    expect(page.workflows).toEqual([
      {
        description: '',
        name: 'Alpha',
        path: 'a.workflow.yml',
        tags: ['deploy', 'frontend'],
      },
    ]);
  });
});
