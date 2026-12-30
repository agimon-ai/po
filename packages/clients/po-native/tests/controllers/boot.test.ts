import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOOT_HOLD_MS, createBoot, type BootOptions } from '../../src/app/controllers/boot';
import type { HostRuntimeState } from '../../src/app/hostRuntimes';
import { a, b, fakeHosts, settle } from './fakeHosts';

function start(overrides: Partial<BootOptions> = {}, hosts = fakeHosts()) {
  const onHydrated = vi.fn();
  const onFailure = vi.fn();
  const boot = createBoot({
    connection: hosts.connection,
    loadHosts: vi.fn(async () => [a, b]) as unknown as BootOptions['loadHosts'],
    loadCloudHosts: async () => [],
    restoreChoice: async () => undefined,
    namespace: () => 'paired',
    onHydrated,
    onFailure,
    ...overrides,
  });
  let running = () => false;
  const { stop } = boot.start((isRunning) => {
    running = isRunning;
    return hosts.manager;
  });
  return { ...hosts, boot, stop, onHydrated, onFailure, running: () => running() };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createBoot', () => {
  it('hydrates every host independently when a sibling fails', async () => {
    const hosts = fakeHosts();
    hosts.connect.mockImplementationOnce(async (host) => {
      hosts.fake.report([{ host, status: 'disconnected', error: 'A is offline' }]);
      throw new Error('A is offline');
    });
    const { boot, connection, connect, manager, onHydrated } = start({}, hosts);
    expect(boot.store.state).toEqual({ booted: false, trustLoaded: false, hydrated: false });
    await settle();
    expect(connect.mock.calls.map(([host]) => host.id)).toEqual([a.id, b.id]);
    expect(boot.store.state).toEqual({ booted: true, trustLoaded: true, hydrated: true });
    expect(connection.store.state).toMatchObject({ phase: 'ready', settingsError: 'A is offline' });
    expect(onHydrated).toHaveBeenCalledExactlyOnceWith(manager);
  });

  it('trusts known hosts while an unreachable one is still reconnecting', async () => {
    const hosts = fakeHosts();
    hosts.connect.mockImplementation((host) => {
      hosts.fake.report([...hosts.fake.states, { host, status: 'connecting' }]);
      return host.id === b.id ? new Promise(() => undefined) : Promise.resolve({});
    });
    const { boot, connection, onHydrated } = start({}, hosts);
    await settle();
    expect(boot.store.state).toEqual({ booted: true, trustLoaded: true, hydrated: false });
    expect(connection.hasHost(a.id)).toBe(true);
    expect(connection.hasHost(b.id)).toBe(true);
    expect(connection.store.state.phase).toBe('reconnecting');
    expect(onHydrated).not.toHaveBeenCalled();
  });

  it('waits for plugins from disk, but no longer than the boot hold', async () => {
    const hosts = fakeHosts();
    hosts.connect.mockImplementation(async (host) => {
      const runtime = { cached: new Promise(() => undefined) };
      hosts.fake.report([...hosts.fake.states, { host, status: 'connected', runtime } as unknown as HostRuntimeState]);
    });
    const { boot } = start({}, hosts);
    await settle();
    expect(boot.store.state).toMatchObject({ booted: false, hydrated: true });
    vi.advanceTimersByTime(BOOT_HOLD_MS - 1);
    expect(boot.store.state.booted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(boot.store.state.booted).toBe(true);
  });

  it('does not connect after it stops while secure storage is loading', async () => {
    let finish!: (hosts: unknown[]) => void;
    const loadHosts = (() => new Promise((resolve) => (finish = resolve))) as unknown as BootOptions['loadHosts'];
    const { boot, close, connect, connection, running, stop } = start({ loadHosts });
    expect(running()).toBe(true);
    stop();
    stop();
    expect(running()).toBe(false);
    finish([a, b]);
    await settle();
    vi.advanceTimersByTime(BOOT_HOLD_MS);
    expect(connect).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(connection.current()).toBeUndefined();
    expect(boot.store.state).toEqual({ booted: false, trustLoaded: false, hydrated: false });
  });

  it('keeps migration errors visible and never treats them as an empty host list', async () => {
    const loadHosts = async () => Promise.reject(new Error('SecureStore migration failed'));
    const { boot, connect, connection, onFailure } = start({ loadHosts });
    await settle();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('SecureStore migration failed');
    expect(connection.store.state).toMatchObject({
      phase: 'pairing',
      settingsError: 'SecureStore migration failed',
    });
    expect(boot.store.state).toEqual({ booted: true, trustLoaded: false, hydrated: false });
    expect(connect).not.toHaveBeenCalled();
  });

  it('restores the saved choice against every saved host without writing it back', async () => {
    const restoreChoice = vi.fn(async (scopeFor: (id: string) => string | undefined) =>
      scopeFor(b.id) === 'paired' && scopeFor('unknown') === undefined ? b.id : undefined,
    );
    const { connection, select } = start({ restoreChoice });
    await settle();
    expect(connection.store.state.choice).toBe(b.id);
    expect(select).not.toHaveBeenCalled();
  });

  it('starts paired computers when Po Cloud records are damaged, and leaves linked computers to the account', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const damaged = start({ loadCloudHosts: async () => Promise.reject(new Error('damaged')) });
    await settle();
    expect(damaged.connect).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('Saved Po Cloud hosts unavailable:', 'damaged');

    const cloud = { id: 'cloud', kind: 'cloud' };
    const linked = { id: 'linked', kind: 'cloud', computer: { hostId: 'computer' } };
    const loadCloudHosts = (async () => [cloud, linked]) as unknown as BootOptions['loadCloudHosts'];
    const { connect } = start({ loadHosts: async () => [], loadCloudHosts });
    await settle();
    expect(connect).toHaveBeenCalledExactlyOnceWith(cloud);
  });
});
