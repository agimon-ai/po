import { realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readPresetsView, writePreset } from '@agimon-ai/po-config/presets';
import { PO_SELF_IMPROVE_CONTRACT } from '@agimon-ai/po-core/help';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createWorkspaceRegistryAsync } from '@agimon-ai/po-host-node/workspaceRegistry';
import { expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import * as servers from '../../src/builders/server/headlessServer';
import { runServerRuntime } from '../../src/builders/server/runtime';
import * as watchers from '../../src/builders/server/watcherService';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';
import { startScriptedModel } from './support/scriptedModel';

const PLUGIN_NAME = 'membership-probe';
function installProbe(directory: string) {
  const entry = './dist/extensions/server.mjs';
  mkdirSync(join(directory, 'dist/extensions'), { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: PLUGIN_NAME,
      version: '1.0.0',
      type: 'module',
      exports: { './extensions/server': entry, './package.json': './package.json' },
      poServer: { entry, dist: entry, scopes: ['session'] },
    }),
  );
  writeFileSync(
    join(directory, entry),
    `import { asContribution, defineEffectServerPlugin, defineRoute, gateAt } from ${JSON.stringify(import.meta.resolve('@agimon-ai/po-core/pluginAbi'))};
import { Effect } from ${JSON.stringify(import.meta.resolve('effect'))};
const route = defineRoute(Effect.succeed({
 basePath: '${PLUGIN_NAME}',
 start({sessionId}) {
   let count = 0;
   return { fetch: () => Response.json({sessionId,count:++count}), close() {} };
 },
}));
export const serverPlugin = defineEffectServerPlugin({
 name: '${PLUGIN_NAME}',
 session: {roots:[], contributions:{api:[gateAt()(asContribution(route))]}},
});
export default serverPlugin;`,
  );
}
it('applies workspace preset membership only to new sessions in that preset', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'po-membership-'));
  const cwd = join(root, 'workspace');
  const poHome = join(root, '.po');
  const pi = join(poHome, 'agent');
  const tokenFile = join(root, 'token');
  const pluginDir = join(root, PLUGIN_NAME);
  mkdirSync(join(cwd, '.po'), { recursive: true });
  mkdirSync(pi, { recursive: true });

  vi.stubEnv('HOME', root);
  vi.stubEnv('PI_CODING_AGENT_DIR', pi);

  const sibling = join(root, 'sibling');
  mkdirSync(join(sibling, '.po'), { recursive: true });
  const registry = await createWorkspaceRegistryAsync({ directory: join(pi, 'server') });
  await registry.add({ id: 'workspace', root: cwd });
  await registry.add({ id: 'sibling', root: sibling });
  installProbe(pluginDir);
  writeFileSync(
    join(poHome, 'presets.yaml'),
    JSON.stringify({
      defaultPreset: 'live',
      preset: { live: [], other: [], enabled: ['probe'] },
      layers: { probe: { packages: [pluginDir] } },
    }),
  );
  writeFileSync(tokenFile, 'probe-token', { mode: 0o600 });

  const model = await startScriptedModel([{ content: 'ok' }]);
  const provider = {
    baseUrl: model.baseUrl,
    api: 'openai-completions',
    apiKey: 'test',
    models: [
      {
        id: 'probe',
        name: 'Probe',
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        input: ['text', 'image'],
        contextWindow: 200000,
        maxTokens: 8192,
      },
    ],
  };
  writeFileSync(join(pi, 'models.json'), JSON.stringify({ providers: { scripted: provider } }));
  writeFileSync(join(poHome, 'config.yaml'), 'models:\n  default: scripted/probe\n');
  writeFileSync(join(poHome, 'domains.yaml'), 'domains: {default: {plugins: []}}\n');

  const stop = new AbortController();
  const listen = servers.serveHeadlessServer;
  type Listening = Parameters<typeof listen>[0] & { url: string };
  let notify!: (value: Listening) => void;
  const ready = new Promise<Listening>((resolveReady) => {
    notify = resolveReady;
  });
  const spy = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async (options) => {
    const server = await listen(options);
    notify({ ...options, url: server.url });
    return server;
  });

  // Observe the real debounced config watcher without suppressing runtime reconciliation.
  let changes = 0;
  const createWatcher = watchers.createWatcherService;
  const watching = vi.spyOn(watchers, 'createWatcherService').mockImplementation((options) =>
    createWatcher({
      ...options,
      onChange(source) {
        options.onChange(source);
        if (source === 'watch') changes++;
      },
    }),
  );
  const running = runServerRuntime(
    { noSession: true, tokenFile, launchArgs: ['--preset', 'live'], sessionName: 'probe', webPort: 0 },
    {
      cwd,
      environment: { HOME: root, PI_CODING_AGENT_DIR: pi, PO_AUTO_SYNC: '0', PATH: process.env.PATH },
      signal: stop.signal,
      notice: (message) => {
        if (/failed|error/i.test(message)) process.stderr.write(message + '\n');
      },
      resolveHarnessOptions,
    },
  );

  try {
    const { headlessHub: hub, url } = await Promise.race([
      ready,
      running.then((): never => {
        throw new Error('Server stopped before listening');
      }),
    ]);

    const files = createNodePlatform().env(root);
    async function edit(operation: 'add-layer' | 'remove-layer') {
      const view = await readPresetsView(files, root, {}, cwd, cliHost.path);
      const before = changes;
      const result = await writePreset(
        files,
        root,
        {},
        operation,
        {
          scope: 'workspace:workspace',
          name: 'live',
          layer: 'probe',
          expectedHash: view.hash,
          expectedHostHash: view.hostHash,
        },
        cwd,
        [],
        cliHost.path,
      );
      expect(result).toMatchObject({ writtenFile: join(cwd, '.po', 'presets.yaml') });
      await vi.waitFor(() => expect(changes).toBeGreaterThan(before), { timeout: 5000 });
    }
    async function launch(directory = cwd, preset = 'live') {
      const { sessionId } = await hub.sessionService.create({ cwd: directory, name: preset, selection: { preset } });
      const workspaceId = hub.session(sessionId)?.workspaceId;
      if (!workspaceId) throw new Error('Missing workspace');
      const endpoint = [
        url,
        'api/workspaces',
        encodeURIComponent(workspaceId),
        'sessions',
        encodeURIComponent(sessionId),
        'plugins',
        PLUGIN_NAME,
      ].join('/');
      return {
        workspaceId,
        sessionId,
        async check(count?: number) {
          expect(hub.sessionService.isLive(sessionId)).toBe(true);
          const response = await fetch(endpoint, { headers: { authorization: 'Bearer probe-token' } });
          expect.soft(response.status, await response.clone().text()).toBe(count ? 200 : 404);
          if (count) if (response.ok) expect.soft(await response.json()).toEqual({ sessionId, count });
        },
      };
    }
    const control = await launch(cwd, 'enabled');
    await control.check(1);
    const a = await launch();
    await a.check();
    await edit('add-layer');
    const b = await launch();
    expect(b.workspaceId).toBe(a.workspaceId);
    await b.check(1);
    const neighbor = await launch(sibling);
    expect(neighbor.workspaceId).not.toBe(a.workspaceId);
    const other = await launch(cwd, 'other');
    expect(other.workspaceId).toBe(a.workspaceId);
    await neighbor.check();
    await other.check();
    await a.check();
    await b.check(2);
    await edit('remove-layer');
    const c = await launch();
    expect(c.workspaceId).toBe(a.workspaceId);
    await c.check();
    await neighbor.check();
    await other.check();
    await (await launch(sibling)).check();
    await (await launch(cwd, 'other')).check();
    await a.check();
    await b.check(3);
    await control.check(2);

    // An explicit reload adopts the edited preset without closing the running session.
    const host = await hub.sessionParentScope(undefined);
    const selfImprove = host.resolve(PO_SELF_IMPROVE_CONTRACT);
    if (!selfImprove) throw new Error('Missing self-improve service');
    await selfImprove.reload({ scope: 'session', sessionId: b.sessionId });
    await b.check();
    await control.check(3);
  } finally {
    stop.abort();
    watching.mockRestore();
    spy.mockRestore();
    await Promise.all([running, model.close()]);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
