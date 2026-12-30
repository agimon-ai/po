import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWorkflowAdminNamespace } from '../../../src/services/workflowAdminNamespace';
import { createWorkflowRecoverySettings } from '../../../src/services/workflowRecoverySettings';
import type { WorkflowRecoverySettingsRuntime } from '../../../src/services/workflowRecoverySettings/type';
import { createWorkflowSettings } from '../../../src/services/workflowSettings';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'po-workflow-settings-'));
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

const run = (caller: 'main' | 'child', sessionId = 'help-session') => ({
  sessionId,
  caller,
  signal: new AbortController().signal,
  onDispose: () => {},
});

describe('workflow settings', () => {
  it('reaches other assistants on their next recovery and keeps comments, a removal and a hand edit apart', async () => {
    const shared = createWorkflowRecoverySettings(true);
    const help = createWorkflowSettings({ runtime: runtimeIn('a'), settings: () => shared });
    const assistant = runtimeIn('a');
    expect((await shared.policy(assistant)).checkEdits).toBe(false);

    const hostFile = shared.files(assistant).host;
    await mkdir(path.dirname(hostFile), { recursive: true });
    await writeFile(hostFile, '# kept\nprojectTrust: ask\n');
    expect(await help.set({ scope: 'host', checkEdits: true })).toMatchObject({
      saved: true,
      active: true,
      appliesTo: 'every session on this host',
    });
    expect(await shared.policy(assistant)).toEqual({ checkEdits: true, source: 'host' });
    expect(await readFile(hostFile, 'utf8')).toContain('# kept');

    // A workspace false wins; removing it hands the host value back.
    await help.set({ scope: 'workspace', checkEdits: false });
    expect(await shared.policy(assistant)).toEqual({ checkEdits: false, source: 'workspace' });
    await help.set({ scope: 'workspace', checkEdits: null });
    expect(await shared.policy(assistant)).toEqual({ checkEdits: true, source: 'host' });

    // A hand edit is saved but not active until reload().
    await writeFile(hostFile, 'workflows:\n  recovery:\n    checkEdits: false\n');
    expect(await help.read()).toMatchObject({
      active: { checkEdits: true },
      saved: { checkEdits: false },
      reloadNeeded: true,
    });
    expect(await help.reload()).toMatchObject({ refreshed: 1, failed: [] });
    expect(await shared.policy(assistant)).toEqual({ checkEdits: false, source: 'host' });
  });

  it('reports a save the shared copy could not pick up as saved but not active', async () => {
    const real = createWorkflowRecoverySettings(true);
    const broken = { ...real, refresh: async () => ({ refreshed: 0, failed: [{ file: 'x', error: 'disk gone' }] }) };
    const help = createWorkflowSettings({ runtime: runtimeIn('a'), settings: () => broken });
    expect(await help.set({ scope: 'host', checkEdits: true })).toMatchObject({
      saved: true,
      active: false,
      error: 'Saved, but not yet active: disk gone',
    });
    await expect(help.set({ scope: 'host', checkEdits: 'yes' })).rejects.toThrow(/true, false, or null/);
  });

  it('asks the person for every write and refuses outside Help mode, another session and subagents', async () => {
    const shared = createWorkflowRecoverySettings(false);
    const settings = createWorkflowSettings({ runtime: runtimeIn('a'), settings: () => shared });
    let help = true;
    const namespace = createWorkflowAdminNamespace({
      sessionId: 'help-session',
      settings,
      scaffold: async () => '',
      assertAvailable: () => {
        if (!help) throw new Error('workflowAdmin needs Help mode.');
      },
    });
    const policy = namespace.approval!.set!;
    expect(policy.requirement).toBe('human');
    const [resolved] = await policy.resolve!([{ scope: 'host', checkEdits: false, extra: 1 }]);
    const card = await policy.describe(resolved);
    expect(card.source).toBe('Workflow');
    expect(card.title).toBe('Change workflow edit checks (host)');
    expect(card.details).toContainEqual({ label: 'Afterwards', value: 'off' });

    expect(() => namespace.bind(run('main', 'other'))).toThrow(/another session/);
    const child = namespace.bind(run('child')) as Record<string, (input?: unknown) => Promise<unknown>>;
    await expect(child.set!({ scope: 'host', checkEdits: true })).rejects.toThrow(/needs the main agent/);
    const main = namespace.bind(run('main')) as Record<string, (input?: unknown) => Promise<unknown>>;
    expect(await main.read!()).toMatchObject({ shared: false, active: { checkEdits: false, source: 'default' } });
    help = false;
    await expect(main.read!()).rejects.toThrow(/needs Help mode/);
  });
});

it('uses scoped providers for saved values, approval and reload without plugin reads', async () => {
  const base = runtimeIn('a');
  const shared = createWorkflowRecoverySettings(true);
  const { workspace } = shared.files(base);
  await mkdir(path.dirname(workspace!), { recursive: true });
  await writeFile(workspace!, 'workflows: { recovery: { checkEdits: true } }');
  const readTextFile = vi.fn().mockRejectedValue(new Error('forbidden'));
  const provider = base.workspaceConfig!()!;
  let current: typeof provider | undefined = {
    ...provider,
    read: async () => ({
      path: workspace!,
      text: undefined,
      settings: { projectTrust: 'ask', workflows: { recovery: { checkEdits: false } } },
    }),
  };
  const runtime = { ...base, fs: { ...base.fs, readTextFile }, workspaceConfig: () => current };
  const help = createWorkflowSettings({ runtime, settings: () => shared });
  expect(await help.read()).toMatchObject({ active: { checkEdits: false, source: 'workspace' } });
  expect(await help.approvalDetails({ scope: 'workspace', checkEdits: true })).toEqual({
    path: workspace,
    current: false,
    expectedHash: '',
  });
  current = undefined;
  expect(await help.reload()).toMatchObject({ refreshed: 0, failed: [{ file: workspace }] });
  expect(await shared.policy(runtime)).toEqual({ checkEdits: false, source: 'workspace' });
  current = provider;
  expect(await help.read()).toMatchObject({ saved: { checkEdits: true }, reloadNeeded: true });
  expect(await help.reload()).toMatchObject({ refreshed: 1 });
  expect(readTextFile).not.toHaveBeenCalled();
});
