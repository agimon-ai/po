import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CommandRunner, nodeFileSystem } from '../../src/bin/nodeAdapters.js';
import {
  createGitEngineService,
  PO_GIT_ENGINE_SERVICE,
  type GitEngineService,
} from '../../src/services/gitEngineService.js';
import { createSparoEngine } from '../../src/services/index.js';
import type { SparoEngine } from '../../src/services/index.js';
import type { CommandOptions, CommandResult, ICommandRunner } from '../../src/types/index.js';
import type { Logger } from '../../src/types/logging/index.js';
import { POLICY } from '../policy.js';

const PROFILE = { includeFolders: ['.release/demo', 'products/demo'] };
const LOCKFILE = `lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      root-tool:
        specifier: 1.0.0
        version: 1.0.0

  products/demo:
    dependencies:
      demo-dep:
        specifier: 2.0.0
        version: 2.0.0

  products/other:
    dependencies:
      other-dep:
        specifier: 3.0.0
        version: 3.0.0

packages:

  demo-dep@2.0.0:
    resolution: {integrity: sha512-demo}

  other-dep@3.0.0:
    resolution: {integrity: sha512-other}

  root-tool@1.0.0:
    resolution: {integrity: sha512-root}

snapshots:

  demo-dep@2.0.0: {}

  other-dep@3.0.0: {}

  root-tool@1.0.0: {}
`;

const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function writeRepoFile(root: string, file: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
}

/** Records pnpm calls and what the lockfile looked like while pnpm ran; delegates git to the real binary. */
class RecordingRunner implements ICommandRunner {
  readonly pnpmCalls: { cwd: string; lockfile: string }[] = [];
  private readonly real = new CommandRunner();

  async run(command: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
    if (command !== 'pnpm') return this.real.run(command, args, options);
    this.pnpmCalls.push({
      cwd: options.cwd,
      lockfile: await readFile(path.join(options.cwd, 'pnpm-lock.yaml'), 'utf8'),
    });
    return { exitCode: 0, stdout: '', stderr: '' };
  }
}

