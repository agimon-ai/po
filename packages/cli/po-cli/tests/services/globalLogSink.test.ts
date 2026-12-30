import { resolveLogSinkPort } from '@agimon-ai/po-logsink';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { ensureGlobalLogSink } from '../../src/builders/server/logSink';
vi.mock('../../src/bin/hostBootstrap', async (original) => {
  const actual = await original<typeof import('../../src/bin/hostBootstrap')>();
  return { ...actual, cliHost: { ...actual.cliHost, runExecutable: vi.fn() } };
});
vi.mock('@agimon-ai/po-logsink', () => ({ resolveLogSinkPort: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

const env = { HOME: '/home/test', LOG_SINK_INSTANCE: 'global' };
const endpoint = { port: 4132, host: '127.0.0.1', endpoint: 'http://127.0.0.1:4132' };

function completeStart(error: Error | null = null): void {
  if (error) vi.mocked(cliHost.runExecutable).mockRejectedValue(error);
  else vi.mocked(cliHost.runExecutable).mockResolvedValue({ stdout: '', stderr: '' });
}

describe('global log sink startup', () => {
  it('attaches to a healthy global daemon without starting or stopping it', async () => {
    const notice = vi.fn();
    vi.mocked(resolveLogSinkPort).mockResolvedValue(endpoint);

    expect(await ensureGlobalLogSink({ cwd: '/external/worktree/subdir', env, notice })).toBe(endpoint.endpoint);

    expect(resolveLogSinkPort).toHaveBeenCalledWith({ env, healthCheck: true });
    expect(cliHost.runExecutable).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  it('runs the published CLI in HTTP-only global mode and waits for health', async () => {
    const notice = vi.fn();
    vi.mocked(resolveLogSinkPort).mockResolvedValueOnce(undefined).mockResolvedValue(endpoint);
    completeStart();

    expect(await ensureGlobalLogSink({ cwd: '/external/worktree/subdir', env, notice })).toBe(endpoint.endpoint);

    expect(cliHost.runExecutable).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringMatching(/po-logsink\/dist\/cli\.mjs$/u), 'start', '--global', '--http-only'],
      expect.objectContaining({ cwd: '/external/worktree/subdir', env, timeout: expect.any(Number) }),
    );
    const launchOptions = vi.mocked(cliHost.runExecutable).mock.calls[0]?.[2] as { timeout: number };
    expect(launchOptions.timeout).toBeGreaterThan(25_000);
    expect(launchOptions.timeout).toBeLessThanOrEqual(26_000);
    expect(resolveLogSinkPort).toHaveBeenCalledTimes(2);
    expect(notice).not.toHaveBeenCalled();
  });

  it('reports a failed launch without choosing a workspace-local daemon', async () => {
    vi.useFakeTimers();
    const notice = vi.fn();
    vi.mocked(resolveLogSinkPort).mockResolvedValue(undefined);
    completeStart(
      Object.assign(new Error(`secret stderr ${'x'.repeat(10_000)}`), {
        code: 'ETIMEDOUT',
        signal: 'SIGTERM',
        killed: true,
      }),
    );

    const startup = ensureGlobalLogSink({ cwd: '/external/worktree/subdir', env, notice });
    await vi.advanceTimersByTimeAsync(5_000);
    await startup;

    expect(resolveLogSinkPort).toHaveBeenCalledWith({ env, healthCheck: true });
    expect(notice).toHaveBeenCalledWith(
      'Global log sink unavailable: launcher failed (code=ETIMEDOUT, signal=SIGTERM, killed=true). Telemetry remains nonfatal.',
    );
  });
  it('allows a slow valid collector launch to finish beyond the old five-second timeout', async () => {
    vi.useFakeTimers();
    const notice = vi.fn();
    vi.mocked(resolveLogSinkPort).mockResolvedValueOnce(undefined).mockResolvedValue(endpoint);
    vi.mocked(cliHost.runExecutable).mockImplementationOnce(async () => {
      await cliHost.sleep(6_000);
      return { stdout: '', stderr: '' };
    });
    const startup = ensureGlobalLogSink({ cwd: '/external/worktree/subdir', env, notice });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(vi.mocked(cliHost.runExecutable).mock.calls[0]?.[2].timeout).toBeGreaterThan(6_000);
    await startup;
    expect(notice).not.toHaveBeenCalled();
  });
});

it('keeps rejected post-launch registry probes nonfatal and private', async () => {
  vi.mocked(resolveLogSinkPort).mockResolvedValueOnce(undefined).mockRejectedValue(new Error('private probe'));
  completeStart();
  const notice = vi.fn();
  expect(await ensureGlobalLogSink({ cwd: '/external/worktree/subdir', env, notice })).toBeUndefined();
  expect(notice.mock.calls).toEqual([
    ['Global log sink unavailable: registry discovery failed. Telemetry remains nonfatal.'],
  ]);
});
