import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Schema as S } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { WorkflowSchema } from '../../../src/schemas/workflowEngine';
import { createWorkflowSkeleton, scaffoldWorkflow } from '../../../src/services/scaffoldWorkflow';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const tempDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-scaffold-'));
  tempDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

describe('createWorkflowSkeleton', () => {
  it('is a valid workflow and documents every supported configuration group', () => {
    const skeleton = createWorkflowSkeleton();

    expect(() => S.decodeUnknownSync(WorkflowSchema)(parseYaml(skeleton))).not.toThrow();
    expect(skeleton).toContain('# on:');
    expect(skeleton).toContain('# env:');
    expect(skeleton).toContain('# run-directory:');
    expect(skeleton).toContain('# artifacts:');
    expect(skeleton).toContain('# pre:');
    expect(skeleton).toContain('# post:');
    expect(skeleton).toContain('# repair:');
    expect(skeleton).toContain('# preJob:');
    expect(skeleton).toContain('# postJob:');
    expect(skeleton).toContain('# isolation: checkout');
    expect(skeleton).toContain('# strategy:');
    expect(skeleton).toContain('# interactiveRun:');
    expect(skeleton).toContain('# uses:');
    expect(skeleton).toContain('# with:');
  });
});

describe('scaffoldWorkflow', () => {
  it('creates parent directories and writes the skeleton', async () => {
    const directory = await createTempDirectory();
    const filePath = join(directory, 'nested', 'example.workflow.yml');

    await expect(
      scaffoldWorkflow(
        createTestWorkflowRuntime({
          cwd: directory,
          homeDirectory: directory,
          temporaryDirectory: directory,
          baseEnvironment: {},
        }),
        filePath,
      ),
    ).resolves.toBe(filePath);
    await expect(readFile(filePath, 'utf8')).resolves.toBe(createWorkflowSkeleton());
  });

  it('does not overwrite an existing workflow without force', async () => {
    const directory = await createTempDirectory();
    const filePath = join(directory, 'example.workflow.yml');
    await writeFile(filePath, 'existing workflow\n');

    await expect(
      scaffoldWorkflow(
        createTestWorkflowRuntime({
          cwd: directory,
          homeDirectory: directory,
          temporaryDirectory: directory,
          baseEnvironment: {},
        }),
        filePath,
      ),
    ).rejects.toThrow('Pass --force to overwrite it.');
    await expect(readFile(filePath, 'utf8')).resolves.toBe('existing workflow\n');
  });

  it('overwrites an existing workflow with force', async () => {
    const directory = await createTempDirectory();
    const filePath = join(directory, 'example.workflow.yml');
    await writeFile(filePath, 'existing workflow\n');

    await scaffoldWorkflow(
      createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: {},
      }),
      filePath,
      { force: true },
    );

    await expect(readFile(filePath, 'utf8')).resolves.toBe(createWorkflowSkeleton());
  });
});
