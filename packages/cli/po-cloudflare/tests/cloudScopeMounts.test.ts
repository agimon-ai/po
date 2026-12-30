import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createHostConfigService,
  createWorkspaceConfigService,
  PO_HOST_CONFIG_CONTRACT,
  PO_WORKSPACE_CONFIG_CONTRACT,
} from '@agimon-ai/po-config';
import { createHeadlessHub, type HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

vi.mock('virtual:po-server-packages', () => ({
  default: {
    '@agimon-ai/po-config': () => import('@agimon-ai/po-config/extensions/server'),
    '@agimon-ai/po-team': () => import('@agimon-ai/po-team/extensions/server'),
    '@agimon-ai/po-plan': () => import('@agimon-ai/po-plan/extensions/server'),
    '@agimon-ai/po-codemode': () => import('@agimon-ai/po-codemode/extensions/server'),
    '@agimon-ai/po-help': () => import('@agimon-ai/po-help/extensions/server'),
  },
  contentRevisions: {},
  localePacks: {},
  packageLocales: {},
}));

const { bindPlanSettings, loadEdgePackages } = await import('../src/composition/serverPackages');

it('keeps the config engine without shadowing the workspace settings supplied by the session object', async () => {
  const packages = await loadEdgePackages('session', vi.fn());
  const config = packages.find(({ plugin }) => plugin.name === '@agimon-ai/po-config')?.plugin;
  expect(config?.provides?.workspace?.map((tag) => tag.po.id)).toEqual(['po/config-engine']);
  expect(config?.provides?.session?.map((tag) => tag.po.id)).toContain('po/session-config-store');
});
function checkReconnect(hub: HeadlessHub, cwd: string, workspaceId: string) {
  const host = {
    onPresentationFrame: () => () => {},
    runtime: { exited: new Promise(() => {}) },
  } as unknown as HeadlessSessionHost;
  hub.register({ id: 'active', name: 'Active', cwd, workspaceId, createdAt: new Date().toISOString(), host });
  const type = 'codemode_background';
  const payload = { scripts: [{ id: 'still-running' }] };
  const disconnect = hub.acquireChannelInterest?.('active', [type]);
  hub.directEvents.publish(type, 'active', payload);
  disconnect?.();
  const release = hub.acquireChannelInterest?.('active', [type]);
  expect(hub.channelFrames('active', undefined, new Set([type]))).toEqual([{ type, sessionId: 'active', payload }]);
  release?.();
}

it('refreshes cached Plan pickers on separate session hosts after owner settings notifications', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-cloud-plan-'));
  const platform = createNodePlatform({ homeDirectory });
  const saved = { fs: platform.env(homeDirectory), path: platform.path, environment: {}, homeDirectory };
  const hub = () => createHeadlessHub({ platform, manager: createHeadlessSessionManager() });
  const owner = hub();
  const sessions = [hub(), hub()];
  const context = { scope: 'host', environment: {}, homeDirectory, onNotice: vi.fn() } as const;
  const api = (target: HeadlessHub, init?: RequestInit) =>
    target.requestApi({ scope: 'host' }, 'plan-modes', new Request('https://test/modes', init));
  const read = async (target: HeadlessHub) =>
    (await api(target)).json() as Promise<{
      host: { hash: string; modes: Record<string, unknown> };
    }>;
  const changes = new Set<() => void | Promise<void>>();
  try {
    await owner.serveScope(context, await loadEdgePackages('owner', context.onNotice));
    const listeners = [];
    for (const session of sessions) {
      const host = await session.sessionParentScope(undefined);
      const config = createHostConfigService(saved);
      await host.bind(PO_HOST_CONFIG_CONTRACT, config);
      await bindPlanSettings(host, changes);
      await session.serveScope(context, await loadEdgePackages('host', context.onNotice));
      const listener = vi.fn();
      host
        .resolve<{ subscribe(listener: () => void): void }>({ name: 'po/plan-modes', scope: 'host' })!
        .subscribe(listener);
      listeners.push(listener);
      expect((await read(session)).host.modes).toEqual({});
    }
    const result = await api(owner, {
      method: 'PUT',
      body: JSON.stringify({
        id: 'arch',
        label: 'Architecture',
        brief: 'Compare two designs.',
        expectedHash: (await read(owner)).host.hash,
      }),
    });
    expect(result.status, await result.text()).toBe(200);
    expect(changes.size).toBe(2);
    for (const method of ['PUT', 'DELETE']) {
      const denied = await api(sessions[0]!, {
        method,
        body: JSON.stringify({
          id: 'arch',
          label: 'Private',
          brief: 'Local change',
          expectedHash: (await read(owner)).host.hash,
        }),
      });
      expect(denied.status).toBe(403);
      expect(await denied.text()).toContain('Settings > Plan modes');
    }
    for (const session of sessions) expect((await read(session)).host.modes).toEqual({});
    await Promise.all([...changes].map((refresh) => Promise.resolve().then(refresh)));
    for (const listener of listeners) expect(listener).toHaveBeenCalledOnce();
    for (const session of sessions)
      expect((await read(session)).host.modes.arch).toMatchObject({ label: 'Architecture' });
  } finally {
    await Promise.all([owner, ...sessions].map((target) => target.close()));
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
  expect(changes.size).toBe(0);
});

it('mounts owner and workspace Team settings separately and releases the session host on reload', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-cloud-scopes-'));
  const workspaceRoot = path.join(homeDirectory, 'project');
  const platform = createNodePlatform({ homeDirectory });
  const saved = { fs: platform.env(workspaceRoot), path: platform.path, environment: {}, homeDirectory };
  const workspace = { scope: 'workspace', workspaceId: 'project' } as const;
  const onNotice = vi.fn();
  const context = { environment: {}, homeDirectory, onNotice };
  try {
    fs.mkdirSync(path.join(workspaceRoot, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceRoot, '.po', 'config.yaml'),
      JSON.stringify({ subagents: { agents: { reviewer: { model: 'a/one' } } } }),
    );
    for (const target of ['owner', 'host', 'host'] as const) {
      const hub = createHeadlessHub({ platform, manager: createHeadlessSessionManager() });
      try {
        const host = await hub.sessionParentScope(undefined);
        if (target !== 'owner') await host.bind(PO_HOST_CONFIG_CONTRACT, createHostConfigService(saved));
        await hub.serveScope({ scope: 'host', ...context }, await loadEdgePackages(target, onNotice));
        if (target === 'owner') {
          const read = await hub.requestApi(
            { scope: 'host' },
            'settings',
            new Request('https://test/?key=subagents.agents.personal.model'),
          );
          const before = (await read.json()) as { hashes: { host: string } };
          const write = await hub.requestApi(
            { scope: 'host' },
            'settings',
            new Request('https://test/value', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                repoRoot: '',
                scope: 'host',
                keyPath: ['subagents', 'agents', 'personal', 'model'],
                value: 'a/one',
                expectedHash: before.hashes.host,
              }),
            }),
          );
          expect(write.status, await write.text()).toBe(200);
        }
        const request = () => new Request('https://test/agents');
        const listing = await hub.requestApi({ scope: 'host' }, 'team-settings', request());
        expect(listing.status).toBe(200);
        expect(await listing.json()).toEqual({ agents: [{ name: 'personal', description: '' }] });
        if (target === 'owner') continue;
        const parent = await hub.sessionParentScope(workspace.workspaceId);
        await parent.bind(PO_WORKSPACE_CONFIG_CONTRACT, createWorkspaceConfigService({ ...saved, workspaceRoot }));
        await hub.serveScope(
          { ...workspace, workspaceRoot, ...context },
          await loadEdgePackages('workspace', onNotice),
        );
        const local = await hub.requestApi(workspace, 'team-settings', request());
        expect(local.status).toBe(200);
        expect(await local.json()).toEqual({
          agents: [
            { name: 'personal', description: '' },
            { name: 'reviewer', description: '' },
          ],
        });
        const simulation = await hub.requestApi(workspace, 'brain', new Request('https://test/simulation'));
        expect(await simulation.json()).toEqual({ enabled: false });

        checkReconnect(hub, workspaceRoot, workspace.workspaceId);
        expect(hub.channelTypes()).toEqual(
          expect.arrayContaining(['codemode_background', 'subagent_catalog', 'subagent_runs']),
        );
      } finally {
        await hub.close();
        expect(hub.channelTypes()).toHaveLength(0);
      }
    }
    expect(onNotice.mock.calls).toEqual([]);
  } finally {
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});

