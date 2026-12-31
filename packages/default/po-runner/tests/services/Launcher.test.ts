import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RESULT_MAX_BYTES_ENV } from '../../src/exports/config';
import { Launcher } from '../../src/services/launcher';
import { fileGeneration, LogFile, readLogSeal } from '../../src/services/logFile';
import type { RunnerHostPlatform } from '../../src/services/runnerPlatform';
import { runtimeEntry, supervisorPaths } from '../../src/services/runnerSupervisor';
import { NodeSpawner } from '../../src/services/spawner';
import {
  FakeClock,
  FakeLogFile,
  FakeProcessControl,
  FakeRunnerPaths,
  FakeSpawner,
  runnerEffectsForTest,
} from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();

let previousMaxBytes: string | undefined;
let previousNoColor: string | undefined;
let previousPager: string | undefined;
let directory: string;

beforeEach(() => {
  previousMaxBytes = process.env[RESULT_MAX_BYTES_ENV];
  previousNoColor = process.env.NO_COLOR;
  previousPager = process.env.PAGER;
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-launcher-')));
});

afterEach(() => {
  if (previousMaxBytes === undefined) delete process.env[RESULT_MAX_BYTES_ENV];
  else process.env[RESULT_MAX_BYTES_ENV] = previousMaxBytes;
  if (previousNoColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = previousNoColor;
  if (previousPager === undefined) delete process.env.PAGER;
  else process.env.PAGER = previousPager;
  fs.rmSync(directory, { recursive: true, force: true });
});

interface Harness {
  launcher: Launcher;
  spawner: FakeSpawner;
  logFile: FakeLogFile;
  control: FakeProcessControl;
  clock: FakeClock;
  paths: FakeRunnerPaths;
}

/** `null` spawns a process that never reported a pid. */
function harness(pid: number | null = 4242, platformOverride?: RunnerHostPlatform): Harness {
  const spawner = new FakeSpawner(pid ?? undefined);
  const control = new FakeProcessControl(new Set([4242]));
  const logFile = new FakeLogFile();
  const clock = new FakeClock();
  const paths = new FakeRunnerPaths(directory);
  return {
    launcher: new Launcher(
      spawner,
      control,
      logFile,
      clock,
      paths,
      undefined,
      platformOverride ? undefined : process.env,
      undefined,
      platformOverride ?? platform,
      runnerEffectsForTest(),
    ),
    spawner,
    logFile,
    control,
    clock,
    paths,
  };
}

/** The command itself now lives in the supervisor's spec rather than in the argv. */
function readSpec(paths: FakeRunnerPaths, id: string): { command: string; cwd: string } {
  return JSON.parse(fs.readFileSync(supervisorPaths(paths.stateDirectory(), id, platform).spec, 'utf8')) as {
    command: string;
    cwd: string;
  };
}

const request = { id: 'api', name: 'api', command: 'sleep 1', cwd: '/repo', sessionId: 'session-a' };

describe('Launcher.launch', () => {
  it('inherits the host environment while forcing colour and disabling prompts', async () => {
    process.env.NO_COLOR = '1';
    const { launcher, spawner, paths } = harness();
    await launcher.launch(request);

    expect(spawner.last.request).toMatchObject({ cwd: '/repo', detached: true });
    expect(readSpec(paths, 'api').command).toBe('sleep 1');
    expect(spawner.last.request.env).toMatchObject({ FORCE_COLOR: '1', NO_COLOR: '1', CI: '1' });
  });

  // A supervised command has no keyboard, so a pager would wait at `(END)` until
  // the run timed out rather than returning any output at all.
  it('neutralises the pager it would otherwise inherit', async () => {
    process.env.PAGER = 'less';
    const { launcher, spawner } = harness();
    await launcher.launch(request);

    expect(spawner.last.request.env).toMatchObject({
      GIT_PAGER: 'cat',
      PAGER: 'cat',
      GIT_TERMINAL_PROMPT: '0',
    });
  });

  it('runs the command under a supervisor that can outlive its owner', async () => {
    const { launcher, spawner, paths } = harness();
    await launcher.launch(request);

    const supervisor = supervisorPaths(paths.stateDirectory(), 'api', platform);
    // exec replaces the shell, so the pid handed back leads the supervised group.
    expect(spawner.last.request.command).toContain('exec ');
    expect(spawner.last.request.command).toContain('runnerHost');
    expect(spawner.last.request.command).toContain(supervisor.spec);
    expect(await runtimeEntry('runnerHost', undefined, platform)).toContain(`${path.sep}bin${path.sep}runnerHost.mjs`);
    expect(await runtimeEntry('runnerHost', undefined, platform)).not.toContain(
      `${path.sep}schemas${path.sep}bin${path.sep}`,
    );
    // Nothing has to attach before a native run starts, so its gate opens at once.
    expect(fs.existsSync(supervisor.gate)).toBe(true);
  });

  it('resolves executable entries from the published module layout', async () => {
    const builtModule = path.join(directory, 'dist', 'src', 'schemas', 'runnerSpec.mjs');
    const builtBin = path.join(directory, 'dist', 'bin');
    fs.mkdirSync(builtBin, { recursive: true });
    fs.writeFileSync(path.join(builtBin, 'runnerHost.mjs'), '');
    fs.writeFileSync(path.join(builtBin, 'logSink.mjs'), '');

    expect(await runtimeEntry('runnerHost', pathToFileURL(builtModule).href, platform)).toBe(
      path.join(builtBin, 'runnerHost.mjs'),
    );
    expect(await runtimeEntry('logSink', pathToFileURL(builtModule).href, platform)).toBe(
      path.join(builtBin, 'logSink.mjs'),
    );
  });

  it.each(['runnerHost', 'logSink'] as const)('executes %s through a symlinked package root', async (name) => {
    const real = path.join(directory, 'real');
    const alias = path.join(directory, 'alias');
    fs.mkdirSync(path.join(real, 'bin'), { recursive: true });
    fs.symlinkSync(real, alias, 'junction');
    fs.writeFileSync(
      path.join(real, 'bin', `${name}.mjs`),
      'import { pathToFileURL } from "node:url"; if (import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write("executed");',
    );
    const entry = await runtimeEntry(name, pathToFileURL(path.join(alias, 'schemas', 'runnerSpec.mjs')).href, platform);
    expect(execFileSync(process.execPath, [entry], { encoding: 'utf8' })).toBe('executed');
  });

  it('reports the module it searched from when no executable entry ships beside it', async () => {
    const orphanModule = path.join(directory, 'dist', 'src', 'schemas', 'runnerSpec.mjs');

    await expect(runtimeEntry('runnerHost', pathToFileURL(orphanModule).href, platform)).rejects.toThrow(
      /Cannot find bin\/runnerHost\.mjs by walking up from/,
    );
  });

  it('never holds the host process open', async () => {
    const { launcher, spawner } = harness();
    await launcher.launch(request);
    expect(spawner.last.unreffed).toBe(true);
  });

  it('tees output to both the buffer and the log from the first byte', async () => {
    const { launcher, spawner, logFile } = harness();
    const handle = await launcher.launch(request);

    spawner.last.emit('one\n');
    spawner.last.emit('two\n', 'stderr');

    expect(await handle.output()).toBe('one\ntwo\n');
    expect(logFile.writes.get('/logs/api.log')).toBe('one\ntwo\n');
  });

  it('caps the in-memory buffer while the log keeps everything', async () => {
    process.env[RESULT_MAX_BYTES_ENV] = '4';
    const { launcher, spawner, logFile } = harness();
    const handle = await launcher.launch(request);

    spawner.last.emit('abcdefghij');

    expect(await handle.output()).toBe('cdefghij');
    expect(logFile.writes.get('/logs/api.log')).toBe('abcdefghij');
  });

  it('resolves completion with the exit result and closes the log', async () => {
    const { launcher, spawner, logFile } = harness();
    const handle = await launcher.launch(request);

    spawner.last.exit({ code: 3, signal: null });

    await expect(handle.completion()).resolves.toEqual({ code: 3, signal: null });
    expect(logFile.closed).toEqual(['/logs/api.log']);
  });

  it('waits for log flush before completing and reports flush failures', async () => {
    const { launcher, spawner, logFile } = harness();
    let finish: () => void = () => undefined;
    const flushing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const open = logFile.open.bind(logFile);
    vi.spyOn(logFile, 'open').mockImplementation(async (id) => ({
      ...(await open(id)),
      close: () =>
        flushing.then(() => {
          throw new Error('flush failed');
        }),
    }));
    const handle = await launcher.launch(request);
    let completed = false;
    const result = handle.completion().finally(() => {
      completed = true;
    });
    const rejected = expect(result).rejects.toThrow('flush failed');
    spawner.last.exit();
    await Promise.resolve();
    expect(completed).toBe(false);
    finish();
    await rejected;
  });

  it('attaches the supervisor before releasing its gate and preserves files on attachment failure', async () => {
    const { launcher, spawner, paths } = harness();
    const aux = supervisorPaths(paths.stateDirectory(), request.id, platform);
    const handle = await launcher.launch({
      ...request,
      beforeStart: async (pid) => {
        expect(pid).toBe(4242);
        expect(fs.existsSync(aux.gate)).toBe(false);
        throw new Error('attachment failed');
      },
    });
    expect(handle.startError?.message).toBe('attachment failed');
    expect(fs.existsSync(aux.gate)).toBe(false);
    expect(fs.existsSync(aux.spec)).toBe(true);
    spawner.last.exit({ code: null, signal: 'SIGTERM' });
    await expect(handle.completion()).rejects.toThrow('attachment failed');
    expect(fs.existsSync(aux.spec)).toBe(false);
  });

  it('rejects completion when the process never starts', async () => {
    const { launcher, spawner } = harness(null);
    const handle = await launcher.launch(request);

    spawner.last.fail(new Error('spawn ENOENT'));

    await expect(handle.completion()).rejects.toThrow('spawn ENOENT');
  });

  it('ignores an exit that arrives after a start failure', async () => {
    const { launcher, spawner, logFile } = harness();
    const handle = await launcher.launch(request);

    spawner.last.fail(new Error('spawn ENOENT'));
    spawner.last.exit();

    await expect(handle.completion()).rejects.toThrow('spawn ENOENT');
    expect(logFile.closed).toEqual(['/logs/api.log']);
  });

  it('stops buffering once detached but keeps writing to the log', async () => {
    const { launcher, spawner, logFile } = harness();
    const handle = await launcher.launch(request);

    spawner.last.emit('before\n');
    handle.detach();
    spawner.last.emit('after\n');

    expect(await handle.output()).toBe('');
    expect(logFile.writes.get('/logs/api.log')).toBe('before\nafter\n');
  });

  it('reports the log path and pid it was given', async () => {
    const { launcher } = harness();
    const handle = await launcher.launch(request);
    expect(handle).toMatchObject({ name: 'api', pid: 4242, logPath: '/logs/api.log' });
  });

  it('cannot stop a process that never got a pid', async () => {
    const { launcher } = harness(null);
    await expect((await launcher.launch(request)).stop()).resolves.toBe(false);
  });

  it('stops through the handle when it has a pid', async () => {
    const { launcher, control } = harness();
    const handle = await launcher.launch(request);
    control.die(4242);
    await expect(handle.stop()).resolves.toBe(false);
  });

  it('inherits hostRuntime.environment when no explicit environment is supplied', async () => {
    const customPlatform: RunnerHostPlatform = {
      ...platform,
      hostRuntime: {
        ...platform.hostRuntime,
        environment: {
          CUSTOM_HOST_VAR: 'from-host',
          [RESULT_MAX_BYTES_ENV]: '4',
        },
      },
    };
    const { launcher, spawner } = harness(4242, customPlatform);
    const handle = await launcher.launch(request);

    expect(spawner.last.request.env).toMatchObject({ CUSTOM_HOST_VAR: 'from-host', CI: '1' });
    spawner.last.emit('abcdefghij');
    expect(await handle.output()).toBe('cdefghij');
  });

  it('emits warnings through hostTerminal.emitWarning on close, kill, and seal failures', async () => {
    const emitWarning = vi.fn();
    const customPlatform: RunnerHostPlatform = {
      ...platform,
      hostTerminal: { ...platform.hostTerminal, emitWarning },
    };
    const { launcher, spawner, logFile } = harness(4242, customPlatform);
    const open = logFile.open.bind(logFile);
    vi.spyOn(logFile, 'open').mockImplementationOnce(async (id) => ({
      ...(await open(id)),
      close: async () => {
        throw new Error('close boom');
      },
    }));
    vi.spyOn(spawner, 'spawn').mockImplementationOnce(() => {
      throw new Error('spawn boom');
    });
    await expect(launcher.launch(request)).rejects.toThrow('spawn boom');
    expect(emitWarning).toHaveBeenCalledWith('Error: close boom');

    emitWarning.mockClear();
    const spawn = spawner.spawn.bind(spawner);
    vi.spyOn(spawner, 'spawn').mockImplementationOnce((spawnRequest) => {
      const child = spawn(spawnRequest);
      vi.spyOn(child, 'kill').mockImplementation(() => {
        throw new Error('kill boom');
      });
      return child;
    });
    const handle = await launcher.launch({
      ...request,
      id: 'api-kill',
      beforeStart: async () => {
        throw new Error('attach boom');
      },
    });
    expect(emitWarning).toHaveBeenCalledWith('Could not stop runner after supervision failure: Error: kill boom');
    spawner.last.exit({ code: null, signal: 'SIGTERM' });
    await expect(handle.completion()).rejects.toThrow('attach boom');

    emitWarning.mockClear();
    const sealBase = createTestRunnerPlatform(directory);
    const failingSealPlatform: RunnerHostPlatform = {
      ...sealBase,
      hostTerminal: { ...sealBase.hostTerminal, emitWarning },
    };
    const originalRename = sealBase.fs.renameFile.bind(sealBase.fs);
    vi.spyOn(sealBase.fs, 'renameFile').mockImplementation(async (from, to, ctx) => {
      if (to.includes('.log.done')) throw new Error('seal boom');
      return originalRename(from, to, ctx);
    });
    const sealHarness = harness(4242, failingSealPlatform);
    const sealHandle = await sealHarness.launcher.launch({ ...request, id: 'api-seal' });
    sealHarness.spawner.last.exit({ code: 0, signal: null });
    await expect(sealHandle.completion()).resolves.toEqual({ code: 0, signal: null });
    expect(emitWarning).toHaveBeenCalledWith('Could not seal runner output: Error: seal boom');
  });
});

describe('Launcher.stop', () => {
  it('reports nothing to do when the process is already gone', async () => {
    const { launcher, control } = harness();
    control.die(4242);
    await expect(launcher.stop(4242)).resolves.toBe(false);
  });

  it('signals the group and returns once the process goes away', async () => {
    const { launcher, control, clock } = harness();
    const stopped = launcher.stop(4242);

    expect(control.signals).toEqual([{ pid: 4242, signal: 'SIGTERM' }]);
    control.die(4242);
    await clock.advance(100);

    await expect(stopped).resolves.toBe(true);
    expect(control.signals.map((entry) => entry.signal)).toEqual(['SIGTERM']);
  });

  it('leaves a live supervisor in charge of its command when the grace period runs out', async () => {
    const { launcher, control, clock } = harness();
    const stopped = launcher.stop(4242);

    for (let elapsed = 0; elapsed < 2100; elapsed += 100) await clock.advance(100);

    await expect(stopped).resolves.toBe(false);
    expect(control.signals.map((entry) => entry.signal)).toEqual(['SIGTERM']);
  });
});

it('backpressures native pipes through slow ordered writes and retains the seal after the writer closes', async () => {
  const paths = new FakeRunnerPaths(directory);
  const logFile = new LogFile(paths, platform);
  let release!: () => void;
  const unblocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let appendCalls = 0;
  let writerClosed = false;
  const launcher = new Launcher(
    new NodeSpawner(platform),
    new FakeProcessControl(),
    {
      async open(id) {
        const writer = await logFile.open(id);
        return {
          ...writer,
          async append(chunk) {
            appendCalls++;
            await unblocked;
            await writer.append(chunk);
          },
          async close() {
            await writer.close();
            writerClosed = true;
          },
        };
      },
    },
    new FakeClock(),
    paths,
    undefined,
    // Keep Node colour-conflict warnings out of the byte-exact pipe fixture.
    { ...process.env, NO_COLOR: undefined },
    undefined,
    platform,
    runnerEffectsForTest(),
  );
  const size = 512 * 1024;
  const node = JSON.stringify(process.execPath);
  const handle = await launcher.launch({
    ...request,
    cwd: directory,
    command: `${node} -e 'process.stdout.write("x".repeat(${size})); process.stderr.write("y".repeat(${size}));'`,
  });
  const done = supervisorPaths(paths.stateDirectory(), request.id, platform).logDone;
  try {
    await expect.poll(() => appendCalls, { timeout: 10_000 }).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(appendCalls).toBe(1);
    expect(writerClosed).toBe(false);
    expect(fs.existsSync(done)).toBe(false);
  } finally {
    release();
  }
  await expect(handle.completion()).resolves.toMatchObject({ code: 0 });
  expect(writerClosed).toBe(true);
  const log = fs.readFileSync(handle.logPath, 'utf8');
  expect(log.replace(/[xy]+/gu, '')).toBe('');
  expect(log.match(/x/g)).toHaveLength(size);
  expect(log.match(/y/g)).toHaveLength(size);
  expect(await readLogSeal(done, false, platform)).toEqual({
    bytes: 2 * size,
    generation: fileGeneration(fs.statSync(handle.logPath, { bigint: true })),
  });
}, 15_000);

describe('the real raw log sink', () => {
  it('replaces raw generations without sparse prefixes while preserving append-only logs', async () => {
    const log = path.join(directory, 'sink.log');
    const raw = `${log}.raw`;
    const done = `${log}.done`;
    fs.writeFileSync(log, 'existing\n');
    fs.writeFileSync(raw, 'stale output');
    const stale = fs.statSync(raw).ino;
    const child = spawn(process.execPath, [await runtimeEntry('logSink', undefined, platform), log, '8', done, raw], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let errors = '';
    child.stderr.on('data', (chunk) => {
      errors += String(chunk);
    });
    const finished = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    try {
      await expect.poll(() => fs.statSync(raw).ino, { timeout: 10_000 }).not.toBe(stale);
      child.stdin.write(Buffer.from('first'));
      await expect.poll(() => fs.readFileSync(raw).toString()).toBe('first');
      const before = fs.statSync(raw).ino;
      // Larger than the old poll offset and exactly at the ceiling.
      const replacement = Buffer.from([0xff, 0x1b, 0x5b, 0x32, 0x4b, 0x0d, 0x41, 0x42]);
      child.stdin.write(replacement);
      await expect.poll(() => fs.statSync(raw).ino).not.toBe(before);
      await expect.poll(() => fs.readFileSync(raw)).toEqual(replacement);
      child.stdin.end();
      expect(await finished, errors).toBe(0);
      expect(await readLogSeal(done, false, platform)).toEqual({
        bytes: fs.statSync(log).size,
        generation: fileGeneration(fs.statSync(log, { bigint: true })),
      });
      expect(await readLogSeal(done, true, platform)).toEqual({
        bytes: replacement.length,
        generation: fileGeneration(fs.statSync(raw, { bigint: true })),
      });
      expect(fs.readFileSync(raw)).toEqual(replacement);
      expect(fs.readFileSync(log, 'utf8')).toContain('existing\nfirst');
      // A new sink invocation replaces even a sufficiently large previous raw file.
      const completedGeneration = fs.statSync(raw).ino;
      execFileSync(process.execPath, [await runtimeEntry('logSink', undefined, platform), log, '8', done, raw], {
        input: 'restart',
      });
      expect(fs.statSync(raw).ino).not.toBe(completedGeneration);
      expect(fs.readFileSync(raw, 'utf8')).toBe('restart');
      expect(fs.readFileSync(log, 'utf8')).toContain('existing\nfirst');
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }, 15_000);
});
