import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionDeliveryService } from '@agimon-ai/po-session';
import { SparoError, type GitEngineService } from '@agimon-ai/po-sparo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKTREE_SETUP_TIMEOUT_MS } from '../../../../src/constants/git';
import { HubUnavailableError, PoGitExpectedError } from '../../../../src/dataTypes/gitErrors';
import * as gitCli from '../../../../src/services/gitCli';
import { registryFile } from '../../../../src/services/paths';
import {
  createWorktreeMessageInbox,
  GIT_WORKTREE_MESSAGE_EVENT,
  MAX_WORKTREE_INBOX_MESSAGES,
  MAX_WORKTREE_MESSAGE_BYTES,
  startWorktreeSetup,
  receiveWorktreeSetup,
} from '../../../../src/services/worktreeEvents';
import { createWorktreeOperations } from '../../../../src/services/worktreeOperations';
import { WORKTREE_RECORD_VERSION } from '../../../../src/types/worktreeRegistry';
import type { WorktreeGit, WorktreeRecord } from '../../../../src/types/worktreeRegistry';
import { createTestGitHost } from '../../../support/gitSandbox';

const host = createTestGitHost();
let home: string;
let repository: string;

const CONTEXT = { cwd: '/repo', sessionId: 'parent-1' };

function directEvents(): PoDirectEventBus {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const latest = new Map<string, unknown>();
  const key = (frameType: string, sessionId: string): string => `${frameType}:${sessionId}`;
  return {
    publish(frameType, sessionId, payload) {
      latest.set(key(frameType, sessionId), payload);
      for (const listener of listeners.get(key(frameType, sessionId)) ?? []) listener(payload);
    },
    subscribe(frameType, sessionId, listener, options) {
      const current = listeners.get(key(frameType, sessionId)) ?? new Set<(payload: unknown) => void>();
      current.add(listener);
      listeners.set(key(frameType, sessionId), current);
      if (options?.replayLatest && latest.has(key(frameType, sessionId)))
        listener(latest.get(key(frameType, sessionId)));
      return () => {
        current.delete(listener);
        if (current.size === 0) listeners.delete(key(frameType, sessionId));
      };
    },
    close: () => listeners.clear(),
  };
}

