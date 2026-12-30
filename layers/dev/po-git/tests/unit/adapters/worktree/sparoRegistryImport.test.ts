import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWorktreeGit } from '../../../../src/services/gitCli';
import { importSparoWorktrees, registryFile } from '../../../../src/services/paths';
import { repositoryId } from '../../../../src/services/repositoryIdentity';
import type { SparoImportOptions } from '../../../../src/services/sparoRegistryImport/type';
import { createWorktreeOperations } from '../../../../src/services/worktreeOperations';
import { createWorktreeRegistry } from '../../../../src/services/worktreeRegistry';
import { createTestGitHost } from '../../../support/gitSandbox';

const host = createTestGitHost();
let root: string;
let repository: string;
let checkout: string;
let source: string;
let destination: string;
let options: SparoImportOptions;
let entry: Record<string, unknown>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(root, 'empty-gitconfig'),
    },
  }).trim();
}
async function saveSource(entries: unknown[] = [entry], version = 2) {
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, JSON.stringify({ version, entries }));
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-sparo-import-')));
  repository = path.join(root, 'repo');
  checkout = path.join(root, 'admitted-po-home', 'sparo', 'worktrees', 'old-sparo-checkout');
  await fs.mkdir(path.dirname(checkout), { recursive: true });
  await fs.mkdir(repository);
  git(repository, 'init', '-b', 'main');
  git(repository, 'config', 'user.email', 'fixture@example.test');
  git(repository, 'config', 'user.name', 'Fixture');
  await fs.writeFile(path.join(repository, 'tracked.txt'), 'initial');
  git(repository, 'add', '.');
  git(repository, 'commit', '-m', 'fixture');
  git(repository, 'worktree', 'add', '-b', 'feature', checkout);
  options = {
    repositoryRoot: repository,
    homeDirectory: root,
    environment: { PO_HOME: path.join(root, 'admitted-po-home') },
    sourceProviderStopped: true,
    host,
    git: createWorktreeGit({}, undefined, undefined, host),
    fs: createNodePlatform({ homeDirectory: root }).env(repository),
  };
  const id = await repositoryId(repository, host);
  source = path.join(options.environment.PO_HOME!, 'sparo', 'registry', id, 'worktrees.json');
  destination = await registryFile(repository, root, options.environment, host);
  entry = {
    version: 2,
    provider: 'po-sparo',
    id: 'old-id',
    branch: 'feature',
    baseRef: 'main',
    baseCommit: git(repository, 'rev-parse', 'HEAD'),
    path: checkout,
    repositoryRoot: repository,
    sessionId: 'child-session',
    parentSessionId: 'parent-session',
    status: 'running',
    profile: 'dev',
    fingerprint: 'old-fingerprint',
    setupStage: 'started',
    reservationId: 'reservation-1',
    workflow: {
      attemptId: 'attempt-1',
      fingerprint: 'args-digest',
      state: 'admitted',
      admissionId: 'admit-1',
      runId: 'run-1',
    },
    createdAt: '2026-01-01T00:00:00.000Z',
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('deliberate Sparo registry cutover with real Git', () => {
  it('never imports on ordinary discovery, even with source records present', async () => {
    await saveSource();
    expect(await registryFile(repository, root, options.environment, host)).toBe(destination);
    expect(await createWorktreeRegistry(destination, { host }).list()).toEqual([]);
    await expect(fs.stat(`${source}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not create an absent source tree or completion marker', async () => {
    options.environment = { PO_HOME: path.join(root, 'empty-po-home') };
    destination = await registryFile(repository, root, options.environment, host);
    expect(await importSparoWorktrees(options)).toMatchObject({ status: 'source-absent', imported: 0 });
    await expect(fs.stat(path.join(options.environment.PO_HOME!, 'sparo'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses admitted home without PO_HOME and requires explicit cutover consent', async () => {
    options.environment = {};
    const moved = path.join(root, '.po', 'sparo', 'worktrees', 'moved');
    await fs.mkdir(path.dirname(moved), { recursive: true });
    git(repository, 'worktree', 'move', checkout, moved);
    checkout = moved;
    entry.path = moved;
    source = path.join(root, '.po', 'sparo', 'registry', await repositoryId(repository, host), 'worktrees.json');
    await saveSource();
    expect(await importSparoWorktrees(options)).toMatchObject({ source, imported: 1 });
    await expect(
      importSparoWorktrees({ ...options, sourceProviderStopped: false } as unknown as SparoImportOptions),
    ).rejects.toThrow('stopped source provider');
  });

  it('supports an explicit local operator Git adapter without a live Po mount', async () => {
    await saveSource();
    const operatorGit = {
      async listWorktreePaths(cwd: string) {
        return git(cwd, 'worktree', 'list', '--porcelain', '-z')
          .split('\0')
          .filter((field) => field.startsWith('worktree '))
          .map((field) => field.slice('worktree '.length));
      },
      async currentBranch(cwd: string) {
        return git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD');
      },
    };
    expect(await importSparoWorktrees({ ...options, git: operatorGit })).toMatchObject({ imported: 1 });
  });

  it('ignores prunable worktrees whose folders were deleted outside Git', async () => {
    const stale = path.join(root, 'stale-checkout');
    git(repository, 'worktree', 'add', '-b', 'stale', stale);
    await fs.rm(stale, { recursive: true, force: true });
    await saveSource();
    expect(await importSparoWorktrees(options)).toMatchObject({ status: 'imported', imported: 1 });
  });

  it('maps provider/profile and preserves identities, session/workflow evidence and engine state in place', async () => {
    await saveSource();
    const before = await fs.readFile(source, 'utf8');
    const gitDirectory = git(checkout, 'rev-parse', '--absolute-git-dir');
    const state = path.join(gitDirectory, 'sparo', 'state.json');
    await fs.mkdir(path.dirname(state));
    await fs.writeFile(state, '{"fixture":"engine-state"}');
    await fs.writeFile(path.join(checkout, 'dirty.txt'), 'keep my changes');
    expect(await importSparoWorktrees(options)).toMatchObject({ status: 'imported', imported: 1, duplicates: 0 });
    const [imported] = await createWorktreeRegistry(destination, { host }).list();
    const { profile, fingerprint, ...preserved } = entry;
    expect(imported).toEqual({
      ...preserved,
      provider: 'po-git',
      sparseProfile: profile,
      sparseFingerprint: fingerprint,
    });
    expect(await fs.readFile(source, 'utf8')).toBe(before);
    expect(await fs.readFile(state, 'utf8')).toBe('{"fixture":"engine-state"}');
    const ops = createWorktreeOperations({
      host,
      git: options.git as ReturnType<typeof createWorktreeGit>,
      homeDir: root,
      environment: options.environment,
    });
    await expect(ops.close({ cwd: repository, sessionId: 'parent-session' }, 'old-id', false)).rejects.toThrow(
      'dirty.txt',
    );
    expect(await fs.readFile(path.join(checkout, 'dirty.txt'), 'utf8')).toBe('keep my changes');
    expect(await fs.readFile(source, 'utf8')).toBe(before);
  });

  it.each([1, 2])(
    'merges into existing canonical v%i records, regardless of discovery early return',
    async (version) => {
      await saveSource();
      const canonical: Record<string, unknown> = {
        ...entry,
        version,
        provider: 'po-git',
        id: 'canonical-id',
        sessionId: 'canonical-session',
        reservationId: 'canonical-reservation',
        path: path.join(root, 'stale-checkout'),
      };
      delete canonical.profile;
      delete canonical.fingerprint;
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, JSON.stringify({ version, entries: [canonical] }));
      expect(await importSparoWorktrees(options)).toMatchObject({ imported: 1 });
      expect((await createWorktreeRegistry(destination, { host }).list()).map((item) => item.id)).toEqual([
        'canonical-id',
        'old-id',
      ]);
      expect(JSON.parse(await fs.readFile(destination, 'utf8')).version).toBe(2);
    },
  );

  it('deduplicates identical source records and never resurrects a closed entry after replace', async () => {
    await saveSource([entry, entry]);
    expect(await importSparoWorktrees(options)).toMatchObject({ imported: 1, duplicates: 1 });
    const registry = createWorktreeRegistry(destination, { host });
    const complete = JSON.parse(await fs.readFile(destination, 'utf8')).sparoImport;
    await registry.transaction(() => registry.replace([]));
    expect(JSON.parse(await fs.readFile(destination, 'utf8')).sparoImport).toEqual(complete);
    await fs.writeFile(source, 'even a subsequently corrupted source is not revisited');
    expect(await importSparoWorktrees(options)).toMatchObject({ status: 'already-imported', imported: 0 });
    expect(await registry.list()).toEqual([]);
  });

  it('treats an identical canonical record as a no-op and records completion', async () => {
    await saveSource();
    await importSparoWorktrees(options);
    const saved = JSON.parse(await fs.readFile(destination, 'utf8'));
    delete saved.sparoImport;
    await fs.writeFile(destination, JSON.stringify(saved));
    expect(await importSparoWorktrees(options)).toMatchObject({ imported: 0, duplicates: 1 });
  });

  it.each(['id', 'path', 'sessionId', 'reservationId'])(
    'refuses conflicting %s without a partial destination write',
    async (key) => {
      await saveSource();
      const other = {
        ...entry,
        provider: 'po-git',
        id: 'other',
        path: path.join(root, 'other-checkout'),
        sessionId: 'other-session',
        reservationId: 'other-reservation',
        [key]: entry[key],
      };
      const registry = createWorktreeRegistry(destination, { host });
      await registry.replace([other as unknown as Awaited<ReturnType<typeof registry.list>>[number]]);
      const before = await fs.readFile(destination, 'utf8');
      await expect(importSparoWorktrees(options)).rejects.toThrow('conflicting');
      expect(await fs.readFile(destination, 'utf8')).toBe(before);
    },
  );

  it.each([
    'wrong repository',
    'not listed',
    'main checkout',
    'outside managed root',
    'symlink escape',
    'rift',
    'branch mismatch',
    'corrupt',
    'v1',
    'bad workflow',
    'bad owner',
  ])('fails closed for %s', async (scenario) => {
    if (scenario === 'wrong repository') entry.repositoryRoot = root;
    if (scenario === 'not listed') {
      const unlisted = path.join(path.dirname(checkout), 'unlisted');
      await fs.mkdir(unlisted);
      await fs.copyFile(path.join(checkout, '.git'), path.join(unlisted, '.git'));
      entry.path = unlisted;
    }
    if (scenario === 'main checkout') {
      entry.path = repository;
      entry.branch = 'main';
    }
    if (scenario === 'outside managed root' || scenario === 'symlink escape') {
      const outside = path.join(root, 'another-persons-checkout');
      git(repository, 'worktree', 'add', '-b', 'another-persons-branch', outside);
      entry.path = outside;
      entry.branch = 'another-persons-branch';
      if (scenario === 'symlink escape') {
        const link = path.join(path.dirname(checkout), 'escape');
        await fs.symlink(outside, link, 'dir');
        entry.path = link;
      }
    }
    if (scenario === 'rift') entry.backend = 'rift';
    if (scenario === 'branch mismatch') entry.branch = 'not-feature';
    if (scenario === 'bad workflow') entry.workflow = { runId: 7 };
    if (scenario === 'bad owner') entry.sessionId = '';
    await saveSource([entry], scenario === 'v1' ? 1 : 2);
    if (scenario === 'corrupt') await fs.writeFile(source, '{');
    const before = await fs.readFile(source, 'utf8');
    await expect(importSparoWorktrees(options)).rejects.toThrow();
    await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(source, 'utf8')).toBe(before);
  });

  it('does not steal a source writer lock, and can cancel while waiting', async () => {
    await saveSource();
    await fs.mkdir(`${source}.lock`);
    await fs.writeFile(path.join(`${source}.lock`, 'owner.json'), 'foreign');
    const controller = new AbortController();
    const pending = importSparoWorktrees({ ...options, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 75));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readFile(path.join(`${source}.lock`, 'owner.json'), 'utf8')).toBe('foreign');
    await expect(fs.stat(`${destination}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('re-reads after a racing source writer releases its real lock', async () => {
    await saveSource();
    const sourceRegistry = createWorktreeRegistry(source, { host });
    let release!: () => void;
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const writer = sourceRegistry.transaction(async () => {
      ready();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      entry.sessionId = 'latest-owner';
      await saveSource();
    });
    await started;
    const importing = importSparoWorktrees(options);
    await new Promise((resolve) => setTimeout(resolve, 75));
    release();
    await writer;
    expect(await importing).toMatchObject({ imported: 1 });
    expect((await createWorktreeRegistry(destination, { host }).list())[0].sessionId).toBe('latest-owner');
  });

  it('serializes concurrent imports on the destination lock', async () => {
    await saveSource();
    const results = await Promise.all([importSparoWorktrees(options), importSparoWorktrees(options)]);
    expect(results.map((result) => result.status).sort()).toEqual(['already-imported', 'imported']);
    expect(await createWorktreeRegistry(destination, { host }).list()).toHaveLength(1);
  });

  it('refuses an out-of-protocol source mutation before publish', async () => {
    await saveSource();
    const realGit = options.git;
    options.git = {
      ...realGit,
      async currentBranch(cwd) {
        const branch = await realGit.currentBranch(cwd);
        await fs.writeFile(source, JSON.stringify({ version: 2, entries: [] }));
        return branch;
      },
    };
    await expect(importSparoWorktrees(options)).rejects.toThrow('source changed');
    await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('commits completion with data atomically and can retry an interrupted replace', async () => {
    await saveSource();
    const registry = createWorktreeRegistry(destination, { host });
    await registry.replace([]);
    const before = await fs.readFile(destination, 'utf8');
    vi.spyOn(host.fs, 'renameFile').mockRejectedValueOnce(new Error('interrupted rename'));
    await expect(importSparoWorktrees(options)).rejects.toThrow('interrupted rename');
    expect(await fs.readFile(destination, 'utf8')).toBe(before);
    await expect(fs.stat(`${source}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await importSparoWorktrees(options)).toMatchObject({ imported: 1 });
    expect(JSON.parse(await fs.readFile(destination, 'utf8'))).toMatchObject({
      entries: [{ id: 'old-id' }],
      sparoImport: { recordIds: ['old-id'] },
    });
  });
});
