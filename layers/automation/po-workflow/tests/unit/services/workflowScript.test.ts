import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';

import { Clock, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  PROCESS_GROUP_GRACE_MS,
  runWorkflowScript,
  runWorkflowScriptEffect,
  type WorkflowScriptRequest,
} from '../../../src/services/workflowScript';

function host() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const spawn = vi.fn(() => child as unknown as ChildProcess);
  return { child, spawn, runtime: { workflowHost: { spawn, platform: 'win32', signal: vi.fn() } } };
}

function request(overrides: Partial<WorkflowScriptRequest> = {}): WorkflowScriptRequest {
  return {
    command: 'bash',
    args: ['-c', 'static script'],
    cwd: '/workspace',
    environment: {},
    input: { invocationId: 'one', inputs: {} },
    signal: new AbortController().signal,
    timeoutMs: 10_000,
    ...overrides,
  };
}

describe('runWorkflowScript', () => {
  it('preserves split UTF-8 and keeps only the bounded diagnostic tail', async () => {
    const f = host();
    const result = runWorkflowScript(f.runtime, request({ maxStderrBytes: 5, maxOutputBytes: 6 }));
    const data = new TextEncoder().encode('"🌏"');
    f.child.stdout.write(data.slice(0, 2));
    f.child.stdout.write(data.slice(2));
    f.child.stderr.write('123456');
    f.child.stderr.write('abc');
    f.child.emit('close', 0);
    await expect(result).resolves.toMatchObject({ output: '🌏', stderr: '56abc' });
  });

  it.runIf(process.platform !== 'win32')('cancels the owned shell process group including its grandchild', async () => {
    const controller = new AbortController();
    const pids: number[] = [];
    let ready: () => void = () => undefined;
    onTestFinished(() => {
      controller.abort();
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const runtime = {
      workflowHost: {
        platform: process.platform,
        signal: (pid: number, signal: NodeJS.Signals | 0) => {
          process.kill(pid, signal);
        },
        spawn: (command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
          const child = spawn(command, [...args], options);
          child.stdout!.on('data', (body) => {
            pids.push(...JSON.parse(body.toString()).pids);
            ready();
          });
          return child;
        },
      },
    };
    const result = runWorkflowScript(
      runtime,
      request({
        command: process.execPath,
        args: [
          '-e',
          'const {spawn}=require("node:child_process"); const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"}); console.log(JSON.stringify({pids:[process.pid,child.pid]})); setInterval(()=>{},1000)',
        ],
        cwd: process.cwd(),
        environment: process.env,
        signal: controller.signal,
      }),
    );
    const rejection = expect(result).rejects.toThrow('cancelled');
    await started;
    controller.abort();
    await rejection;
    await vi.waitFor(() => {
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    });
  });

  it('signals the POSIX group on natural completion rather than leaving background work alive', async () => {
    const f = host();
    const signal = vi.fn();
    Object.assign(f.child, { pid: 12345 });
    const runtime = { workflowHost: { ...f.runtime.workflowHost, platform: 'darwin', signal } };
    const result = runWorkflowScript(runtime, request());
    f.child.stdout.write('{}');
    f.child.emit('exit', 0);
    f.child.emit('close', 0);
    await expect(result).resolves.toMatchObject({ exitCode: 0 });
    expect(signal.mock.calls).toEqual([
      [-12345, 'SIGTERM'],
      [-12345, 'SIGKILL'],
    ]);
    expect(f.child.kill).not.toHaveBeenCalled();
  });
  it('accepts an already-exited process group error from the host realm', async () => {
    const f = host();
    const exited: Error = runInNewContext('Object.assign(new Error("process is gone"), { code: "ESRCH" })');
    expect(exited).not.toBeInstanceOf(Error);
    Object.assign(f.child, { pid: 12345 });
    const signal = vi.fn(() => {
      throw exited;
    });
    const runtime = { workflowHost: { ...f.runtime.workflowHost, platform: 'darwin', signal } };
    const result = runWorkflowScript(runtime, request());
    f.child.stdout.write('{}');
    f.child.emit('exit', 0);
    f.child.emit('close', 0);
    await expect(result).resolves.toMatchObject({ exitCode: 0 });
    expect(signal).toHaveBeenCalledWith(-12345, 'SIGKILL');
  });

  it('passes malicious values only through stdin and returns one bounded JSON value', async () => {
    const { child, spawn, runtime } = host();
    const input = { invocationId: 'one', inputs: { text: '$(touch stolen)\n"; exit 1', unicode: '雪' } };
    let received = '';
    child.stdin.on('data', (chunk) => {
      received += chunk.toString();
    });
    const result = runWorkflowScript(runtime, request({ input, maxStderrBytes: 4 }));
    child.stderr.write('private diagnostics');
    child.stdout.write(JSON.stringify({ evidence: 'done' }));
    child.emit('close', 0);
    await expect(result).resolves.toEqual({ exitCode: 0, output: { evidence: 'done' }, stderr: 'tics' });
    expect(JSON.parse(received)).toEqual(input);
    expect(spawn).toHaveBeenCalledWith('bash', ['-c', 'static script'], {
      cwd: '/workspace',
      env: {},
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: false,
    });
  });

  it('counts stdout bytes, kills oversized output and never exposes the payload in the error', async () => {
    const { child, runtime } = host();
    const result = runWorkflowScript(runtime, request({ maxOutputBytes: 4 }));
    child.stdout.write('"雪"');
    await expect(result).rejects.toThrow('output exceeded its byte limit');
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  });

  it('cancels a running process and does not spawn when already cancelled', async () => {
    const { child, spawn, runtime } = host();
    const controller = new AbortController();
    const result = runWorkflowScript(runtime, request({ signal: controller.signal }));
    controller.abort();
    await expect(result).rejects.toThrow('cancelled');
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    await expect(runWorkflowScript(runtime, request({ signal: controller.signal }))).rejects.toThrow();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('kills on its own timeout', async () => {
    const timeoutMs = 10;
    vi.useFakeTimers();
    try {
      const { child, runtime } = host();
      const result = runWorkflowScript(runtime, request({ timeoutMs }));
      const rejected = expect(result).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(timeoutMs);
      await rejected;
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects malformed output and nonzero exit without putting diagnostics in errors', async () => {
    const malformed = host();
    const first = runWorkflowScript(malformed.runtime, request());
    malformed.child.stdout.write('not json');
    malformed.child.emit('close', 0);
    await expect(first).rejects.toThrow('one JSON value');
    const failed = host();
    const second = runWorkflowScript(failed.runtime, request());
    failed.child.stderr.write('secret');
    failed.child.emit('close', 2);
    await expect(second).rejects.toThrow(/^Workflow script failed with exit code 2\.$/);
  });

  it('sanitizes spawn and termination errors', async () => {
    const failed = host();
    failed.spawn.mockImplementationOnce(() => {
      throw new Error('private command detail');
    });
    await expect(runWorkflowScript(failed.runtime, request())).rejects.toThrow(/^Workflow script could not start\.$/);
    const running = host();
    running.child.kill.mockImplementationOnce(() => {
      throw new Error('private termination detail');
    });
    const controller = new AbortController();
    const result = runWorkflowScript(running.runtime, request({ signal: controller.signal }));
    controller.abort();
    await expect(result).rejects.toThrow(/^Workflow script was cancelled\. Process termination failed\.$/);
  });

  it.each([0, 2])('validates the result after a script closes stdin (exit %s)', async (exitCode) => {
    const { child, runtime } = host();
    const result = runWorkflowScript(runtime, request());
    child.stdin.emit('error', Object.assign(new Error('closed stdin'), { code: 'EPIPE' }));
    child.stdout.write('{}');
    child.emit('close', exitCode);
    if (exitCode === 0) await expect(result).resolves.toMatchObject({ exitCode: 0, output: {} });
    else await expect(result).rejects.toThrow('exit code 2');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('terminates on pipe failures without leaking their diagnostics', async () => {
    for (const stream of ['stdin', 'stdout', 'stderr'] as const) {
      const { child, runtime } = host();
      const result = runWorkflowScript(runtime, request());
      child[stream].emit('error', new Error('private pipe detail'));
      await expect(result).rejects.toThrow(/^Workflow script .*(input|stream failed)\.$/);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    }
    const { child, runtime } = host();
    vi.spyOn(child.stdin, 'end').mockImplementationOnce(() => {
      throw new Error('private pipe detail');
    });
    await expect(runWorkflowScript(runtime, request())).rejects.toThrow('could not receive its input');
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  });

  it('rejects invalid or oversized input and limits before spawning', async () => {
    const { spawn, runtime } = host();
    await expect(runWorkflowScript(runtime, request({ input: { invalid: Number.NaN } }))).rejects.toThrow(
      'bounded JSON',
    );
    await expect(runWorkflowScript(runtime, request({ input: '雪', maxInputBytes: 4 }))).rejects.toThrow(
      'bounded JSON',
    );
    await expect(runWorkflowScript(runtime, request({ maxOutputBytes: 0 }))).rejects.toThrow('byte limit');
    await expect(runWorkflowScript(runtime, request({ timeoutMs: 0 }))).rejects.toThrow('timeout');
    await expect(runWorkflowScript(runtime, request({ command: '' }))).rejects.toThrow('static command');
    await expect(runWorkflowScript(runtime, request({ args: ['bad\0argument'] }))).rejects.toThrow('static command');
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('runWorkflowScriptEffect (TestClock)', () => {
  it('sends SIGTERM on timeout, waits PROCESS_GROUP_GRACE_MS, then sends SIGKILL', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const f = host();
          const signal = vi.fn();
          Object.assign(f.child, { pid: 4242 });
          const runtime = { workflowHost: { ...f.runtime.workflowHost, platform: 'darwin', signal } };

          const fiber = yield* Effect.forkChild(
            Effect.exit(
              Effect.provideService(runWorkflowScriptEffect(runtime, request({ timeoutMs: 25 })), Clock.Clock, clock),
            ),
          );

          yield* clock.adjust(25);
          expect(signal.mock.calls).toEqual([[-4242, 'SIGTERM']]);

          yield* clock.adjust(PROCESS_GROUP_GRACE_MS - 1);
          expect(signal.mock.calls).toEqual([[-4242, 'SIGTERM']]);

          yield* clock.adjust(1);
          expect(signal.mock.calls).toEqual([
            [-4242, 'SIGTERM'],
            [-4242, 'SIGKILL'],
          ]);

          const exit = yield* Fiber.join(fiber);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(String(exit.cause)).toContain('Workflow script timed out.');
          }
        }),
      ),
    );
  });

  it('reaps POSIX process group uninterruptibly on outer fiber interruption', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const f = host();
          const signal = vi.fn();
          Object.assign(f.child, { pid: 4343 });
          const runtime = { workflowHost: { ...f.runtime.workflowHost, platform: 'darwin', signal } };

          const fiber = yield* Effect.forkChild(
            Effect.provideService(runWorkflowScriptEffect(runtime, request({ timeoutMs: 10_000 })), Clock.Clock, clock),
          );

          yield* clock.adjust(0);
          const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(fiber));
          yield* clock.adjust(0);
          expect(signal.mock.calls).toEqual([[-4343, 'SIGTERM']]);

          yield* clock.adjust(PROCESS_GROUP_GRACE_MS);
          expect(signal.mock.calls).toEqual([
            [-4343, 'SIGTERM'],
            [-4343, 'SIGKILL'],
          ]);

          yield* Fiber.join(interruptFiber);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit)).toBe(true);
        }),
      ),
    );
  });

  it('escalates to SIGKILL after PROCESS_GROUP_GRACE_MS when exit fires before close', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const f = host();
          const signal = vi.fn();
          Object.assign(f.child, { pid: 4444 });
          const runtime = { workflowHost: { ...f.runtime.workflowHost, platform: 'darwin', signal } };

          const fiber = yield* Effect.forkChild(
            Effect.provideService(runWorkflowScriptEffect(runtime, request({ timeoutMs: 10_000 })), Clock.Clock, clock),
          );

          yield* clock.adjust(0);
          f.child.stdout.write('{}');
          f.child.emit('exit', 0);
          yield* clock.adjust(0);
          expect(signal.mock.calls).toEqual([[-4444, 'SIGTERM']]);

          yield* clock.adjust(PROCESS_GROUP_GRACE_MS);
          expect(signal.mock.calls).toEqual([
            [-4444, 'SIGTERM'],
            [-4444, 'SIGKILL'],
          ]);

          f.child.emit('close', 0);
          const result = yield* Fiber.join(fiber);
          expect(result).toMatchObject({ exitCode: 0, output: {} });
        }),
      ),
    );
  });
});
