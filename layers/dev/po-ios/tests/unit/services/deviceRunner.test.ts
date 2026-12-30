import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { HELPER_MAX_LINE_CHARS } from '../../../src/constants/ios';
import { createDeviceRunner } from '../../../src/services/deviceRunner';
import type { DeviceRunnerOptions } from '../../../src/services/deviceRunner/type';
import type { CommandOptions, CommandResult } from '../../../src/services/simctl/type';
import type { LineProcess } from '../../../src/services/simHelper/type';

const observation = { screen: { width: 390, height: 844 }, elements: [], truncated: false };
const diagnostics =
  'po-runner: addresses lo0=127.0.0.1 en0=192.168.1.3 en7=169.254.187.40\rpo-runner: listener ready\r';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(overrides: Partial<DeviceRunnerOptions> = {}) {
  const lines: ((line: string) => void)[] = [];
  const exits: ((code: number | null) => void)[] = [];
  const writes: string[] = [];
  const requests: { op: string; params: Record<string, unknown> }[] = [];
  let stopped = false;
  let replies = true;
  let finish: ((result: CommandResult) => void) | undefined;
  const socket: LineProcess = {
    write(line) {
      writes.push(line);
      if (!line.startsWith('{')) return;
      const request = JSON.parse(line) as { id: number; op: string; params: Record<string, unknown> };
      requests.push(request);
      if (!replies) return;
      const result =
        request.op === 'probe' ? { protocolVersion: 2, missing: [] } : request.op === 'observe' ? observation : {};
      queueMicrotask(() => lines.forEach((listener) => listener(JSON.stringify({ id: request.id, ok: true, result }))));
    },
    onLine: (listener) => {
      lines.push(listener);
    },
    onExit: (listener) => {
      exits.push(listener);
    },
    kill: vi.fn(async () => {
      if (!stopped) {
        stopped = true;
        exits.forEach((listener) => listener(0));
      }
    }),
  };
  const run = vi.fn(async (argv: readonly string[], options?: CommandOptions): Promise<CommandResult> => {
    if (argv.includes('build-for-testing')) return { exitCode: 0, stdout: '', stderr: '' };
    return new Promise((resolve) => {
      finish = resolve;
      options?.signal?.addEventListener('abort', () => resolve({ exitCode: 1, stdout: '', stderr: '' }), {
        once: true,
      });
    });
  });
  const uninstall = vi.fn(async () => undefined);
  const connect = vi.fn(async () => {
    stopped = false;
    replies = true;
    return socket;
  });
  const files = {
    createDir: vi.fn(async () => undefined),
    list: vi.fn(async () => ['PoRunner_iphoneos27.1-arm64.xctestrun']),
  };
  const readStatus = vi.fn(async () => diagnostics);
  const runner = createDeviceRunner({
    invocation: { runExit: Effect.runPromiseExit },
    run,
    files,
    developmentTeam: 'TEAM123',
    sourceDirectory: '/native/device-runner',
    cacheRoot: '/cache',
    developerDir: async () => '/Xcode',
    connect,
    uninstall,
    readStatus,
    pollMs: 1,
    startupTimeoutMs: 1000,
    ...overrides,
  });
  return {
    runner,
    run,
    files,
    uninstall,
    connect,
    readStatus,
    socket,
    requests,
    writes,
    exit: () => finish?.({ exitCode: 1, stdout: '', stderr: '' }),
    silence: () => {
      replies = false;
    },
  };
}

