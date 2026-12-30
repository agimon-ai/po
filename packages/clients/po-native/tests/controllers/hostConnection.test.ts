import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostRuntimeState } from '../../src/app/hostRuntimes';
import { a, b, fakeHosts, settle } from './fakeHosts';

const connected = (host: HostRuntimeState['host']) =>
  ({ host, status: 'connected', runtime: {} }) as unknown as HostRuntimeState;
const offline = (host: HostRuntimeState['host'], error?: string): HostRuntimeState => ({
  host,
  status: 'disconnected',
  ...(error ? { error } : {}),
});

afterEach(() => vi.restoreAllMocks());

describe('createHostConnection', () => {
  it('stays reconnecting until a runtime starts, and asks for pairing only after hydration', () => {
    const { connection, manager, fake } = fakeHosts();
    connection.attach(manager);
    fake.report([offline(a, 'A is offline')]);
    expect(connection.store.state).toMatchObject({
      phase: 'reconnecting',
      restoreReason: 'A is offline',
      settingsError: 'A is offline',
    });
    connection.finishHydration();
    expect(connection.store.state.phase).toBe('pairing');
    fake.report([offline(a), offline(b)]);
    expect(connection.store.state).toMatchObject({ phase: 'ready', restoreReason: undefined });
    fake.report([]);
    expect(connection.store.state.phase).toBe('pairing');
    fake.report([connected(a)]);
    expect(connection.store.state.phase).toBe('ready');
  });

  it('keeps the same state object when a report changes nothing', () => {
    const { connection, manager, fake } = fakeHosts();
    connection.attach(manager);
    fake.report([connected(a)]);
    const before = connection.store.state;
    connection.report(fake.states);
    expect(connection.store.state).toBe(before);
  });

  it('remembers a chosen host with its scope and never one that lost admission', () => {
    const { connection, manager, select, fake } = fakeHosts();
    connection.attach(manager);
    fake.report([connected(a), { ...connected(b), admissionLost: true }]);
    connection.choose(a.id);
    expect(connection.store.state.choice).toBe(a.id);
    expect(select).toHaveBeenLastCalledWith(a.id, 'paired');
    connection.choose(b.id);
    expect(connection.store.state.choice).toBeUndefined();
    expect(select).toHaveBeenLastCalledWith(undefined, undefined);
  });

  it('clears the choice when its host is removed or loses admission, but waits for one not listed yet', () => {
    const { connection, manager, select, fake } = fakeHosts();
    connection.attach(manager);
    connection.restoreChoice(b.id);
    fake.report([connected(a)]);
    expect(connection.store.state.choice).toBe(b.id);
    expect(select).not.toHaveBeenCalled();
    fake.report([connected(a), connected(b)]);
    fake.report([connected(a)]);
    expect(connection.store.state.choice).toBeUndefined();
    expect(select).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
    connection.choose(a.id);
    fake.report([{ ...connected(a), admissionLost: true }]);
    expect(connection.store.state.choice).toBeUndefined();
  });

  it('drops reports from a detached manager', () => {
    const { connection, manager, onStates, fake } = fakeHosts();
    connection.attach(manager);
    connection.detach(manager);
    fake.report([connected(a)]);
    connection.finishHydration();
    expect(connection.store.state).toMatchObject({ states: [], phase: 'reconnecting' });
    expect(onStates).not.toHaveBeenCalled();
    expect(connection.current()).toBeUndefined();
    expect(connection.hasHost(a.id)).toBe(false);
  });

  it('shows a failed restore on its card and a failed retry in Settings', async () => {
    const { connection, manager, connect } = fakeHosts();
    connection.restore(a);
    expect(connect).not.toHaveBeenCalled();
    connection.attach(manager);
    connect.mockRejectedValueOnce(new Error('A is unreachable'));
    connection.restore(a);
    expect(connection.store.state).toMatchObject({ restoring: true, restoreReason: undefined });
    await settle();
    expect(connection.store.state).toMatchObject({ restoring: false, restoreReason: 'A is unreachable' });
    expect(connection.store.state.settingsError).toBeUndefined();
    connect.mockRejectedValueOnce('no reason');
    connection.retry(b);
    await settle();
    expect(connection.store.state.settingsError).toBe('Could not reconnect.');
  });
});