function fakeGit(overrides: Partial<WorktreeGit> = {}): WorktreeGit {
  return {
    addWorktree: vi.fn().mockResolvedValue(undefined),
    addExistingWorktree: vi.fn().mockResolvedValue(undefined),
    listBranches: vi.fn().mockResolvedValue({ current: 'main', defaultBase: 'origin/main', local: [], remote: [] }),
    removeWorktree: vi.fn().mockResolvedValue(undefined),
    pruneWorktrees: vi.fn().mockResolvedValue(undefined),
    listWorktreePaths: vi.fn().mockResolvedValue([]),
    dirtyFiles: vi.fn().mockResolvedValue([]),
    repositoryRoot: vi.fn().mockResolvedValue(repository),
    currentBranch: vi.fn().mockResolvedValue('main'),
    remoteBaseRef: vi.fn().mockResolvedValue('origin/main'),
    mergeBranch: vi.fn().mockResolvedValue(undefined),
    deleteBranch: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

function fakeSessionService(
  live: readonly string[] = [],
  create = vi.fn().mockResolvedValue({ sessionId: 'session-9', cwd: '/worktree' }),
  close = vi.fn().mockResolvedValue(undefined),
) {
  return { create, close, isLive: (sessionId: string) => live.includes(sessionId) };
}

function fakeDelivery(overrides: Partial<PoSessionDeliveryService> = {}): PoSessionDeliveryService {
  return {
    recipientKey: 'parent-1',
    deliver: vi.fn().mockResolvedValue({ deliveryId: 'delivery-1' }),
    waitForAdmission: vi.fn().mockResolvedValue('admitted'),
    inbox: vi.fn().mockResolvedValue([]),
    consume: vi.fn().mockResolvedValue(true),
    outbox: vi.fn().mockReturnValue(undefined),
    sent: vi.fn().mockResolvedValue([]),
    stageDigest: vi.fn().mockResolvedValue({ deliveryId: 'digest-1' }),
    readmit: vi.fn().mockResolvedValue(undefined),
    record: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}
function operations(
  git: WorktreeGit,
  createSession = vi.fn().mockResolvedValue({ sessionId: 'session-9', cwd: '/worktree' }),
) {
  const sessionService = fakeSessionService([], createSession);
  return {
    ops: createWorktreeOperations({ git, sessionService, homeDir: home, host }),
    createSession,
    sessionService,
  };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-ops-'));
  repository = fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-repo-'));
  fs.mkdirSync(path.join(repository, '.git'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repository, { recursive: true, force: true });
});

describe('spawn', () => {
  it('does not acquire a registry lock or create Git state without the cockpit lifecycle', async () => {
    const git = fakeGit();
    const ops = createWorktreeOperations({ git, homeDir: home, host });

    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toMatchObject({
      code: 'hub_unavailable',
      retryable: true,
    });
    expect(fs.readdirSync(home)).toEqual([]);
    expect(git.repositoryRoot).not.toHaveBeenCalled();
    expect(git.addWorktree).not.toHaveBeenCalled();
    expect(git.removeWorktree).not.toHaveBeenCalled();
    await expect(ops.list(CONTEXT)).resolves.toEqual([]);
  });

  it('creates the worktree, starts a session, and records both', async () => {
    const git = fakeGit();
    const { ops, createSession } = operations(git);

    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });

    expect(git.addWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryRoot: repository, branch: 'wt/one', baseRef: 'origin/main' }),
    );
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: record.path, parentSessionId: 'parent-1', name: 'wt/one' }),
    );
    expect(record.sessionId).toBe('session-9');
    expect(await ops.list(CONTEXT)).toHaveLength(1);
  });

  it('uses Rift instead of git worktrees when the repository has .rift.toml', async () => {
    const git = fakeGit();
    const rift = {
      enabled: vi.fn().mockResolvedValue(true),
      create: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
      fetchBranch: vi.fn().mockResolvedValue(undefined),
    };
    const ops = createWorktreeOperations({ git, rift, sessionService: fakeSessionService(), homeDir: home, host });

    const record = await ops.spawn(CONTEXT, { branch: 'wt/rift' });
    expect(rift.create).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryRoot: repository, path: record.path, branch: 'wt/rift', existing: false }),
    );
    expect(git.addWorktree).not.toHaveBeenCalled();
    expect(record.backend).toBe('rift');

    await ops.merge(CONTEXT, record.id);
    expect(rift.fetchBranch).toHaveBeenCalledWith({ repositoryRoot: repository, path: record.path, branch: 'wt/rift' });
    expect(git.mergeBranch).toHaveBeenCalled();

    await ops.close(CONTEXT, record.id, false);
    expect(rift.remove).toHaveBeenCalledWith(record.path);
    expect(git.removeWorktree).not.toHaveBeenCalled();
  });
  it('refuses a new branch that already exists before creating a worktree', async () => {
    const git = fakeGit({
      listBranches: vi.fn().mockResolvedValue({ local: [{ name: 'wt/dup' }], remote: [] }),
    });
    const { ops } = operations(git);

    await expect(ops.spawn(CONTEXT, { branch: 'wt/dup', checkout: 'new' })).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('The branch wt/dup already exists.'),
    });
    expect(git.addWorktree).not.toHaveBeenCalled();
  });

  it('opens a top-level worktree session with no parent from the new-session dialog', async () => {
    const git = fakeGit();
    const { ops, createSession } = operations(git);

    const record = await ops.spawn({ cwd: '/repo' }, { branch: 'wt/top' });

    expect(createSession).toHaveBeenCalledWith(expect.not.objectContaining({ parentSessionId: expect.anything() }));
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: record.path, name: 'wt/top' }));
    expect(record).not.toHaveProperty('parentSessionId');
  });

  it('passes a launch profile choice to the session it starts, and none when nothing was chosen', async () => {
    const git = fakeGit();
    const { ops, createSession } = operations(git);

    await ops.spawn({ cwd: '/repo' }, { branch: 'wt/named', selection: { profile: 'work' } });
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { profile: 'work' } }));
    await ops.spawn({ cwd: '/repo' }, { branch: 'wt/none', selection: { profile: null } });
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { profile: null } }));
    await ops.spawn({ cwd: '/repo' }, { branch: 'wt/omitted' });
    expect(createSession).toHaveBeenLastCalledWith(expect.not.objectContaining({ selection: expect.anything() }));
  });

  it('checks out an existing local branch and never deletes it on rollback', async () => {
    const git = fakeGit({
      listBranches: vi.fn().mockResolvedValue({ current: 'main', local: [{ name: 'feature/x' }], remote: [] }),
    });
    const failing = vi.fn().mockRejectedValue(new Error('session refused'));
    const { ops } = operations(git, failing);

    await expect(ops.spawn({ cwd: '/repo' }, { branch: 'feature/x', checkout: 'existing' })).rejects.toThrow(
      'session refused',
    );
    expect(git.addExistingWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryRoot: repository, branch: 'feature/x' }),
    );
    expect(git.addExistingWorktree).toHaveBeenCalledWith(expect.not.objectContaining({ remote: expect.anything() }));
    expect(git.addWorktree).not.toHaveBeenCalled();
    expect(git.removeWorktree).toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });

  it('tracks a remote-only branch and deletes the tracking branch it made on rollback', async () => {
    const git = fakeGit({
      listBranches: vi.fn().mockResolvedValue({ local: [], remote: [{ remote: 'origin', name: 'remote-only' }] }),
    });
    const failing = vi.fn().mockRejectedValue(new Error('session refused'));
    const { ops } = operations(git, failing);

    await expect(
      ops.spawn({ cwd: '/repo' }, { branch: 'remote-only', checkout: 'existing', remote: 'origin' }),
    ).rejects.toThrow('session refused');
    expect(git.addExistingWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'remote-only', remote: 'origin' }),
    );
    expect(git.deleteBranch).toHaveBeenCalledWith({ repositoryRoot: repository, branch: 'remote-only' });
  });

  it('records an existing-branch worktree with the branch itself as its base', async () => {
    const git = fakeGit({
      listBranches: vi.fn().mockResolvedValue({ local: [{ name: 'feature/x' }], remote: [] }),
    });
    const { ops } = operations(git);

    const record = await ops.spawn({ cwd: '/repo' }, { branch: 'feature/x', checkout: 'existing' });

    expect(record).toMatchObject({ branch: 'feature/x', baseRef: 'feature/x' });
  });

  it('refuses a branch that is already checked out, and one that does not exist', async () => {
    const git = fakeGit({
      listBranches: vi.fn().mockResolvedValue({
        local: [{ name: 'main', checkedOutAt: '/repo' }],
        remote: [{ remote: 'origin', name: 'remote-only' }],
      }),
    });
    const { ops } = operations(git);

    await expect(ops.spawn({ cwd: '/repo' }, { branch: 'main', checkout: 'existing' })).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('The branch main is already checked out at /repo.'),
    });
    await expect(ops.spawn({ cwd: '/repo' }, { branch: 'nope', checkout: 'existing' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(
      ops.spawn({ cwd: '/repo' }, { branch: 'remote-only', checkout: 'existing', remote: 'upstream' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(git.addExistingWorktree).not.toHaveBeenCalled();
  });

  it('refuses unsafe ref names and a reservation without a parent before touching git', async () => {
    const git = fakeGit();
    const { ops } = operations(git);

    await expect(ops.spawn(CONTEXT, { branch: '--upload-pack=x' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(ops.spawn(CONTEXT, { branch: 'ok', baseRef: '-x' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(ops.spawn({ cwd: '/repo' }, { branch: 'ok', reservationId: 'r1' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(git.repositoryRoot).not.toHaveBeenCalled();
  });

  it('puts the worktree outside the repository', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    expect(record.path.startsWith(repository)).toBe(false);
    expect(record.path).toContain('.po/git/worktrees');
  });

  it('uses an explicit baseRef over the remote base', async () => {
    const git = fakeGit();
    const { ops } = operations(git);
    await ops.spawn(CONTEXT, { branch: 'wt/one', baseRef: 'v1.0' });
    expect(git.addWorktree).toHaveBeenCalledWith(expect.objectContaining({ baseRef: 'v1.0' }));
    expect(git.remoteBaseRef).not.toHaveBeenCalled();
  });

  it('refuses to inherit the local branch when no remote base is available', async () => {
    const git = fakeGit({ remoteBaseRef: vi.fn().mockResolvedValue(undefined) });
    const { ops } = operations(git);

    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toThrow(/No remote base branch is available/u);
    expect(git.currentBranch).not.toHaveBeenCalled();
    expect(git.addWorktree).not.toHaveBeenCalled();
  });

  it('durably delivers the task after the worktree session is recorded', async () => {
    const delivery = fakeDelivery();
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(),
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    const record = await ops.spawn(CONTEXT, { branch: 'wt/task', task: 'Implement the parser' });

    expect(delivery.deliver).toHaveBeenCalledWith({
      recipientKey: record.sessionId,
      kind: 'git.worktree.delegation',
      prompt: 'Implement the parser',
      metadata: {
        worktreeId: record.id,
        fromRole: 'parent',
        text: 'Implement the parser',
        sentAt: record.createdAt,
      },
    });
    expect(await ops.list(CONTEXT)).toEqual([expect.objectContaining({ id: record.id })]);
  });

  it("starts the repository's worktree setup as a runner of the new session before its task", async () => {
    fs.mkdirSync(path.join(repository, '.po'));
    fs.writeFileSync(path.join(repository, '.po/worktree.yaml'), 'setup:\n  - pnpm install\n  - pnpm build\n');
    const prompt = vi.fn();
    const startSetup = vi.fn().mockResolvedValue('started');
    const delivery = fakeDelivery();
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: { ...fakeSessionService(), prompt },
      startSetup,
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    const record = await ops.spawn(CONTEXT, { branch: 'wt/setup', task: 'Implement it' });

    expect(prompt).not.toHaveBeenCalled();
    expect(startSetup).toHaveBeenCalledWith(record.sessionId, 'pnpm install && pnpm build', expect.any(AbortSignal));
    expect(record.setupStage).toBe('started');
    expect((await ops.list(CONTEXT))[0].setupStage).toBe('started');
    expect(delivery.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: expect.stringContaining('running as the runner "worktree-setup"') }),
    );
  });

  it('refuses a malformed worktree setup before creating any Git state', async () => {
    fs.mkdirSync(path.join(repository, '.po'));
    fs.writeFileSync(path.join(repository, '.po/worktree.yaml'), 'setup:\n  install: pnpm install\n');
    const git = fakeGit();
    const { ops } = operations(git);

    await expect(ops.spawn(CONTEXT, { branch: 'wt/setup' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(git.addWorktree).not.toHaveBeenCalled();
  });
  it('keeps a registered worktree manageable when task persistence fails', async () => {
    const git = fakeGit();
    const delivery = fakeDelivery({ deliver: vi.fn().mockRejectedValue(new Error('disk full')) });
    const ops = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    await expect(ops.spawn(CONTEXT, { branch: 'wt/task', task: 'Implement it' })).rejects.toMatchObject({
      code: 'task_delivery_failed',
      retryable: true,
    });
    expect(await ops.list(CONTEXT)).toHaveLength(1);
    expect(git.removeWorktree).not.toHaveBeenCalled();
  });

  it('reports a task that was persisted but could not be admitted', async () => {
    const delivery = fakeDelivery({ waitForAdmission: vi.fn().mockResolvedValue('recovery_required') });
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(),
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    await expect(ops.spawn(CONTEXT, { branch: 'wt/task', task: 'Implement it' })).rejects.toMatchObject({
      code: 'task_delivery_failed',
      retryable: true,
      message: expect.stringMatching(/delivery-1.*requires recovery[\s\S]*Call messages.*Do not resend/u),
    });
    expect(await ops.list(CONTEXT)).toHaveLength(1);
  });

  it('reports a task whose admission receipt times out', async () => {
    const delivery = fakeDelivery({ waitForAdmission: vi.fn().mockResolvedValue(undefined) });
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(),
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    await expect(ops.spawn(CONTEXT, { branch: 'wt/task', task: 'Implement it' })).rejects.toMatchObject({
      code: 'task_delivery_failed',
      retryable: true,
      message: expect.stringMatching(/delivery-1.*timeout[\s\S]*sender outbox.*before deciding whether to resend/u),
    });
    expect(await ops.list(CONTEXT)).toHaveLength(1);
  });
  it('refuses a tasked spawn before creating git state when Session delivery is unavailable', async () => {
    const git = fakeGit();
    const { ops } = operations(git);

    await expect(ops.spawn(CONTEXT, { branch: 'wt/task', task: 'Do it' })).rejects.toThrow(
      /Session delivery service is unavailable/u,
    );
    expect(git.addWorktree).not.toHaveBeenCalled();
  });

  it('refuses a second worktree on one branch', async () => {
    const { ops } = operations(fakeGit());
    await ops.spawn(CONTEXT, { branch: 'wt/one' });
    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toThrow(/already has a worktree/u);
  });

  it('refuses outside a repository', async () => {
    const git = fakeGit({ repositoryRoot: vi.fn().mockResolvedValue(undefined) });
    const { ops } = operations(git);
    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toThrow(/not inside a git repository/u);
  });

  // A directory on disk that no record points at is unreachable forever, so a
  // failed session start has to take the worktree with it.
  it('removes the worktree when the session cannot be started, and records nothing', async () => {
    const git = fakeGit();
    const createSession = vi.fn().mockRejectedValue(new HubUnavailableError({ message: 'No cockpit is running.' }));
    const { ops } = operations(git, createSession);

    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toThrow(/No cockpit is running/u);

    expect(git.removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    expect(git.deleteBranch).toHaveBeenCalledWith({ repositoryRoot: repository, branch: 'wt/one' });
    expect(await ops.list(CONTEXT)).toEqual([]);
  });

  it('reports a missing cockpit as retryable rather than as a git failure', async () => {
    const createSession = vi.fn().mockRejectedValue(new HubUnavailableError({ message: 'No cockpit is running.' }));
    const { ops } = operations(fakeGit(), createSession);
    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toThrow(/hub_unavailable/u);
  });

  // The branch outlives `worktree remove`, so a rollback that stops there
  // leaves a branch nobody asked for. It is deleted only when git agrees it
  // holds nothing, and the caller is told when it does not.
  it('keeps a branch that holds work, and says so', async () => {
    const git = fakeGit({ deleteBranch: vi.fn().mockResolvedValue(false) });
    const createSession = vi.fn().mockRejectedValue(new HubUnavailableError({ message: 'No cockpit is running.' }));
    const { ops } = operations(git, createSession);

    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toThrow(
      /branch wt\/one has work on it and was kept/u,
    );
  });

  it('refuses an already cancelled spawn before creating a worktree', async () => {
    const git = fakeGit();
    const createSession = vi.fn();
    const { ops } = operations(git, createSession);

    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' }, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: 'spawn_cancelled',
    });

    expect(createSession).not.toHaveBeenCalled();
    expect(git.addWorktree).not.toHaveBeenCalled();
    expect(git.removeWorktree).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
    expect(await ops.list(CONTEXT)).toEqual([]);
  });

  it('reports each phase while it works', async () => {
    const { ops } = operations(fakeGit());
    const labels: string[] = [];

    await ops.spawn(CONTEXT, { branch: 'wt/one' }, { onProgress: (label) => labels.push(label) });

    expect(labels).toEqual(['creating branch wt/one\u2026', 'starting session\u2026']);
  });

  it('starts a worktree session without linking dependencies or copying build output', async () => {
    const generatedPaths = ['node_modules', 'packages/a/node_modules', 'packages/a/dist'];
    for (const relative of generatedPaths) {
      fs.mkdirSync(path.join(repository, relative), { recursive: true });
      fs.writeFileSync(path.join(repository, relative, 'index.js'), 'origin output');
    }
    const git = fakeGit({
      addWorktree: vi.fn(async ({ path: worktreePath }: { path: string }) => {
        fs.mkdirSync(worktreePath, { recursive: true });
      }),
    });
    const createSession = vi.fn(async ({ cwd }: { cwd: string }) => {
      expect(fs.statSync(cwd).isDirectory()).toBe(true);
      for (const relative of generatedPaths) {
        expect(() => fs.lstatSync(path.join(cwd, relative))).toThrowError(expect.objectContaining({ code: 'ENOENT' }));
      }
      return { sessionId: 'session-9', cwd };
    });
    const { ops } = operations(git, createSession);

    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });

    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: record.path }));
    for (const relative of generatedPaths) {
      expect(fs.readFileSync(path.join(repository, relative, 'index.js'), 'utf8')).toBe('origin output');
    }
  });
});

describe('close', () => {
  it('removes a clean worktree and forgets it', async () => {
    const git = fakeGit();
    const { ops } = operations(git);
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });

    await ops.close(CONTEXT, record.id, false);

    expect(git.removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ path: record.path }));
    expect(await ops.list(CONTEXT)).toEqual([]);
  });

  it('refuses a dirty worktree and names the files', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const dirty = fakeGit({ dirtyFiles: vi.fn().mockResolvedValue(['src/a.ts', 'src/b.ts']) });
    const reopened = createWorktreeOperations({
      host,
      git: dirty,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    await expect(reopened.close(CONTEXT, record.id, false)).rejects.toThrow(/src\/a\.ts, src\/b\.ts/u);
    expect(dirty.removeWorktree).not.toHaveBeenCalled();
  });

  it('removes a dirty worktree when forced', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const dirty = fakeGit({ dirtyFiles: vi.fn().mockResolvedValue(['src/a.ts']) });
    const reopened = createWorktreeOperations({
      host,
      git: dirty,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    await reopened.close(CONTEXT, record.id, true);
    expect(dirty.removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
  });

  // An unreadable status is unknown, never clean; only force may proceed past it.
  it('fails closed when git status fails, unless forced', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const failing = fakeGit({
      dirtyFiles: vi.fn().mockRejectedValue(
        new PoGitExpectedError({
          code: 'git_status_failed',
          detail: 'status failed',
          retryable: false,
          recovery: 'x',
        }),
      ),
    });
    const reopened = createWorktreeOperations({
      git: failing,
      sessionService: fakeSessionService(),
      homeDir: home,
      host,
    });

    await expect(reopened.close(CONTEXT, record.id, false)).rejects.toThrow(/git_status_failed/u);
    expect(failing.removeWorktree).not.toHaveBeenCalled();
    await reopened.close(CONTEXT, record.id, true);
    expect(failing.removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
  });

  it('refuses an unknown id', async () => {
    const { ops } = operations(fakeGit());
    await expect(ops.close(CONTEXT, 'nope', false)).rejects.toThrow(/No worktree with id nope/u);
  });
});

describe('merge', () => {
  it('merges the worktree branch into the parent checkout', async () => {
    const git = fakeGit();
    const { ops } = operations(git);
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });

    await ops.merge(CONTEXT, record.id, 'ship it');

    expect(git.mergeBranch).toHaveBeenCalledWith({
      repositoryRoot: repository,
      branch: 'wt/one',
      message: 'ship it',
    });
  });

  // The merge commit lands in the parent, so the parent's own uncommitted edits
  // would be swept into it.
  it('refuses when the parent checkout is dirty', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const dirtyParent = fakeGit({ dirtyFiles: vi.fn().mockResolvedValue(['README.md']) });
    const reopened = createWorktreeOperations({
      host,
      git: dirtyParent,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    await expect(reopened.merge(CONTEXT, record.id)).rejects.toThrow(/parent checkout has 1 uncommitted/u);
    expect(dirtyParent.mergeBranch).not.toHaveBeenCalled();
  });
});

describe('list and status', () => {
  it('marks a record orphaned when its directory is gone, without deleting it', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });

    const listed = await ops.list(CONTEXT);

    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe('orphaned');
    expect(listed[0]?.id).toBe(record.id);
  });

  it('reports a worktree and its dirty files', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({ dirtyFiles: vi.fn().mockResolvedValue(['src/a.ts']) });
    const reopened = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    await expect(reopened.status(CONTEXT, record.id)).resolves.toEqual({
      record: expect.objectContaining({ id: record.id }) as WorktreeRecord,
      dirtyFiles: ['src/a.ts'],
    });
  });
});

