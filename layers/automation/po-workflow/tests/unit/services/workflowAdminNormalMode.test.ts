import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { expect, it, onTestFinished, vi } from 'vitest';

import { scaffoldWorkflow, workflowTemplatePin } from '../../../src/services/scaffoldWorkflow';
import { createWorkflowAdminNamespace } from '../../../src/services/workflowAdminNamespace';
import { createWorkflowRecoverySettings } from '../../../src/services/workflowRecoverySettings';
import { createWorkflowSettings } from '../../../src/services/workflowSettings';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

async function setup() {
  const homeDirectory = await mkdtemp(join(tmpdir(), 'workflow-admin-'));
  onTestFinished(() => rm(homeDirectory, { recursive: true, force: true }));
  const cwd = join(homeDirectory, 'repo');
  const environment = { PO_HOME: join(homeDirectory, '.po') };
  const base = createTestWorkflowRuntime({
    cwd,
    homeDirectory,
    temporaryDirectory: homeDirectory,
    baseEnvironment: environment,
  });
  const options = { fs: base.fs, path: base.path!, homeDirectory, environment };
  const runtime = {
    ...base,
    hostConfig: () => createHostConfigService(options),
    workspaceConfig: () => createWorkspaceConfigService({ ...options, workspaceRoot: cwd }),
  };
  const shared = createWorkflowRecoverySettings(true);
  const refresh = vi.spyOn(shared, 'refresh');
  const settings = createWorkflowSettings({ runtime, settings: () => shared });
  const namespace = createWorkflowAdminNamespace({
    sessionId: 'normal',
    settings,
    assertAvailable() {},
    scaffold: (path, input) => scaffoldWorkflow(runtime, path, input),
    scaffoldApproval: (path, input) => workflowTemplatePin(runtime, path, input),
  });
  const bind = (approved = false, caller: 'main' | 'child' = 'main', sessionId = 'normal') =>
    namespace.bind({
      sessionId,
      caller,
      signal: new AbortController().signal,
      onDispose() {},
      ...(approved ? { approvedCall: { approvalId: 'granted' } } : {}),
    }) as Record<'scaffold' | 'read' | 'set' | 'reload', (...args: unknown[]) => Promise<unknown>>;
  const resolve = async (name: string, ...args: unknown[]) =>
    JSON.parse(JSON.stringify(await namespace.approval![name]!.resolve!(args))) as unknown[];
  return { namespace, bind, resolve, refresh, cwd, host: shared.files(runtime).host };
}

it('allows only the session main agent and requests verified owner approval for mutations', async () => {
  const { namespace, bind } = await setup();
  expect(namespace.when).toBeUndefined();
  for (const member of ['set', 'reload', 'scaffold'])
    expect(namespace.approval![member]).toMatchObject({ requirement: 'human', ownerOnly: true, verifyDevice: true });
  expect(() => bind(false, 'main', 'other')).toThrow(/another session/);
  await expect(bind(false, 'child').read()).rejects.toThrow(/main agent/);
  await expect(bind().read()).resolves.toMatchObject({ reloadNeeded: false });
});

it('requires a trusted set with the approved file revision', async () => {
  const { bind, resolve, host } = await setup();
  const edit = { scope: 'host', checkEdits: true };
  const args = await resolve('set', edit);
  await expect(bind().set(...args)).rejects.toThrow(/approval required/);
  await expect(bind(true).set(edit)).rejects.toThrow(/approval required/);
  await mkdir(dirname(host), { recursive: true });
  await writeFile(host, '# concurrent\n');
  await expect(bind(true).set(...args)).rejects.toMatchObject({ _tag: 'PoConfigConflictError' });
  await expect(bind(true).set(...(await resolve('set', edit)))).resolves.toMatchObject({ saved: true, active: true });
});

it('skips a clean reload and rejects changed bytes even when the policy value is unchanged', async () => {
  const { namespace, bind, resolve, refresh, host } = await setup();
  const policy = namespace.approval!.reload!;
  expect(await policy.applies!(undefined)).toBe(false);
  await expect(bind().reload()).resolves.toMatchObject({ refreshed: 0 });
  await mkdir(dirname(host), { recursive: true });
  const text = 'workflows: { recovery: { checkEdits: true } }\n';
  await writeFile(host, text);
  expect(await policy.applies!(undefined)).toBe(true);
  const args = await resolve('reload');
  const card = await policy.describe(args[0]);
  expect(card.details).toContainEqual({ label: 'Afterwards', value: 'on (set for this Po host)' });
  expect(card.details).toContainEqual({ label: 'Host file', value: host });
  await expect(bind().reload(...args)).rejects.toThrow(/approval required/);
  await writeFile(host, text + '# concurrent\n');
  await expect(bind(true).reload(...args)).rejects.toThrow(/changed/);
  expect(refresh).not.toHaveBeenCalled();
  await expect(bind(true).reload(...(await resolve('reload')))).resolves.toMatchObject({ refreshed: 1 });
});

it('checks absent and present destination pins before force writes', async () => {
  const { namespace, bind, resolve, cwd } = await setup();
  const input = { path: './a.yml', force: true };
  const file = join(cwd, 'a.yml');
  const absent = await resolve('scaffold', input);
  expect(absent[1]).toMatchObject({ destination: file, destinationState: { kind: 'absent' } });
  await expect(bind().scaffold(...absent)).rejects.toThrow(/approved workflow template/);
  await mkdir(cwd, { recursive: true });
  await writeFile(file, 'first');
  await expect(bind(true).scaffold(...absent)).rejects.toThrow(/destination changed/);
  const present = await resolve('scaffold', input);
  const card = await namespace.approval!.scaffold!.describe(present[0], { arguments: present });
  expect(card.content).toContain('-first');
  expect(card.content).toContain('+jobs:');
  expect(card.details).toContainEqual({ label: 'Undo', value: expect.stringContaining('no backup') });
  await writeFile(file, Array.from({ length: 9000 }, (_, i) => `old line ${i}`).join('\n'));
  await expect(resolve('scaffold', input)).rejects.toThrow(/too large to show/);
  await writeFile(file, 'second');
  await expect(bind(true).scaffold(...present)).rejects.toThrow(/destination changed/);
  expect(await readFile(file, 'utf8')).toBe('second');
  await expect(bind(true).scaffold(...(await resolve('scaffold', input)))).resolves.toEqual({ path: file });
});
