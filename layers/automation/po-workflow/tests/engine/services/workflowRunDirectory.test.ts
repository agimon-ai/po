import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

describe('WorkflowRegistryService run directory', () => {
  let directory: string;
  let runtime: ReturnType<typeof createTestWorkflowRuntime>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'workflow-run-directory-'));
    runtime = createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
    });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('puts a session-owned run in the session artifact folder', async () => {
    const artifactFolder = join(directory, 'po-artifacts', 'session-1');
    const registry = new WorkflowRegistryService(runtime, join(artifactFolder, 'workflow'));
    expect(await registry.runDirectoryFor({ workspace: 'default', runKey: 'ship-it' })).toBe(
      join(artifactFolder, 'workflows', 'default', 'ship-it'),
    );
  });

  it('keeps reading a run key whose content already sits in the old layout', async () => {
    const home = join(directory, 'po-artifacts', 'session-1', 'workflow');
    const legacy = join(home, 'workspaces', 'default', 'runs', 'ship-it');
    mkdirSync(legacy, { recursive: true });
    const registry = new WorkflowRegistryService(runtime, home);
    expect(await registry.runDirectoryFor({ workspace: 'default', runKey: 'ship-it' })).toBe(legacy);
  });

  it('keeps a host registry home in its own folder', async () => {
    const home = join(directory, '.workflow-mcp');
    const registry = new WorkflowRegistryService(runtime, home);
    expect(await registry.runDirectoryFor({ workspace: 'default', runKey: 'ship-it' })).toBe(
      join(home, 'workspaces', 'default', 'runs', 'ship-it'),
    );
  });
});
