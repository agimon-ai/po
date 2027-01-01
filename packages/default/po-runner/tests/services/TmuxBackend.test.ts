import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, NodePlatformLive } from '@agimon-ai/po-host-node';
import { Effect, Exit, Layer, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NodeLifeline } from '../../src/services/lifeline';
import { LIFELINE_ENV } from '../../src/services/lifeline/client';
import { bindRunnerEffects } from '../../src/services/runnerEffects';
import type { IRunnerPaths } from '../../src/services/runnerPaths/type';
import { shellJoin } from '../../src/services/runnerSupervisor';
import { TmuxBackend } from '../../src/services/tmuxBackend';
import type { RunHandle } from '../../src/types/launcher';
import type { PtyRun } from '../../src/types/ptyHost';
import type { ITmuxClient } from '../../src/types/tmuxClient';
import { runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const TEST_TIMEOUT_MS = 20_000;

function tmuxInstalled(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const hasTmux = tmuxInstalled();
let root = '';
let emitWarning: ReturnType<typeof vi.spyOn>;

function pathsFor(repository: string): IRunnerPaths {
  return {
    repositoryPath: async () => repository,
    setSessionId: () => undefined,
    logDirectory: () => path.join(root, 'logs'),
    stateDirectory: () => path.join(root, 'state'),
    logPathFor: (id) => path.join(root, 'logs', `${id}.log`),
    rotatedLogPathFor: (id) => path.join(root, 'logs', `${id}.1.log`),
    rawLogPathFor: (id) => path.join(root, 'logs', `${id}.log.raw`),
    statePathFor: (id) => path.join(root, 'state', `${id}.json`),
    ensureDirectories: async () => {
      fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
      fs.mkdirSync(path.join(root, 'state'), { recursive: true });
    },
    sweepHistory: async () => ({ removed: [], errors: [] }),
    storeDirectory: () => root,
  };
}

const startedSockets = new Set<string>();

function socketFor(repository: string): string {
  return `po-tmux-${createHash('sha256').update(repository).digest('hex').slice(0, 12)}`;
}

/** A distinct repository path per test gives each one its own tmux server. */
function backendFor(repository: string): TmuxBackend {
  startedSockets.add(socketFor(repository));
  return new TmuxBackend(runnerEffectsForTest(), pathsFor(repository), undefined, process.env);
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let previousTmuxTmpdir: string | undefined;
let socketRoot = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tmux-'));
  // Sockets live in their own short directory, removed with the test. A unix
  // socket path is capped near 104 bytes, which the platform temp directory
  // alone can exhaust on macOS.
  socketRoot = fs.mkdtempSync(path.join(os.platform() === 'win32' ? os.tmpdir() : '/tmp', 'dtmux-'));
  previousTmuxTmpdir = process.env['TMUX_TMPDIR'];
  process.env['TMUX_TMPDIR'] = socketRoot;
  emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
});

afterEach(() => {
  emitWarning.mockRestore();
  const failures: unknown[] = [];
  for (const socket of startedSockets) {
    try {
      execFileSync('tmux', ['-L', socket, 'kill-server'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      // The last session may have already stopped its server and removed the socket.
      const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr).trim() : '';
      if (!/^(?:no server running on [^\n]+|error connecting to [^\n]+ \(No such file or directory\))$/.test(stderr))
        failures.push(error);
    }
  }
  startedSockets.clear();
  if (previousTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
  else process.env['TMUX_TMPDIR'] = previousTmuxTmpdir;
  // kill-server can return before the pane's log sink finishes its final
  // filesystem writes. Retry transient removal races, but still fail cleanup
  // if the directories cannot be removed within the bounded retry window.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(socketRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (failures.length) throw new AggregateError(failures, 'Failed to stop test tmux servers');
});

describe.skipIf(!hasTmux)('TmuxBackend against a real tmux server', () => {
  it(
    'owner death closes only its mux session and leaves the other owner running',
    async () => {
      const repository = `${root}-owners`;
      startedSockets.add(socketFor(repository));
      const paths = pathsFor(repository);
      const platform = createTestRunnerPlatform();
      const owner = new NodeLifeline(paths, undefined, undefined, platform);
      const otherOwner = new NodeLifeline(paths, undefined, undefined, platform);
      await owner.arm('session-owner');
      await otherOwner.arm('session-other');
      const backend = new TmuxBackend(
        runnerEffectsForTest(),
        paths,
        undefined,
        { ...process.env, [LIFELINE_ENV]: 'stale-owner' },
        undefined,
        owner,
      );
      const otherBackend = new TmuxBackend(
        runnerEffectsForTest(),
        paths,
        undefined,
        process.env,
        undefined,
        otherOwner,
      );
      const detachedPidFile = path.join(root, 'detached.pid');
      const detachedCommand = shellJoin([
        process.execPath,
        '-e',
        `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); require('node:fs').writeFileSync(process.argv[1], String(child.pid)); child.unref();`,
        detachedPidFile,
      ]);
      const launch = (backend: TmuxBackend, id: string) =>
        backend.launch({
          id,
          name: id,
          command: id === 'run-owned' ? `${detachedCommand}; sleep 30` : 'sleep 30',
          cwd: root,
          sessionId: id,
          interactive: false,
        });
      const owned = await launch(backend, 'run-owned');
      const other = await launch(otherBackend, 'run-other');
      try {
        expect(owned).toBeDefined();
        expect(other).toBeDefined();
        await waitUntil(() => fs.existsSync(detachedPidFile), 'explicitly detached child');
        await owner.dispose();
        await expect(owned?.completion()).resolves.toMatchObject({ terminationReason: 'owner_lost' });
        const hasSession = (target: string) =>
          execFileSync('tmux', ['-L', socketFor(repository), 'has-session', '-t', target], { stdio: 'ignore' });
        expect(() => hasSession('po-tmux-run-owned')).toThrow();
        expect(() => hasSession('po-tmux-run-other')).not.toThrow();
        expect(() => process.kill(Number(fs.readFileSync(detachedPidFile, 'utf8')), 0)).not.toThrow();
      } finally {
        await owner.dispose();
        await otherOwner.dispose();
        if (fs.existsSync(detachedPidFile)) process.kill(Number(fs.readFileSync(detachedPidFile, 'utf8')), 'SIGKILL');
        await Promise.all([owned?.completion(), other?.completion()]);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'runs a command to completion and captures its output',
    async () => {
      const backend = backendFor(`${root}-complete`);

      const handle = await backend.launch({
        id: 'run-complete',
        name: 'complete',
        command: 'echo hello-from-tmux',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });

      expect(handle).toBeDefined();
      expect(handle?.backend).toBe('tmux');
      expect(handle?.backendTarget).toBe('po-tmux-run-complete');
      expect(handle?.pid).toBeGreaterThan(0);

      await expect(handle?.completion()).resolves.toEqual({ code: 0, signal: null });
      // Log contents are not asserted here: the pane spawns the log sink from
      // source under vitest, and that entry is only spawnable once built.
      expect(fs.existsSync(path.join(root, 'logs', 'run-complete.log'))).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'reports the command exit code',
    async () => {
      const backend = backendFor(`${root}-exit`);

      const handle = await backend.launch({
        id: 'run-exit',
        name: 'exit',
        command: 'exit 7',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });

      await expect(handle?.completion()).resolves.toEqual({ code: 7, signal: null });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'attaches the log pipe to the live pane',
    async () => {
      const repository = `${root}-pipe`;
      const backend = backendFor(repository);
      const handle = await backend.launch({
        id: 'run-pipe',
        name: 'pipe',
        command: 'sleep 30',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });
      if (!handle?.backendTarget || handle.pid === undefined) throw new Error('Expected a supervised tmux run');

      const piped = execFileSync(
        'tmux',
        ['-L', socketFor(repository), 'display-message', '-p', '-t', handle.backendTarget, '-F', '#{pane_pipe}'],
        { encoding: 'utf8' },
      ).trim();

      expect(piped).toBe('1');

      await backend.stop(handle.backendTarget, handle.pid);
      await handle.completion();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'stops a long-running command and settles its completion',
    async () => {
      const backend = backendFor(`${root}-stop`);
      const handle = await backend.launch({
        id: 'run-stop',
        name: 'stop',
        command: 'sleep 120',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });
      if (!handle?.backendTarget || handle.pid === undefined) throw new Error('Expected a supervised tmux run');

      await expect(backend.stop(handle.backendTarget, handle.pid)).resolves.toBe(true);
      // Either shape is a settled stop: the supervisor records the signal when it
      // outlives its pane, and the pane's own exit status stands in when it does not.
      const outcome = await handle.completion();
      expect(outcome.signal === 'SIGTERM' || typeof outcome.code === 'number').toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses to stop a target it does not own or a mismatched pid',
    async () => {
      const backend = backendFor(`${root}-guard`);
      const handle = await backend.launch({
        id: 'run-guard',
        name: 'guard',
        command: 'sleep 120',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });
      if (!handle?.backendTarget || handle.pid === undefined) throw new Error('Expected a supervised tmux run');

      await expect(backend.stop('someone-elses-session', handle.pid)).resolves.toBe(false);
      await expect(backend.stop(handle.backendTarget, handle.pid + 10_000)).resolves.toBe(false);

      await backend.stop(handle.backendTarget, handle.pid);
      await handle.completion();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'delivers input to an interactive pane and exposes its screen',
    async () => {
      const backend = backendFor(`${root}-input`);
      const handle = await backend.launch({
        id: 'run-input',
        name: 'input',
        command: 'cat',
        cwd: root,
        sessionId: 'session-1',
        interactive: true,
      });
      if (!handle?.backendTarget || handle.pid === undefined) throw new Error('Expected a supervised tmux run');

      const run = backend.get('input');
      expect(run).toBeDefined();

      await expect(backend.input(handle.backendTarget, 'typed-into-pane\n')).resolves.toBe(true);
      await waitUntil(() => (run?.screen() ?? '').includes('typed-into-pane'), 'the pane screen to echo input');

      await backend.stop(handle.backendTarget, handle.pid);
      await handle.completion();
    },
    TEST_TIMEOUT_MS,
  );
});

describe('TmuxBackend without a usable tmux', () => {
  it('declines to launch so the caller can fall back', async () => {
    const failing: ITmuxClient = {
      run: () => Promise.reject(new Error('spawn tmux ENOENT')),
      format: () => Promise.resolve(undefined),
      sessionMissing: () => Promise.resolve(true),
    };
    const backend = new TmuxBackend(runnerEffectsForTest(), pathsFor('/repo'), () => failing);

    await expect(
      backend.launch({
        id: 'run-none',
        name: 'none',
        command: 'echo hi',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      }),
    ).resolves.toBeUndefined();
    await expect(backend.stop('po-tmux-run-none', 123)).resolves.toBe(false);
    await expect(backend.input('po-tmux-run-none', 'text')).resolves.toBe(false);
    await expect(backend.watch('run-none', 'po-tmux-run-none')).resolves.toBeUndefined();
  });

  it('treats a non-zero tmux version probe as unusable', async () => {
    const refusing: ITmuxClient = {
      run: () => Promise.resolve({ returnCode: 1, stdout: '', stderr: 'not tmux' }),
      format: () => Promise.resolve(undefined),
      sessionMissing: () => Promise.resolve(true),
    };
    const backend = new TmuxBackend(runnerEffectsForTest(), pathsFor('/repo'), () => refusing);

    await expect(
      backend.launch({
        id: 'run-bad',
        name: 'bad',
        command: 'echo hi',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      }),
    ).resolves.toBeUndefined();
  });
});

/**
 * Drives the paths a machine without tmux never reaches.
 *
 * The suite above needs a real tmux server, so CI skips it and leaves the
 * failure handling untested. A scripted client covers the same code with no
 * binary present.
 */
describe('TmuxBackend failure handling with a scripted tmux', () => {
  interface Script {
    run?: (args: string[]) => Promise<{ returnCode: number; stdout: string; stderr: string }>;
    format?: (target: string, spec: string) => Promise<string | undefined>;
    sessionMissing?: (target: string) => Promise<boolean>;
  }

  function scripted(script: Script): ITmuxClient {
    return {
      run: script.run ?? (() => Promise.resolve({ returnCode: 0, stdout: '', stderr: '' })),
      format: script.format ?? (() => Promise.resolve(undefined)),
      sessionMissing: script.sessionMissing ?? (() => Promise.resolve(false)),
    };
  }

  function backendWith(script: Script, platform?: ReturnType<typeof createTestRunnerPlatform>): TmuxBackend {
    return new TmuxBackend(
      runnerEffectsForTest(),
      pathsFor('/scripted-repo'),
      () => scripted(script),
      undefined,
      undefined,
      undefined,
      platform,
    );
  }

  describe('a launch that tmux accepts', () => {
    /** Answers the pane queries a launch makes, then reports a clean exit. */
    function launching(exitStatus = '0'): Script {
      return {
        format: (_target, spec) =>
          Promise.resolve(spec === '#{pane_pid}' ? '2147483647' : `1:${exitStatus}:po-tmux-run-ok`),
      };
    }

    it('keeps watching through failed reads and reports drain failures without replay or secrets', async () => {
      const run = vi.fn(async (args: string[]) =>
        args[0] === 'has-session'
          ? { returnCode: 1, stdout: '', stderr: 'Permission denied: secret' }
          : { returnCode: 0, stdout: '', stderr: '' },
      );
      const format = vi
        .fn()
        .mockResolvedValueOnce('2147483647')
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue('1:7:po-tmux-run-ok');
      const platform = createTestRunnerPlatform();
      const backend = backendWith({ run, format }, platform);
      const access = vi
        .spyOn(platform.fs, 'exists')
        .mockResolvedValueOnce({ ok: false, error: { code: 'io_error', message: 'secret' } as never });
      try {
        const handle = await backend.launch({
          id: 'run-ok',
          name: 'ok',
          command: 'echo hi',
          cwd: root,
          sessionId: 'session-1',
          interactive: false,
        });
        await expect(handle?.completion()).resolves.toMatchObject({ code: 7 });
        expect(run.mock.calls.filter(([args]) => args[0] === 'new-session')).toHaveLength(1);
        for (const message of [
          'query tmux pane',
          'access tmux log completion marker',
          'query tmux session during log drain',
        ])
          expect(emitWarning.mock.calls.some(([call]: readonly unknown[]) => String(call).includes(message))).toBe(
            true,
          );
        expect(JSON.stringify(emitWarning.mock.calls)).not.toContain('secret');
      } finally {
        access.mockRestore();
      }
    });

    it('hands back a handle describing the pane it created', async () => {
      const backend = backendWith(launching());

      const handle = await backend.launch({
        id: 'run-ok',
        name: 'ok',
        command: 'echo hi',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });

      expect(handle?.backend).toBe('tmux');
      expect(handle?.backendTarget).toBe('po-tmux-run-ok');
      expect(handle?.pid).toBe(2147483647);
      await expect(handle?.completion()).resolves.toMatchObject({ code: 0 });
    });

    it('reports the pane exit code it was given', async () => {
      const backend = backendWith(launching('3'));

      const handle = await backend.launch({
        id: 'run-ok',
        name: 'ok',
        command: 'exit 3',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });

      await expect(handle?.completion()).resolves.toMatchObject({ code: 3 });
    });

    it('stops buffering output once the caller detaches', async () => {
      const backend = backendWith(launching());

      const handle = await backend.launch({
        id: 'run-ok',
        name: 'ok',
        command: 'echo hi',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });
      handle?.detach();

      expect(await handle?.output()).toBe('');
    });

    it('registers an interactive run under its name', async () => {
      const backend = backendWith(launching());

      await backend.launch({
        id: 'run-ok',
        name: 'ok',
        command: 'echo hi',
        cwd: root,
        sessionId: 'session-1',
        interactive: true,
      });

      expect(backend.get('ok')).toBeDefined();
    });

    it('gives up when tmux refuses to create the session', async () => {
      const backend = backendWith({
        run: (args) =>
          Promise.resolve(
            args[0] === 'new-session'
              ? { returnCode: 1, stdout: '', stderr: 'duplicate session' }
              : { returnCode: 0, stdout: '', stderr: '' },
          ),
      });

      await expect(
        backend.launch({
          id: 'run-dupe',
          name: 'dupe',
          command: 'echo hi',
          cwd: root,
          sessionId: 'session-1',
          interactive: false,
        }),
      ).resolves.toBeUndefined();
    });

    it('gives up when the pane never reports a pid', async () => {
      const backend = backendWith({ format: () => Promise.resolve(undefined) });

      await expect(
        backend.launch({
          id: 'run-nopid',
          name: 'nopid',
          command: 'echo hi',
          cwd: root,
          sessionId: 'session-1',
          interactive: false,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe('an interactive run', () => {
    async function interactiveFor(screenText: string, captures = { count: 0 }): Promise<PtyRun | undefined> {
      const backend = new TmuxBackend(runnerEffectsForTest(), pathsFor('/scripted-repo'), () => ({
        // A pane that never changes never notifies, so each capture differs.
        run: (args) =>
          Promise.resolve(
            args[0] === 'capture-pane'
              ? { returnCode: 0, stdout: `${screenText} ${captures.count++}`, stderr: '' }
              : { returnCode: 0, stdout: '', stderr: '' },
          ),
        // Never dead, so the pane stays live for the duration of the test.
        format: (_target, spec) => Promise.resolve(spec === '#{pane_pid}' ? String(process.pid) : '0::po-tmux-run-i'),
        sessionMissing: () => Promise.resolve(false),
      }));
      await backend.launch({
        id: 'run-i',
        name: 'interactive',
        command: 'bash',
        cwd: root,
        sessionId: 'session-1',
        interactive: true,
      });
      return backend.get('interactive');
    }

    it('publishes the captured screen to its subscribers', async () => {
      const run = await interactiveFor('hello from the pane');
      const seen: string[] = [];
      run?.onData((data) => seen.push(data));

      await waitUntil(() => seen.length > 0, 'screen data');

      expect(seen[0]).toMatch(/^hello from the pane \d+$/);
      expect(run?.screen()).toBe(seen.at(-1));
    });

    it('captures the pane only while someone reads it', async () => {
      const captures = { count: 0 };
      const run = await interactiveFor('idle', captures);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(captures.count).toBe(0);

      const unsubscribe = run?.onData(() => undefined);
      await waitUntil(() => captures.count > 1, 'captures while subscribed');
      unsubscribe?.();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const settled = captures.count;
      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(captures.count).toBe(settled);
    });
    it('stops delivering to a subscriber that unsubscribed', async () => {
      const run = await interactiveFor('first');
      const seen: string[] = [];
      const unsubscribe = run?.onData((data) => seen.push(data));

      await waitUntil(() => seen.length > 0, 'first frame');
      unsubscribe?.();
      const countAfterUnsubscribe = seen.length;
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(seen.length).toBe(countAfterUnsubscribe);
    });

    it('accepts writes and resizes without throwing', async () => {
      const run = await interactiveFor('ready');

      expect(() => run?.write('ls\n')).not.toThrow();
      expect(() => run?.resize(120, 40)).not.toThrow();
    });
  });

  describe('stop', () => {
    it('refuses a target this backend does not own', async () => {
      const backend = backendWith({});

      await expect(backend.stop('someone-elses-session', 4321)).resolves.toBe(false);
    });

    it('refuses an implausible pid rather than signalling it', async () => {
      const backend = backendWith({});

      await expect(backend.stop('po-tmux-run-a', 0)).resolves.toBe(false);
      await expect(backend.stop('po-tmux-run-a', -1)).resolves.toBe(false);
      await expect(backend.stop('po-tmux-run-a', 1.5)).resolves.toBe(false);
    });

    it('leaves a pane alone when its pid is not the one the caller expected', async () => {
      // The run died and the pid was reused, so stopping it would kill a stranger.
      const backend = backendWith({ format: () => Promise.resolve('999999') });

      await expect(backend.stop('po-tmux-run-a', 4321)).resolves.toBe(false);
    });

    it('reports a pane whose pid tmux will not give up', async () => {
      const backend = backendWith({ format: () => Promise.resolve('not-a-pid') });

      await expect(backend.stop('po-tmux-run-a', 4321)).resolves.toBe(false);
    });

    it('reports a tmux that fails outright', async () => {
      const backend = backendWith({ format: () => Promise.reject(new Error('server gone')) });

      await expect(backend.stop('po-tmux-run-a', 4321)).resolves.toBe(false);
    });
  });

  describe('a pane whose process is already gone', () => {
    // A pid no longer in the table means the work finished; closing the
    // session is still the right outcome.
    it('closes the session anyway', async () => {
      const absentPid = 999_999;
      const backend = backendWith({ format: () => Promise.resolve(String(absentPid)) });

      await expect(backend.stop('po-tmux-run-a', absentPid)).resolves.toBe(true);
    });
  });

  describe('buffered output', () => {
    async function launchFor(id: string): Promise<RunHandle | undefined> {
      const backend = backendWith({
        format: (_target, spec) => Promise.resolve(spec === '#{pane_pid}' ? String(process.pid) : `1:0:po-tmux-${id}`),
      });
      return backend.launch({
        id,
        name: id,
        command: 'echo hi',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
      });
    }

    it('answers nothing when the log has gone', async () => {
      const handle = await launchFor('run-nolog');
      fs.rmSync(path.join(root, 'logs', 'run-nolog.log'), { force: true });

      expect(await handle?.output()).toBe('');
    });

    it('keeps the end of a log rather than the whole of it', async () => {
      const handle = await launchFor('run-biglog');
      const tailMarker = 'THE-VERY-END';
      fs.writeFileSync(path.join(root, 'logs', 'run-biglog.log'), `${'x'.repeat(2_000_000)}${tailMarker}`);

      const output = (await handle?.output()) ?? '';

      expect(output.endsWith(tailMarker)).toBe(true);
      expect(output.length).toBeLessThan(2_000_000);
    });
  });

  describe('input', () => {
    it('reports a rejected send', async () => {
      const backend = backendWith({
        run: (args) =>
          args[0] === 'send-keys'
            ? Promise.reject(new Error('no server'))
            : Promise.resolve({ returnCode: 0, stdout: '', stderr: '' }),
      });

      await expect(backend.input('po-tmux-run-a', 'hello')).resolves.toBe(false);
    });

    it('reports a non-zero send', async () => {
      const backend = backendWith({
        run: (args) =>
          Promise.resolve(
            args[0] === 'send-keys'
              ? { returnCode: 1, stdout: '', stderr: 'no such pane' }
              : { returnCode: 0, stdout: '', stderr: '' },
          ),
      });

      await expect(backend.input('po-tmux-run-a', 'hello')).resolves.toBe(false);
    });

    it('confirms a send tmux accepted', async () => {
      const backend = backendWith({});

      await expect(backend.input('po-tmux-run-a', 'hello')).resolves.toBe(true);
    });
  });

  describe('watch', () => {
    it('answers nothing for a session tmux does not have', async () => {
      const backend = backendWith({ sessionMissing: () => Promise.resolve(true) });

      await expect(backend.watch('run-a', 'po-tmux-run-a')).resolves.toBeUndefined();
    });
  });

  describe('readOutcome', () => {
    it('answers nothing when the run left no exit record', async () => {
      expect(await backendWith({}).readOutcome('run-never-ran', 'session-1')).toBeUndefined();
    });
  });

  describe('get', () => {
    it('answers nothing for a name it never launched', () => {
      expect(backendWith({}).get('absent')).toBeUndefined();
    });
  });

  describe('monitor abort permit release', () => {
    it('releases the permit through the injected platform processControl when monitoring is aborted', async () => {
      const scope = Scope.makeUnsafe();
      const effects = Effect.runSync(
        Scope.provide(bindRunnerEffects, scope).pipe(
          Effect.provide(
            Layer.mergeAll(NodePlatformLive, Layer.succeed(PO_FS_CONTRACT)(createNodePlatform().env(process.cwd()))),
          ),
        ),
      );
      const basePlatform = createTestRunnerPlatform();
      const kill = vi.fn(() => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      });
      const customPlatform = {
        ...basePlatform,
        hostProcess: { ...basePlatform.hostProcess, kill },
      };
      const backend = new TmuxBackend(
        effects,
        pathsFor('/scripted-repo'),
        () =>
          scripted({
            format: (_target, spec) =>
              Promise.resolve(spec === '#{pane_pid}' ? String(process.pid) : '0::po-tmux-run-abort'),
          }),
        undefined,
        undefined,
        undefined,
        customPlatform,
      );
      const onProcessExit = vi.fn();

      const handle = await backend.launch({
        id: 'run-abort',
        name: 'abort',
        command: 'echo hi',
        cwd: root,
        sessionId: 'session-1',
        interactive: false,
        onProcessExit,
      });
      expect(handle).toBeDefined();

      await Effect.runPromise(Scope.close(scope, Exit.void));

      await vi.waitFor(() => expect(onProcessExit).toHaveBeenCalledOnce());
      expect(kill).toHaveBeenCalledWith(process.pid, 0);
    });
  });
});
