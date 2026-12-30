import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import {
  createWorkspaceSandboxRegistry,
  PO_WORKSPACE_SANDBOXES_CONTRACT,
  type PoWorkspaceSandboxes,
} from '@agimon-ai/po-core/workspaceSandboxes';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Path, Scope } from 'effect';
import { afterAll, describe, expect, it } from 'vitest';

import { createSandboxProvidersRoot } from '../../src/extensions/(backend)/_lib/sandboxProviders';
import { WORKSPACE_CONTAINERS_CONTRACT, type WorkspaceContainersService } from '../../src/services/workspaceContainers';
import type { WorkspaceContainer } from '../../src/services/workspaceContainers/type';
import { OWNER_LABEL, sandboxDirectory, volumeName, workspaceKey } from '../../src/services/workspacePlan';
import { path } from '../hostPath';

/**
 * The first real boot: the po-sandbox lifecycle, through its own global root, starts a workspace container from
 * `workspacePlan` with real `docker` over the real `po/shell`. Everything lives under a temporary HOME and PO_HOME;
 * only containers and volumes labelled or named for that home are removed afterwards. The image is kept as a cache.
 *
 * Opt in with PO_SANDBOX_REAL_BOOT=1 and PO_SANDBOX_CLI_VERSION set to an exact published CLI release.
 * Forward DOCKER_CONFIG (and DOCKER_HOST) when HOME is temporary so the CLI keeps its engine context.
 */

const version = process.env.PO_SANDBOX_CLI_VERSION;
const ready =
  process.env.PO_SANDBOX_REAL_BOOT === '1' &&
  version !== undefined &&
  spawnSync('docker', ['info', '--format', '{{.ServerVersion}}']).status === 0;
const CATALOG_PACKAGE = '@agimon-ai/po-help';
const CLI_ROOT = '/usr/local/lib/node_modules/@agimon-ai/po-cli';

const HEALTH_DEADLINE_MS = 120_000;
const POLL_MS = 500;

function docker(args: readonly string[], env: Record<string, string | undefined>): string {
  return execFileSync('docker', args, { env, encoding: 'utf8' }).trim();
}

async function poll<T>(probe: () => Promise<T | undefined>, deadlineMs: number, what: string): Promise<T> {
  const until = Date.now() + deadlineMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(
    `${what} did not answer in ${deadlineMs}ms${last === undefined ? '' : `: ${last instanceof Error ? last.message : JSON.stringify(last)}`}`,
  );
}

