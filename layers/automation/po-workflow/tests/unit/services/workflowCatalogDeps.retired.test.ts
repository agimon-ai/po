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

function tempDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function launchError(runConfig: string): Promise<string | undefined> {
  const file = path.join(tempDirectory('po-catalog-retired-'), 'check.workflow.yml');
  fs.writeFileSync(
    file,
    `name: Check
jobs:
  agent:
    steps:
      - name: Write a note
        run: echo fallback
        runConfig:
          ${runConfig}
        customRun:
          prompt: Write the note.
`,
  );
  const directory = tempDirectory('po-catalog-runtime-');
  const deps = defaultCatalogDeps(
    createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
    }),
  );
  return (await deps.summarize(file)).error;
}

describe('workflow catalog with renamed runConfig keys', () => {
  it('names the replacement of a renamed key instead of calling it a typo', async () => {
    expect(await launchError('majorMode: dev')).toBe(
      'jobs.agent › Write a note: runConfig.majorMode was renamed to preset.',
    );
    expect(await launchError('minorModes: [plan]')).toBe(
      'jobs.agent › Write a note: runConfig.minorModes was renamed to modes.',
    );
  });

  it('keeps the plain message for a key that was never Po’s', async () => {
    expect(await launchError('prest: dev')).toBe(
      'jobs.agent › Write a note: runConfig key "prest" is not a host setting.',
    );
  });
});
