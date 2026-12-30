import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { defaultCatalogDeps } from '../../../src/services/workflowCatalogDeps';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function workflowFile(contents: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-catalog-deps-'));
  directories.push(directory);
  const file = path.join(directory, 'check.workflow.yml');
  fs.writeFileSync(file, contents);
  return file;
}

const workflow = (runConfig: string) => `name: Check
jobs:
  agent:
    steps:
      - name: Write a note
        run: echo fallback
        runConfig:
${runConfig}
        customRun:
          prompt: Write the note.
`;

function deps() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-catalog-runtime-'));
  directories.push(directory);
  return defaultCatalogDeps(
    createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
    }),
  );
}

describe('defaultCatalogDeps', () => {
  it('projects safe warnings and preserves falsy defaults', async () => {
    const file = workflowFile(
      'on: { workflow_dispatch: { inputs: { a: { default: false }, b: { default: 0 }, c: { default: "" } } } }\ncommands: { agent: { inProcess: true } }\njobs: { build: { steps: [{ prompt: go, interactiveRun: [{ command: agent, choice: missing }] }] } }',
    );
    expect(await deps().summarize(file)).toMatchObject({
      warnings: [{ code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'inherited' }],
      inputs: [
        { name: 'a', default: 'false' },
        { name: 'b', default: '0' },
        { name: 'c', default: '' },
      ],
    });
  });
  it('marks a workflow Po would fail mid-run, such as a misspelled runConfig key, as one that cannot launch', async () => {
    const detail = await deps().summarize(workflowFile(workflow('          prest: dev')));

    expect(detail.error).toBe('jobs.agent › Write a note: runConfig key "prest" is not a host setting.');
  });

  it("leaves a workflow that only uses Po's keys as it is", async () => {
    const detail = await deps().summarize(workflowFile(workflow('          preset: dev\n          thinking: low')));

    expect(detail.error).toBeUndefined();
    expect(detail.jobs).toHaveLength(1);
  });
});