function filesUnder(directory: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) found.push(...filesUnder(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

describe.skipIf(!ready)('real workspace container boot', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-real-boot-')));
  const homeDirectory = path.join(root, 'home');
  const poHome = path.join(homeDirectory, '.po');
  const workspace = path.join(root, 'workspace');
  const workspaceId = `realboot-${randomBytes(4).toString('hex')}`;
  const environment: Record<string, string> = {
    HOME: homeDirectory,
    PO_HOME: poHome,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...(process.env.DOCKER_CONFIG === undefined ? {} : { DOCKER_CONFIG: process.env.DOCKER_CONFIG }),
    ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }),
  };
  const engineEnv = { ...environment };
  const scopes: PoServerScope[] = [];
  let hubId: string | undefined;

  /** One hub start: the provider root on a fresh global scope, with the real Node fs and shell. */
  async function startHub(): Promise<{
    service: WorkspaceContainersService;
    registry: PoWorkspaceSandboxes;
    dispose: () => Promise<void>;
  }> {
    const scope = await PoServerScope.open('host');
    scopes.push(scope);
    const registry = createWorkspaceSandboxRegistry();
    await scope.bind(PO_WORKSPACE_SANDBOXES_CONTRACT, registry);
    const notices: string[] = [];
    const host = {
      scope: 'host',
      context: {
        scope: 'host',
        homeDirectory,
        environment,
        distribution: { version, catalogPackages: [CATALOG_PACKAGE] },
        onNotice: (message: string) => notices.push(message),
      },
    } as unknown as PoServerHostService;
    const env = createNodePlatform({ homeDirectory, temporaryDirectory: root }).env(root);
    await scope.bind(PO_FS_CONTRACT, env);
    await scope.bind(PO_SHELL_CONTRACT, env);
    const lifetime = Effect.runSync(Scope.make());
    await Effect.runPromise(
      createSandboxProvidersRoot.pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(PO_SERVER_HOST_CONTRACT, host),
        Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope.service()),
        Effect.provideService(Scope.Scope, lifetime),
        Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      ),
    );
    const service = scope.resolve(WORKSPACE_CONTAINERS_CONTRACT);
    if (service === undefined) throw new Error('po/workspace-containers was not published.');
    await service.ready;
    if (service.availability().state !== 'available')
      throw new Error(`Unavailable: ${JSON.stringify(service.availability())} ${notices.join(' | ')}`);
    return {
      service,
      registry,
      dispose: async () => {
        scopes.splice(scopes.indexOf(scope), 1);
        await Effect.runPromise(Scope.close(lifetime, Exit.void));
        await scope.dispose();
      },
    };
  }

  function running(service: WorkspaceContainersService): WorkspaceContainer {
    const status = service.status(workspaceId);
    if (status?.state !== 'running') throw new Error(`Not running: ${JSON.stringify(status)}`);
    return status.container;
  }

  async function waitHealthy(port: number): Promise<unknown> {
    return poll(
      async () => {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        return response.ok ? ((await response.json()) as unknown) : undefined;
      },
      HEALTH_DEADLINE_MS,
      'GET /api/health',
    );
  }

  const key = await workspaceKey(workspaceId);
  const P = () => fs.realpathSync(sandboxDirectory(path, poHome, key));

  afterAll(async () => {
    for (const scope of scopes.splice(0)) await scope.dispose();
    if (hubId !== undefined) {
      const ids = docker(['ps', '-aq', '--filter', `label=${OWNER_LABEL}=${hubId}`], engineEnv);
      if (ids !== '') docker(['rm', '-f', ...ids.split('\n')], engineEnv);
    }
    for (const purpose of ['runtime', 'git', 'home'] as const)
      spawnSync('docker', ['volume', 'rm', '-f', volumeName(key, purpose)], { env: engineEnv });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('starts, serves, writes as the host user, adopts, stops, and clears stale locks', async () => {
    fs.mkdirSync(poHome, { recursive: true });
    fs.mkdirSync(workspace);
    execFileSync('git', ['init', '-q', workspace]);
    fs.mkdirSync(path.join(poHome, 'agent', 'server'), { recursive: true });
    fs.writeFileSync(
      path.join(poHome, 'agent', 'server', 'workspaces.json'),
      JSON.stringify([{ id: workspaceId, root: workspace, name: 'Real boot', sandbox: 'container' }]),
    );
    const localPackage = path.join(root, 'host-only-package');
    fs.mkdirSync(localPackage);
    fs.writeFileSync(path.join(localPackage, 'package.json'), JSON.stringify({ name: CATALOG_PACKAGE }));
    fs.writeFileSync(
      path.join(poHome, 'presets.yaml'),
      `default:\n  packages:\n    - ${localPackage}\npreset:\n  copilot: { description: Test, layers: [] }\n`,
    );

    // First start: the lifecycle builds the image when missing and runs the plan.
    const first = await startHub();
    const container = running(first.service);
    expect(container.adopted).toBe(false);
    hubId = docker(['inspect', '-f', `{{index .Config.Labels "${OWNER_LABEL}"}}`, container.containerId], engineEnv);

    // The chosen user.
    const expectedUser = process.platform === 'linux' ? `${process.getuid!()}:${process.getgid!()}` : '1000:1000';
    expect(docker(['inspect', '-f', '{{.Config.User}}', container.containerId], engineEnv)).toBe(expectedUser);
    expect(docker(['exec', container.containerId, 'id', '-u'], engineEnv)).toBe(expectedUser.split(':')[0]);

    // Health, then the token gate.
    const health = await waitHealthy(container.port);
    expect(health).toMatchObject({ ok: true });
    const refused = await fetch(`http://127.0.0.1:${container.port}/api/workspaces`);
    expect(refused.status).toBe(401);
    const allowed = await fetch(`http://127.0.0.1:${container.port}/api/workspaces`, {
      headers: { 'x-po-token': container.token },
    });
    expect(allowed.status).toBe(200);

    // Files the server wrote appear under P on the host, owned by the host user.
    const sandbox = P();
    expect(sandbox.startsWith(`${root}${path.sep}`)).toBe(true);
    const written = await poll(
      async () => {
        const files = filesUnder(path.join(sandbox, 'agent'));
        return files.length > 0 ? files : undefined;
      },
      HEALTH_DEADLINE_MS,
      'A server file under P/agent',
    );
    for (const file of written) expect(fs.statSync(file).uid, file).toBe(process.getuid!());

    // Every host mount stays inside the temporary fixture. The CLI is baked, never mounted.
    const mounts = JSON.parse(docker(['inspect', '-f', '{{json .Mounts}}', container.containerId], engineEnv)) as {
      Type: string;
      Source: string;
      Destination: string;
      RW: boolean;
    }[];
    for (const mount of mounts.filter((entry) => entry.Type === 'bind')) {
      // Docker Desktop reports shared host paths under its /host_mnt prefix.
      const source = mount.Source.replace(/^\/host_mnt(?=\/)/u, '');
      expect(source.startsWith(`${root}${path.sep}`), source).toBe(true);
    }
    expect(mounts.some((entry) => entry.Destination === '/opt/po')).toBe(false);
    const bakedManifest = JSON.parse(
      docker(['exec', container.containerId, 'cat', `${CLI_ROOT}/package.json`], engineEnv),
    ) as { version: string };
    expect(bakedManifest.version).toBe(version);
    const write = spawnSync('docker', ['exec', container.containerId, 'touch', `${CLI_ROOT}/probe`], {
      env: engineEnv,
      encoding: 'utf8',
    });
    expect(write.status).not.toBe(0);

    const translated = docker(['exec', container.containerId, 'cat', `${sandbox}/presets.yaml`], engineEnv);
    expect(translated).toContain(CATALOG_PACKAGE);
    expect(translated).not.toContain(localPackage);
    const catalog = JSON.parse(
      docker(['exec', container.containerId, 'cat', `${CLI_ROOT}/dist/catalog/index.json`], engineEnv),
    ) as { install: string[]; packages: Record<string, { version: string }> };
    expect(catalog.install).toContain(CATALOG_PACKAGE);
    const installed = await poll(
      async () => {
        const result = spawnSync(
          'docker',
          ['exec', container.containerId, 'cat', `${sandbox}/runtime/node_modules/${CATALOG_PACKAGE}/package.json`],
          { env: engineEnv, encoding: 'utf8' },
        );
        return result.status === 0 ? (JSON.parse(result.stdout) as { version: string }) : undefined;
      },
      // The guest syncs the entire catalogue into a cold volume after health succeeds.
      360_000,
      'A package installed from the bundled CLI catalogue',
    );
    expect(installed.version).toBe(catalog.packages[CATALOG_PACKAGE]?.version);

    // A second hub start adopts the running container by label instead of starting another.
    await first.dispose();
    expect(docker(['inspect', '-f', '{{.State.Running}}', container.containerId], engineEnv)).toBe('true');
    const second = await startHub();
    const adopted = running(second.service);
    expect(adopted).toMatchObject({ adopted: true, containerId: container.containerId, port: container.port });
    expect(docker(['ps', '-q', '--filter', `label=${OWNER_LABEL}=${hubId}`], engineEnv).split('\n')).toHaveLength(1);

    // stop(id) stops it.
    await second.service.stop(workspaceId);
    expect(docker(['inspect', '-f', '{{.State.Running}}', container.containerId], engineEnv)).toBe('false');
    await second.dispose();

    // A killed container leaves its locks behind; the next start removes them before the container runs.
    const third = await startHub();
    const restarted = running(third.service);
    expect(restarted.adopted).toBe(false);
    await waitHealthy(restarted.port);
    const naturalLocks = filesUnder(sandbox).filter((file) => /\.po-v4\.lock(\.recovery)?$/u.test(file));
    // A lease's content can repeat across runs (the same pid in a fresh pid namespace), so compare inodes.
    const before = new Map(naturalLocks.map((file) => [file, fs.statSync(file).ino]));
    docker(['kill', restarted.containerId], engineEnv);
    const planted = path.join(sandbox, 'agent', 'planted-stale.sqlite.po-v4.lock');
    fs.writeFileSync(planted, '{"pid":1,"planted":true}');
    await third.dispose();
    const fourth = await startHub();
    const afterKill = running(fourth.service);
    expect(afterKill.adopted).toBe(false);
    expect(fs.existsSync(planted)).toBe(false);
    for (const [file, inode] of before)
      expect(fs.existsSync(file) ? fs.statSync(file).ino : undefined, file).not.toBe(inode);
    await waitHealthy(afterKill.port);
    console.info(`stale locks seen after the kill: ${naturalLocks.length} natural, 1 planted`);

    // The provider's clean-stop hook stops it too.
    await fourth.registry.get('container')?.onCleanStop?.();
    expect(docker(['inspect', '-f', '{{.State.Running}}', afterKill.containerId], engineEnv)).toBe('false');
    await fourth.dispose();
    expect(key).toBe(workspaceId);
  });
});