describe('SparoEngine (real git)', () => {
  const savedEnv = { ...process.env };
  let tmp: string;
  let repo: string;
  let runner: RecordingRunner;
  let engine: SparoEngine;

  beforeAll(async () => {
    // Isolate from the developer's git config and hooks.
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'sparo-test',
      GIT_AUTHOR_EMAIL: 'sparo-test@example.invalid',
      GIT_COMMITTER_NAME: 'sparo-test',
      GIT_COMMITTER_EMAIL: 'sparo-test@example.invalid',
    });
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'sparo-engine-')));
  });

  afterAll(async () => {
    process.env = savedEnv;
    await rm(tmp, { recursive: true, force: true });
  });

  beforeEach(async () => {
    repo = await mkdtemp(path.join(tmp, 'repo-'));
    git(repo, 'init', '-q', '-b', 'main');
    await writeRepoFile(repo, 'package.json', '{}\n');
    await writeRepoFile(repo, 'pnpm-lock.yaml', LOCKFILE);
    await writeRepoFile(repo, '.release/demo/sparse-profiles/demo-dev.json', JSON.stringify(PROFILE));
    await writeRepoFile(
      repo,
      '.release/other/sparse-profiles/other-dev.json',
      JSON.stringify({ includeFolders: ['products/other'] }),
    );
    await writeRepoFile(repo, 'libs/shared/index.ts', 'export {};\n');
    await writeRepoFile(repo, 'products/demo/app.ts', 'export {};\n');
    await writeRepoFile(repo, 'products/other/app.ts', 'export {};\n');
    await writeRepoFile(repo, 'packages/big/index.ts', 'export {};\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    runner = new RecordingRunner();
    engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: runner,
      logger: silentLogger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
  });

  const create = (name: string, profile = 'demo', install = false) =>
    engine.create({ repoRoot: repo, path: path.join(tmp, name), branch: name, base: 'HEAD', profile, install });

  it('refuses sparse worktrees until init enables per-worktree config', async () => {
    await expect(create(`a-${Date.now()}`)).rejects.toMatchObject({ code: 'WORKTREE_CONFIG_DISABLED' });
  });

  it('init backs up the shared config once and is idempotent', async () => {
    const first = await engine.init(repo);
    expect(first.changed).toBe(true);
    expect(await readFile(first.backup ?? '', 'utf8')).not.toContain('worktreeConfig');
    expect(git(repo, 'config', '--local', 'extensions.worktreeConfig')).toBe('true');
    expect(await engine.init(repo)).toEqual({ changed: false });
  });

  it('creates a sparse worktree without making the main checkout sparse', async () => {
    await engine.init(repo);
    const name = `sparse-${Date.now()}`;
    const status = await create(name);
    const wt = path.join(tmp, name);

    expect(status).toMatchObject({ path: wt, branch: name, profile: 'demo', full: false, changedFiles: 0 });
    expect(status.coneFolders).toContain('products/demo');
    expect(existsSync(path.join(wt, 'products/demo/app.ts'))).toBe(true);
    expect(existsSync(path.join(wt, 'libs/shared/index.ts'))).toBe(true);
    expect(existsSync(path.join(wt, 'products/other/app.ts'))).toBe(false);
    expect(existsSync(path.join(wt, 'packages/big/index.ts'))).toBe(false);
    // Sparse rules stay in config.worktree of the linked worktree.
    expect(() => git(repo, 'config', '--local', '--get', 'core.sparseCheckout')).toThrow();
    expect(existsSync(path.join(repo, 'packages/big/index.ts'))).toBe(true);
    expect((await engine.list(repo)).map((entry) => entry.path)).toEqual([wt]);
  });

  it('rejects a branch that is already checked out', async () => {
    await engine.init(repo);
    await expect(create('main')).rejects.toMatchObject({ code: 'BRANCH_IN_USE' });
  });

  it('rejects an unknown profile before touching git', async () => {
    await expect(create('nope', 'missing')).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' });
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('expand adds folders and reapply keeps them', async () => {
    await engine.init(repo);
    const name = `expand-${Date.now()}`;
    await create(name);
    const wt = path.join(tmp, name);

    const expanded = await engine.expand(wt, ['products/other']);
    expect(expanded.coneFolders).toContain('products/other');
    expect(existsSync(path.join(wt, 'products/other/app.ts'))).toBe(true);

    const reapplied = await engine.reapply(wt);
    expect(reapplied.coneFolders).toEqual(expanded.coneFolders);
    await expect(engine.expand(wt, ['../escape'])).rejects.toThrow();
  });

  it('expand rejects packages folders, which come from npm', async () => {
    await engine.init(repo);
    const name = `expand-packages-${Date.now()}`;
    await create(name);
    const wt = path.join(tmp, name);

    await expect(engine.expand(wt, ['libs', 'packages/big'])).rejects.toMatchObject({
      code: 'EXCLUDED_FOLDER',
      message: expect.stringContaining('packages/big'),
    });
    expect(existsSync(path.join(wt, 'packages/big/index.ts'))).toBe(false);
  });

  it('creates with extra folders in the cone and reapply keeps them', async () => {
    await engine.init(repo);
    const name = `extras-${Date.now()}`;
    const wt = path.join(tmp, name);
    const created = await engine.create({
      repoRoot: repo,
      path: wt,
      branch: name,
      base: 'HEAD',
      profile: 'demo',
      extraFolders: ['products/other', 'packages/big'],
      install: false,
    });

    expect(created.coneFolders).toContain('products/other');
    expect(created.coneFolders).not.toContain('packages/big');
    expect(existsSync(path.join(wt, 'products/other/app.ts'))).toBe(true);
    expect(existsSync(path.join(wt, 'packages/big/index.ts'))).toBe(false);
    expect((await engine.reapply(wt)).coneFolders).toEqual(created.coneFolders);
  });

  it('rejects an unsafe extra folder before touching git', async () => {
    await engine.init(repo);
    await expect(
      engine.create({
        repoRoot: repo,
        path: path.join(tmp, `unsafe-${Date.now()}`),
        branch: `unsafe-${Date.now()}`,
        base: 'HEAD',
        profile: 'demo',
        extraFolders: ['../escape'],
        install: false,
      }),
    ).rejects.toThrow();
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('installs with a pruned lockfile and restores the committed one', async () => {
    await engine.init(repo);
    const name = `install-${Date.now()}`;
    await create(name, 'demo', true);
    const wt = path.join(tmp, name);

    expect(runner.pnpmCalls).toHaveLength(1);
    const [call] = runner.pnpmCalls;
    expect(call?.cwd).toBe(wt);
    expect(call?.lockfile).toContain('demo-dep@2.0.0');
    expect(call?.lockfile).not.toContain('other-dep');
    expect(await readFile(path.join(wt, 'pnpm-lock.yaml'), 'utf8')).toBe(LOCKFILE);
    expect((await engine.status(wt)).changedFiles).toBe(0);
  });

  it('full profile checks out everything and installs with the committed lockfile', async () => {
    const name = `full-${Date.now()}`;
    const status = await create(name, 'full', true);
    const wt = path.join(tmp, name);

    expect(status).toMatchObject({ full: true, coneFolders: [] });
    expect(existsSync(path.join(wt, 'products/other/app.ts'))).toBe(true);
    expect(runner.pnpmCalls[0]?.lockfile).toBe(LOCKFILE);
    expect((await engine.reapply(wt)).full).toBe(true);
    await expect(engine.expand(wt, ['libs'])).rejects.toMatchObject({ code: 'INVALID_PROFILE' });
  });

  it('remove refuses dirty worktrees unless forced, and never removes the main checkout', async () => {
    await engine.init(repo);
    const name = `remove-${Date.now()}`;
    await create(name);
    const wt = path.join(tmp, name);
    await writeFile(path.join(wt, 'products/demo/new.ts'), 'export {};\n');

    await expect(engine.remove(wt, false)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' });
    await engine.remove(wt, true);
    expect(existsSync(wt)).toBe(false);
    expect(git(repo, 'branch', '--list', name)).toContain(name);
    await expect(engine.status(repo)).rejects.toMatchObject({ code: 'NOT_A_SPARO_WORKTREE' });
  });

  it('doctor reports disabled config and then sparo worktrees, ignoring stale entries', async () => {
    expect((await engine.doctor(repo)).find((check) => check.name === 'extensions.worktreeConfig')?.ok).toBe(false);
    await engine.init(repo);
    const name = `doctor-${Date.now()}`;
    await create(name);
    const stale = path.join(tmp, `stale-${Date.now()}`);
    git(repo, 'worktree', 'add', '-q', '--detach', stale);
    await rm(stale, { recursive: true, force: true });

    const checks = await engine.doctor(repo);
    expect(checks.every((check) => check.ok)).toBe(true);
    expect(checks.map((check) => check.name)).toContain(path.join(tmp, name));
    expect(checks.map((check) => check.name)).not.toContain(stale);
  });

  it('lists profiles and plans cones from a commit', async () => {
    expect(await engine.profiles(repo)).toEqual(['full', 'demo', 'other']);
    const plan = await engine.plan(repo, 'other');
    expect(plan.coneFolders).toEqual(expect.arrayContaining(['libs', 'products/other']));
    expect(plan.coneFolders).not.toContain('products/demo');
  });

  it('exports the narrow service contract and runs its methods with explicit policy and signal', async () => {
    expect(PO_GIT_ENGINE_SERVICE).toBe('po/git-engine');
    await engine.init(repo);
    const service: GitEngineService = createGitEngineService({
      fs: nodeFileSystem,
      exec: () => runner,
      logger: silentLogger,
    });
    const signal = { signal: new AbortController().signal, environment: {} };
    expect(await service.profiles(repo, POLICY, signal)).toEqual(['full', 'demo', 'other']);
    const name = `service-${Date.now()}`;
    const wt = path.join(tmp, name);
    await service.create(
      { repoRoot: repo, path: wt, branch: name, base: 'HEAD', profile: 'demo', install: false },
      POLICY,
      signal,
    );
    await service.expand(wt, ['products/other'], POLICY, signal);
    expect((await service.reapply(wt, POLICY, signal)).coneFolders).toContain('products/other');
    await service.install(wt, POLICY, signal);
    expect(runner.pnpmCalls).toHaveLength(1);
    const gitDir = git(wt, 'rev-parse', '--path-format=absolute', '--git-dir');
    expect(JSON.parse(await readFile(path.join(gitDir, 'sparo/state.json'), 'utf8')).version).toBe(1);
  });

  it('reads the profile from the selected base ref, not the working tree or HEAD', async () => {
    await engine.init(repo);
    const base = git(repo, 'rev-parse', 'HEAD');
    await writeRepoFile(
      repo,
      '.release/demo/sparse-profiles/demo-dev.json',
      JSON.stringify({ includeFolders: ['products/other'] }),
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'change profile');
    const name = `base-${Date.now()}`;
    const status = await engine.create({
      repoRoot: repo,
      path: path.join(tmp, name),
      branch: name,
      base,
      profile: 'demo',
      install: false,
    });
    expect(status.coneFolders).toContain('products/demo');
    expect(status.coneFolders).not.toContain('products/other');
  });

  it('restores the lockfile after installer failure and cancellation', async () => {
    await engine.init(repo);
    const name = `abort-install-${Date.now()}`;
    const wt = path.join(tmp, name);
    await create(name);
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const exec: ICommandRunner = {
        run: async (command, args, options) => {
          expect(options.signal).toBe(controller.signal);
          if (command !== 'pnpm') return runner.run(command, args, options);
          expect(await readFile(path.join(wt, 'pnpm-lock.yaml'), 'utf8')).not.toContain('other-dep');
          if (cancel) {
            controller.abort(new Error('cancel install'));
            throw controller.signal.reason;
          }
          return { exitCode: 1, stdout: '', stderr: 'install failed' };
        },
      };
      const service = createGitEngineService({ fs: nodeFileSystem, exec: () => exec, logger: silentLogger });
      await expect(service.install(wt, POLICY, { signal: controller.signal, environment: {} })).rejects.toThrow(
        cancel ? 'cancel install' : 'install failed',
      );
      expect(await readFile(path.join(wt, 'pnpm-lock.yaml'), 'utf8')).toBe(LOCKFILE);
    }
  });

  it('cleans up a half-created worktree and releases its lock after cancellation', async () => {
    await engine.init(repo);
    const controller = new AbortController();
    const name = `abort-create-${Date.now()}`;
    const wt = path.join(tmp, name);
    const exec: ICommandRunner = {
      run: async (command, args, options) => {
        if (args[0] === 'sparse-checkout') {
          controller.abort(new Error('cancel create'));
          throw controller.signal.reason;
        }
        return runner.run(command, args, options);
      },
    };
    const service = createGitEngineService({ fs: nodeFileSystem, exec: () => exec, logger: silentLogger });
    await expect(
      service.create(
        { repoRoot: repo, path: wt, branch: name, base: 'HEAD', profile: 'demo', install: false },
        POLICY,
        { signal: controller.signal, environment: {} },
      ),
    ).rejects.toThrow('cancel create');
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(path.join(repo, '.git/sparo/lock'))).toBe(false);
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });
});
