import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { getAgentDir as piGetAgentDir } from '@earendil-works/pi-coding-agent';
import { Effect, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GoalHistoryError } from '../../src/dataTypes/goalErrors';
import { GoalHistoryService } from '../../src/services/history';
import { GOAL_HISTORY_MAX_ENTRIES } from '../../src/services/history/historyPolicy';
import { acquireHistoryLock, lockedHistory } from '../../src/services/historyLock/sync';
import { GoalHistoryStore } from '../../src/services/historyStore';
import { resolveRepositoryIdentity } from '../../src/services/repositoryIdentity/sync';
const platform = createNodePlatform();
const testPath = platform.path;
const testFs = platform.env(process.cwd());
const testHostProcess = platform.hostProcess;
const testHost = { fileSystem: testFs, hostProcess: testHostProcess };

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'po-goal-history-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  const { rm } = await import('node:fs/promises');
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function entry(id: string, archivedAt = new Date().toISOString()) {
  return { id, objective: `objective-${id}`, status: 'complete' as const, archivedAt };
}

it('keeps history and lock files under the injected Windows agent directory', async () => {
  const agentDir = 'C:/agent';
  const store = await GoalHistoryStore.create(temporaryDirectory(), {
    ...testHost,
    path: Path.make({ ...testPath, ...path.win32 }),
    agentDir,
  });
  const expected = path.win32.join(agentDir, 'goal-history', store.identity.hash + '.json');
  expect(store.filePath).toBe(expected);
  expect(store.lockPath).toBe(expected + '.lock');
});

describe('repository identity', () => {
  it('shares identity for linked worktrees through git commondir', async () => {
    const root = temporaryDirectory();
    const common = path.join(root, '.git');
    const worktree = path.join(root, 'worktree');
    const admin = path.join(common, 'worktrees', 'one');
    mkdirSync(common, { recursive: true });
    mkdirSync(admin, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(path.join(admin, 'commondir'), '../..\n');
    writeFileSync(path.join(worktree, '.git'), `gitdir: ${admin}\n`);
    const main = await resolveRepositoryIdentity(testPath, root, testHost);
    const linked = await resolveRepositoryIdentity(testPath, worktree, testHost);
    expect(linked.token).toBe(main.token);
    expect(linked.hash).toBe(main.hash);
  });

  it('does not mistake the admitted Po home for a repository marker', async () => {
    const home = temporaryDirectory();
    mkdirSync(path.join(home, '.po'));
    const cwd = path.join(home, 'nested');
    mkdirSync(cwd);
    expect((await resolveRepositoryIdentity(testPath, cwd, { ...testHost, homeDirectory: home })).token).toBe(
      `cwd:${realpathSync(cwd)}`,
    );
    const configured = temporaryDirectory();
    mkdirSync(path.join(configured, '.po'), { recursive: true });
    const nested = path.join(configured, 'nested');
    mkdirSync(nested);
    expect(
      (
        await resolveRepositoryIdentity(testPath, nested, {
          ...testHost,
          homeDirectory: home,
          environment: { PO_HOME: path.join(configured, '.po') },
        })
      ).token,
    ).toBe(`cwd:${realpathSync(nested)}`);
  });

  it('prefers a nearer nested repository over PO_ROOT', async () => {
    const root = temporaryDirectory();
    const nested = path.join(root, 'nested');
    mkdirSync(path.join(root, '.git'), { recursive: true });
    mkdirSync(path.join(nested, '.git'), { recursive: true });
    const identity = await resolveRepositoryIdentity(testPath, nested, { ...testHost, poRoot: root });
    expect(identity.root).toBe(realpathSync(nested));
  });
});

describe('history locks', () => {
  it('releases ownership after a failed mutation and interrupts only the waiting writer', async () => {
    const lockPath = path.join(temporaryDirectory(), 'history.lock');
    await expect(
      Effect.runPromise(
        lockedHistory(
          testPath,
          testFs,
          testHostProcess,
          lockPath,
          Effect.fail(new GoalHistoryError({ message: 'mutation failed' })),
        ),
      ),
    ).rejects.toThrow('mutation failed');
    expect(existsSync(lockPath)).toBe(false);
    const owner = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath);
    const controller = new AbortController();
    let ready!: () => void;
    const waiting = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const pending = Effect.runPromise(
      lockedHistory(testPath, testFs, testHostProcess, lockPath, Effect.void, {
        retryMs: 5000,
        random: () => {
          ready();
          return 0;
        },
      }),
      { signal: controller.signal },
    );
    try {
      await waiting;
      controller.abort();
      await expect(pending).rejects.toBeDefined();
      expect(JSON.parse(readFileSync(path.join(lockPath, 'owner.json'), 'utf8')).token).toBe(owner.token);
    } finally {
      controller.abort();
      await owner.release();
    }
  });

  it('recovers a stale owner by renaming the lock directory', async () => {
    const cwd = temporaryDirectory();
    const lockPath = path.join(cwd, 'history.json.lock');
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ token: 'old', pid: 999999, createdAt: 0 }));
    const lock = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, {
      staleMs: 1,
      pidAlive: () => false,
    });
    expect(existsSync(lockPath)).toBe(true);
    await lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('fails closed when a live owner exceeds the lock timeout', async () => {
    const cwd = temporaryDirectory();
    const lockPath = path.join(cwd, 'history.json.lock');
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(
      path.join(lockPath, 'owner.json'),
      JSON.stringify({ token: 'live', pid: process.pid, createdAt: Date.now() }),
    );
    await expect(
      acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, {
        timeoutMs: 20,
        retryMs: 1,
        staleMs: 60_000,
        pidAlive: () => true,
      }),
    ).rejects.toThrow('Timed out');
  });
});

