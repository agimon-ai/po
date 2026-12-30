import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectWorkflowFile } from '../../../src/exports';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function workspace(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-inspection-'));
  directories.push(directory);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
  return directory;
}

/** The host capabilities a Node composition root admits for `cwd`. */
function host(cwd: string) {
  return { cwd, homeDirectory: tmpdir(), temporaryDirectory: tmpdir(), fs: createNodePlatform().env(cwd) };
}

describe('inspectWorkflowFile', () => {
  it('parses a workflow on Node without a shell and narrows the job order', async () => {
    const cwd = workspace({
      'two.workflow.yml':
        'name: Two\njobs:\n  a:\n    steps:\n      - run: echo a\n  b:\n    needs: [a]\n    steps:\n      - run: echo b\n',
    });
    const path = join(cwd, 'two.workflow.yml');
    expect(await inspectWorkflowFile(path, host(cwd))).toMatchObject({
      schemaVersion: 1,
      path,
      template: false,
      definition: { name: 'Two' },
      jobOrder: ['a', 'b'],
    });
    expect((await inspectWorkflowFile('two.workflow.yml', { ...host(cwd), job: 'a' })).jobOrder).toEqual(['a']);
  });

  it('parses a partial template without concrete validation and refuses a job for it', async () => {
    const cwd = workspace({ 'base.yml': 'jobs:\n  .shared:\n    steps: []\n', 'empty.yml': 'name: Empty\n' });
    expect(await inspectWorkflowFile('base.yml', { ...host(cwd), template: true })).toMatchObject({
      template: true,
      jobOrder: [],
      definition: { jobs: { '.shared': {} } },
    });
    await expect(inspectWorkflowFile('base.yml', { ...host(cwd), template: true, job: 'a' })).rejects.toThrow(
      'Template inspection does not support a job.',
    );
    await expect(inspectWorkflowFile('empty.yml', host(cwd))).rejects.toThrow('jobs');
  });
});
