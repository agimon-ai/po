import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { PO_SELF_IMPROVE_CONTRACT } from '@agimon-ai/po-core/help';
import { createWorkspaceRegistryAsync } from '@agimon-ai/po-host-node/workspaceRegistry';
import { expect, it, vi } from 'vitest';

import * as servers from '../../src/builders/server/headlessServer';
import { readRecycleState, writeRecycleFile } from '../../src/builders/server/idleRestart';
import { runServerRuntime } from '../../src/builders/server/runtime';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';
import { startScriptedModel } from './support/scriptedModel';

const PLUGIN_NAME = 'fatal-probe';
const PLAN_PACKAGE = resolve(import.meta.dirname, '../../../../modes/po-plan');

/** An optional package that records its import, then throws. */
function installFatalPackage(directory: string, imported: string): void {
  const entry = './dist/extensions/server.mjs';
  mkdirSync(join(directory, 'dist/extensions'), { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: PLUGIN_NAME,
      version: '1.0.0',
      type: 'module',
      exports: { './extensions/server': entry, './package.json': './package.json' },
      poServer: { entry, dist: entry, scopes: ['host', 'session'] },
    }),
  );
  writeFileSync(
    join(directory, entry),
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(imported)}, 'imported');
throw new Error('fatal probe');`,
  );
}

/** A home whose presets select a package that throws on import, plus any extra ones, and a scripted model. */
async function fixture(extraPackages: readonly string[] = []) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'po-safe-mode-'));
  const cwd = join(root, 'workspace');
  const poHome = join(root, '.po');
  const pi = join(poHome, 'agent');
  const tokenFile = join(root, 'token');
  const imported = join(root, 'imported');
  const presetsFile = join(poHome, 'presets.yaml');
  mkdirSync(join(cwd, '.po'), { recursive: true });
  mkdirSync(pi, { recursive: true });
  vi.stubEnv('HOME', root);
  vi.stubEnv('PI_CODING_AGENT_DIR', pi);
  await (await createWorkspaceRegistryAsync({ directory: join(pi, 'server') })).add({ id: 'workspace', root: cwd });
  installFatalPackage(join(root, PLUGIN_NAME), imported);
  const presets = JSON.stringify({
    defaultPreset: 'live',
    default: { packages: [join(root, PLUGIN_NAME), ...extraPackages] },
    preset: { live: ['probe'] },
    layers: { probe: { packages: [join(root, PLUGIN_NAME)] } },
  });
  writeFileSync(presetsFile, presets);
  writeFileSync(tokenFile, 'probe-token', { mode: 0o600 });

  const model = await startScriptedModel([{ content: 'ok' }]);
  const scripted = {
    baseUrl: model.baseUrl,
    api: 'openai-completions',
    apiKey: 'test',
    models: [
      {
        id: 'probe',
        name: 'Probe',
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        input: ['text'],
        contextWindow: 200000,
        maxTokens: 8192,
      },
    ],
  };
  writeFileSync(join(pi, 'models.json'), JSON.stringify({ providers: { scripted } }));
  writeFileSync(join(poHome, 'config.yaml'), 'models:\n  default: scripted/probe\n');
  writeFileSync(join(poHome, 'domains.yaml'), 'domains: {default: {plugins: []}}\n');

  const listen = servers.serveHeadlessServer;
  type Server = Parameters<typeof listen>[0];
  type Hub = Server['headlessHub'];
  const launch = async (
    safeMode: boolean,
    use: (hub: Hub, server: Server) => Promise<void>,
    notices: string[] = [],
  ) => {
    const stop = new AbortController();
    let notify!: (server: Server) => void;
    const ready = new Promise<Server>((resolve) => {
      notify = resolve;
    });
    const spy = vi.spyOn(servers, 'serveHeadlessServer').mockImplementation(async (options) => {
      const server = await listen(options);
      notify(options);
      return server;
    });
    const running = runServerRuntime(
      { noSession: true, tokenFile, launchArgs: [], sessionName: 'probe', webPort: 0, ...(safeMode && { safeMode }) },
      {
        cwd,
        environment: {
          HOME: root,
          PI_CODING_AGENT_DIR: pi,
          PO_AUTO_SYNC: '0',
          PO_SANDBOX_NO_LOGSINK: '1',
          PATH: process.env.PATH,
        },
        signal: stop.signal,
        notice: (message) => void notices.push(message),
        resolveHarnessOptions,
      },
    );
    try {
      const server = await Promise.race([
        ready,
        running.then((): never => {
          throw new Error('Server stopped before listening');
        }),
      ]);
      await use(server.headlessHub, server);
    } finally {
      stop.abort();
      spy.mockRestore();
      await running;
    }
  };

  return {
    cwd,
    imported,
    launch,
    model,
    presets,
    presetsFile,
    serverDirectory: join(pi, 'server'),
    async close() {
      await model.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it('opens a usable session in Safe Mode, and loads optional packages again on the next launch', async () => {
  const { cwd, imported, launch, model, presets, presetsFile, close } = await fixture();
  try {
    await launch(true, async (hub) => {
      const { sessionId } = await hub.sessionService.create({ cwd, name: 'safe' });
      expect(hub.sessionService.isLive(sessionId)).toBe(true);
      await hub.sessionService.prompt!(sessionId, 'hello');
      const [request] = await model.waitForRequests(1);
      expect(request!.toolNames).not.toEqual([]);

      const host = await hub.sessionParentScope(undefined);
      await host.resolve(PO_SELF_IMPROVE_CONTRACT)!.reload({ scope: 'session', sessionId });
      expect(hub.sessionService.isLive(sessionId)).toBe(true);
      expect(existsSync(imported)).toBe(false);
    });
    expect(readFileSync(presetsFile, 'utf8')).toBe(presets);

    await launch(false, async () => {
      expect(existsSync(imported)).toBe(true);
    });
  } finally {
    await close();
  }
}, 120_000);

it('keeps a saved Plan session closed in Safe Mode, and reopens it in Plan mode on the next normal launch', async () => {
  const { cwd, launch, model, serverDirectory, close } = await fixture([PLAN_PACKAGE]);
  const activeModes = async (hub: Parameters<Parameters<typeof launch>[1]>[0], sessionId: string) => {
    const session = hub.session(sessionId);
    if (session === undefined) throw new Error('The session is not live.');
    const response = await hub.requestSessionApi(
      { sessionId, cwd: session.cwd },
      { basePath: 'modes', path: '/current', method: 'GET' },
    );
    const { modes } = (await response.json()) as { modes: { id: string; activation: string }[] };
    return modes.filter(({ activation }) => activation === 'active').map(({ id }) => id);
  };
  let planned = '';
  try {
    await launch(false, async (hub) => {
      ({ sessionId: planned } = await hub.sessionService.create({
        cwd,
        name: 'planned',
        selection: { modes: ['plan'] },
      }));
      expect(await activeModes(hub, planned)).toEqual(['plan']);
    });
    // The session had unfinished work when the last launch ended.
    await writeRecycleFile(serverDirectory, [planned]);

    const notices: string[] = [];
    await launch(
      true,
      async (hub, server) => {
        await vi.waitFor(() => expect(hub.lifecycle.snapshot(planned)).toMatchObject({ state: 'paused' }), 30_000);
        expect(notices.filter((text) => text.includes('stays closed'))).toEqual([expect.stringContaining('(plan)')]);
        const record = server.dormantSessions!().find(({ sessionId }) => sessionId === planned)!;
        await expect(server.reviveSession!(record, { automatic: true })).resolves.toBe('paused');
        await expect(server.reviveSession!(record)).rejects.toThrow('Start Po without Safe Mode');
        expect(hub.sessionService.isLive(planned)).toBe(false);
        await expect(
          hub.sessionService.create({ cwd, name: 'new plan', selection: { modes: ['plan'] } }),
        ).rejects.toThrow('Start Po without Safe Mode');
        expect(model.requests).toHaveLength(0);

        const { sessionId } = await hub.sessionService.create({ cwd, name: 'safe' });
        await hub.sessionService.prompt!(sessionId, 'hello');
        await model.waitForRequests(1);
      },
      notices,
    );
    expect((await readRecycleState(serverDirectory))?.sessionIds).toContain(planned);

    await launch(false, async (hub) => {
      await vi.waitFor(() => expect(hub.sessionService.isLive(planned)).toBe(true), 30_000);
      expect(await activeModes(hub, planned)).toEqual(['plan']);
    });
  } finally {
    await close();
  }
}, 180_000);
