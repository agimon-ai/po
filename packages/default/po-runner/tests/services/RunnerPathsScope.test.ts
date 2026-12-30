import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MAX_COMPLETED_RUNNERS_ENV } from '../../src/exports/config';
import { RunnerPaths } from '../../src/services/runnerPaths';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();
const makePaths = () => new RunnerPaths(undefined, process.env, platform);

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** A pid no live process can hold, so liveness checks read as "owner gone". */
const deadPid = 2 ** 30;

let agentDirectory: string;

/** Ages every entry in a session past any plausible TTL. */
function backdate(directory: string): void {
  const stale = new Date(Date.now() - 30 * ONE_DAY_MS);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const child of fs.readdirSync(target)) fs.utimesSync(path.join(target, child), stale, stale);
    }
    fs.utimesSync(target, stale, stale);
  }
  fs.utimesSync(directory, stale, stale);
}

beforeEach(() => {
  agentDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-agent-')));
  process.env.PI_CODING_AGENT_DIR = agentDirectory;
  process.env.PO_SESSION_TEMP_DIR = agentDirectory;
  delete process.env.PO_RUNNER_LOG_DIR;
});

afterEach(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.PO_SESSION_TEMP_DIR;
  delete process.env[MAX_COMPLETED_RUNNERS_ENV];
  fs.rmSync(agentDirectory, { recursive: true, force: true });
});