describe('prune', () => {
  it('changes nothing on a dry run', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({ listWorktreePaths: vi.fn().mockResolvedValue([record.path]) });
    const reopened = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    const plan = await reopened.prune(CONTEXT, true);

    expect(plan.remove.map((entry) => entry.id)).toEqual([record.id]);
    expect(git.removeWorktree).not.toHaveBeenCalled();
    expect(await reopened.list(CONTEXT)).toHaveLength(1);
  });

  it('removes orphans git still lists and forgets the rest', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({ listWorktreePaths: vi.fn().mockResolvedValue([record.path]) });
    const reopened = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    await reopened.prune(CONTEXT, false);

    expect(git.removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ path: record.path, force: false }));
    expect(git.deleteBranch).toHaveBeenCalledWith({ repositoryRoot: repository, branch: 'wt/one' });
    expect(await reopened.list(CONTEXT)).toEqual([]);
  });

  // The checkout goes with the prune; a branch holding commits does not.
  it('names a branch git refused to delete', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({
      listWorktreePaths: vi.fn().mockResolvedValue([record.path]),
      deleteBranch: vi.fn().mockResolvedValue(false),
    });
    const reopened = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    const plan = await reopened.prune(CONTEXT, false);

    expect(plan.keptBranches).toEqual(['wt/one']);
  });

  it('destroys nothing on a dry run, branches included', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({ listWorktreePaths: vi.fn().mockResolvedValue([record.path]) });
    const reopened = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    const plan = await reopened.prune(CONTEXT, true);

    expect(git.deleteBranch).not.toHaveBeenCalled();
    expect(plan.keptBranches).toEqual([]);
  });
  // An orphan is still the only pointer to a directory that may hold work.
  it('never deletes an orphan that still holds uncommitted work', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({
      listWorktreePaths: vi.fn().mockResolvedValue([record.path]),
      dirtyFiles: vi.fn().mockResolvedValue(['src/a.ts']),
    });
    const reopened = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    const plan = await reopened.prune(CONTEXT, false);

    expect(plan.keptDirty.map((entry) => entry.id)).toEqual([record.id]);
    expect(git.removeWorktree).not.toHaveBeenCalled();
    expect(await reopened.list(CONTEXT)).toHaveLength(1);
  });

  it('keeps an orphan whose git status fails', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({
      listWorktreePaths: vi.fn().mockResolvedValue([record.path]),
      dirtyFiles: vi.fn().mockRejectedValue(
        new PoGitExpectedError({
          code: 'git_status_failed',
          detail: 'status failed',
          retryable: false,
          recovery: 'x',
        }),
      ),
    });
    const reopened = createWorktreeOperations({ git, sessionService: fakeSessionService(), homeDir: home, host });

    const plan = await reopened.prune(CONTEXT, false);

    expect(plan.keptUnknown.map((entry) => entry.id)).toEqual([record.id]);
    expect(git.removeWorktree).not.toHaveBeenCalled();
  });

  it('refuses to prune when git worktree list fails, instead of reading every checkout as orphaned', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({
      listWorktreePaths: vi.fn().mockRejectedValue(
        new PoGitExpectedError({
          code: 'git_worktree_list_failed',
          detail: 'list failed',
          retryable: false,
          recovery: 'x',
        }),
      ),
    });
    const reopened = createWorktreeOperations({ git, sessionService: fakeSessionService(), homeDir: home, host });

    await expect(reopened.prune(CONTEXT, false)).rejects.toMatchObject({ code: 'git_worktree_list_failed' });
    expect(git.removeWorktree).not.toHaveBeenCalled();
    expect(fs.existsSync(record.path)).toBe(true);
  });

  it('reports a directory it did not create instead of touching it', async () => {
    const { ops } = operations(fakeGit());
    await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const stranger = path.join(home, '.po', 'git', 'worktrees', 'other--repo', 'by-hand--zzzzzzzz');
    const git = fakeGit({ listWorktreePaths: vi.fn().mockResolvedValue([stranger]) });
    const reopened = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
    });

    const plan = await reopened.prune(CONTEXT, false);

    expect(plan.untracked).toEqual([stranger]);
    expect(git.removeWorktree).not.toHaveBeenCalled();
  });
});

