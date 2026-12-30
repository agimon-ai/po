import fs from 'node:fs';
import os from 'node:os';

import { createHostConfigService, PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';

const path = createNodePlatform().path;

it('mounts plugin settings separately for the host and each admitted workspace', async () => {
  const homeDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-settings-')));
  const platform = { ...createNodePlatform(), homeDirectory };
  const hub = createHeadlessHub({ platform, manager: { closeSession: vi.fn() } as never });
  const host = { scope: 'host' } as const;
  const workspace = (workspaceId: string) => ({ scope: 'workspace', workspaceId }) as const;
  const one = workspace('one');
  const two = workspace('two');
  const send = (mount: typeof host | typeof one, route: string, method = 'GET', name?: string) =>
    hub.requestApi(
      mount,
      'plugin-settings',
      new Request('http://hub/' + route + '?workspaceRoot=' + encodeURIComponent(homeDirectory), {
        method,
        body: name ? JSON.stringify({ name, workspaceRoot: homeDirectory }) : undefined,
      }),
    );
  try {
    const parent = await hub.sessionParentScope(undefined);
    await parent.bind(
      PO_HOST_CONFIG_CONTRACT,
      createHostConfigService({ path: platform.path, fs: platform.env(homeDirectory), homeDirectory, environment: {} }),
    );
    await hub.serveScope({ ...host, homeDirectory, environment: {}, onNotice: vi.fn() }, [serverPlugin]);
    for (const mount of [one, two]) {
      const workspaceRoot = path.join(homeDirectory, mount.workspaceId);
      fs.mkdirSync(workspaceRoot);
      await hub.serveScope({ ...mount, workspaceRoot, homeDirectory, environment: {}, onNotice: vi.fn() }, [
        serverPlugin,
      ]);
    }
    for (const [mount, name] of [
      [host, 'personal'],
      [one, 'alpha'],
      [two, 'beta'],
    ] as const) {
      const response = await send(mount, 'domains', 'POST', name);
      expect(response.status, await response.text()).toBe(200);
    }
    for (const [mount, names] of [
      [host, ['personal']],
      [one, ['alpha', 'personal']],
      [two, ['beta', 'personal']],
    ] as const) {
      const response = await send(mount, 'view');
      expect(response.status).toBe(200);
      const view = (await response.json()) as { domains: { name: string }[] };
      expect(view.domains.map((domain) => domain.name).sort()).toEqual(names);
    }
    for (const [route, method] of [
      ['uploads/preview', 'POST'],
      ['uploads', 'POST'],
      ['plugins', 'DELETE'],
    ] as const) {
      expect((await send(one, route, method)).status).toBe(409);
    }
    expect((await send(workspace('missing'), 'view')).status).toBe(404);
  } finally {
    await hub.close();
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  }
});

it('refuses reads and writes without a server root even if a client supplies one', async () => {
  // Hub admission rejects rootless workspaces. Mount directly to exercise the route guard too.
  const scope = await PoServerScope.open('workspace');
  try {
    const host = createPoServerHost({
      scope: 'workspace',
      context: { scope: 'workspace', workspaceId: 'broken', homeDirectory: '/home/test', onNotice: vi.fn() },
    });
    await scope.serve({ host, platform: createNodePlatform() });
    await scope.install([serverPlugin]);
    const handler = scope.apiHandler('plugin-settings')!;
    for (const [method, route] of [
      ['GET', 'view'],
      ['POST', 'domains'],
    ]) {
      const response = await handler.fetch(new Request('http://hub/' + route + '?workspaceRoot=/client', { method }));
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("workspace's folder");
    }
  } finally {
    await scope.dispose();
  }
});
