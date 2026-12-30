import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runGit } from '../../../src/services/gitCli/process';
import { executeGit, isHostGrantExpired, type GitHostCapabilities } from '../../../src/services/gitHostCapabilities';

function makeHostGrantExpired(): Error & { _tag: string } {
  return Object.assign(new Error('Service access expired.'), { _tag: 'HostGrantExpired' });
}

interface FakeChild {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  on: EventEmitter['on'];
  once: EventEmitter['once'];
  off: EventEmitter['off'];
  emit: EventEmitter['emit'];
  listenerCount: EventEmitter['listenerCount'];
}

function createFakeChild(active: () => boolean): FakeChild {
  const emitter = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const kill = vi.fn(() => {
    if (!active()) throw makeHostGrantExpired();
    return true;
  });
  return {
    stdout,
    stderr,
    kill,
    on: (event, listener) => emitter.on(event, (...args) => active() && listener(...args)),
    once: (event, listener) => emitter.once(event, (...args) => active() && listener(...args)),
    off: (event, listener) => emitter.off(event, listener),
    emit: (event, ...args) => emitter.emit(event, ...args),
    listenerCount: (event) => emitter.listenerCount(event),
  };
}

function createHost(child: FakeChild): Pick<GitHostCapabilities, 'hostRuntime'> {
  return {
    hostRuntime: {
      spawnExtendedProcess: vi.fn(() => child as never),
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('executeGit HostGrantExpired handling', () => {
  it('detects tagged HostGrantExpired errors', () => {
    expect(isHostGrantExpired(makeHostGrantExpired())).toBe(true);
    expect(isHostGrantExpired(new Error('other'))).toBe(false);
    expect(isHostGrantExpired(null)).toBe(false);
  });

  it('settles with HostGrantExpired instead of throwing when abort hits an expired grant', () => {
    vi.useFakeTimers();
    let active = true;
    const child = createFakeChild(() => active);
    const controller = new AbortController();
    const done = vi.fn();

    executeGit(
      createHost(child),
      ['status'],
      { cwd: '/repo', env: {}, timeout: 5_000, signal: controller.signal, maxBuffer: 1024 },
      done,
    );

    active = false;
    expect(() => controller.abort(new Error('cancelled'))).not.toThrow();

    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(done).toHaveBeenCalledTimes(1);
    expect(isHostGrantExpired(done.mock.calls[0]?.[0])).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // Subsequent events cannot double-settle.
    child.emit('close', 0, null);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('settles with HostGrantExpired when timeout fires after grant expiry', () => {
    vi.useFakeTimers();
    let active = true;
    const child = createFakeChild(() => active);
    const done = vi.fn();

    executeGit(createHost(child), ['status'], { cwd: '/repo', env: {}, timeout: 50, maxBuffer: 1024 }, done);

    active = false;
    expect(() => vi.advanceTimersByTime(50)).not.toThrow();

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(done).toHaveBeenCalledTimes(1);
    expect(isHostGrantExpired(done.mock.calls[0]?.[0])).toBe(true);
  });

  it('settles with HostGrantExpired when maxBuffer overflow hits an expired grant', () => {
    let active = true;
    const child = createFakeChild(() => active);
    const done = vi.fn();

    executeGit(createHost(child), ['log'], { cwd: '/repo', env: {}, timeout: 0, maxBuffer: 4 }, done);

    active = false;
    expect(() => child.stdout.emit('data', Buffer.from('0123456789'))).not.toThrow();

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(done).toHaveBeenCalledTimes(1);
    expect(isHostGrantExpired(done.mock.calls[0]?.[0])).toBe(true);
  });

  it('settles with HostGrantExpired and clears resources if listener registration expires', () => {
    vi.useFakeTimers();
    const child = createFakeChild(() => true);
    const expired = makeHostGrantExpired();
    child.once = () => {
      throw expired;
    };
    const controller = new AbortController();
    const done = vi.fn();

    expect(() =>
      executeGit(
        createHost(child),
        ['status'],
        { cwd: '/repo', env: {}, timeout: 5_000, signal: controller.signal, maxBuffer: 1024 },
        done,
      ),
    ).not.toThrow();

    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0]?.[0]).toBe(expired);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rethrows non-HostGrantExpired kill errors and waits for close when grant is active', () => {
    const child = createFakeChild(() => true);
    const boom = new Error('unexpected kill failure');
    child.kill.mockImplementationOnce(() => {
      throw boom;
    });
    const done = vi.fn();

    executeGit(createHost(child), ['status'], { cwd: '/repo', env: {}, timeout: 0, maxBuffer: 4 }, done);

    expect(() => child.stdout.emit('data', Buffer.from('0123456789'))).toThrow(boom);
    expect(done).not.toHaveBeenCalled();

    child.emit('close', null, 'SIGKILL');
    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0]?.[0]).toMatchObject({
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      killed: true,
      signal: 'SIGKILL',
    });
  });
});

describe('runGit HostGrantExpired handling', () => {
  it('propagates HostGrantExpired when spawnExtendedProcess throws after expiry', async () => {
    const expired = makeHostGrantExpired();
    const host: Pick<GitHostCapabilities, 'hostRuntime'> = {
      hostRuntime: {
        spawnExtendedProcess: vi.fn(() => {
          throw expired;
        }),
      },
    };

    await expect(runGit('/repo', ['status'], { timeout: 1_000, host })).rejects.toBe(expired);
  });

  it('propagates HostGrantExpired when timeout fires after grant expiry', async () => {
    vi.useFakeTimers();
    let active = true;
    const child = createFakeChild(() => active);

    const promise = runGit('/repo', ['status'], { timeout: 25, host: createHost(child) });
    const expectation = expect(promise).rejects.toMatchObject({ _tag: 'HostGrantExpired' });
    active = false;
    await vi.advanceTimersByTimeAsync(25);

    await expectation;
  });

  it('finishes abort teardown without hanging when the grant expired', async () => {
    let active = true;
    const child = createFakeChild(() => active);
    const controller = new AbortController();
    const reason = new Error('caller cancelled');

    const promise = runGit('/repo', ['status'], {
      timeout: 5_000,
      signal: controller.signal,
      host: createHost(child),
    });

    active = false;
    controller.abort(reason);

    await expect(promise).rejects.toBe(reason);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('preserves code 1 reporting for non-HostGrantExpired spawn errors', async () => {
    const host: Pick<GitHostCapabilities, 'hostRuntime'> = {
      hostRuntime: {
        spawnExtendedProcess: vi.fn(() => {
          throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
        }),
      },
    };

    await expect(runGit('/repo', ['status'], { timeout: 1_000, host })).resolves.toMatchObject({
      code: 1,
      timedOut: false,
      overflow: false,
    });
  });
});