describe('registry records', () => {
  it('carries the current record version so an older build ignores them', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    expect(record.version).toBe(WORKTREE_RECORD_VERSION);
  });
});

// Fail before Git side effects when the repository registry is already unwritable.
describe('spawn when the registry cannot be written', () => {
  it('refuses before starting a session or creating a checkout', async () => {
    const git = fakeGit();
    const stopSession = vi.fn().mockResolvedValue(undefined);
    const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-9', cwd: '/worktree' });
    const ops = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService([], createSession, stopSession),
      homeDir: home,
    });
    const registry = path.join(home, '.po', 'git', 'registry');
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, 'not a directory');

    await expect(ops.spawn(CONTEXT, { branch: 'wt/one' })).rejects.toMatchObject({
      code: 'registry_read_failed',
      retryable: false,
    });

    expect(createSession).not.toHaveBeenCalled();
    expect(stopSession).not.toHaveBeenCalled();
    expect(git.addWorktree).not.toHaveBeenCalled();
    expect(git.removeWorktree).not.toHaveBeenCalled();
    expect(git.deleteBranch).not.toHaveBeenCalled();
  });
});

/**
 * Two sessions in one checkout share this registry. Without an owner check
 * either could close the other's work in progress by id, so the guard is what
 * makes `parentSessionId` mean something rather than being decoration.
 */
describe('the owner guard', () => {
  const OTHER = { cwd: '/repo', sessionId: 'parent-2' };

  function withLiveParents(live: readonly string[], git: WorktreeGit) {
    return createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(live),
      homeDir: home,
    });
  }

  it('refuses to close a worktree another live session owns', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const git = fakeGit();
    const guarded = withLiveParents(['parent-1'], git);

    await expect(guarded.close(OTHER, record.id, false)).rejects.toMatchObject({ code: 'worktree_not_owned' });
    expect(git.removeWorktree).not.toHaveBeenCalled();
  });

  it('refuses to merge a worktree another live session owns', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const git = fakeGit();
    const guarded = withLiveParents(['parent-1'], git);

    await expect(guarded.merge(OTHER, record.id, 'merge it')).rejects.toMatchObject({ code: 'worktree_not_owned' });
    expect(git.mergeBranch).not.toHaveBeenCalled();
  });

  it('lets the owning session close its own worktree', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const git = fakeGit();
    const guarded = withLiveParents(['parent-1'], git);

    await guarded.close(CONTEXT, record.id, false);
    expect(git.removeWorktree).toHaveBeenCalledOnce();
  });

  /**
   * The exception that keeps the fallback usable: an unowned worktree must
   * stay closable, or it would sit in the registry forever with nobody
   * entitled to remove it.
   */
  it('lets any session close a worktree whose parent is gone', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const git = fakeGit();
    const guarded = withLiveParents([], git);

    await guarded.close(OTHER, record.id, false);
    expect(git.removeWorktree).toHaveBeenCalledOnce();
  });
});

