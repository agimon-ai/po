import { Effect, Logger } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createIosRecorder } from '../../../src/services/iosRecorder';
import type { RecorderProcess } from '../../../src/services/iosRecorder/type';

/** A recorder process that exits on SIGINT unless told to hang, or exits on its own when `exit` is called. */
function fakeProcess(options: { hangOnInterrupt?: boolean } = {}) {
  let exit!: (outcome: { code: number | null; stderr: string }) => void;
  const exited = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    exit = resolve;
  });
  const signals: string[] = [];
  const child: RecorderProcess = {
    exited,
    interrupt: () => {
      signals.push('INT');
      if (!options.hangOnInterrupt) exit({ code: 0, stderr: '' });
    },
    kill: () => {
      signals.push('KILL');
      exit({ code: null, stderr: '' });
    },
  };
  return { child, signals, exit };
}

function setup(
  processes: ReturnType<typeof fakeProcess>[],
  options: {
    onWarning?: (message: unknown) => void;
    runExit?: typeof Effect.runPromiseExit;
  } = {},
) {
  const argvs: (readonly string[])[] = [];
  const loggers = new Set([Logger.make(({ message }) => options.onWarning?.(message))]);
  const defaultRunExit: typeof Effect.runPromiseExit = (program, runOptions) =>
    Effect.runPromiseExit(Effect.provideService(program, Logger.CurrentLoggers, loggers), runOptions);
  let clock = 1000;
  const recorder = createIosRecorder({
    invocation: { runExit: options.runExit ?? defaultRunExit },
    spawn: (argv) => {
      argvs.push(argv);
      return processes[argvs.length - 1]!.child;
    },
    deviceSet: '/sets/po',
    helperBinary: async () => '/bin/helper',
    deviceName: async (udid) => `${udid} name`,
    now: () => (clock += 500),
    earlyExitMs: 1,
    finalizeMs: 10,
  });
  return { recorder, argvs };
}

const START = { udid: 'UDID-1', kind: 'simulator' as const, filePath: '/r/a.mp4', maxSeconds: 60 };

afterEach(() => {
  vi.useRealTimers();
});

