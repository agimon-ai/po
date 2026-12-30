import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_REVIEW_CONFIG_CONTRACT, readAdmittedPoConfig } from '@agimon-ai/po-config';
import config from '@agimon-ai/po-config/extensions/server';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import review from '../../../../foundations/po-review/dist/extensions/server.mjs';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '../../../../foundations/po-review/dist/reviewSettings.mjs';
import { cliHost } from '../../src/bin/hostBootstrap';
import { createSessionSettingsRefresh } from '../../src/builders/server/sessionSettingsRefresh';

it('admits saved host reviews at the next session boundary, ignoring repository feature overrides', async () => {
  const homeDirectory = await mkdtemp(join(tmpdir(), 'po-review-refresh-'));
  const cwd = join(homeDirectory, 'project');
  const environment = { PO_HOME: join(homeDirectory, 'custom') };
  const platform = createNodePlatform({ homeDirectory });
  const onNotice = vi.fn();
  const refresh = createSessionSettingsRefresh(onNotice, cliHost.bindAsyncContext);
  const host = createPoServerHost({
    scope: 'host',
    mountChannel: () => ({ mounted: true, dispose: () => undefined }),
    context: {
      scope: 'host',
      homeDirectory,
      environment,
      onNotice,
      configurationChanged: refresh.configurationChanged,
      requestApi: async () => Response.json({ models: [{ value: 'offline/a' }, { value: 'offline/b' }] }),
    },
  });
  const project = createPoServerHost({
    scope: 'workspace',
    context: { scope: 'workspace', workspaceId: 'project', workspaceRoot: cwd, homeDirectory, environment, onNotice },
  });
  const root = await PoServerScope.open('host');
  try {
    await mkdir(join(cwd, '.po'), { recursive: true });
    await writeFile(
      join(cwd, '.po/config.yaml'),
      JSON.stringify({ review: { features: { goal: { enabled: false }, code: { models: ['untrusted/extra'] } } } }),
    );
    await root.serve({ host, platform });
    await root.install([config, review]);
    const registry = root.resolve(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT)!;
    for (const id of ['goal', 'code'])
      registry.register({
        id,
        order: 10,
        icon: 'shield',
        label: id,
        description: id,
        defaultEnabled: true,
        selection: id === 'goal' ? 'single' : 'multiple',
        maxModels: id === 'goal' ? 1 : 2,
        supportsWorkspace: true,
      });
    const workspace = await PoServerScope.open('workspace', root);
    await workspace.serve({ host: project, platform });
    await workspace.install([config, review]);
    const local = project.handlerFor('review-settings')!;
    expect(await (await local.fetch(new Request('http://localhost/'))).json()).toMatchObject({ writable: false });
    expect((await local.fetch(new Request('http://localhost/', { method: 'PUT' }))).status).toBe(403);
    const session = await PoServerScope.open('session', workspace);
    const context = {
      cwd,
      sessionId: 'active',
      configHomeDirectory: homeDirectory,
      configEnvironment: environment,
      environment: { PO_HOME: join(homeDirectory, 'profile') },
      client: { notify: onNotice },
      session: {},
    };
    const headless = {
      context,
      forOwner: () => headless,
      registerActivity: (activity: { start: () => unknown }) => ({ dispose: activity.start() }),
      registerResource: () => ({ dispose: vi.fn() }),
    } as unknown as PoHeadlessHostService;
    await session.bind(PoHeadlessHost, headless);
    let release!: () => void;
    const boundary = new Promise<void>((resolve) => {
      release = resolve;
    });
    const atBoundary = vi.fn(async (apply: () => Promise<void>) => {
      await boundary;
      await apply();
    });
    session.own(
      refresh.follow(session, atBoundary, (root) =>
        readAdmittedPoConfig(platform.env(cwd), context, root, undefined, cliHost.path),
      ),
    );
    await session.install([config]);
    const service = session.resolve(PO_REVIEW_CONFIG_CONTRACT)!;
    const resolve = (id: string) => service.resolveFeature(id, { defaultEnabled: true });
    const inFlight = resolve('goal');
    expect(inFlight).toMatchObject({ enabled: true, enabledOrigin: 'default' });
    expect(resolve('code').models).toEqual([]);
    const api = host.handlerFor('review-settings')!;
    const save = await api.fetch(
      new Request('http://localhost/', {
        method: 'PUT',
        body: JSON.stringify({
          expectedHash: '',
          changes: [
            { id: 'goal', enabled: false },
            { id: 'code', models: ['offline/a', 'offline/b'] },
          ],
        }),
      }),
    );
    expect(save.status, await save.text()).toBe(200);
    expect(atBoundary).toHaveBeenCalledOnce();
    expect(resolve('goal')).toEqual(inFlight);
    expect(resolve('code').models).toEqual([]);
    release();
    await atBoundary.mock.results[0]!.value;
    expect(resolve('goal')).toMatchObject({ enabled: false, enabledOrigin: 'host' });
    expect(resolve('code')).toMatchObject({ models: ['offline/a', 'offline/b'], modelsOrigin: 'host' });
    expect(inFlight.enabled).toBe(true);
    expect(onNotice).not.toHaveBeenCalled();
  } finally {
    await root.dispose();
    project.dispose();
    host.dispose();
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

it('runs configurationChanged in the creation-time async context rather than the caller context', async () => {
  const storage = new AsyncLocalStorage<string>();
  const seen: Array<string | undefined> = [];
  const refresh = storage.run('host', () => createSessionSettingsRefresh(vi.fn(), cliHost.bindAsyncContext));
  const scope = await PoServerScope.open('session');
  try {
    const configService = {
      generation: 1,
      getSnapshot: () => ({ harness: { root: undefined } }),
      applySettings: () => undefined,
    };
    await scope.bind((await import('@agimon-ai/po-config')).PO_CONFIG_CONTRACT, configService as never);
    scope.own(
      refresh.follow(
        scope,
        async (apply) => {
          seen.push(storage.getStore());
          await apply();
        },
        async () => {
          seen.push(storage.getStore());
          return {} as never;
        },
      ),
    );
    storage.run('request', () => {
      refresh.configurationChanged();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual(['host', 'host']);
  } finally {
    await scope.dispose();
  }
});
