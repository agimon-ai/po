import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createWorkflowRecoverySettings } from '../../../src/services/workflowRecoverySettings';
import type { WorkflowRecoverySettingsRuntime } from '../../../src/services/workflowRecoverySettings/type';

let home: string;
const setting = (value: boolean) => `workflows:\n  recovery:\n    checkEdits: ${value}\n`;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'po-recovery-settings-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function runtimeIn(workspace: string): WorkflowRecoverySettingsRuntime {
  const platform = createNodePlatform({ homeDirectory: home, temporaryDirectory: home });
  const fs = platform.env(home);
  const cwd = path.join(home, workspace);
  const environment = { PO_HOME: path.join(home, '.po') };
  const options = { fs, path: platform.path, homeDirectory: home, environment };
  const host = createHostConfigService(options);
  const repo = createWorkspaceConfigService({ ...options, workspaceRoot: cwd });
  return {
    fs,
    cwd,
    hostConfig: () => host,
    workspaceConfig: () => repo,
    homeDirectory: home,
    path: platform.path,
    baseEnvironment: environment,
    ioContext: BACKGROUND_CONTEXT,
  };
}

async function save(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

describe('workflow recovery settings', () => {
  it('shares one value per workspace, refreshed only by the change that applies to it', async () => {
    const settings = createWorkflowRecoverySettings(true);
    const assistantA = runtimeIn('a');
    const assistantA2 = runtimeIn('a');
    const assistantB = runtimeIn('b');
    const help = runtimeIn('a');
    const files = settings.files(assistantA);
    expect(files.workspace).toBe(path.join(home, 'a', '.po', 'config.yaml'));

    expect(await settings.policy(assistantA)).toEqual({ checkEdits: false, source: 'default' });
    expect(await settings.policy(assistantB)).toEqual({ checkEdits: false, source: 'default' });

    // Files changed on disk are not read again until a refresh.
    await save(files.host, setting(true));
    expect((await settings.policy(assistantA2)).checkEdits).toBe(false);
    expect(await settings.refresh(help, { scope: 'host' })).toEqual({ refreshed: 2, failed: [] });
    expect(await settings.policy(assistantA2)).toEqual({ checkEdits: true, source: 'host' });
    expect(await settings.policy(assistantB)).toEqual({ checkEdits: true, source: 'host' });

    // A workspace false wins over the host and leaves the other workspace alone.
    await save(files.workspace!, setting(false));
    expect(await settings.refresh(help, { scope: 'workspace', file: files.workspace! })).toEqual({
      refreshed: 1,
      failed: [],
    });
    expect(await settings.policy(assistantA)).toEqual({ checkEdits: false, source: 'workspace' });
    expect(await settings.policy(assistantB)).toEqual({ checkEdits: true, source: 'host' });
  });

  it('checks edits when the first read fails, and keeps the last good value when a refresh fails', async () => {
    const settings = createWorkflowRecoverySettings(true);
    const assistant = runtimeIn('a');
    const { host } = settings.files(assistant);
    await save(host, 'workflows:\n  recovery:\n    checkEdits: maybe\n');
    const unreadable = await settings.policy(assistant);
    expect(unreadable).toMatchObject({ checkEdits: true, source: 'unreadable' });
    expect(unreadable.error).toMatch(/true or false/);

    await save(host, setting(false));
    await settings.refresh(assistant, { scope: 'host' });
    expect(await settings.policy(assistant)).toEqual({ checkEdits: false, source: 'host' });

    await save(host, 'workflows: [');
    const result = await settings.refresh(assistant, { scope: 'host' });
    expect(result.refreshed).toBe(0);
    expect(result.failed).toEqual([{ file: settings.files(assistant).workspace, error: expect.any(String) }]);
    expect(await settings.policy(assistant)).toEqual({ checkEdits: false, source: 'host' });
  });
});