describe('createIosRecorder', () => {
  it('records simulators with simctl and phones with the USB helper, stopping with SIGINT', async () => {
    const sim = fakeProcess();
    const phone = fakeProcess();
    const { recorder, argvs } = setup([sim, phone]);
    await recorder.start(START);
    await recorder.start({ ...START, udid: 'PHONE-1', kind: 'device', filePath: '/r/b.mov', maxSeconds: 30 });
    expect(argvs).toEqual([
      ['xcrun', 'simctl', '--set', '/sets/po', 'io', 'UDID-1', 'recordVideo', '--codec=h264', '/r/a.mp4'],
      ['/bin/helper', 'record-screen', 'PHONE-1 name', '/r/b.mov', '30'],
    ]);
    expect(await recorder.stop('UDID-1')).toEqual({ filePath: '/r/a.mp4', durationMs: 1000 });
    expect(sim.signals).toEqual(['INT']);
    expect(await recorder.stop('UDID-1')).toBeUndefined();
    await recorder.dispose();
    expect(phone.signals).toEqual(['INT']);
  });

  it('refuses a second recording on the same device', async () => {
    const { recorder } = setup([fakeProcess(), fakeProcess()]);
    await recorder.start(START);
    await expect(recorder.start(START)).rejects.toThrow(/IOS_INVALID_ARGUMENT: This device is already recording/u);
  });

  it('reports a recorder that exits right away with its last stderr line, and frees the device', async () => {
    const failing = fakeProcess();
    failing.exit({ code: 1, stderr: 'warming up\nDevice is locked\n' });
    const { recorder } = setup([failing, fakeProcess()]);
    await expect(recorder.start(START)).rejects.toThrow(
      /IOS_COMMAND_FAILED: Recording did not start \(exit 1\): Device is locked/u,
    );
    await expect(recorder.start(START)).resolves.toBeUndefined();
  });

  it('reports the ERROR line rather than its trailing detail lines', async () => {
    const failing = fakeProcess();
    failing.exit({
      code: 1,
      stderr:
        'ERROR: The capability “Screen Recording” is not supported by this device. (com.apple.dt.CoreDeviceError error 1001 (0x3E9))\n       CapabilityName = Screen Recording\n       DeviceIdentifier = 758DFCCC\n',
    });
    const { recorder } = setup([failing]);
    await expect(recorder.start(START)).rejects.toThrow(
      /Recording did not start \(exit 1\): The capability “Screen Recording” is not supported by this device\./u,
    );
  });

  it('hands back the failure of a recorder that errored after it started', async () => {
    const phone = fakeProcess({ hangOnInterrupt: true });
    const { recorder } = setup([phone]);
    await recorder.start({ ...START, kind: 'device' });
    phone.exit({ code: 1, stderr: 'ERROR: macOS denied Camera access.\n' });
    expect(await recorder.stop('UDID-1')).toEqual({
      filePath: '/r/a.mp4',
      durationMs: 500,
      failure: 'macOS denied Camera access.',
    });
  });

  it('kills a recorder that ignores SIGINT and says the file did not finalize', async () => {
    const stuck = fakeProcess({ hangOnInterrupt: true });
    const { recorder } = setup([stuck]);
    await recorder.start(START);
    await expect(recorder.stop('UDID-1')).rejects.toThrow(
      /IOS_COMMAND_FAILED: The recording did not finalize within 10ms/u,
    );
    expect(stuck.signals).toEqual(['INT', 'KILL']);
    expect(await recorder.stop('UDID-1')).toBeUndefined();
  });

  it('shares auto-stop, disposal and stop until exit is observed after SIGKILL', async () => {
    vi.useFakeTimers();
    const stuck = fakeProcess({ hangOnInterrupt: true });
    const kill = vi.spyOn(stuck.child, 'kill').mockImplementation(() => {});
    const { recorder } = setup([stuck]);
    const started = recorder.start({ ...START, maxSeconds: 1 });
    await vi.advanceTimersByTimeAsync(1);
    await started;
    await vi.advanceTimersByTimeAsync(1000);
    expect(stuck.signals).toEqual(['INT']);
    const disposing = recorder.dispose();
    expect(recorder.dispose()).toBe(disposing);
    const disposed = vi.fn();
    void disposing.then(disposed);
    const stopped = expect(recorder.stop(START.udid)).rejects.toThrow('did not finalize');
    await vi.advanceTimersByTimeAsync(9);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(disposed).not.toHaveBeenCalled();
    stuck.exit({ code: null, stderr: '' });
    await Promise.all([stopped, disposing]);
    expect(stuck.signals).toEqual(['INT']);
  });

  it('cancels the auto-stop deadline on early disposal without leaving a timer', async () => {
    vi.useFakeTimers();
    const sim = fakeProcess();
    const { recorder } = setup([sim]);
    const starting = recorder.start(START);
    await vi.advanceTimersByTimeAsync(1);
    await starting;
    await recorder.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(sim.signals).toEqual(['INT']);
  });

  it('does not spawn a phone recorder after disposal during helper lookup', async () => {
    const { recorder, argvs } = setup([fakeProcess()]);
    const starting = recorder.start({ ...START, kind: 'device' });
    await recorder.dispose();
    await expect(starting).rejects.toThrow('shut down');
    expect(argvs).toEqual([]);
  });

  it('finishes on its own after maxSeconds and hands the file to the next stop', async () => {
    const sim = fakeProcess();
    const { recorder } = setup([sim]);
    vi.useFakeTimers();
    const started = recorder.start({ ...START, maxSeconds: 2 });
    await vi.advanceTimersByTimeAsync(1);
    await started;
    await vi.advanceTimersByTimeAsync(2000);
    expect(sim.signals).toEqual(['INT']);
    expect(await recorder.stop('UDID-1')).toEqual({ filePath: '/r/a.mp4', durationMs: 500 });
    expect(sim.signals).toEqual(['INT']);
  });

  it('logs finalization failure via admitted logging after start fails, frees the device, and rethrows the start error', async () => {
    const stuck = fakeProcess({ hangOnInterrupt: true });
    const warnings: unknown[] = [];
    const startupError = new Error('host stopped admitting effects');
    const runExit: typeof Effect.runPromiseExit = (program, runOptions) => {
      if (warnings.length === 0 && runOptions === undefined) {
        return Effect.runPromiseExit(
          Effect.provideService(
            program,
            Logger.CurrentLoggers,
            new Set([Logger.make(({ message }) => warnings.push(message))]),
          ),
        );
      }
      return Promise.reject(startupError);
    };
    const { recorder } = setup([stuck, fakeProcess()], { runExit });
    await expect(recorder.start(START)).rejects.toBe(startupError);
    expect(stuck.signals).toEqual(['INT', 'KILL']);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0])).toContain('Failed to finalize iOS recording after start failed');
    expect(String(warnings[0])).toContain('did not finalize');
  });

  it('preserves teardown when admitted logging rejects after start fails', async () => {
    const stuck = fakeProcess({ hangOnInterrupt: true });
    const startupError = new Error('host retired');
    const runExit: typeof Effect.runPromiseExit = () => Promise.reject(startupError);
    const { recorder } = setup([stuck], { runExit });
    await expect(recorder.start(START)).rejects.toBe(startupError);
    expect(stuck.signals).toEqual(['INT', 'KILL']);
    expect(await recorder.stop(START.udid)).toBeUndefined();
  });

  it('logs finalization failure via admitted logging on auto-stop while preserving disposal', async () => {
    vi.useFakeTimers();
    const stuck = fakeProcess({ hangOnInterrupt: true });
    const warnings: unknown[] = [];
    const { recorder } = setup([stuck], { onWarning: (message) => warnings.push(message) });
    const started = recorder.start({ ...START, maxSeconds: 1 });
    await vi.advanceTimersByTimeAsync(1);
    await started;
    await vi.advanceTimersByTimeAsync(1000);
    expect(stuck.signals).toEqual(['INT']);
    await vi.advanceTimersByTimeAsync(10);
    expect(stuck.signals).toEqual(['INT', 'KILL']);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0])).toContain('Failed to finalize iOS recording on auto-stop');
    expect(String(warnings[0])).toContain('did not finalize');
    await expect(recorder.dispose()).resolves.toBeUndefined();
  });
});
