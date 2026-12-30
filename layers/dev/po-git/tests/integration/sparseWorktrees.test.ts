import fs from 'node:fs';
import path from 'node:path';

import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import { BACKGROUND_CONTEXT, withAbortSignal, type ExecutionEnv } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createGitEngineService,
  createPoFsAdapter,
  createSparoEngine,
  type GitEngineOperation,
  type SparsePolicyType,
} from '@agimon-ai/po-sparo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWorktreeGit } from '../../src/services/gitCli';
import { createGitSync } from '../../src/services/gitSync';
import { createWorktreeConfigReader } from '../../src/services/worktreeConfig';
import { createWorktreeOperations } from '../../src/services/worktreeOperations';
import { createTestGitHost, createGitSandbox, type GitSandbox } from '../support/gitSandbox';

const POLICY: SparsePolicyType = {
  profilePattern: '.profiles/{profile}.json',
  baseFolders: ['.po', '.profiles', 'shared'],
  excludeFolders: ['excluded'],
};
const AUTH = { method: 'none' } as const;
const LIFETIME = new AbortController().signal;

let sandbox: GitSandbox;
let repository: string;
let remote: string;
let upstream: string;
let host: ExecutionEnv;
let operations: ReturnType<typeof createWorktreeOperations>;
let makeOperations: (sessions?: PoHubSessionService) => ReturnType<typeof createWorktreeOperations>;
let parent: { cwd: string; sessionId: string };
let mainCone: string;