/** The approval gate pins what the person saw; a replay against a moved tree must not run. */
describe('approval pins', () => {
  const OTHER = { cwd: '/repo', sessionId: 'parent-2' };

  it('flags a live child whose parent is gone, and pins that session', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const guarded = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(['session-9']),
      homeDir: home,
    });

    const preview = await guarded.inspectClose(OTHER, record.id, false);

    expect(preview.stopsUnownedSession).toBe(true);
    expect(preview.pins.expectedSessionId).toBe('session-9');
    expect((await ops.inspectClose(CONTEXT, record.id, false)).stopsUnownedSession).toBe(false);
  });

  it('refuses a close whose dirty files changed after approval', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const { pins } = await ops.inspectClose(CONTEXT, record.id, true);
    const dirty = fakeGit({ dirtyFiles: vi.fn().mockResolvedValue(['src/new.ts']) });
    const reopened = createWorktreeOperations({
      git: dirty,
      sessionService: fakeSessionService(),
      homeDir: home,
      host,
    });

    await expect(reopened.close(CONTEXT, record.id, true, undefined, pins)).rejects.toMatchObject({
      code: 'approval_stale',
    });
    expect(dirty.removeWorktree).not.toHaveBeenCalled();
    await reopened.close(
      CONTEXT,
      record.id,
      true,
      undefined,
      (await reopened.inspectClose(CONTEXT, record.id, true)).pins,
    );
    expect(dirty.removeWorktree).toHaveBeenCalledOnce();
  });

  it('previews a prune without destroying, and refuses a replay whose plan moved', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const git = fakeGit({ listWorktreePaths: vi.fn().mockResolvedValue([record.path]) });
    const reopened = createWorktreeOperations({ git, sessionService: fakeSessionService(), homeDir: home, host });

    expect((await reopened.previewPrune(CONTEXT)).remove.map((entry) => entry.id)).toEqual([record.id]);
    await expect(reopened.prune(CONTEXT, false, [])).rejects.toMatchObject({ code: 'approval_stale' });
    expect(git.removeWorktree).not.toHaveBeenCalled();
    await reopened.prune(CONTEXT, false, [record.id]);
    expect(git.removeWorktree).toHaveBeenCalledOnce();
  });

  it('refuses to change the sparse checkout of a live child another session runs', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const guarded = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(['session-9']),
      homeDir: home,
    });

    await expect(guarded.reapply(OTHER, record.id)).rejects.toThrow(/in use by another live session/u);
  });

  // These throw inside the policy's applies, so the person never sees a card for a call that cannot run.
  it('refuses before any card: a dirty unforced close, or a close of the worktree of a live parent', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const dirty = createWorktreeOperations({
      host,
      git: fakeGit({ dirtyFiles: vi.fn().mockResolvedValue(['src/a.ts']) }),
      sessionService: fakeSessionService(['parent-1']),
      homeDir: home,
    });

    await expect(dirty.inspectClose(CONTEXT, record.id, false)).rejects.toMatchObject({ code: 'worktree_dirty' });
    await expect(dirty.inspectClose(OTHER, record.id, true)).rejects.toBeInstanceOf(PoGitExpectedError);
  });

  it('lets an approved force close a checkout whose status is unreadable, pinned as unknown', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    fs.mkdirSync(record.path, { recursive: true });
    const failing = fakeGit({
      dirtyFiles: vi.fn().mockRejectedValue(
        new PoGitExpectedError({
          code: 'git_status_failed',
          detail: 'status failed',
          retryable: false,
          recovery: 'x',
        }),
      ),
    });
    const reopened = createWorktreeOperations({
      git: failing,
      sessionService: fakeSessionService(),
      homeDir: home,
      host,
    });
    const preview = await reopened.inspectClose(CONTEXT, record.id, true);

    expect(preview.dirtyFiles).toBeUndefined();
    expect(preview.pins.expectedDirtyDigest).toBe('unknown');
    await reopened.close(CONTEXT, record.id, true, undefined, preview.pins);
    expect(failing.removeWorktree).toHaveBeenCalledOnce();
  });
});

