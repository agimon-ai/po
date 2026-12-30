import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { initializeGlobalPoConfigAsync } from '@agimon-ai/po-config/init';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { getValidatedRuntimeEnvironment } from '@agimon-ai/po-host-node/runtimeEnvironment';
import { expect, it } from 'vitest';

import { freePort, nodeRuntimeExecutable } from '../../src/adapters/hubProcess';
import { headlessArguments, hubArguments, hubEnvironment, LOOPBACK_HOST } from '../../src/services/hubLaunch';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const sourceRuntime = path.resolve(packageRoot, process.env.PO_RUNTIME_OUT_DIR || 'build/runtime');
const STARTUP_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 150;
const STOP_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 128 * 1024;
/** The channel the computer-use server plugin registers (po-computer-use `computerUseChannelType`). */
const COMPUTER_USE_CHANNEL = 'computer_use_state';

async function electronExecutable(): Promise<string> {
  const require = createRequire(import.meta.url);
  const electronRoot = path.dirname(require.resolve('electron/package.json'));
  return nodeRuntimeExecutable(
    path,
    path.join(electronRoot, 'dist', fs.readFileSync(path.join(electronRoot, 'path.txt'), 'utf8').trim()),
    process.platform,
    fs.existsSync,
  );
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('The staged child did not shut down after SIGTERM.'));
    }, STOP_TIMEOUT_MS);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

it('keeps staged dependency payloads below 600 MiB without mobile peers or workspace previews', () => {
  const runtime = sourceRuntime;
  const moduleRoots = ['node_modules', 'po-web/node_modules'];
  const files = moduleRoots.flatMap((directory) =>
    fs.readdirSync(path.join(runtime, directory), { recursive: true, withFileTypes: true }),
  );
  const bytes = files
    .filter((entry) => entry.isFile())
    .reduce((total, entry) => total + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0);
  expect(bytes).toBeLessThan(600 * 1024 * 1024);
  for (const packageName of ['react-native', 'react-native-unistyles', 'expo', 'hermes-compiler']) {
    expect(fs.existsSync(path.join(runtime, 'node_modules', packageName)), packageName).toBe(false);
  }
  expect(fs.existsSync(path.join(runtime, 'po-web/node_modules/@agimon-ai/po-template-advanced/.tmp'))).toBe(false);
  for (const entry of [
    'po/dist/bin/serve.mjs',
    'po-web/dist/bin/serve.mjs',
    'catalog/index.json',
    'node_modules/drizzle-orm/package.json',
  ]) {
    expect(fs.statSync(path.join(runtime, entry)).isFile(), entry).toBe(true);
  }
});

