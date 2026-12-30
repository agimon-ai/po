import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runServer: vi.fn(),
  loadCliLocale: vi.fn(async () => undefined),
  superviseServer: vi.fn(),
  installProcessGuards: vi.fn<(options: { stop: (reason: 'crash') => Promise<unknown> }) => void>(),
}));
vi.mock('../../src/cli/server/run', () => ({ runServer: mocks.runServer }));
vi.mock('../../src/cli/locale', () => ({ loadCliLocale: mocks.loadCliLocale }));
vi.mock('../../src/cli/server/supervise', () => ({ superviseServer: mocks.superviseServer }));
vi.mock('../../src/bin/agentDirectory', () => ({
  prepareAgentDirectory: () => ({ initializeAgentDirectory: async () => undefined }),
}));
vi.mock('../../src/cli/server/processGuards', () => ({ installProcessGuards: mocks.installProcessGuards }));

let originalExitCode: typeof process.exitCode;
beforeEach(() => {
  originalExitCode = process.exitCode;
  vi.resetModules();
  vi.useFakeTimers();
  mocks.runServer.mockReset();
  mocks.loadCliLocale.mockClear();
  mocks.superviseServer.mockReset();
  mocks.installProcessGuards.mockReset();
  vi.stubEnv('PO_SERVER_SUPERVISED', '1');
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = originalExitCode;
});

describe('standalone server exit deadline', () => {
  it('propagates the fatal stop reason to the runtime abort signal', async () => {
    let runtimeSignal: AbortSignal | undefined;
    mocks.runServer.mockImplementation(
      (_args: readonly string[], signal: AbortSignal) =>
        new Promise<number>((resolve) => {
          runtimeSignal = signal;
          signal.addEventListener('abort', () => resolve(0), { once: true });
        }),
    );
    await import('../../src/bin/serve');
    await vi.dynamicImportSettled();
    await mocks.installProcessGuards.mock.calls[0]![0].stop('crash');
    expect(runtimeSignal?.aborted).toBe(true);
    expect(runtimeSignal?.reason).toBe('crash');
  });

  it('allows cleanup to finish before arming the final unreferenced deadline', async () => {
    let finish!: (code: number) => void;
    mocks.runServer.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    await import('../../src/bin/serve');
    await vi.dynamicImportSettled();
    expect(mocks.runServer).toHaveBeenCalled();
    expect(mocks.loadCliLocale).toHaveBeenCalledExactlyOnceWith(process.env);
    expect(mocks.loadCliLocale.mock.invocationCallOrder[0]).toBeLessThan(mocks.runServer.mock.invocationCallOrder[0]!);
    expect(mocks.superviseServer).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
    finish(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(process.exitCode).toBe(0);
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), 2_000);
    const timerIndex = timeout.mock.calls.findIndex((call) => call[1] === 2_000);
    const timer = timeout.mock.results[timerIndex]?.value as ReturnType<typeof setTimeout>;
    expect(timer.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('also bounds startup failure after reporting the error', async () => {
    mocks.runServer.mockRejectedValue(new Error('fixture startup failed'));
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await import('../../src/bin/serve');
    await vi.dynamicImportSettled();
    expect(stderr).toHaveBeenCalledWith('[po-server] fixture startup failed\n');
    expect(process.exitCode).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('direct server entry', () => {
  it('supervises an unowned launch instead of starting the runtime in the parent', async () => {
    vi.stubEnv('PO_SERVER_SUPERVISED', '');
    mocks.superviseServer.mockResolvedValue(7);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    await import('../../src/bin/serve');
    await vi.dynamicImportSettled();
    expect(mocks.superviseServer).toHaveBeenCalledWith({
      entry: process.argv[1],
      args: process.argv.slice(2),
      environment: process.env,
      notice: expect.any(Function),
    });
    expect(mocks.runServer).not.toHaveBeenCalled();
    expect(mocks.loadCliLocale).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(7);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(exit).toHaveBeenCalledWith(7);
  });
});