describe('direct worktree messages', () => {
  it('requires an exact session target for an inbox', () => {
    const bus = directEvents();
    expect(() => createWorktreeMessageInbox(bus, '')).toThrow('session identity');
  });

  it('routes messages and child reports through durable Session delivery', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const consume = vi.fn().mockResolvedValue(true);
    const delivery = fakeDelivery({
      consume,
      inbox: vi.fn().mockResolvedValue([
        {
          deliveryId: 'report-1',
          senderKey: 'session-9',
          recipientKey: 'parent-1',
          kind: 'git.worktree.report',
          prompt: 'Report from worktree',
          delivery: 'prompt',
          metadata: {
            worktreeId: record.id,
            fromRole: 'child',
            text: 'done',
            sentAt: '2026-01-01T00:00:00.000Z',
          },
          state: 'admitted',
          consumed: false,
        },
        {
          deliveryId: 'task-1',
          senderKey: 'parent-1',
          recipientKey: 'session-9',
          kind: 'git.worktree.delegation',
          prompt: 'recover task',
          delivery: 'prompt',
          metadata: { worktreeId: record.id, fromRole: 'parent', text: 'recover task' },
          state: 'recovery_required',
          consumed: false,
        },
      ]),
    });
    const durable = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(['parent-1', 'session-9']),
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    await durable.send(CONTEXT, record.id, 'please finish');
    expect(delivery.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientKey: 'session-9',
        kind: 'git.worktree.message',
        metadata: expect.objectContaining({ worktreeId: record.id, fromRole: 'parent', text: 'please finish' }),
      }),
    );
    await expect(durable.messages(CONTEXT, record.id)).resolves.toEqual([
      expect.objectContaining({ fromSessionId: 'session-9', from: 'child', text: 'done' }),
    ]);
    expect(consume).toHaveBeenCalledWith('report-1');
    await expect(durable.messages({ cwd: record.path, sessionId: 'session-9' }, record.id)).resolves.toEqual([
      expect.objectContaining({
        fromSessionId: 'parent-1',
        from: 'parent',
        text: '[Recovery required: prompt admission was not confirmed] recover task',
      }),
    ]);
    expect(consume).toHaveBeenCalledWith('task-1');
  });

  it('reports durable messages whose prompt admission needs recovery', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const delivery = fakeDelivery({ waitForAdmission: vi.fn().mockResolvedValue('recovery_required') });
    const durable = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(['parent-1', 'session-9']),
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    await expect(durable.send(CONTEXT, record.id, 'please finish')).rejects.toMatchObject({
      code: 'message_delivery_failed',
      retryable: true,
      message: expect.stringMatching(/delivery-1.*requires recovery[\s\S]*Call messages.*Do not resend/u),
    });
  });

  it('does not advise resending a message on an admission timeout', async () => {
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const delivery = fakeDelivery({ waitForAdmission: vi.fn().mockResolvedValue(undefined) });
    const durable = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(['parent-1', 'session-9']),
      sessionDelivery: () => delivery,
      homeDir: home,
    });

    await expect(durable.send(CONTEXT, record.id, 'please finish')).rejects.toMatchObject({
      code: 'message_delivery_failed',
      message: expect.stringMatching(/delivery-1.*timeout[\s\S]*sender outbox.*before deciding whether to resend/u),
    });
  });
  it('delivers messages only to the worktree peer inbox', async () => {
    const bus = directEvents();
    const parentInbox = createWorktreeMessageInbox(bus, CONTEXT.sessionId)!;
    const childInbox = createWorktreeMessageInbox(bus, 'session-9')!;
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const live = fakeSessionService(['parent-1', 'session-9']);
    const sender = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: live,
      messageInbox: parentInbox,
      homeDir: home,
    });
    const child = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: live,
      messageInbox: childInbox,
      homeDir: home,
    });

    await sender.send(CONTEXT, record.id, 'hello');
    expect(childInbox.receive(record.id)).toEqual([
      expect.objectContaining({ worktreeId: record.id, fromSessionId: 'parent-1', from: 'parent', text: 'hello' }),
    ]);
    await child.send({ cwd: record.path, sessionId: 'session-9' }, record.id, 'back');
    expect(parentInbox.receive(record.id)).toEqual([
      expect.objectContaining({ worktreeId: record.id, fromSessionId: 'session-9', from: 'child', text: 'back' }),
    ]);
  });

  it('bounds inboxes, rejects oversized messages, and closes idempotently', async () => {
    const bus = directEvents();
    const inbox = createWorktreeMessageInbox(bus, 'session-9')!;
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const live = fakeSessionService(['parent-1', 'session-9']);
    const sender = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: live,
      messageInbox: inbox,
      homeDir: home,
    });
    const message = (text: string) => ({
      version: 1 as const,
      worktreeId: 'wt1',
      fromSessionId: 'parent-1',
      from: 'parent' as const,
      text,
      sentAt: new Date().toISOString(),
    });
    const valid = message('valid');
    const invalid: unknown[] = [
      null,
      42,
      { ...valid, version: 0 },
      { ...valid, worktreeId: '' },
      { ...valid, fromSessionId: '' },
      { ...valid, from: 'other' },
      { ...valid, text: '' },
      { ...valid, sentAt: '' },
    ];
    for (const payload of invalid) bus.publish(GIT_WORKTREE_MESSAGE_EVENT, 'session-9', payload);
    expect(inbox.receive('wt1')).toEqual([]);

    for (let index = 0; index <= MAX_WORKTREE_INBOX_MESSAGES; index += 1) {
      bus.publish(GIT_WORKTREE_MESSAGE_EVENT, 'session-9', message(`message-${index}`));
    }
    const received = inbox.receive('wt1');
    expect(received).toHaveLength(MAX_WORKTREE_INBOX_MESSAGES);
    expect(received[0]?.text).toBe('message-1');

    const oversized = 'x'.repeat(MAX_WORKTREE_MESSAGE_BYTES + 1);
    await expect(sender.send(CONTEXT, record.id, oversized)).rejects.toMatchObject({ code: 'message_too_large' });
    await expect(sender.messages(CONTEXT, record.id)).resolves.toEqual([]);
    bus.publish(GIT_WORKTREE_MESSAGE_EVENT, 'session-9', message(oversized));
    expect(inbox.receive('wt1')).toEqual([]);
    inbox.close();
    inbox.close();
    bus.publish(GIT_WORKTREE_MESSAGE_EVENT, 'session-9', message('after-close'));
    expect(inbox.receive('wt1')).toEqual([]);
    expect(() => inbox.send('session-9', message('after-close'))).toThrow('closed');
  });
  it('rejects sends to dead peers and from unrelated sessions', async () => {
    const bus = directEvents();
    const inbox = createWorktreeMessageInbox(bus, CONTEXT.sessionId)!;
    const { ops } = operations(fakeGit());
    const record = await ops.spawn(CONTEXT, { branch: 'wt/one' });
    const deadPeer = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(['parent-1']),
      messageInbox: inbox,
      homeDir: home,
    });
    await expect(deadPeer.send(CONTEXT, record.id, 'late')).rejects.toMatchObject({
      code: 'worktree_peer_unavailable',
    });

    const unrelated = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(['parent-1', 'session-9']),
      messageInbox: inbox,
      homeDir: home,
    });
    await expect(unrelated.send({ cwd: repository, sessionId: 'parent-2' }, record.id, 'nope')).rejects.toMatchObject({
      code: 'worktree_not_owned',
    });
  });
});