it(
  'composes first-use packages and the real cockpit from a relocated runtime with a fresh HOME',
  async () => {
    expect(fs.existsSync(sourceRuntime), 'Run the test-runtime Nx target to stage the runtime first.').toBe(true);
    const executable = await electronExecutable();
    expect(fs.existsSync(executable), 'Install the Electron runtime before running this smoke test.').toBe(true);
    // macOS Unix sockets must fit in 104 bytes, including the runner lifeline suffix.
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'po-')),
    );
    const children: ChildProcess[] = [];
    let output = '';
    let shutdown: PromiseSettledResult<void>[] = [];
    let stopCollector: (() => Promise<void>) | undefined;
    const append = (chunk: Buffer) => {
      output = `${output}${chunk.toString()}`.slice(-MAX_OUTPUT_BYTES);
    };
    try {
      const runtime = path.join(root, 'runtime');
      const home = path.join(root, 'home');
      fs.mkdirSync(home, { recursive: true });
      fs.cpSync(sourceRuntime, runtime, { recursive: true, verbatimSymlinks: true });
      expect(fs.existsSync(path.join(home, '.pi'))).toBe(false);
      // Match Desktop's non-forcing first-launch seed, without pre-syncing or installing packages.
      await initializeGlobalPoConfigAsync(
        createNodePlatform({ homeDirectory: home }).env(home),
        BACKGROUND_CONTEXT,
        home,
        undefined,
        path,
      );
      const catalog = JSON.parse(fs.readFileSync(path.join(runtime, 'catalog', 'index.json'), 'utf8')) as {
        packages: Record<string, { archive: string }>;
      };
      expect(catalog.packages['@agimon-ai/po-computer-use']).toBeDefined();
      // Background sync runs `<PO_PACKAGE_ROOT>/dist/bin/cli.mjs sync` on the app binary as node.
      const stagedPo = path.join(runtime, 'node_modules', '@agimon-ai', 'po-cli');
      const stagedCli = path.join(stagedPo, 'dist', 'bin', 'cli.mjs');
      expect(fs.existsSync(stagedCli)).toBe(true);
      const syncLogPath = path.join(root, 'sync-invocations.jsonl');
      const realCli = path.join(stagedPo, 'dist', 'bin', 'cli.real.mjs');
      fs.renameSync(stagedCli, realCli);
      fs.writeFileSync(
        stagedCli,
        `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(syncLogPath)}, \`\${JSON.stringify(process.argv.slice(2))}\\n\`);\nawait import('./cli.real.mjs');\n`,
      );
      const syncInvocations = (): string[][] =>
        fs.existsSync(syncLogPath)
          ? fs
              .readFileSync(syncLogPath, 'utf8')
              .trim()
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line) as string[])
          : [];
      const token = randomUUID();
      const tokenFile = path.join(root, 'attach-token');
      fs.writeFileSync(tokenFile, token, { mode: 0o600 });
      const headlessPort = await freePort(createServer, LOOPBACK_HOST);
      let port = await freePort(createServer, LOOPBACK_HOST);
      while (port === headlessPort) port = await freePort(createServer, LOOPBACK_HOST);
      const entry = path.join(runtime, 'po-web', 'dist', 'bin', 'serve.mjs');
      const headlessEntry = path.join(runtime, 'po', 'dist', 'bin', 'serve.mjs');
      const env = hubEnvironment(
        {
          path,
          pathToFileURL,
          homeDirectory: home,
          platform: process.platform,
          arch: process.arch,
          getValidatedRuntimeEnvironment,
        },
        {
          HOME: home,
          USERPROFILE: home,
          TMPDIR: path.join(root, 'tmp'),
          PATH: '/usr/bin:/bin',
          HTTPS_PROXY: 'http://127.0.0.1:1',
          HTTP_PROXY: 'http://127.0.0.1:1',
          XDG_CACHE_HOME: path.join(root, 'cache'),
          // Configure an idle model without user credentials. No prompt/provider request is sent.
          ANTHROPIC_API_KEY: 'staged-smoke-unused-key',
        },
        entry,
        true,
      );
      fs.mkdirSync(env.TMPDIR!, { recursive: true });
      const launch = (args: string[]) => {
        const child = spawn(executable, args, {
          cwd: home,
          env: { ...env, PO_SERVER_SUPERVISED: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);
        child.on('error', (error) => append(Buffer.from(error.message)));
        children.push(child);
        return child;
      };
      const ready = async (child: ChildProcess, origin: string): Promise<{ sessions?: number }> => {
        const deadline = Date.now() + STARTUP_TIMEOUT_MS;
        while (Date.now() < deadline) {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`Staged child exited before readiness: ${String(child.exitCode)}\n${output}`);
          }
          try {
            const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1_000) });
            if (response.ok) return (await response.json()) as { sessions?: number };
          } catch (error) {
            append(Buffer.from(`Health check ${origin} failed: ${String(error)}\n`));
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        throw new Error(`Staged runtime did not become ready.\n${output}`);
      };
      const started = performance.now();
      let headless = launch(headlessArguments({ headlessEntry, headlessPort, tokenFile }, env));
      const serverOrigin = `http://${LOOPBACK_HOST}:${headlessPort}`;
      const health = await ready(headless, serverOrigin);
      expect(output).toContain('Using prepared Desktop web and native builds.');
      const descriptor = path.join(home, '.po', 'agent', 'server', 'host-control.json');
      const collector = async () => {
        // HTTP health alone can succeed before the host finishes publishing the registry and starting LogSink.
        await expect.poll(() => output.includes('protocol on ' + serverOrigin), { timeout: 35_000 }).toBe(true);
        expect(output).not.toContain('Global log sink unavailable');
        const { hostControlToken, port } = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
        expect(port).toBe(headlessPort);
        const response = await fetch(serverOrigin + '/api/registry/v1/lease/lookup', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-po-host-control': hostControlToken, 'x-po-csrf': '1' },
          body: JSON.stringify({ tool: 'po-logsink', resourceKey: 'global' }),
          redirect: 'error',
        });
        expect(response.status).toBe(200);
        const { lease } = (await response.json()) as { lease: { port: number; pid: number; processLeaseId: string } };
        expect(lease?.processLeaseId).toBeTruthy();
        const health = await fetch('http://127.0.0.1:' + lease.port + '/health', { redirect: 'error' });
        expect(await health.json()).toMatchObject({
          status: 'healthy',
          serviceName: 'log-sink-mcp-http',
          dbPathHash: createHash('sha256')
            .update(path.join(home, '.po-logsink', 'global', 'session.db'))
            .digest('hex'),
        });
        return lease;
      };
      stopCollector = async () => {
        if (!fs.existsSync(descriptor)) return;
        const cli = path.join(runtime, 'node_modules', '@agimon-ai', 'po-logsink', 'dist', 'cli.mjs');
        await promisify(execFile)(executable, [cli, 'stop', '--global'], { cwd: home, env, timeout: 20_000 });
      };
      const writer = await collector();
      console.info('Desktop headless health (ms)', Math.round(performance.now() - started));
      expect(health.sessions, 'A fresh HOME must boot without opening it as a repository.').toBe(0);
      const headers = { 'x-po-token': token, 'content-type': 'application/json' };
      const admission = await fetch(`${serverOrigin}/api/workspaces`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Scratch' }),
      });
      const admitted = (await admission.json()) as { workspace: { id: string; root: string } };
      expect(admission.status, `${JSON.stringify(admitted)}\n${output}`).toBe(201);
      const session = await fetch(`${serverOrigin}/api/workspaces/${admitted.workspace.id}/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Standalone smoke' }),
      });
      const created = (await session.json()) as { sessionId: string };
      expect(session.status, `${JSON.stringify(created)}\n${output}`).toBe(201);
      expect(created.sessionId).toBeTypeOf('string');
      expect((await ready(headless, serverOrigin)).sessions, output).toBeGreaterThan(0);
      // Sessions compose live from config and installed packages; nothing writes a sync descriptor.
      // Default packages compose directly from the relocated application payload.
      // Its server plugin registers the computer_use_state channel when the server installs it, and every
      // published web composition lists the hub's registered channels (GET /api/compositions). Its
      // session-scope tools and API mount only with a Desktop computer-use binding, which this test has
      // not got, so no route shows the session scope itself.
      const composedChannels = async (): Promise<string[] | undefined> => {
        const deadline = Date.now() + STARTUP_TIMEOUT_MS;
        let channels: string[] | undefined;
        while (Date.now() < deadline) {
          const response = await fetch(`${serverOrigin}/api/compositions`, { headers: { 'x-po-token': token } });
          expect(response.status, output).toBe(200);
          const body = (await response.json()) as { host?: { channels: string[] }; global?: { channels: string[] } };
          channels = (body.host ?? body.global)?.channels;
          if (channels?.includes(COMPUTER_USE_CHANNEL)) return channels;
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        return channels;
      };
      expect(
        await composedChannels(),
        `Desktop must compose the bundled computer-use server plugin.\n${output}`,
      ).toContain(COMPUTER_USE_CHANNEL);
      expect(output).toContain('Using prepared server packages:');
      expect(
        fs.existsSync(
          path.join(
            runtime,
            'prebuilt',
            '.po',
            'runtime',
            'node_modules',
            '@agimon-ai',
            'po-computer-use',
            'package.json',
          ),
        ),
        output,
      ).toBe(true);
      expect(fs.existsSync(path.join(home, '.pi')), 'A Desktop run must not create <HOME>/.pi.').toBe(false);
      let presentation = launch(hubArguments({ entry, host: LOOPBACK_HOST, port, headlessPort, token }));
      const origin = `http://${LOOPBACK_HOST}:${port}`;
      await ready(presentation, origin);
      const page = await fetch(origin, { headers: { accept: 'text/html' } });
      expect(page.status, output).toBe(200);
      expect(await page.text()).toContain('<html');
      const workspaces = await fetch(`${serverOrigin}/api/workspaces`, { headers: { 'x-po-token': token } });
      expect(workspaces.status, output).toBe(200);
      expect(await workspaces.json()).toMatchObject({ workspaces: expect.any(Array) });

      // Wait for the cold-start sync pointer (covering both host and admitted Scratch workspace) and
      // lock/rerun markers to settle, then verify an unchanged same-home warm relaunch spawns zero
      // `po sync` children and preserves pointer generation.
      const pointerPath = path.join(home, '.po', 'build', 'current.json');
      const lockPath = path.join(home, '.po', 'build', '.sync.lock');
      const rerunPath = path.join(home, '.po', 'build', '.sync.rerun');
      const workspaceRoots = [admitted.workspace.root, fs.realpathSync(admitted.workspace.root)];
      const pointerDeadline = Date.now() + STARTUP_TIMEOUT_MS;
      let coldPointer: { generation: number; webKey: string | null; fingerprints?: Record<string, string> } | undefined;
      while (Date.now() < pointerDeadline) {
        if (fs.existsSync(pointerPath) && !fs.existsSync(lockPath) && !fs.existsSync(rerunPath)) {
          const candidate = JSON.parse(fs.readFileSync(pointerPath, 'utf8')) as {
            generation: number;
            webKey: string | null;
            fingerprints?: Record<string, string>;
          };
          if (workspaceRoots.some((candidateRoot) => candidate.fingerprints?.[candidateRoot] !== undefined)) {
            coldPointer = candidate;
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      expect(coldPointer, `Cold launch must write build/current.json.\n${output}`).toBeDefined();
      expect(syncInvocations().length, `Cold launch must invoke po sync.\n${output}`).toBeGreaterThan(0);

      await stop(presentation);
      await stop(headless);
      while (Date.now() < pointerDeadline && (fs.existsSync(lockPath) || fs.existsSync(rerunPath))) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      coldPointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8')) as {
        generation: number;
        webKey: string | null;
        fingerprints?: Record<string, string>;
      };
      fs.rmSync(syncLogPath, { force: true });

      output = '';
      headless = launch(headlessArguments({ headlessEntry, headlessPort, tokenFile }, env));
      await ready(headless, serverOrigin);
      expect(await collector()).toEqual(writer);
      expect(await composedChannels(), output).toContain(COMPUTER_USE_CHANNEL);
      presentation = launch(hubArguments({ entry, host: LOOPBACK_HOST, port, headlessPort, token }));
      await ready(presentation, origin);
      const warmPage = await fetch(origin, { headers: { accept: 'text/html' } });
      expect(warmPage.status, output).toBe(200);
      expect(await warmPage.text()).toContain('<html');
      // Give the async startup sync check time to settle before asserting zero child spawns.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(syncInvocations(), `Unchanged warm relaunch must spawn zero po sync children.\n${output}`).toEqual([]);
      const warmPointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8')) as { generation: number };
      expect(warmPointer.generation).toBe(coldPointer!.generation);

      // Removing a required pointer artifact must trigger background sync recovery on the next launch.
      if (coldPointer!.webKey !== null) {
        const webRecordPath = path.join(home, '.po', 'build', 'web', coldPointer!.webKey, 'build.json');
        expect(fs.existsSync(webRecordPath), output).toBe(true);
        await stop(presentation);
        await stop(headless);
        fs.rmSync(webRecordPath);
        output = '';
        headless = launch(headlessArguments({ headlessEntry, headlessPort, tokenFile }, env));
        await ready(headless, serverOrigin);
        expect(await collector()).toEqual(writer);
        presentation = launch(hubArguments({ entry, host: LOOPBACK_HOST, port, headlessPort, token }));
        await ready(presentation, origin);
        const recoveryDeadline = Date.now() + STARTUP_TIMEOUT_MS;
        while (Date.now() < recoveryDeadline) {
          if (syncInvocations().length > 0 && fs.existsSync(webRecordPath) && !fs.existsSync(lockPath)) break;
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        expect(
          syncInvocations().length,
          `Missing artifact relaunch must spawn po sync to recover.\n${output}`,
        ).toBeGreaterThan(0);
        expect(fs.existsSync(webRecordPath), output).toBe(true);
      }

      // Point the remote marketplace to a closed loopback port so catalog loading proves offline Desktop operation.
      // Written after background sync because this test launches with cwd === HOME.
      fs.appendFileSync(path.join(home, '.po', 'config.yaml'), '\nmarketplace:\n  url: https://127.0.0.1:1\n');

      // Curated marketplace catalog must load from PO_PACKAGE_CATALOG even when the remote marketplace is offline.
      const catalogResponse = await fetch(`${serverOrigin}/api/plugins/marketplace/catalog`, {
        headers: { 'x-po-token': token },
      });
      expect(catalogResponse.status, output).toBe(200);
      const marketplaceCatalog = (await catalogResponse.json()) as {
        packageTiers: Record<string, string>;
        layers: { id: string; installed: boolean; installable: boolean }[];
      };
      expect(marketplaceCatalog.packageTiers).toMatchObject({
        '@agimon-ai/po-plan': 'mode',
        '@agimon-ai/po-vault': 'foundation',
        '@agimon-ai/po-environment': 'foundation',
      });
      expect(marketplaceCatalog.layers.find((layer) => layer.id === 'team')).toMatchObject({
        id: 'team',
        installable: true,
      });

      // Remove one curated package so activation cannot take the already-installed shortcut and must verify + stage its bundled archive.
      const runtimeManifestPath = path.join(runtime, 'prebuilt', '.po', 'runtime', 'package.json');
      const runtimeManifest = JSON.parse(fs.readFileSync(runtimeManifestPath, 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      delete runtimeManifest.dependencies?.['@agimon-ai/po-calendar'];
      fs.writeFileSync(runtimeManifestPath, `${JSON.stringify(runtimeManifest, null, 2)}\n`);
      fs.rmSync(path.join(runtime, 'prebuilt', '.po', 'runtime', 'node_modules', '@agimon-ai', 'po-calendar'), {
        recursive: true,
        force: true,
      });

      const uninstalledCatalog = (await (
        await fetch(`${serverOrigin}/api/plugins/marketplace/catalog`, { headers: { 'x-po-token': token } })
      ).json()) as { layers: { id: string; installed: boolean; installable: boolean }[] };
      expect(uninstalledCatalog.layers.find((layer) => layer.id === 'calendar')).toMatchObject({
        id: 'calendar',
        installed: false,
        installable: true,
      });

      const presetsResponse = await fetch(`${serverOrigin}/api/settings/presets`, {
        headers: { 'x-po-token': token },
      });
      expect(presetsResponse.status, output).toBe(200);
      const presets = (await presetsResponse.json()) as { defaultPreset: string; hash: string };

      const installStart = await fetch(`${serverOrigin}/api/plugins/marketplace/installs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          layer: 'calendar',
          scope: 'host',
          name: presets.defaultPreset,
          expectedHash: presets.hash,
        }),
      });
      const startedInstall = (await installStart.json()) as { id: string; error?: string };
      expect(installStart.status, `${JSON.stringify(startedInstall)}\n${output}`).toBe(202);
      let installStatus: { state: string; error?: string } = { state: 'queued' };
      const installDeadline = Date.now() + STARTUP_TIMEOUT_MS;
      while (Date.now() < installDeadline) {
        const poll = await fetch(`${serverOrigin}/api/plugins/marketplace/installs/${startedInstall.id}`, {
          headers: { 'x-po-token': token },
        });
        expect(poll.status, output).toBe(200);
        installStatus = (await poll.json()) as { state: string; error?: string };
        if (!['queued', 'installing', 'verifying', 'committing', 'reconciling'].includes(installStatus.state)) break;
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
      expect(installStatus, `${JSON.stringify(installStatus)}\n${output}`).toMatchObject({ state: 'succeeded' });
      expect(
        fs.existsSync(path.join(home, '.po', 'runtime', 'node_modules', '@agimon-ai', 'po-calendar', 'package.json')),
        output,
      ).toBe(true);
      expect(output).not.toContain('Headless selection failed:');
      expect(fs.existsSync(path.join(home, '.pi')), 'A Desktop run must not create <HOME>/.pi.').toBe(false);
      await stopCollector();
      stopCollector = undefined;
      // Shutdown is asserted while the temp runtime still exists; cleanup is not the assertion.
      await stop(presentation);
      await stop(headless);
      expect(children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true);
      // Visit each directory once, without following the package manager's cyclic links.
      const pending = [runtime];
      while (pending.length) {
        const directory = pending.pop()!;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (entry.name === '.po-snapshots') throw new Error('Unexpected package snapshot in ' + directory);
          if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
        }
      }
    } finally {
      try {
        await stopCollector?.();
      } finally {
        shutdown = await Promise.allSettled(children.map(stop));
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
    expect(
      shutdown.every((result) => result.status === 'fulfilled'),
      'All staged children must exit.',
    ).toBe(true);
  },
  2 * STARTUP_TIMEOUT_MS + 30_000,
);