describe('deviceRunner', () => {
  it('requires a configured development team before touching host files or processes', async () => {
    const { runner, run, files, uninstall } = setup({ developmentTeam: undefined });
    await expect(runner.get('phone')).rejects.toThrow('ios.device.developmentTeam');
    expect(run).not.toHaveBeenCalled();
    expect(files.createDir).not.toHaveBeenCalled();
    expect(uninstall).not.toHaveBeenCalled();
  });

  it('builds signed sources, discovers CR-separated xcresult diagnostics and authenticates before probe', async () => {
    const { runner, run, connect, writes, readStatus } = setup();
    const first = runner.get('phone');
    expect(runner.get('phone')).toBe(first);
    const helper = await first;
    expect(await helper.probe()).toEqual({ protocolVersion: 2, missing: [] });
    expect(run.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([
        'build-for-testing',
        '/native/device-runner/PoRunner.xcodeproj',
        'DEVELOPMENT_TEAM=TEAM123',
        'PRODUCT_BUNDLE_IDENTIFIER=ai.agimon.po.iosrunner.TEAM123',
        '-allowProvisioningUpdates',
      ]),
    );
    expect(readStatus).toHaveBeenCalledWith(expect.stringMatching(/\/run\.xcresult$/));
    expect(connect).toHaveBeenCalledWith({ host: '169.254.187.40', port: 47100, signal: expect.any(AbortSignal) });
    expect(writes[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(run.mock.calls[1]?.[0]).toContain(`TEST_RUNNER_PO_RUNNER_TOKEN=${writes[0]}`);
    expect(run.mock.calls[1]?.[0]).toContain('TEST_RUNNER_PO_RUNNER_PORT=47100');
    expect(run.mock.calls[1]?.[0]).toContain('-xctestrun');
    expect(run.mock.calls[1]?.[0]).not.toContain('-project');
    expect(run.mock.calls[1]?.[0]).toContainEqual(expect.stringMatching(/Build\/Products\/PoRunner_.*\.xctestrun$/u));
    expect(JSON.parse(writes[1] ?? '{}')).toMatchObject({ op: 'probe' });
    await runner.dispose();
  });

  it('sends launched apps with observe and act, reading no tree before direct input', async () => {
    const { runner, requests } = setup();
    runner.trackLaunched('phone', 'com.example.old');
    runner.trackLaunched('phone', 'com.example.new');
    const helper = await runner.get('phone');
    await helper.act('phone', { kind: 'type', text: 'hello' });
    expect(requests.slice(-2).map((request) => request.op)).toEqual(['probe', 'act']);
    expect(requests.at(-1)?.params).toMatchObject({ bundleIds: ['com.example.old', 'com.example.new'] });
    await helper.observe('phone', { maxDepth: 4 });
    expect(requests.at(-1)?.params).toEqual({
      maxDepth: 4,
      maxReplyBytes: HELPER_MAX_LINE_CHARS,
      bundleIds: ['com.example.old', 'com.example.new'],
    });
    await runner.dispose();
  });

  it('stops the process and uninstalls the signed runner on forget and dispose', async () => {
    const { runner, uninstall, socket, run } = setup();
    await runner.get('phone');
    await runner.forget('phone');
    expect(socket.kill).toHaveBeenCalled();
    expect(run.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(uninstall).toHaveBeenCalledExactlyOnceWith('phone', 'ai.agimon.po.iosrunner.TEAM123.xctrunner');
    await runner.dispose();
    await expect(runner.get('phone')).rejects.toThrow('shut down');
    expect(uninstall).toHaveBeenCalledTimes(1);
  });

  it('shares shutdown and waits for xcodebuild exit before uninstalling', async () => {
    const exit = deferred<CommandResult>();
    const aborted = deferred<void>();
    const { runner, uninstall, socket } = setup({
      run: async (argv, options) => {
        if (argv.includes('build-for-testing')) return { exitCode: 0, stdout: '', stderr: '' };
        options?.signal?.addEventListener('abort', () => aborted.resolve());
        return exit.promise;
      },
    });
    await runner.get('phone');
    const releasing = runner.forget('phone');
    const disposing = runner.dispose();
    await aborted.promise;
    expect(uninstall).not.toHaveBeenCalled();
    exit.resolve({ exitCode: 1, stdout: '', stderr: '' });
    await Promise.all([releasing, disposing]);
    expect(socket.kill).toHaveBeenCalledTimes(1);
    expect(uninstall).toHaveBeenCalledTimes(1);
  });

  it('only the first caller owns startup cancellation, including during file discovery', async () => {
    const listing = deferred<readonly string[]>();
    const entered = deferred<void>();
    const { runner, run } = setup({
      files: {
        createDir: async () => {},
        list: () => {
          entered.resolve();
          return listing.promise;
        },
      },
    });
    const owner = new AbortController();
    const other = new AbortController();
    const first = runner.get('phone', owner.signal);
    expect(runner.get('phone', other.signal)).toBe(first);
    other.abort();
    await entered.promise;
    owner.abort(new Error('cancelled by owner'));
    listing.resolve(['test.xctestrun']);
    await expect(first).rejects.toThrow('cancelled by owner');
    expect(run).toHaveBeenCalledTimes(1);
    await runner.dispose();
  });

  it('cleans up failed connection startup and permits a later attempt', async () => {
    const connect = vi.fn(async (): Promise<LineProcess> => {
      throw new Error('unreachable');
    });
    const { runner, uninstall, run } = setup({ connect });
    await expect(runner.get('phone')).rejects.toThrow('unreachable');
    expect(uninstall).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await expect(runner.get('phone')).rejects.toThrow('unreachable');
    expect(uninstall).toHaveBeenCalledTimes(2);
  });

  it('does not connect to a non-link-local address or before readiness, and cancels startup cleanly', async () => {
    const controller = new AbortController();
    const { runner, connect, uninstall } = setup({
      readStatus: async () => 'po-runner: addresses en0=192.168.1.3\rpo-runner: listener ready\r',
    });
    const starting = runner.get('phone', controller.signal);
    const rejected = expect(starting).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(uninstall).not.toHaveBeenCalled());
    controller.abort(new Error('cancelled'));
    await rejected;
    expect(connect).not.toHaveBeenCalled();
    await runner.dispose();
  });

  it('times out and removes an installed runner even with no stdout or diagnostics', async () => {
    const { runner, uninstall, connect } = setup({ readStatus: async () => '', startupTimeoutMs: 20 });
    await expect(runner.get('phone')).rejects.toThrow('timed out');
    expect(connect).not.toHaveBeenCalled();
    expect(uninstall).toHaveBeenCalledTimes(1);
  });

  it('stops and uninstalls after a request timeout, then starts a fresh runner on get', async () => {
    const { runner, uninstall, run, silence } = setup({ startupTimeoutMs: 30 });
    const helper = await runner.get('phone');
    silence();
    await expect(helper.observe('phone', {})).rejects.toThrow();
    await vi.waitFor(() => expect(uninstall).toHaveBeenCalledTimes(1));
    const replacement = await runner.get('phone');
    expect(replacement).not.toBe(helper);
    expect(run.mock.calls.filter(([argv]) => argv.includes('build-for-testing'))).toHaveLength(2);
    await runner.dispose();
    expect(uninstall).toHaveBeenCalledTimes(2);
  });

  it('cleans up an unexpected socket disconnect without waiting for another request', async () => {
    const { runner, socket, uninstall, run } = setup();
    await runner.get('phone');
    await socket.kill();
    await vi.waitFor(() => expect(uninstall).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await runner.dispose();
  });

  it('retains failed uninstall state, refuses controls and retries on explicit forget', async () => {
    const uninstall = vi.fn(async (): Promise<void> => {
      throw new Error('device disconnected');
    });
    const { runner, run } = setup({ uninstall });
    await runner.get('phone');
    await expect(runner.forget('phone')).rejects.toThrow('device disconnected');
    await expect(runner.get('phone')).rejects.toThrow('device disconnected');
    expect(run).toHaveBeenCalledTimes(2);
    expect(uninstall).toHaveBeenCalledTimes(1);
    uninstall.mockResolvedValueOnce(undefined);
    await runner.forget('phone');
    expect(uninstall).toHaveBeenCalledTimes(2);
    await runner.dispose();
  });

  it('preserves background cleanup failures for the next explicit call', async () => {
    const uninstall = vi.fn(async (): Promise<void> => {
      throw new Error('uninstall failed');
    });
    const { runner, socket } = setup({ uninstall });
    await runner.get('phone');
    await socket.kill();
    await vi.waitFor(() => expect(uninstall).toHaveBeenCalledTimes(1));
    await expect(runner.get('phone')).rejects.toThrow('uninstall failed');
    uninstall.mockResolvedValueOnce(undefined);
    await runner.dispose();
    expect(uninstall).toHaveBeenCalledTimes(2);
  });

  it('uninstalls if xcodebuild exits before readiness', async () => {
    const { runner, uninstall, exit } = setup({ readStatus: async () => '' });
    const starting = runner.get('phone');
    const rejected = expect(starting).rejects.toThrow('exited before');
    await vi.waitFor(() => {
      exit();
      expect(uninstall).toHaveBeenCalled();
    });
    await rejected;
    await runner.dispose();
  });
});
