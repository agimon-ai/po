import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNotificationSettings } from '../../../src/services/notificationSettings';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'po-notification-settings-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const hostFile = () => path.join(home, '.po', 'config.yaml');
const workspaceFile = () => path.join(home, 'repo', '.po', 'config.yaml');

function settings(startValue?: boolean, key: 'idleCheck' | 'idleCard' = 'idleCheck') {
  const platform = createNodePlatform({ homeDirectory: home, temporaryDirectory: home });
  const options = {
    path: platform.path,
    fs: platform.env(home),
    ioContext: BACKGROUND_CONTEXT,
    homeDirectory: home,
    environment: { PO_HOME: path.join(home, '.po') },
    workspaceRoot: path.join(home, 'repo'),
  };
  return createNotificationSettings({
    invocation: { runExit: Effect.runPromiseExit },
    ...options,
    hostConfig: () => createHostConfigService(options),
    workspaceConfig: () => createWorkspaceConfigService(options),
    key,
    startValue: () => startValue,
  });
}

describe('notification settings', () => {
  it('starts from the session snapshot and defaults off', () => {
    expect(settings().enabled()).toBe(false);
    expect(settings(true).enabled()).toBe(true);
  });

  it('writes a scope, keeps other keys, and makes the write active in this session', async () => {
    await mkdir(path.dirname(hostFile()), { recursive: true });
    await writeFile(hostFile(), '# mine\nprojectTrust: ask\n');
    const current = settings();

    const result = await current.set({ scope: 'host', idleCheck: true });

    expect(result).toMatchObject({ scope: 'host', path: hostFile(), key: 'idleCheck', value: true, active: true });
    expect(current.enabled()).toBe(true);
    const text = await readFile(hostFile(), 'utf8');
    expect(text).toContain('# mine');
    expect(text).toContain('idleCheck: true');
  });

  it('lets a workspace false win over the host, and null restores inheritance', async () => {
    const current = settings();
    await current.set({ scope: 'host', idleCheck: true });
    await current.set({ scope: 'workspace', idleCheck: false });
    expect(current.enabled()).toBe(false);
    expect(await readFile(workspaceFile(), 'utf8')).toContain('idleCheck: false');

    await current.set({ scope: 'workspace', idleCheck: null });
    expect(current.enabled()).toBe(true);
  });

  it('reports a hand edit as reloadNeeded until reload applies it', async () => {
    const current = settings(false);
    await mkdir(path.dirname(hostFile()), { recursive: true });
    await writeFile(hostFile(), 'notifications:\n  idleCheck: true\n');

    expect(await current.read()).toMatchObject({ saved: true, active: false, reloadNeeded: true });
    expect(await current.reload()).toMatchObject({ saved: true, active: true, reloadNeeded: false });
  });

  it('keeps the current value when a file cannot be read, and rejects bad input', async () => {
    const current = settings(true);
    await mkdir(path.dirname(hostFile()), { recursive: true });
    await writeFile(hostFile(), 'notifications:\n  idleCheck: maybe\n');

    const view = await current.reload();
    expect(view.host.error).toMatch(/true or false/);
    expect(current.enabled()).toBe(true);
    await expect(current.set({ scope: 'repo', idleCheck: true })).rejects.toThrow(/scope/);
    await expect(current.set({ scope: 'host', idleCheck: 'yes' })).rejects.toThrow(/idleCheck/);
    await expect(current.set({ scope: 'host', idleCheck: true, idleCard: true })).rejects.toThrow(/exactly one/);
  });

  it('applies valid siblings and keeps malformed YAML private', async () => {
    await mkdir(path.dirname(workspaceFile()), { recursive: true });
    await writeFile(workspaceFile(), 'notifications:\n  idleCheck: maybe\n  idleCard: true\n');
    const card = settings(false, 'idleCard');
    expect((await card.reload()).active).toBe(true);
    await writeFile(workspaceFile(), 'private: [secret-value');
    const view = await card.reload();
    expect(view.workspace?.error).toMatch(/Invalid config/);
    expect(JSON.stringify(view)).not.toContain('secret-value');
    expect(card.enabled()).toBe(true);
  });

  it('keeps idleCard separate from idleCheck in the same file', async () => {
    const card = settings(undefined, 'idleCard');
    expect(card.enabled()).toBe(false);
    await settings().set({ scope: 'host', idleCheck: true });
    expect(await card.read()).toMatchObject({ saved: false, active: false });

    await card.set({ scope: 'host', idleCard: true });
    expect(card.enabled()).toBe(true);
    const text = await readFile(hostFile(), 'utf8');
    expect(text).toContain('idleCheck: true');
    expect(text).toContain('idleCard: true');
  });
});