describe('RunnerPaths session scoping', () => {
  it('places all runner files under the admitted temporary directory by session', () => {
    const paths = makePaths();
    paths.setSessionId('session-a');

    expect(paths.logDirectory()).toBe(path.join(agentDirectory, 'po-runner', 'session-a', 'logs'));
    expect(paths.stateDirectory()).toBe(path.join(agentDirectory, 'po-runner', 'session-a', 'runs'));
    expect(paths.logDirectory('session-b')).toBe(path.join(agentDirectory, 'po-runner', 'session-b', 'logs'));
  });

  it('reports the worktree root as the registry scope', async () => {
    const repositoryPath = await makePaths().repositoryPath();
    expect(path.isAbsolute(repositoryPath)).toBe(true);
    expect(repositoryPath.endsWith(path.sep)).toBe(false);
  });

  it('keeps sibling session paths isolated', () => {
    const paths = makePaths();
    expect(paths.logPathFor('api', 'session-a')).not.toBe(paths.logPathFor('api', 'session-b'));
  });

  it('sweeps expired sessions whole, sockets and unfinished records included', async () => {
    const paths = makePaths();
    for (const sessionId of ['session-a', 'session-b']) {
      await paths.ensureDirectories(sessionId);
      // A run that never reached a terminal state used to be swept by nothing.
      fs.writeFileSync(paths.statePathFor('api', sessionId), JSON.stringify({ state: 'running', hostPid: deadPid }));
      fs.writeFileSync(paths.logPathFor('api', sessionId), 'done\n');
      fs.writeFileSync(path.join(paths.stateDirectory(sessionId), 'lifeline.sock'), '');
      backdate(path.join(agentDirectory, 'po-runner', sessionId));
    }

    const result = await paths.sweepHistory(ONE_DAY_MS);

    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([
      path.join(agentDirectory, 'po-runner', 'session-a'),
      path.join(agentDirectory, 'po-runner', 'session-b'),
    ]);
    expect(fs.existsSync(path.join(agentDirectory, 'po-runner', 'session-a'))).toBe(false);
  });

  it('sweeps expired session directories asynchronously', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-a');
    fs.writeFileSync(paths.statePathFor('api', 'session-a'), JSON.stringify({ state: 'running', hostPid: deadPid }));
    const sessionDirectory = path.join(agentDirectory, 'po-runner', 'session-a');
    backdate(sessionDirectory);

    const result = await paths.sweepHistoryAsync(ONE_DAY_MS);

    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([sessionDirectory]);
  });

  it('keeps an expired session whose owner is still running', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-a');
    fs.writeFileSync(
      paths.statePathFor('api', 'session-a'),
      JSON.stringify({ state: 'running', hostPid: process.pid }),
    );
    backdate(path.join(agentDirectory, 'po-runner', 'session-a'));

    const result = await paths.sweepHistory(ONE_DAY_MS);

    expect(result.removed).toEqual([]);
    expect(fs.existsSync(path.join(agentDirectory, 'po-runner', 'session-a'))).toBe(true);
  });

  it('asynchronously retains fresh sessions and expired sessions with a live owner', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-fresh');
    const freshDirectory = path.join(agentDirectory, 'po-runner', 'session-fresh');
    backdate(freshDirectory);
    fs.writeFileSync(path.join(freshDirectory, 'lifeline.sock'), '');

    await paths.ensureDirectories('session-live');
    const liveDirectory = path.join(agentDirectory, 'po-runner', 'session-live');
    fs.writeFileSync(
      paths.statePathFor('api', 'session-live'),
      JSON.stringify({ state: 'running', hostPid: process.pid }),
    );
    backdate(liveDirectory);

    const result = await paths.sweepHistoryAsync(ONE_DAY_MS);

    expect(result).toEqual({ removed: [], errors: [] });
    expect(fs.existsSync(freshDirectory)).toBe(true);
    expect(fs.existsSync(liveDirectory)).toBe(true);
  });

  it('rejects a blank adopted session id', () => {
    expect(() => makePaths().setSessionId('  ')).toThrow('cannot be blank');
  });

  it('refuses durable or OS-temp fallback when the host has not admitted a temp directory', () => {
    delete process.env.PO_SESSION_TEMP_DIR;
    process.env.PO_RUNNER_LOG_DIR = path.join(agentDirectory, 'override');
    expect(() => makePaths().logDirectory('session-a')).toThrow('PO_SESSION_TEMP_DIR');
  });

  it('purges only runner files, preserving artifacts, other sessions and legacy history', async () => {
    const paths = makePaths();
    for (const id of ['session-a', 'session-b']) await paths.ensureDirectories(id);
    const artifact = path.join(agentDirectory, 'artifact.txt');
    fs.writeFileSync(artifact, 'keep');
    const legacy = path.join(agentDirectory, 'legacy-agent', 'po-runner', 'session-a');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'old.log'), 'keep');
    fs.writeFileSync(paths.rawLogPathFor('run', 'session-a'), 'raw');
    fs.writeFileSync(path.join(paths.stateDirectory('session-a'), 'sidecar.gate'), '');
    await paths.removeSessionFiles('session-a');
    await paths.removeSessionFiles('session-a');
    expect(fs.existsSync(path.join(agentDirectory, 'po-runner', 'session-a'))).toBe(false);
    expect(fs.existsSync(paths.stateDirectory('session-b'))).toBe(true);
    expect(fs.readFileSync(artifact, 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(legacy, 'old.log'), 'utf8')).toBe('keep');
  });

  it('detaches an owned generation before asynchronous deletion so a replacement survives', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-a');
    fs.writeFileSync(path.join(paths.stateDirectory('session-a'), '.owner'), 'predecessor');
    const removal = paths.removeSessionFiles('session-a', 'predecessor');
    await paths.ensureDirectories('session-a');
    fs.writeFileSync(path.join(paths.stateDirectory('session-a'), '.owner'), 'replacement');
    fs.writeFileSync(paths.logPathFor('new', 'session-a'), 'keep');
    await removal;
    expect(fs.readFileSync(paths.logPathFor('new', 'session-a'), 'utf8')).toBe('keep');
    expect(fs.readdirSync(paths.storeDirectory())).toEqual(['session-a']);
  });

  it('never recursively removes the shared store directory when a concurrent sibling appears during removal', async () => {
    const base = createTestRunnerPlatform();
    const removedTargets: string[] = [];
    const storeDirectory = path.join(agentDirectory, 'po-runner');
    const siblingLog = path.join(storeDirectory, 'session-b', 'logs', 'new.log');
    const trackedPlatform = {
      ...base,
      fs: Object.assign(Object.create(base.fs) as typeof base.fs, {
        remove: async (
          target: string,
          options: { recursive?: boolean; force?: boolean } | undefined,
          context: Parameters<typeof base.fs.remove>[2],
        ) => {
          removedTargets.push(target);
          const result = await base.fs.remove(target, options, context);
          if (target.includes('.removing-predecessor')) {
            fs.mkdirSync(path.dirname(siblingLog), { recursive: true, mode: 0o700 });
            fs.writeFileSync(siblingLog, 'keep');
          }
          return result;
        },
      }),
    };
    const paths = new RunnerPaths(undefined, process.env, trackedPlatform);
    await paths.ensureDirectories('session-a');
    fs.writeFileSync(path.join(paths.stateDirectory('session-a'), '.owner'), 'predecessor');

    await paths.removeSessionFiles('session-a', 'predecessor');

    expect(fs.existsSync(path.join(storeDirectory, 'session-a'))).toBe(false);
    expect(fs.readFileSync(siblingLog, 'utf8')).toBe('keep');
    expect(removedTargets).not.toContain(storeDirectory);
  });

  it('leaves the shared store directory intact when atomic empty-only removal is unsupported', async () => {
    const base = createTestRunnerPlatform();
    const removedTargets: string[] = [];
    const storeDirectory = path.join(agentDirectory, 'po-runner');
    const unsupportedPlatform = {
      ...base,
      hostRuntime: { ...base.hostRuntime, artifactFiles: undefined },
      fs: Object.assign(Object.create(base.fs) as typeof base.fs, {
        artifactFiles: undefined,
        remove: async (
          target: string,
          options: { recursive?: boolean; force?: boolean } | undefined,
          context: Parameters<typeof base.fs.remove>[2],
        ) => {
          removedTargets.push(target);
          return base.fs.remove(target, options, context);
        },
      }),
    };
    const paths = new RunnerPaths(undefined, process.env, unsupportedPlatform);
    await paths.ensureDirectories('session-a');
    fs.writeFileSync(path.join(paths.stateDirectory('session-a'), '.owner'), 'gen-1');

    await paths.removeSessionFiles('session-a', 'gen-1');

    expect(fs.existsSync(path.join(storeDirectory, 'session-a'))).toBe(false);
    expect(fs.existsSync(storeDirectory)).toBe(true);
    expect(removedTargets).not.toContain(storeDirectory);
  });

  it('rejects path traversal session identities before cleanup', async () => {
    await expect(makePaths().removeSessionFiles('../artifact')).rejects.toThrow('identity');
  });

  it('sweeps an expired session whose records name no owner pid', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-a');
    // A record without a usable hostPid claims nothing, so the TTL decides alone.
    fs.writeFileSync(
      paths.statePathFor('api', 'session-a'),
      JSON.stringify({ state: 'running', hostPid: 'not-a-pid' }),
    );
    backdate(path.join(agentDirectory, 'po-runner', 'session-a'));

    const result = await paths.sweepHistory(ONE_DAY_MS);

    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([path.join(agentDirectory, 'po-runner', 'session-a')]);
  });

  it('ages a session by loose files sitting beside its directories', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-a');
    const sessionDirectory = path.join(agentDirectory, 'po-runner', 'session-a');
    fs.writeFileSync(path.join(sessionDirectory, 'lifeline.sock'), '');
    backdate(sessionDirectory);

    expect((await paths.sweepHistory(ONE_DAY_MS)).removed).toEqual([sessionDirectory]);

    // The same loose file kept current holds the whole session back.
    await paths.ensureDirectories('session-b');
    const freshDirectory = path.join(agentDirectory, 'po-runner', 'session-b');
    backdate(freshDirectory);
    fs.writeFileSync(path.join(freshDirectory, 'lifeline.sock'), '');

    expect((await paths.sweepHistory(ONE_DAY_MS)).removed).toEqual([]);
  });

  it('starts fresh and leaves historical agent state outside retention', async () => {
    const legacy = path.join(agentDirectory, 'doom-runner', 'old-session');
    fs.mkdirSync(legacy, { recursive: true });
    const sentinel = path.join(legacy, 'history.json');
    fs.writeFileSync(sentinel, 'untouched');
    const paths = makePaths();
    paths.setSessionId('session-a');
    await paths.ensureDirectories();

    expect(paths.stateDirectory()).toBe(path.join(agentDirectory, 'po-runner', 'session-a', 'runs'));
    expect((await paths.sweepHistory(0)).errors).toEqual([]);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('untouched');
  });

  it('sweeps the live session record by record, keeping its running runners and its directory', async () => {
    const paths = makePaths();
    paths.setSessionId('session-a');
    await paths.ensureDirectories();
    const sessionDirectory = path.join(agentDirectory, 'po-runner', 'session-a');
    const socketPath = path.join(paths.stateDirectory(), 'lifeline.sock');
    fs.writeFileSync(socketPath, '');
    const donePath = paths.statePathFor('done');
    const doneLog = paths.logPathFor('done');
    fs.writeFileSync(
      donePath,
      JSON.stringify({
        state: 'completed',
        hostPid: process.pid,
        exit: { finishedAt: new Date(Date.now() - 3 * ONE_DAY_MS).toISOString() },
      }),
    );
    fs.writeFileSync(doneLog, 'output\n');
    const runningPath = paths.statePathFor('busy');
    fs.writeFileSync(runningPath, JSON.stringify({ state: 'running', hostPid: process.pid }));
    fs.writeFileSync(paths.logPathFor('busy'), 'still going\n');
    backdate(sessionDirectory);

    const result = await paths.sweepHistory(ONE_DAY_MS);

    expect(result.errors).toEqual([]);
    expect(new Set(result.removed)).toEqual(new Set([donePath, doneLog]));
    // Nothing the live session still needs is touched.
    expect(fs.existsSync(sessionDirectory)).toBe(true);
    expect(fs.existsSync(socketPath)).toBe(true);
    expect(fs.existsSync(runningPath)).toBe(true);
    expect(fs.existsSync(paths.logPathFor('busy'))).toBe(true);
  });

  it('asynchronously sweeps the live session without removing it', async () => {
    const paths = makePaths();
    paths.setSessionId('session-a');
    await paths.ensureDirectories();
    const donePath = paths.statePathFor('done');
    fs.writeFileSync(
      donePath,
      JSON.stringify({
        state: 'completed',
        exit: { finishedAt: new Date(Date.now() - 3 * ONE_DAY_MS).toISOString() },
      }),
    );
    backdate(path.join(agentDirectory, 'po-runner', 'session-a'));

    const result = await paths.sweepHistoryAsync(ONE_DAY_MS);

    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([donePath]);
    expect(fs.existsSync(path.join(agentDirectory, 'po-runner', 'session-a'))).toBe(true);
  });

  it('bounds the live session by completed count long before the TTL could', async () => {
    process.env[MAX_COMPLETED_RUNNERS_ENV] = '3';
    const paths = makePaths();
    paths.setSessionId('session-a');
    await paths.ensureDirectories();
    // All finished seconds ago, so age alone would keep every one of them.
    for (let index = 0; index < 10; index += 1) {
      fs.writeFileSync(
        paths.statePathFor(`done-${index}`),
        JSON.stringify({
          state: 'completed',
          exit: { finishedAt: new Date(Date.now() - index * 1000).toISOString() },
        }),
      );
    }
    fs.writeFileSync(paths.statePathFor('busy'), JSON.stringify({ state: 'running' }));

    const result = await paths.sweepHistory(ONE_DAY_MS);

    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([3, 4, 5, 6, 7, 8, 9].map((index) => paths.statePathFor(`done-${index}`)));
    expect(fs.existsSync(paths.statePathFor('done-0'))).toBe(true);
    expect(fs.existsSync(paths.statePathFor('done-2'))).toBe(true);
    expect(fs.existsSync(paths.statePathFor('busy'))).toBe(true);
  });

  it('reclaims an orphaned empty session directory the TTL would still be holding', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-orphan');
    const orphan = path.join(agentDirectory, 'po-runner', 'session-orphan');
    const stale = new Date(Date.now() - 30 * 60 * 1000);
    fs.utimesSync(path.join(orphan, 'logs'), stale, stale);
    fs.utimesSync(path.join(orphan, 'runs'), stale, stale);
    fs.utimesSync(orphan, stale, stale);

    // Half an hour old is nowhere near the day-long TTL, but there is nothing here.
    expect((await paths.sweepHistory(ONE_DAY_MS)).removed).toEqual([orphan]);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it('leaves a just-created empty session alone', async () => {
    const paths = makePaths();
    await paths.ensureDirectories('session-new');
    const fresh = path.join(agentDirectory, 'po-runner', 'session-new');

    expect((await paths.sweepHistory(ONE_DAY_MS)).removed).toEqual([]);
    expect(fs.existsSync(fresh)).toBe(true);
  });
});