/** Real PoFs and shell capabilities, with each engine operation's admitted environment. */
function capabilities(execution: ExecutionEnv) {
  return {
    fs: createPoFsAdapter(execution, (signal) => withAbortSignal(signal, BACKGROUND_CONTEXT)),
    exec: (operation: GitEngineOperation) => ({
      async run(command: string, args: readonly string[], options: { cwd: string; signal?: AbortSignal }) {
        let stdout = '';
        let stderr = '';
        const result = await execution.exec(
          [command, ...args],
          {
            cwd: options.cwd,
            env: Object.fromEntries(
              Object.entries(operation.environment).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
            inheritEnv: false,
            onOutput(text, _context, info) {
              if (info.stream === 'stdout') stdout += text;
              else stderr += text;
            },
          },
          withAbortSignal(options.signal ?? operation.signal, BACKGROUND_CONTEXT),
        );
        if (!result.ok) throw result.error;
        return { exitCode: result.value.exitCode, stdout, stderr };
      },
    }),
    logger: { info() {}, warn() {}, error() {} },
  };
}

function cone(cwd: string): string[] {
  return sandbox.git(cwd, 'sparse-checkout', 'list').trim().split('\n').sort();
}

function assertMainUnchanged() {
  expect(sandbox.git(repository, 'sparse-checkout', 'list')).toBe(mainCone);
  expect(sandbox.git(repository, 'config', '--worktree', 'core.sparseCheckout').trim()).toBe('true');
  expect(fs.existsSync(path.join(repository, 'apps/one/source.txt'))).toBe(false);
  expect(fs.existsSync(path.join(repository, 'apps/two/source.txt'))).toBe(false);
  expect(sandbox.git(repository, 'status', '--porcelain')).toBe('');
}

beforeEach(async () => {
  sandbox = createGitSandbox('po-git-sparse-');
  sandbox.env.HOME = path.join(sandbox.root, 'home');
  sandbox.env.PO_HOME = path.join(sandbox.root, 'admitted-po');
  fs.mkdirSync(sandbox.env.HOME);
  fs.mkdirSync(sandbox.env.PO_HOME);
  for (const key of ['HOME', 'PO_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) vi.stubEnv(key, sandbox.env[key]!);
  repository = sandbox.repository('repository');
  for (const folder of ['apps/one', 'apps/two', 'extras/first', 'extras/second', 'excluded']) {
    fs.mkdirSync(path.join(repository, folder), { recursive: true });
    fs.writeFileSync(path.join(repository, folder, 'source.txt'), `${folder}\n`);
  }
  fs.mkdirSync(path.join(repository, '.po'));
  fs.writeFileSync(path.join(repository, '.po/worktree.yaml'), JSON.stringify({ sparse: POLICY }));
  fs.mkdirSync(path.join(repository, '.profiles'));
  fs.writeFileSync(path.join(repository, '.profiles/dev.json'), JSON.stringify({ includeFolders: ['apps/one'] }));
  sandbox.commit(repository, 'shared/conflict.txt', 'original\n', 'sparse fixture');
  remote = sandbox.remote(repository, 'origin');
  upstream = sandbox.clone(remote, 'upstream');
  parent = { cwd: repository, sessionId: 'parent' };
  host = createNodePlatform({ homeDirectory: sandbox.env.HOME, temporaryDirectory: sandbox.root }).env(repository);
  const gitHost = createTestGitHost();
  const adapters = capabilities(host);
  const operation = { environment: sandbox.env, signal: LIFETIME };
  // The same explicit public init users run. Production operations must not enable shared Git config implicitly.
  await createSparoEngine({ ...adapters, exec: adapters.exec(operation), policy: POLICY, signal: LIFETIME }).init(
    repository,
  );
  sandbox.git(repository, 'sparse-checkout', 'set', '--cone', ...POLICY.baseFolders);
  mainCone = sandbox.git(repository, 'sparse-checkout', 'list');
  const engine = createGitEngineService(adapters);
  let nextSession = 0;
  const sessions: PoHubSessionService = {
    create: async (request) => ({ sessionId: `child-${++nextSession}`, cwd: request.cwd }),
    close: async () => undefined,
    isLive: () => true,
  };
  makeOperations = (sessionService = sessions) =>
    createWorktreeOperations({
      host: gitHost,
      git: createWorktreeGit(sandbox.env, undefined, LIFETIME, gitHost),
      gitEngine: () => engine,
      worktreeConfig: createWorktreeConfigReader({ readTextFile: (file) => adapters.fs.readTextFile(file, LIFETIME) }),
      environment: sandbox.env,
      homeDir: sandbox.env.HOME,
      signal: LIFETIME,
      sessionService,
    });
  operations = makeOperations();
});

afterEach(async () => {
  try {
    if (host) await host.cleanup(BACKGROUND_CONTEXT);
  } finally {
    vi.unstubAllEnvs();
    sandbox?.dispose();
  }
});

describe('sparse worktree operations with the public engine and real Git', () => {
  it('creates a linked sparse worktree from an existing local branch without changing the main cone', async () => {
    sandbox.git(repository, 'branch', 'feature/local', 'origin/main');
    const record = await operations.spawn(parent, {
      branch: 'feature/local',
      checkout: 'existing',
      sparseProfile: 'dev',
    });
    expect(record.sparseProfile).toBe('dev');
    expect(record.sparseFingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(record.path.startsWith(path.join(sandbox.env.PO_HOME!, 'git/worktrees') + path.sep)).toBe(true);
    expect(fs.lstatSync(path.join(record.path, '.git')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(record.path, 'apps/one/source.txt'), 'utf8')).toBe('apps/one\n');
    expect(fs.existsSync(path.join(record.path, 'apps/two/source.txt'))).toBe(false);
    expect(cone(record.path)).toEqual([...POLICY.baseFolders, 'apps/one'].sort());
    expect((await operations.list(parent)).find((entry) => entry.id === record.id)).toMatchObject({
      path: record.path,
      branch: record.branch,
      sparseProfile: record.sparseProfile,
      sparseFingerprint: record.sparseFingerprint,
      extraFolders: [],
    });
    assertMainUnchanged();
  }, 30_000);

  it('creates a sparse local tracking branch from a remote-only branch and its selected profile ref', async () => {
    sandbox.git(upstream, 'checkout', '-q', '-b', 'feature/remote');
    sandbox.commit(
      upstream,
      '.profiles/remote-only.json',
      JSON.stringify({ includeFolders: ['apps/two'] }),
      'remote profile',
    );
    sandbox.git(upstream, 'push', '-q', '-u', 'origin', 'feature/remote');
    sandbox.git(repository, 'fetch', '-q', 'origin');
    expect(await operations.profiles(parent, 'HEAD')).toEqual({ sparseProfiles: ['full', 'dev'] });
    expect(await operations.profiles(parent, 'origin/feature/remote')).toEqual({
      sparseProfiles: ['full', 'dev', 'remote-only'],
    });
    expect(fs.existsSync(path.join(repository, '.profiles/remote-only.json'))).toBe(false);
    const record = await operations.spawn(parent, {
      branch: 'feature/remote',
      checkout: 'existing',
      remote: 'origin',
      sparseProfile: 'remote-only',
    });
    expect(sandbox.git(record.path, 'rev-parse', '--abbrev-ref', '@{upstream}').trim()).toBe('origin/feature/remote');
    expect(sandbox.git(record.path, 'rev-parse', 'HEAD').trim()).toBe(
      sandbox.git(upstream, 'rev-parse', 'HEAD').trim(),
    );
    expect(fs.existsSync(path.join(record.path, 'apps/two/source.txt'))).toBe(true);
    expect(fs.existsSync(path.join(record.path, 'apps/one/source.txt'))).toBe(false);
    assertMainUnchanged();
  }, 30_000);

  it.each(['new', 'local', 'remote'] as const)(
    'rolls back a failed %s sparse launch without deleting a pre-existing branch',
    async (kind) => {
      const branch = `feature/failed-${kind}`;
      const original = sandbox.git(repository, 'rev-parse', 'origin/main').trim();
      if (kind === 'local') sandbox.git(repository, 'branch', branch, 'origin/main');
      if (kind === 'remote') {
        sandbox.git(upstream, 'checkout', '-q', '-b', branch);
        sandbox.git(upstream, 'push', '-q', 'origin', branch);
        sandbox.git(repository, 'fetch', '-q', 'origin');
      }
      let checkout: string | undefined;
      const create: PoHubSessionService['create'] = async (request) => {
        checkout = request.cwd;
        expect(fs.existsSync(path.join(checkout, 'apps/one/source.txt'))).toBe(true);
        throw new Error('Host refused the child session');
      };
      const failing = makeOperations({ create, close: async () => undefined, isLive: () => false });
      await expect(
        failing.spawn(parent, {
          branch,
          sparseProfile: 'dev',
          ...(kind === 'new' ? { baseRef: 'origin/main' } : { checkout: 'existing' as const }),
          ...(kind === 'remote' ? { remote: 'origin' } : {}),
        }),
      ).rejects.toThrow('Host refused the child session');
      expect(checkout).toBeDefined();
      expect(fs.existsSync(checkout!)).toBe(false);
      expect(await operations.list(parent)).toEqual([]);
      expect(sandbox.git(repository, 'worktree', 'list', '--porcelain').match(/^worktree /gmu)).toHaveLength(1);
      if (kind === 'local') expect(sandbox.git(repository, 'rev-parse', `refs/heads/${branch}`).trim()).toBe(original);
      else expect(sandbox.git(repository, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)).toBe('');
      if (kind === 'remote') expect(sandbox.git(remote, 'rev-parse', branch).trim()).toBe(original);
      assertMainUnchanged();
    },
    30_000,
  );

  it('serializes concurrent expands from independent operation instances and remembers both folders after reapply', async () => {
    const record = await operations.spawn(parent, {
      branch: 'feature/expand',
      baseRef: 'origin/main',
      sparseProfile: 'dev',
    });
    await Promise.all([
      operations.expand(parent, record.id, ['extras/first']),
      makeOperations().expand(parent, record.id, ['extras/second']),
    ]);
    const updated = await operations.reapply(parent, record.id);
    expect(updated.extraFolders).toEqual(['extras/first', 'extras/second']);
    expect((await operations.status(parent, record.id)).record.extraFolders).toEqual(updated.extraFolders);
    expect(cone(record.path)).toEqual([...POLICY.baseFolders, 'apps/one', 'extras/first', 'extras/second'].sort());
    for (const folder of updated.extraFolders!)
      expect(fs.existsSync(path.join(record.path, folder, 'source.txt'))).toBe(true);
    await expect(operations.expand(parent, record.id, ['excluded'])).rejects.toThrow();
    expect((await operations.status(parent, record.id)).record.extraFolders).toEqual(updated.extraFolders);
    assertMainUnchanged();
  }, 30_000);
});

describe('sparse manual sync with real remote updates', () => {
  function syncing() {
    const reapplySparse = vi.fn(async (cwd: string, signal?: AbortSignal) => {
      const record = (await operations.list(parent)).find((entry) => entry.path === cwd);
      if (!record) throw new Error('Sync checkout must be registered');
      await operations.reapply({ cwd, sessionId: record.sessionId }, record.id, signal ? { signal } : undefined);
    });
    return {
      reapplySparse,
      sync: createGitSync({
        host: createTestGitHost(),
        homeDir: sandbox.env.HOME!,
        baseEnv: sandbox.env,
        reapplySparse,
      }),
    };
  }

  it.each(['pull', 'rebase'] as const)(
    '%s reapplies the changed configured profile and persists its new fingerprint',
    async (method) => {
      const record = await operations.spawn(parent, {
        branch: `feature/${method}`,
        baseRef: 'origin/main',
        sparseProfile: 'dev',
      });
      await operations.expand(parent, record.id, ['extras/first']);
      sandbox.git(record.path, 'branch', '--set-upstream-to=origin/main');
      sandbox.commit(record.path, 'shared/local.txt', 'local\n', 'local work');
      sandbox.commit(
        upstream,
        '.profiles/dev.json',
        JSON.stringify({ includeFolders: ['apps/two'] }),
        'change configured profile',
      );
      sandbox.git(upstream, 'push', '-q');
      const { sync, reapplySparse } = syncing();
      const context = { cwd: record.path, auth: AUTH, recordedBaseRef: 'origin/main', signal: LIFETIME };
      expect(await sync[method](context)).toEqual({ outcome: 'done' });
      expect(reapplySparse).toHaveBeenCalledOnce();
      expect(fs.existsSync(path.join(record.path, 'apps/two/source.txt'))).toBe(true);
      expect(fs.existsSync(path.join(record.path, 'apps/one/source.txt'))).toBe(false);
      expect(fs.existsSync(path.join(record.path, 'extras/first/source.txt'))).toBe(true);
      expect(fs.readFileSync(path.join(record.path, 'shared/local.txt'), 'utf8')).toBe('local\n');
      const persisted = (await operations.status(parent, record.id)).record;
      expect(persisted.sparseFingerprint).toMatch(/^[a-f0-9]{64}$/u);
      expect(persisted.sparseFingerprint).not.toBe(record.sparseFingerprint);
      expect(persisted.extraFolders).toEqual(['extras/first']);
      expect((await operations.reapply(parent, record.id)).sparseFingerprint).toBe(persisted.sparseFingerprint);
      expect(await sync[method](context)).toEqual({ outcome: 'done' });
      expect(reapplySparse).toHaveBeenCalledOnce();
      expect(sandbox.git(record.path, 'status', '--porcelain')).toBe('');
      assertMainUnchanged();
    },
    30_000,
  );

  it('aborts a conflicted sparse rebase cleanly and refreshes on the next successful changed-profile rebase', async () => {
    const record = await operations.spawn(parent, {
      branch: 'feature/conflict',
      baseRef: 'origin/main',
      sparseProfile: 'dev',
    });
    sandbox.commit(record.path, 'shared/conflict.txt', 'local\n', 'local conflict');
    const originalHead = sandbox.git(record.path, 'rev-parse', 'HEAD').trim();
    sandbox.commit(upstream, 'shared/conflict.txt', 'remote\n', 'remote conflict');
    sandbox.commit(upstream, '.profiles/dev.json', JSON.stringify({ includeFolders: ['apps/two'] }), 'new profile');
    sandbox.git(upstream, 'push', '-q');
    const { sync, reapplySparse } = syncing();
    const context = { cwd: record.path, auth: AUTH, recordedBaseRef: 'origin/main', signal: LIFETIME };
    expect(await sync.rebase(context)).toEqual({ outcome: 'paused', conflicts: ['shared/conflict.txt'] });
    expect(reapplySparse).not.toHaveBeenCalled();
    expect(await sync.abortRebase(context)).toEqual({ outcome: 'done' });
    expect(sandbox.git(record.path, 'rev-parse', 'HEAD').trim()).toBe(originalHead);
    for (const directory of ['rebase-merge', 'rebase-apply']) {
      expect(
        fs.existsSync(sandbox.git(record.path, 'rev-parse', '--path-format=absolute', '--git-path', directory).trim()),
      ).toBe(false);
    }
    expect((await operations.status(parent, record.id)).record.sparseFingerprint).toBe(record.sparseFingerprint);
    // A no-op after abort must not trigger a stale pending sparse refresh.
    expect(await sync.rebase({ ...context, recordedBaseRef: originalHead })).toEqual({ outcome: 'done' });
    expect(reapplySparse).not.toHaveBeenCalled();
    // Resolve the conflict upstream, preserving its new configured profile, then rebase again.
    sandbox.commit(upstream, 'shared/conflict.txt', 'original\n', 'remove upstream conflict');
    sandbox.git(upstream, 'push', '-q');
    expect(await sync.rebase(context)).toEqual({ outcome: 'done' });
    expect(reapplySparse).toHaveBeenCalledOnce();
    expect(fs.existsSync(path.join(record.path, 'apps/two/source.txt'))).toBe(true);
    expect((await operations.status(parent, record.id)).record.sparseFingerprint).not.toBe(record.sparseFingerprint);
    expect(sandbox.git(record.path, 'status', '--porcelain')).toBe('');
    assertMainUnchanged();
  }, 30_000);
});
