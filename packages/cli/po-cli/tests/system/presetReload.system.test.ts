import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_SELF_IMPROVE_CONTRACT } from '@agimon-ai/po-core/help';
import { expect, it, vi } from 'vitest';

import * as servers from '../../src/builders/server/headlessServer';
import { runServerRuntime } from '../../src/builders/server/runtime';
import * as reloads from '../../src/builders/server/scopeReloadController';
import * as watchers from '../../src/builders/server/watcherService';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';
import { startScriptedModel } from './support/scriptedModel';

const PLUGIN_NAME = 'preset-reload-probe';
const PROVIDER = 'preset-host-provider';

function writeProbePlugin(directory: string, version: string, pluginAbiUrl: string, effectUrl: string) {
  const srcDir = join(directory, 'src');
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify(
      {
        name: PLUGIN_NAME,
        private: true,
        version: '0.0.1',
        type: 'module',
        files: ['dist'],
        exports: {
          './extensions/server': './dist/extensions/server.mjs',
          './package.json': './package.json',
        },
        scripts: {
          build: 'node build.mjs',
        },
        poServer: {
          entry: './dist/extensions/server.mjs',
          dist: './dist/extensions/server.mjs',
          scopes: ['workspace', 'session'],
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(srcDir, 'version.json'), JSON.stringify({ version }));
  const buildScript = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const { version } = JSON.parse(fs.readFileSync(path.resolve('src/version.json'), 'utf8'));",
    "const outDir = path.resolve('dist/extensions');",
    'fs.mkdirSync(outDir, { recursive: true });',
    'const lines = [',
    "  'import { asContribution, defineEffectServerPlugin, defineRoot, defineRoute, gateAt } from ' + JSON.stringify(" +
      JSON.stringify(pluginAbiUrl) +
      ") + ';',",
    "  'import { Effect } from ' + JSON.stringify(" + JSON.stringify(effectUrl) + ") + ';',",
    "  'import { defineServiceContract } from ' + JSON.stringify(" +
      JSON.stringify(import.meta.resolve('@agimon-ai/po-core/serverPlugin')) +
      ") + ';',",
    "  'const VERSION = ' + JSON.stringify(version) + ';',",
    "  'const probeRoute = defineRoute(Effect.succeed({',",
    "  '  basePath: ' + JSON.stringify(" + JSON.stringify(PLUGIN_NAME) + ") + ',',",
    "  '  start(context) {',",
    "  '    let count = 0;',",
    "  '    return {',",
    "  '      fetch() {',",
    "  '        count += 1;',",
    "  '        return Response.json({ version: VERSION, count, sessionId: context.sessionId, scope: context.scope });',",
    "  '      },',",
    "  '      close() {},',",
    "  '    };',",
    "  '  },',",
    "  '}));',",
    "  'export const serverPlugin = defineEffectServerPlugin({',",
    "  '  name: ' + JSON.stringify(" + JSON.stringify(PLUGIN_NAME) + ") + ',',",
    "  '  workspace: { roots: [defineRoot(Effect.void)], contributions: {} },',",
    "  '  session: {',",
    `  version === 'v3' ? "    roots: [defineRoot(Effect.void, { inject: [defineServiceContract('probe/host', {scope:'host'})] })]," : '    roots: [],',`,
    "  '    contributions: { api: [gateAt()(asContribution(probeRoute))] },',",
    "  '  },',",
    "  '});',",
    "  'export default serverPlugin;',",
    '];',
    "fs.writeFileSync(path.join(outDir, 'server.mjs'), lines.join('\\n') + '\\n');",
  ].join('\n');
  writeFileSync(join(directory, 'build.mjs'), buildScript + '\n');
}

function updateProbeVersion(directory: string, version: string) {
  writeFileSync(join(directory, 'src', 'version.json'), JSON.stringify({ version }));
}

function writeProvider(directory: string, abi: string, effect: string) {
  const entry = './dist/extensions/server.mjs';
  mkdirSync(join(directory, 'src'), { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: PROVIDER,
      private: true,
      version: '0.0.1',
      type: 'module',
      files: ['dist'],
      exports: { './extensions/server': entry, './package.json': './package.json' },
      scripts: { build: 'node build.mjs' },
      poServer: { entry, dist: entry, scopes: ['host'] },
    }),
  );
  writeFileSync(
    join(directory, 'build.mjs'),
    `import fs from 'node:fs'; fs.mkdirSync('dist/extensions', {recursive:true}); fs.copyFileSync('src/server.mjs', '${entry}');`,
  );
  const code = `import { defineRoot, defineEffectServerPlugin } from ${JSON.stringify(abi)};
import { defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from ${JSON.stringify(import.meta.resolve('@agimon-ai/po-core/serverPlugin'))};
import { Effect } from ${JSON.stringify(effect)};
const cap = defineServiceContract('probe/host', { scope: 'host' });
const root = defineRoot(Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  yield* Effect.promise(() => scope.provide(cap, 'live'));
}));
export const serverPlugin = defineEffectServerPlugin({ name: '${PROVIDER}', host: { roots: [root], contributions: {} } });
export default serverPlugin;`;
  writeFileSync(join(directory, 'src/server.mjs'), code);
}