describe('concurrent and reserved worktree creation', () => {
  it.each(['new', 'existing'] as const)(
    'recovers an unrecorded reserved %s checkout before branch availability checks',
    async (checkout) => {
      let cwd: string | undefined;
      let created = false;
      const addCheckout = vi.fn(async ({ path: directory }: { path: string }) => {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'work-in-progress.txt'), 'keep this work');
        created = true;
      });
      const git = fakeGit({
        listBranches: vi.fn(async () => ({
          current: 'main',
          defaultBase: 'origin/main',
          local: created
            ? [{ name: 'wt/one', checkedOutAt: cwd }]
            : checkout === 'existing'
              ? [{ name: 'wt/one' }]
              : [],
          remote: [],
        })),
        addWorktree: addCheckout,
        addExistingWorktree: addCheckout,
        listWorktreePaths: vi.fn(async () => (created ? [cwd!] : [])),
        currentBranch: vi.fn().mockResolvedValue('wt/one'),
      });
      const create = vi
        .fn()
        .mockRejectedValueOnce(new Error('session refused'))
        .mockImplementation(async () => ({ sessionId: 'reserved-session', cwd: cwd! }));
      const complete = vi.fn().mockResolvedValue({ sessionId: 'reserved-session' });
      const ops = createWorktreeOperations({
        host,
        git,
        homeDir: home,
        sessionService: {
          ...fakeSessionService([], create),
          reservations: {
            read: () => ({ sessionId: 'reserved-session', cwd }),
            prepare: async (_id, _parent, directory) => {
              cwd = directory;
              return { sessionId: 'reserved-session', cwd };
            },
            complete,
          },
        },
      });
      const request = { branch: 'wt/one', reservationId: 'reserved-session', checkout };

      await expect(ops.spawn(CONTEXT, request)).rejects.toThrow('session refused');
      expect(await ops.list(CONTEXT)).toEqual([]);
      vi.mocked(git.currentBranch).mockResolvedValueOnce('wt/other');
      await expect(ops.spawn(CONTEXT, request)).rejects.toMatchObject({ code: 'invalid_request' });
      expect(create).toHaveBeenCalledOnce();
      await expect(ops.spawn(CONTEXT, request)).resolves.toMatchObject({
        branch: 'wt/one',
        sessionId: 'reserved-session',
        path: cwd,
      });
      expect(addCheckout).toHaveBeenCalledOnce();
      expect(git.listBranches).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledTimes(2);
      expect(complete).toHaveBeenCalledOnce();
      expect(git.removeWorktree).not.toHaveBeenCalled();
      expect(git.deleteBranch).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(cwd!, 'work-in-progress.txt'), 'utf8')).toBe('keep this work');
    },
  );
  it('keeps both records when independent sessions create worktrees concurrently', async () => {
    const create = vi.fn(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { sessionId: 'created', cwd: '/worktree' };
    });
    const first = operations(fakeGit(), create).ops;
    const second = operations(fakeGit(), create).ops;
    await Promise.all([
      first.spawn(CONTEXT, { branch: 'wt/one' }),
      second.spawn({ ...CONTEXT, sessionId: 'parent-2' }, { branch: 'wt/two' }),
    ]);
    expect((await first.list(CONTEXT)).map((record) => record.branch).sort()).toEqual(['wt/one', 'wt/two']);
  });

  it('rolls back when cancellation arrives after Git created the checkout', async () => {
    const controller = new AbortController();
    const git = fakeGit({
      addWorktree: vi.fn(async () => {
        controller.abort();
      }),
    });
    await expect(
      operations(git).ops.spawn(CONTEXT, { branch: 'wt/one' }, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'spawn_cancelled' });
    expect(git.removeWorktree).toHaveBeenCalledOnce();
    expect(git.deleteBranch).toHaveBeenCalledOnce();
  });

  it('retries binding after a lost completion without another worktree or runtime', async () => {
    let cwd: string | undefined;
    const git = fakeGit({
      addWorktree: vi.fn(async ({ path: checkout }) => {
        fs.mkdirSync(checkout, { recursive: true });
      }),
      listWorktreePaths: vi.fn(async () => (cwd === undefined ? [] : [cwd])),
      repositoryRoot: vi.fn(async (directory) => (directory === cwd ? directory : repository)),
      currentBranch: vi.fn(async () => 'wt/one'),
    });
    const create = vi.fn(async () => ({ sessionId: 'reserved-session', cwd: cwd! }));
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error('store unavailable'))
      .mockResolvedValue({ sessionId: 'reserved-session' });
    let live = true;
    const ops = createWorktreeOperations({
      host,
      git,
      homeDir: home,
      sessionService: {
        ...fakeSessionService([], create),
        isLive: () => live,
        reservations: {
          read: () => ({ sessionId: 'reserved-session', cwd }),
          prepare: async (_id, _parent, directory) => {
            cwd = directory;
            return { sessionId: 'reserved-session', cwd };
          },
          complete,
        },
      },
    });
    const request = { branch: 'wt/one', reservationId: 'reserved-session' };
    await expect(ops.spawn(CONTEXT, request)).rejects.toThrow('store unavailable');
    const record = await ops.spawn(CONTEXT, request);
    expect(record.sessionId).toBe('reserved-session');
    expect(git.addWorktree).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
    live = false;
    await ops.spawn(CONTEXT, request);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: record.path,
        parentSessionId: CONTEXT.sessionId,
        reservationId: request.reservationId,
        sessionProvenance: 'worktree',
      }),
    );
    expect(git.addWorktree).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it('retains a recorded checkout when the host refuses to recreate a dormant child', async () => {
    let cwd: string | undefined;
    const git = fakeGit({
      addWorktree: vi.fn(async ({ path: checkout }) => {
        fs.mkdirSync(checkout, { recursive: true });
      }),
      listWorktreePaths: vi.fn(async () => (cwd === undefined ? [] : [cwd])),
      repositoryRoot: vi.fn(async (directory) => (directory === cwd ? directory : repository)),
      currentBranch: vi.fn(async () => 'wt/one'),
    });
    let live = true;
    const create = vi.fn(async () => {
      if (!live) throw new Error('Resume the recorded session instead of recreating it.');
      return { sessionId: 'reserved-session', cwd: cwd! };
    });
    const complete = vi.fn().mockResolvedValue({ sessionId: 'reserved-session' });
    const ops = createWorktreeOperations({
      host,
      git,
      homeDir: home,
      sessionService: {
        ...fakeSessionService([], create),
        isLive: () => live,
        reservations: {
          read: () => ({ sessionId: 'reserved-session', cwd }),
          prepare: async (_id, _parent, directory) => {
            cwd = directory;
            return { sessionId: 'reserved-session', cwd };
          },
          complete,
        },
      },
    });
    const request = { branch: 'wt/one', reservationId: 'reserved-session' };
    const record = await ops.spawn(CONTEXT, request);
    live = false;
    await expect(ops.spawn(CONTEXT, request)).rejects.toThrow('Resume the recorded session');
    expect(fs.existsSync(record.path)).toBe(true);
    expect(git.addWorktree).toHaveBeenCalledOnce();
    expect(git.removeWorktree).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenCalledOnce();
  });

  it('rejects a changed reserved checkout before recreating the missing child', async () => {
    let cwd: string | undefined;
    let branch = 'wt/one';
    const git = fakeGit({
      addWorktree: vi.fn(async ({ path: checkout }) => {
        fs.mkdirSync(checkout, { recursive: true });
      }),
      listWorktreePaths: vi.fn(async () => (cwd === undefined ? [] : [cwd])),
      repositoryRoot: vi.fn(async (directory) => (directory === cwd ? directory : repository)),
      currentBranch: vi.fn(async () => branch),
    });
    const create = vi.fn(async () => ({ sessionId: 'reserved-session', cwd: cwd! }));
    const ops = createWorktreeOperations({
      host,
      git,
      homeDir: home,
      sessionService: {
        ...fakeSessionService([], create),
        reservations: {
          read: () => ({ sessionId: 'reserved-session', cwd }),
          prepare: async (_id, _parent, directory) => {
            cwd = directory;
            return { sessionId: 'reserved-session', cwd };
          },
          complete: vi.fn().mockResolvedValue({ sessionId: 'reserved-session' }),
        },
      },
    });
    const request = { branch: 'wt/one', reservationId: 'reserved-session' };
    await ops.spawn(CONTEXT, request);
    branch = 'wt/other';
    await expect(ops.spawn(CONTEXT, request)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(create).toHaveBeenCalledOnce();
    expect(git.addWorktree).toHaveBeenCalledOnce();
  });
});

describe('setup handoff receipts', () => {
  afterEach(() => vi.useRealTimers());

  it('waits for confirmed start, using the child cwd and wakeOnExit', async () => {
    const bus = directEvents();
    let release!: () => void;
    const start = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({});
        }),
    );
    const dispose = receiveWorktreeSetup(bus, 'child', '/child-checkout', { start });
    let settled = false;
    const pending = startWorktreeSetup(bus, 'child', 'pnpm install').then((stage) => {
      settled = true;
      return stage;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(start).toHaveBeenCalledWith(
      { name: 'worktree-setup', command: ['pnpm install'], cwd: '/child-checkout', wakeOnExit: true },
      expect.any(AbortSignal),
    );
    release();
    expect(await pending).toBe('started');
    dispose();
    const remount = receiveWorktreeSetup(bus, 'child', '/child-checkout', { start });
    await Promise.resolve();
    expect(start).toHaveBeenCalledOnce();
    remount();
  });

  it('accepts a delayed runner mount via synchronous retained replay', async () => {
    vi.useFakeTimers();
    const bus = directEvents();
    const pending = startWorktreeSetup(bus, 'child', 'pnpm install');
    await vi.advanceTimersByTimeAsync(100);
    const start = vi.fn().mockResolvedValue({});
    const dispose = receiveWorktreeSetup(bus, 'child', '/own-cwd', { start });
    expect(await pending).toBe('started');
    expect(start).toHaveBeenCalledOnce();
    dispose();
  });

  it('times out a missing service and consumes the command before a late mount', async () => {
    vi.useFakeTimers();
    const bus = directEvents();
    const pending = startWorktreeSetup(bus, 'child', 'pnpm install');
    await vi.advanceTimersByTimeAsync(WORKTREE_SETUP_TIMEOUT_MS);
    expect(await pending).toBe('unconfirmed');
    const start = vi.fn().mockResolvedValue({});
    const dispose = receiveWorktreeSetup(bus, 'child', '/own-cwd', { start });
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    dispose();
  });

  it('reports an explicit receiver failure without replaying the command', async () => {
    const bus = directEvents();
    const start = vi.fn().mockRejectedValue(new Error('runner refused'));
    const dispose = receiveWorktreeSetup(bus, 'child', '/own-cwd', { start });
    expect(await startWorktreeSetup(bus, 'child', 'pnpm install')).toBe('failed');
    dispose();
    const remount = receiveWorktreeSetup(bus, 'child', '/own-cwd', { start });
    await Promise.resolve();
    expect(start).toHaveBeenCalledOnce();
    remount();
  });

  it('reports disposal during a pending start as unconfirmed and never retries on remount', async () => {
    const bus = directEvents();
    const start = vi.fn().mockImplementation(() => new Promise(() => {}));
    const dispose = receiveWorktreeSetup(bus, 'child', '/own-cwd', { start });
    const pending = startWorktreeSetup(bus, 'child', 'pnpm install');
    await Promise.resolve();
    dispose();
    expect(await pending).toBe('unconfirmed');
    expect(start.mock.calls[0][1].aborted).toBe(true);
    const remount = receiveWorktreeSetup(bus, 'child', '/own-cwd', { start });
    await Promise.resolve();
    expect(start).toHaveBeenCalledOnce();
    remount();
  });

  it('consumes a cancelled queued request without running it later', async () => {
    const bus = directEvents();
    const controller = new AbortController();
    const pending = startWorktreeSetup(bus, 'child', 'pnpm install', controller.signal);
    controller.abort();
    expect(await pending).toBe('unconfirmed');
    const start = vi.fn().mockResolvedValue({});
    const dispose = receiveWorktreeSetup(bus, 'child', '/own-cwd', { start });
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    dispose();
  });
});