// Simulate the one-session DO boot branch, including a second boot on the same storage.
it.each([undefined, 'project'])('leaves no timers or settings listeners for workspace %s', async (workspaceId) => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-cloud-reboot-'));
  const workspaceRoot = path.join(homeDirectory, 'project');
  const changes = new Set<() => void | Promise<void>>();
  const context = { environment: {}, homeDirectory, onNotice: vi.fn() };
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  try {
    fs.mkdirSync(workspaceRoot);
    const boot = async () => {
      const platform = createNodePlatform({ homeDirectory });
      const saved = { fs: platform.env(workspaceRoot), path: platform.path, environment: {}, homeDirectory };
      const hub = createHeadlessHub({ platform, manager: createHeadlessSessionManager() });
      try {
        const host = await hub.sessionParentScope(undefined);
        await host.bind(PO_HOST_CONFIG_CONTRACT, createHostConfigService(saved));
        await bindPlanSettings(host, changes);
        await hub.serveScope({ scope: 'host', ...context }, await loadEdgePackages('host', context.onNotice));
        const parent = await hub.sessionParentScope(workspaceId);
        if (workspaceId) {
          await parent.bind(PO_WORKSPACE_CONFIG_CONTRACT, createWorkspaceConfigService({ ...saved, workspaceRoot }));
          await hub.serveScope(
            { scope: 'workspace', workspaceId, workspaceRoot, ...context },
            await loadEdgePackages('workspace', context.onNotice),
          );
        }
        expect(parent === host).toBe(!workspaceId);
        if (workspaceId) expect(parent.resolve(PO_WORKSPACE_CONFIG_CONTRACT)).toBeDefined();
        expect(() => host.resolve(PO_WORKSPACE_CONFIG_CONTRACT)).toThrow(/cannot see the workspace contract/);
        expect(changes.size).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
        const settings = parent.resolve({ name: 'po/plan-modes', scope: 'host' });
        expect(settings).toBeDefined();
        return settings;
      } finally {
        await hub.close();
        expect(changes.size).toBe(0);
        expect(hub.channelTypes()).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
      }
    };
    expect(await boot()).not.toBe(await boot());
    expect(context.onNotice).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});