function writePresets(poHome: string, pluginDir?: string, providerDir?: string) {
  const presets = pluginDir
    ? [
        'defaultPreset: live',
        'preset:',
        '  live:',
        '    - probe',
        'layers:',
        '  probe:',
        '    packages:',
        '      - ' + JSON.stringify(pluginDir),
        ...(providerDir ? ['      - ' + JSON.stringify(providerDir)] : []),
      ].join('\n') + '\n'
    : ['defaultPreset: live', 'preset:', '  live: []', 'layers: {}'].join('\n') + '\n';
  writeFileSync(join(poHome, 'presets.yaml'), presets);
}

it('syncs and reloads a preset plugin, suspending and restoring it with its host provider in the same session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'po-preset-reload-'));
  const cwd = join(root, 'workspace');
  const poHome = join(root, '.po');
  const pi = join(poHome, 'agent');
  const tokenFile = join(root, 'token');
  const pluginDir = join(root, PLUGIN_NAME);
  mkdirSync(join(cwd, '.po'), { recursive: true });
  mkdirSync(pi, { recursive: true });

  vi.stubEnv('HOME', root);
  vi.stubEnv('PI_CODING_AGENT_DIR', pi);

  writePresets(poHome);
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

  const pluginAbiUrl = import.meta.resolve('@agimon-ai/po-core/pluginAbi');
  const effectUrl = import.meta.resolve('effect');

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

  const watched = vi.spyOn(reloads, 'createWatchedReloads');
  const notices: string[] = [];
  const disposalFailures: string[] = [];
  // Exercise explicit staging and approval, not a filesystem watcher racing the manual reload.
  const createWatcher = watchers.createWatcherService;
  const watching = vi
    .spyOn(watchers, 'createWatcherService')
    .mockImplementation((options) => createWatcher({ ...options, onChange: async () => undefined }));
  const running = runServerRuntime(
    { noSession: true, tokenFile, launchArgs: ['--preset', 'live'], sessionName: 'probe', webPort: 0 },
    {
      cwd,
      environment: { HOME: root, PI_CODING_AGENT_DIR: pi, PO_AUTO_SYNC: '1', PATH: process.env.PATH },
      signal: stop.signal,
      notice: (message) => {
        notices.push(message);
        if (message.includes(PLUGIN_NAME) && message.includes('did not dispose')) disposalFailures.push(message);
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

    const { sessionId } = await hub.sessionService.create({
      cwd,
      name: 'Preset reload probe',
      selection: { preset: 'live' },
    });
    const workspaceId = hub.session(sessionId)?.workspaceId;
    expect(workspaceId).toBeTruthy();
    expect(hub.sessionService.isLive(sessionId)).toBe(true);

    const hostScope = await hub.sessionParentScope(undefined);
    const selfImprove = hostScope.resolve(PO_SELF_IMPROVE_CONTRACT);
    if (!selfImprove?.sync) throw new Error('PO_SELF_IMPROVE_CONTRACT.sync is unavailable');

    const probeUrl =
      url +
      '/api/workspaces/' +
      encodeURIComponent(workspaceId!) +
      '/sessions/' +
      encodeURIComponent(sessionId) +
      '/plugins/' +
      PLUGIN_NAME;
    const authHeaders = { authorization: 'Bearer probe-token' };

    // 1. Before the plugin is added to the preset, its route does not exist.
    const before = await fetch(probeUrl, { headers: authHeaders });
    expect(before.status).toBe(404);

    // 2. Add the plugin via preset and sync; sync stages without activating live behavior.
    writeProbePlugin(pluginDir, 'v1', pluginAbiUrl, effectUrl);
    writePresets(poHome, pluginDir);

    const syncV1 = await selfImprove.sync({ scope: 'workspace', sessionId });
    expect(existsSync(join(pluginDir, 'dist/extensions/server.mjs'))).toBe(true);
    expect(syncV1.changedPackages).toContain(PLUGIN_NAME);
    expect(syncV1.reloadRecommended).toBe(true);
    expect((await fetch(probeUrl, { headers: authHeaders })).status).toBe(404);

    // 3. One workspace reload cascades to the same running session without restart.
    const reloadWsV1 = await selfImprove.reload({ scope: 'workspace', sessionId, packages: [PLUGIN_NAME] });
    expect(reloadWsV1.failed).toEqual([]);
    expect(reloadWsV1.installed).toContain(PLUGIN_NAME);
    expect(hub.sessionService.isLive(sessionId)).toBe(true);

    const v1Response = await fetch(probeUrl, { headers: authHeaders });
    expect(v1Response.status).toBe(200);
    expect(await v1Response.json()).toEqual({ version: 'v1', count: 1, sessionId, scope: 'session' });

    // 4. Update after first use: sync stages v2 without switching live behavior.
    updateProbeVersion(pluginDir, 'v2');
    const syncV2 = await selfImprove.sync({ scope: 'workspace', sessionId });
    expect(syncV2.changedPackages).toContain(PLUGIN_NAME);
    expect(syncV2.reloadRecommended).toBe(true);

    // Run just the watched session pass while its workspace still owns v1.
    const session = { scope: 'session', sessionId } as const;
    const probeStatus = async () =>
      (await selfImprove.status!(session)).packages.find((item) => item.packageName === PLUGIN_NAME);
    const pinned = await probeStatus();
    expect(pinned).toMatchObject({ changed: true, loaded: expect.any(String), built: expect.any(String) });
    const beginReconcile = vi.fn(() => true);
    const reloadSession = watched.mock.calls[0]![2];
    notices.length = 0;
    await reloadSession(sessionId, { packages: new Set([PLUGIN_NAME]), ready: () => true, beginReconcile });
    expect(beginReconcile).toHaveBeenCalledOnce();
    expect(notices.filter((message) => /cannot mount|failed|error/i.test(message))).toEqual([]);
    expect(await probeStatus()).toEqual(pinned);

    const explicit = await selfImprove.reload({ ...session, packages: [PLUGIN_NAME] });
    expect(explicit.failed).toEqual([{ packageName: PLUGIN_NAME, reason: expect.stringContaining('cannot mount') }]);

    const stillV1Response = await fetch(probeUrl, { headers: authHeaders });
    expect(stillV1Response.status).toBe(200);
    expect(await stillV1Response.json()).toEqual({ version: 'v1', count: 2, sessionId, scope: 'session' });

    // 5. One workspace reload replaces v1 with v2 on the same running server and session without restart.
    const reloadWsV2 = await selfImprove.reload({ scope: 'workspace', sessionId, packages: [PLUGIN_NAME] });
    expect(reloadWsV2.failed).toEqual([]);
    expect(reloadWsV2.installed).toContain(PLUGIN_NAME);
    expect(hub.sessionService.isLive(sessionId)).toBe(true);

    const v2Response = await fetch(probeUrl, { headers: authHeaders });
    expect(v2Response.status).toBe(200);
    expect(await v2Response.json()).toEqual({ version: 'v2', count: 1, sessionId, scope: 'session' });

    // A selected session consumer must disappear and return with its host dependency.
    const providerDir = join(root, PROVIDER);
    writeProvider(providerDir, pluginAbiUrl, effectUrl);
    writePresets(poHome, pluginDir, providerDir);
    const host = { scope: 'host', sessionId } as const;
    const revisions = async () => {
      const status = await selfImprove.status!(host);
      return Object.fromEntries(
        status.packages
          .filter((item) => item.changed)
          .map((item) => {
            const revision = item.built ?? item.removalRevision;
            if (!revision) throw new Error('No approval identity: ' + JSON.stringify(item));
            return [item.packageName, revision];
          }),
      );
    };
    await selfImprove.sync({ scope: 'workspace', sessionId });
    const add = await selfImprove.reload({ ...host, expectedRevisions: await revisions() });
    expect(add.installed).toContain(PROVIDER);
    updateProbeVersion(pluginDir, 'v3');
    await selfImprove.sync({ scope: 'workspace', sessionId });
    await selfImprove.reload({ scope: 'workspace', sessionId, packages: [PLUGIN_NAME] });
    const read = () => fetch(probeUrl, { headers: authHeaders });
    expect(await (await read()).json()).toMatchObject({ version: 'v3', sessionId });
    writePresets(poHome, pluginDir);
    const staged = await selfImprove.sync({ ...host, expectedRevisions: await revisions() });
    expect(staged.changedPackages).toContain(PROVIDER);
    expect((await read()).status).toBe(200);
    const removal = await revisions();
    expect(removal[PROVIDER]).toMatch(/^remove:/u);
    await expect(selfImprove.reload({ ...host, expectedRevisions: { [PROVIDER]: 'remove:stale' } })).rejects.toThrow(
      /stale/u,
    );
    const removed = await selfImprove.reload({ ...host, expectedRevisions: removal });
    expect(removed.removed).toContain(PROVIDER);
    await vi.waitFor(async () => expect((await read()).status).toBe(404));
    writePresets(poHome, pluginDir, providerDir);
    await selfImprove.sync({ scope: 'workspace', sessionId });
    const restored = await selfImprove.reload({ ...host, expectedRevisions: await revisions() });
    expect(restored.installed).toContain(PROVIDER);
    await vi.waitFor(async () => expect(await (await read()).json()).toMatchObject({ version: 'v3', sessionId }));
    expect(hub.sessionService.isLive(sessionId)).toBe(true);
  } finally {
    stop.abort();
    spy.mockRestore();
    watched.mockRestore();
    watching.mockRestore();
    await Promise.all([running, model.close()]);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
  expect(disposalFailures).toEqual([]);
}, 120_000);