describe('locked history store', () => {
  it('preserves the live Pi directory fallback without moving existing history', async () => {
    const cwd = temporaryDirectory();
    const homeDirectory = temporaryDirectory();
    for (const configured of [undefined, '', '~/goal-history-test', 'relative-agent', ' agent with spaces ']) {
      vi.stubEnv('PI_CODING_AGENT_DIR', configured);
      const store = await GoalHistoryStore.create(cwd, { ...testHost, path: testPath, homeDirectory });
      expect(store.filePath).toBe(path.join(piGetAgentDir(), 'goal-history', `${store.identity.hash}.json`));
      expect(store.lockPath).toBe(`${store.filePath}.lock`);
      const overridden = await GoalHistoryStore.create(cwd, {
        ...testHost,
        path: testPath,
        agentDir: '',
        homeDirectory,
      });
      expect(overridden.historyDirectory).toBe('goal-history');
    }
    const agentDir = path.join(cwd, 'existing-agent');
    const original = await GoalHistoryStore.create(cwd, { ...testHost, path: testPath, agentDir });
    await original.archive(entry('existing'));
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
    const fallback = await GoalHistoryStore.create(cwd, { ...testHost, path: testPath, homeDirectory });
    expect(fallback.filePath).toBe(original.filePath);
    expect((await fallback.list()).map(({ id }) => id)).toEqual(['existing']);
  });
  it('uses the admitted agent directory for private history', async () => {
    const home = temporaryDirectory();
    const store = await GoalHistoryStore.create(home, {
      ...testHost,
      path: testPath,
      agentDir: path.join(home, 'custom-agent'),
    });
    expect(store.historyDirectory).toBe(path.join(home, 'custom-agent', 'goal-history'));
    await store.archive(entry('private'));
    const { stat } = await import('node:fs/promises');
    if (process.platform !== 'win32') {
      expect((await stat(store.historyDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);
    }
  });

  it('round-trips archived Definition of Done criteria and the last score', async () => {
    const store = await GoalHistoryStore.create(temporaryDirectory(), {
      ...testHost,
      path: testPath,
      agentDir: temporaryDirectory(),
    });
    const criteria = [{ id: 'c1', text: 'Tests pass' }];
    await store.archive({ ...entry('dod'), criteria, lastScore: 9 });
    expect(await store.list()).toEqual([expect.objectContaining({ id: 'dod', criteria, lastScore: 9 })]);
  });

  it('merges concurrent archives without lost updates and remains idempotent', async () => {
    const cwd = temporaryDirectory();
    const agentDir = path.join(cwd, 'agent');
    const first = await GoalHistoryStore.create(cwd, { ...testHost, path: testPath, agentDir });
    const second = await GoalHistoryStore.create(cwd, { ...testHost, path: testPath, agentDir });
    await Promise.all([first.archive(entry('a')), second.archive(entry('b')), first.archive(entry('a'))]);
    expect((await first.list()).map(({ id }) => id).sort()).toEqual(['a', 'b']);
  });

  it('quarantines malformed documents before failing closed', async () => {
    const cwd = temporaryDirectory();
    const store = await GoalHistoryStore.create(cwd, {
      ...testHost,
      path: testPath,
      agentDir: path.join(cwd, 'agent'),
    });
    mkdirSync(path.dirname(store.filePath), { recursive: true });
    writeFileSync(store.filePath, '{ malformed');
    await expect(store.list()).rejects.toThrow('quarantined');
    expect(existsSync(store.corruptDirectory)).toBe(true);
    const [name] = readdirSync(store.corruptDirectory);
    expect(name).toBeDefined();
    expect(readFileSync(path.join(store.corruptDirectory, name as string), 'utf8')).toContain('{ malformed');
  });

  it('creates a tombstone that prevents stale archive resurrection', async () => {
    const cwd = temporaryDirectory();
    const store = await GoalHistoryStore.create(cwd, {
      ...testHost,
      path: testPath,
      agentDir: path.join(cwd, 'agent'),
    });
    await store.archive(entry('gone'));
    await store.remove('gone');
    await expect(store.archive(entry('gone'))).rejects.toThrow('explicitly removed');
    expect(await store.list()).toEqual([]);
  });

  // 105 sequential locked archives take about 3.5s on an idle machine, so the
  // default 5s timeout reports load rather than a regression.
  it('prunes capacity while retaining newest records', { timeout: 30_000 }, async () => {
    const cwd = temporaryDirectory();
    const store = await GoalHistoryStore.create(cwd, {
      ...testHost,
      path: testPath,
      agentDir: path.join(cwd, 'agent'),
    });
    for (let index = 0; index < GOAL_HISTORY_MAX_ENTRIES + 5; index += 1) {
      await store.archive(entry(String(index).padStart(3, '0'), new Date(index * 1000).toISOString()));
    }
    const entries = await store.list();
    expect(entries).toHaveLength(GOAL_HISTORY_MAX_ENTRIES);
    expect(entries.some(({ id }) => id === '104')).toBe(true);
    expect(entries.some(({ id }) => id === '000')).toBe(false);
  });

  it('creates a fresh goal identity for a history restart', async () => {
    const cwd = temporaryDirectory();
    const store = await GoalHistoryStore.create(cwd, {
      ...testHost,
      path: testPath,
      agentDir: path.join(cwd, 'agent'),
    });
    await store.archive({ ...entry('restart'), budget: 5000 });
    const restart = await new GoalHistoryService(store).restart('restart');
    expect(restart.historyId).toBe('restart');
    expect(restart.goalId).not.toBe('restart');
    expect(restart.objective).toBe('objective-restart');
    expect(restart.budget).toBe(5000);
  });
});

describe('history identity and lock fallback branches', () => {
  it('falls back through configured root, Po marker, and cwd identities', async () => {
    const root = temporaryDirectory();
    const nested = path.join(root, 'nested');
    mkdirSync(nested, { recursive: true });
    const configured = await resolveRepositoryIdentity(testPath, nested, { ...testHost, poRoot: root });
    expect(configured.token).toContain('root:');
    const marker = path.join(root, 'marker');
    mkdirSync(path.join(marker, '.po'), { recursive: true });
    expect(
      (
        await resolveRepositoryIdentity(testPath, path.join(marker, 'child'), {
          ...testHost,
          poRoot: path.join(marker, 'missing-root'),
        })
      ).root,
    ).toBe(realpathSync(marker));
    const plain = temporaryDirectory();
    expect(
      (
        await resolveRepositoryIdentity(testPath, plain, {
          ...testHost,
          poRoot: path.join(plain, 'missing-root'),
          realpath: () => {
            throw new Error('not real yet');
          },
        })
      ).token,
    ).toContain('cwd:');
  });

  it('recovers malformed lock owners and ignores mismatched releases', async () => {
    const cwd = temporaryDirectory();
    const lockPath = path.join(cwd, 'history.json.lock');
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(path.join(lockPath, 'owner.json'), '{ malformed');
    const lock = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, {
      staleMs: 0,
      timeoutMs: 100,
      retryMs: 1,
      pidAlive: () => false,
    });
    expect(lock.token).toBeTypeOf('string');
    await lock.release();
    const replacement = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, {
      timeoutMs: 100,
      retryMs: 1,
    });
    await expect(replacement.release()).resolves.toBeUndefined();
    await expect(replacement.release()).resolves.toBeUndefined();
  });
});