describe('setup policy and durable stage', () => {
  it('surfaces the explicit sparo init prerequisite without creating a checkout', async () => {
    const git = fakeGit();
    const engine = {
      profiles: vi
        .fn()
        .mockRejectedValue(
          new SparoError({ code: 'WORKTREE_CONFIG_DISABLED', message: 'Run sparo init before sparse checkout.' }),
        ),
    } as unknown as GitEngineService;
    const ops = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
      gitEngine: () => engine,
      worktreeConfig: async () => ({
        sparse: { profilePattern: 'profiles/{profile}.json', baseFolders: [], excludeFolders: [] },
      }),
    });
    await expect(ops.spawn(CONTEXT, { branch: 'wt/uninitialized', sparseProfile: 'full' })).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('Run sparo init'),
    });
    expect(git.addWorktree).not.toHaveBeenCalled();
  });
  it('acknowledges the child runner while the parent still holds the canonical transaction', async () => {
    const bus = directEvents();
    const file = await registryFile(repository, home, {}, host);
    const start = vi.fn().mockImplementation(async () => {
      expect(fs.existsSync(`${file}.lock`)).toBe(true);
      return {};
    });
    const dispose = receiveWorktreeSetup(bus, 'session-9', '/child-own-cwd', { start });
    try {
      const ops = createWorktreeOperations({
        host,
        git: fakeGit(),
        sessionService: fakeSessionService(),
        homeDir: home,
        startSetup: (sessionId, command, signal) => startWorktreeSetup(bus, sessionId, command, signal),
        worktreeConfig: async () => ({ setup: 'pnpm install' }),
      });
      expect((await ops.spawn(CONTEXT, { branch: 'wt/locked-setup' })).setupStage).toBe('started');
      expect(start).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it('does not launch or install without configured setup', async () => {
    const startSetup = vi.fn();
    const sparoCliPath = vi.fn();
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(),
      homeDir: home,
      startSetup,
      sparoCliPath,
    });
    expect((await ops.spawn(CONTEXT, { branch: 'wt/no-setup' })).setupStage).toBe('none');
    expect(startSetup).not.toHaveBeenCalled();
    expect(sparoCliPath).not.toHaveBeenCalled();
  });

  it('does not install an engine-managed full checkout without setup', async () => {
    const startSetup = vi.fn();
    const sparoCliPath = vi.fn();
    const install = vi.fn();
    const engine = {
      profiles: vi.fn().mockResolvedValue(['full']),
      create: vi.fn().mockResolvedValue({ coneFolders: [] }),
      install,
    } as unknown as GitEngineService;
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(),
      homeDir: home,
      startSetup,
      sparoCliPath,
      gitEngine: () => engine,
      worktreeConfig: async () => ({
        sparse: { profilePattern: 'profiles/{profile}.json', baseFolders: [], excludeFolders: [] },
      }),
    });
    expect((await ops.spawn(CONTEXT, { branch: 'wt/no-engine-setup', sparseProfile: 'full' })).setupStage).toBe('none');
    expect(startSetup).not.toHaveBeenCalled();
    expect(sparoCliPath).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(engine.create).toHaveBeenCalledWith(
      expect.objectContaining({ install: false }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('skips ordinary setup entirely for a trusted workflow spawn', async () => {
    vi.spyOn(gitCli, 'revision').mockResolvedValue('fixture-base-sha');
    const startSetup = vi.fn();
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      sessionService: fakeSessionService(),
      homeDir: home,
      startSetup,
      worktreeConfig: async () => ({ setup: 'must not run this setup' }),
    });
    const record = await ops.spawn(
      CONTEXT,
      { branch: 'wt/workflow-setup' },
      { workflow: { attemptId: 'attempt', fingerprint: 'args' } },
    );
    expect(record.setupStage).toBe('none');
    expect(startSetup).not.toHaveBeenCalled();
  });

  it.each(['failed', 'unconfirmed'] as const)('keeps the registered checkout when setup is %s', async (stage) => {
    const git = fakeGit();
    const startSetup = vi.fn().mockResolvedValue(stage);
    const progress = vi.fn();
    const ops = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
      startSetup,
      worktreeConfig: async () => ({ setup: 'pnpm install' }),
    });
    const record = await ops.spawn(CONTEXT, { branch: 'wt/failed-setup' }, { onProgress: progress });
    expect(record.setupStage).toBe(stage);
    expect((await ops.list(CONTEXT))[0].setupStage).toBe(stage);
    expect(git.removeWorktree).not.toHaveBeenCalled();
    expect(progress).toHaveBeenCalledWith(expect.stringContaining('Do not retry automatically'));
  });

  it('retains registered checkout when setup handoff is cancelled', async () => {
    const controller = new AbortController();
    const git = fakeGit();
    const ops = createWorktreeOperations({
      host,
      git,
      sessionService: fakeSessionService(),
      homeDir: home,
      worktreeConfig: async () => ({ setup: 'pnpm install' }),
      startSetup: async () => {
        controller.abort();
        throw new Error('cancelled');
      },
    });
    const record = await ops.spawn(CONTEXT, { branch: 'wt/cancelled-setup' }, { signal: controller.signal });
    expect(record.setupStage).toBe('unconfirmed');
    expect((await ops.list(CONTEXT))[0].id).toBe(record.id);
    expect(git.removeWorktree).not.toHaveBeenCalled();
  });

  it.each(['full', 'dev'])(
    'installs the engine before setup for %s using a quoted trusted CLI and policy snapshot',
    async (sparseProfile) => {
      const startSetup = vi.fn().mockResolvedValue('started');
      const policy = { profilePattern: 'profiles/{profile}.json', baseFolders: ['docs'], excludeFolders: [] };
      const engine = {
        profiles: vi.fn().mockResolvedValue(['full']),
        create: vi.fn().mockResolvedValue({ coneFolders: [] }),
      } as unknown as GitEngineService;
      const ops = createWorktreeOperations({
        host,
        git: fakeGit(),
        sessionService: fakeSessionService(),
        homeDir: home,
        startSetup,
        sparoCliPath: () => "/trusted plugin/with'quote/cli.mjs",
        gitEngine: () => engine,
        worktreeConfig: async () => ({ setup: 'pnpm build', sparse: policy }),
      });
      await ops.spawn(CONTEXT, { branch: 'wt/install', sparseProfile });
      expect(startSetup.mock.calls[0][1]).toBe(
        `'/trusted plugin/with'\\''quote/cli.mjs' --policy-json '${JSON.stringify(policy)}' install . && pnpm build`,
      );
      expect(engine.create).toHaveBeenCalledWith(
        expect.objectContaining({ install: false }),
        policy,
        expect.anything(),
      );
    },
  );

  it('runs configured setup alone for Rift and never resolves the engine CLI', async () => {
    const startSetup = vi.fn().mockResolvedValue('started');
    const sparoCliPath = vi.fn();
    const rift = {
      enabled: vi.fn().mockResolvedValue(true),
      create: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
      fetchBranch: vi.fn(),
    };
    const ops = createWorktreeOperations({
      host,
      git: fakeGit(),
      rift,
      sessionService: fakeSessionService(),
      homeDir: home,
      startSetup,
      sparoCliPath,
      worktreeConfig: async () => ({ setup: 'pnpm build' }),
    });
    expect((await ops.spawn(CONTEXT, { branch: 'wt/rift-setup' })).setupStage).toBe('started');
    expect(startSetup).toHaveBeenCalledWith(expect.any(String), 'pnpm build', expect.any(AbortSignal));
    expect(sparoCliPath).not.toHaveBeenCalled();
  });
});
