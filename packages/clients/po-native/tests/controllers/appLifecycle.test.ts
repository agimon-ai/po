import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createAppLifecycle,
  startAppResume,
  startForegroundTimeout,
  type AppStateSource,
} from '../../src/app/controllers/appLifecycle';

function fakeAppState(currentState = 'active') {
  const listeners = new Map<string, Set<(state?: string) => void>>();
  const source = {
    currentState,
    addEventListener: vi.fn((type: string, listener: (state?: string) => void) => {
      const registered = listeners.get(type) ?? new Set();
      listeners.set(type, registered.add(listener));
      return { remove: () => void registered.delete(listener) };
    }),
  } satisfies AppStateSource;
  return {
    source,
    registered: () => [...listeners.values()].reduce((total, entries) => total + entries.size, 0),
    emit(type: 'change' | 'blur' | 'focus', state?: string) {
      if (state !== undefined) source.currentState = state;
      for (const listener of Array.from(listeners.get(type) ?? [])) listener(state);
    },
  };
}

function startResume(app = fakeAppState(), launchedInBackground = false) {
  const calls: string[] = [];
  const network = { listener: (_state: { isConnected?: boolean }) => {}, remove: vi.fn() };
  const renewGrants = vi.fn(async () => undefined);
  const resume = startAppResume({
    lifecycle: createAppLifecycle(app.source),
    launchedInBackground,
    onNetworkChange: (listener) => {
      network.listener = listener;
      return { remove: network.remove };
    },
    hosts: () => ({ retryDisconnectedComputers: () => void calls.push('retry') }),
    pauseReconnects: () => void calls.push('pause'),
    resumeReconnects: () => void calls.push('resume'),
    renewGrants,
    onInactive: () => void calls.push('inactive'),
    onActive: () => void calls.push('active'),
  });
  return { app, calls, network, renewGrants, resume };
}

afterEach(() => vi.restoreAllMocks());

describe('createAppLifecycle', () => {
  it('shares one native listener between every subscriber and removes it with the last', () => {
    const app = fakeAppState();
    const lifecycle = createAppLifecycle(app.source);
    expect(app.source.addEventListener).not.toHaveBeenCalled();
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = lifecycle.onChange(first);
    const stopSecond = lifecycle.onChange(second);
    expect(app.source.addEventListener).toHaveBeenCalledOnce();

    app.emit('change', 'background');
    expect(lifecycle.active()).toBe(false);
    expect(first).toHaveBeenCalledExactlyOnceWith(false);
    expect(second).toHaveBeenCalledExactlyOnceWith(false);

    stopFirst();
    stopFirst();
    expect(app.registered()).toBe(1);
    app.emit('change', 'active');
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenLastCalledWith(true);
    stopSecond();
    expect(app.registered()).toBe(0);

    lifecycle.onChange(first)();
    expect(app.source.addEventListener).toHaveBeenCalledTimes(2);
    expect(app.registered()).toBe(0);
  });

  it('skips a listener another one removed while the change was being delivered', () => {
    const app = fakeAppState();
    const lifecycle = createAppLifecycle(app.source);
    const removed = vi.fn();
    const stops: (() => void)[] = [];
    lifecycle.onChange(() => stops.forEach((stop) => stop()));
    stops.push(lifecycle.onChange(removed));
    app.emit('change', 'inactive');
    expect(removed).not.toHaveBeenCalled();
  });

  it('reports window focus apart from the app state', () => {
    const app = fakeAppState();
    const lifecycle = createAppLifecycle(app.source);
    const focus = vi.fn();
    const change = vi.fn();
    const stops = [lifecycle.onWindowFocus(focus), lifecycle.onChange(change)];
    app.emit('blur');
    app.emit('focus');
    expect(focus.mock.calls).toEqual([[false], [true]]);
    expect(change).not.toHaveBeenCalled();
    stops.forEach((stop) => stop());
    expect(app.registered()).toBe(0);
  });
});

describe('startForegroundTimeout', () => {
  afterEach(() => vi.useRealTimers());

  it('counts only foreground time, however long the phone was away', () => {
    vi.useFakeTimers();
    const app = fakeAppState();
    const expire = vi.fn();
    const timeout = startForegroundTimeout(60_000, expire, createAppLifecycle(app.source));
    vi.advanceTimersByTime(20_000);
    // iOS reports inactive on the way to the background; only the first one stops the count.
    app.emit('change', 'inactive');
    app.emit('change', 'background');
    vi.advanceTimersByTime(300_000);
    expect(timeout.remaining()).toBe(40_000);
    app.emit('change', 'active');
    app.emit('change', 'active');
    vi.advanceTimersByTime(39_999);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledOnce();
    expect(app.registered()).toBe(0);
  });

  it('waits for the first foreground, and stops for good', () => {
    vi.useFakeTimers();
    const app = fakeAppState('background');
    const expire = vi.fn();
    const timeout = startForegroundTimeout(1_000, expire, createAppLifecycle(app.source));
    vi.advanceTimersByTime(5_000);
    app.emit('change', 'active');
    vi.advanceTimersByTime(400);
    timeout.stop();
    expect(timeout.remaining()).toBe(600);
    app.emit('change', 'background');
    app.emit('change', 'active');
    vi.advanceTimersByTime(5_000);
    expect(expire).not.toHaveBeenCalled();
    expect(app.registered()).toBe(0);
  });
});

describe('startAppResume', () => {
  it('renews grants on open and on every return without letting a failure stop reconnects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { app, calls, renewGrants } = startResume();
    expect(renewGrants).toHaveBeenCalledOnce();
    expect(calls).toEqual([]);
    app.emit('change', 'background');
    expect(calls).toEqual(['inactive', 'pause']);
    expect(renewGrants).toHaveBeenCalledOnce();
    renewGrants.mockRejectedValueOnce(new Error('issuer unavailable'));
    app.emit('change', 'active');
    expect(calls).toEqual(['inactive', 'pause', 'resume', 'retry', 'active']);
    expect(renewGrants).toHaveBeenCalledTimes(2);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('Shared work permission renewal deferred:', 'issuer unavailable'),
    );
  });

  it('checks for disconnected computers when Po resumes or the network returns', () => {
    const { app, calls, network, resume } = startResume();
    app.emit('change', 'background');
    network.listener({ isConnected: false });
    network.listener({ isConnected: true });
    expect(calls).not.toContain('retry');
    app.emit('change', 'active');
    network.listener({ isConnected: true });
    expect(calls.filter((call) => call === 'retry')).toHaveLength(2);
    resume.stop();
    expect(app.registered()).toBe(0);
    expect(network.remove).toHaveBeenCalledOnce();
  });

  it('pauses reconnects at once when the app launched in the background', () => {
    expect(startResume(fakeAppState('background'), true).calls).toEqual(['pause']);
  });

  it('keeps one listener and one reconnect per return across 50 background cycles', () => {
    const { app, calls } = startResume();
    for (let cycle = 0; cycle < 50; cycle++) {
      app.emit('change', 'background');
      app.emit('change', 'active');
    }
    expect(app.registered()).toBe(1);
    expect(calls.filter((call) => call === 'resume')).toHaveLength(50);
    expect(calls.filter((call) => call === 'pause')).toHaveLength(50);
  });
});
