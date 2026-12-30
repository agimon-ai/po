import { describe, expect, it, vi } from 'vitest';

import { createPairing, type PairingOptions } from '../../src/app/controllers/pairing';
import { RelayLinkError } from '../../src/dataTypes/relayLinkError';
import { a, b, fakeHosts, settle } from './fakeHosts';

function setup() {
  const hosts = fakeHosts();
  hosts.connection.attach(hosts.manager);
  const screen = { shown: vi.fn(() => false), open: vi.fn(), close: vi.fn() };
  const foreground = { listener: (_active: boolean) => {}, stop: vi.fn() };
  const loadHost = vi.fn(async (id: string) => (id === a.id ? a : b));
  const pairing = createPairing({
    hosts: hosts.connection.current,
    loadHost: loadHost as unknown as PairingOptions['loadHost'],
    lifecycle: {
      onChange: (listener) => {
        foreground.listener = listener;
        return foreground.stop;
      },
    },
    onPaired: hosts.connection.paired,
    screen,
  });
  const scan = () => {
    let resolve!: (session: unknown) => void;
    let reject!: (error: unknown) => void;
    hosts.rescan.mockReturnValueOnce(
      new Promise((done, failed) => {
        resolve = done;
        reject = failed;
      }),
    );
    return { resolve: (host: typeof a) => resolve({ hostId: host.id, origin: host.origin }), reject };
  };
  return { ...hosts, pairing, loadHost, screen, foreground, scan };
}

const first = 'po://pair?link=first';
const second = 'po://pair?link=second';

describe('createPairing', () => {
  it('reports progress, connects the trusted host, and closes the add screen once unlocked', async () => {
    const { pairing, rescan, connect, connection, scan, screen, foreground } = setup();
    const { resolve } = scan();
    pairing.openLink(first);
    expect(screen.open).toHaveBeenCalledOnce();
    expect(pairing.store.state).toMatchObject({ busy: true, progress: { phase: 'claiming' } });
    await settle();
    const [url, signal, options] = rescan.mock.calls[0]!;
    expect(url).toBe(first);
    expect(signal.aborted).toBe(false);
    options.progress('waiting', '5NEG');
    const { progress } = pairing.store.state;
    expect(progress).toEqual({ phase: 'waiting', code: '5NEG', startedAt: expect.any(Number) });
    const wake = vi.fn();
    const stopWaking = options.onForeground(wake);
    foreground.listener(false);
    expect(wake).not.toHaveBeenCalled();
    foreground.listener(true);
    expect(wake).toHaveBeenCalledOnce();
    stopWaking();
    expect(foreground.stop).toHaveBeenCalledOnce();

    options.progress('finishing');
    expect(pairing.store.state).toMatchObject({
      committing: true,
      progress: { phase: 'finishing', startedAt: progress!.startedAt },
    });
    pairing.afterSettled();
    expect(screen.close).not.toHaveBeenCalled();
    resolve(a);
    await settle();
    expect(connect).toHaveBeenCalledExactlyOnceWith(a, { hostId: a.id, origin: a.origin }, true);
    expect(connection.store.state.phase).toBe('ready');
    expect(pairing.store.state).toMatchObject({ busy: false, committing: false, error: undefined });
    screen.shown.mockReturnValue(true);
    pairing.afterSettled();
    pairing.afterSettled();
    expect(screen.close).toHaveBeenCalledOnce();
  });

  it('ignores Cancel and duplicate links while finishing and defers a distinct link until settlement', async () => {
    const { pairing, rescan, scan } = setup();
    const { resolve } = scan();
    scan();
    pairing.openLink(first);
    await settle();
    const [, signal, options] = rescan.mock.calls[0]!;
    options.progress('finishing');
    pairing.cancel();
    pairing.stop();
    pairing.openLink(first);
    pairing.openLink(second);
    pairing.pair(second);
    expect(signal.aborted).toBe(false);
    expect(pairing.store.state).toMatchObject({ busy: true, committing: true });
    expect(rescan).toHaveBeenCalledOnce();
    resolve(a);
    await settle();
    expect(rescan).toHaveBeenCalledOnce();
    pairing.afterSettled();
    await settle();
    expect(rescan.mock.calls.map(([url]) => url)).toEqual([first, second]);
  });

  it('serializes scan settlement and still connects a canceled scan whose trust was already saved', async () => {
    const { pairing, rescan, connect, loadHost, scan } = setup();
    const old = scan();
    const next = scan();
    pairing.pair(first);
    await settle();
    const signal = rescan.mock.calls[0]![1] as AbortSignal;
    pairing.pair(second);
    expect(signal.aborted).toBe(true);
    await settle();
    expect(rescan).toHaveBeenCalledOnce();
    old.resolve(a);
    await settle();
    expect(rescan).toHaveBeenCalledTimes(2);
    expect(pairing.store.state.busy).toBe(true);
    next.resolve(b);
    await settle();
    expect(loadHost.mock.calls).toEqual([[a.id], [b.id]]);
    expect(connect.mock.calls).toEqual([
      [a, { hostId: a.id, origin: a.origin }, true],
      [b, { hostId: b.id, origin: b.origin }, true],
    ]);
    expect(pairing.store.state.busy).toBe(false);
  });

  it('keeps a canceled scan quiet and lets the same link start again', async () => {
    const { pairing, rescan, scan } = setup();
    const canceled = scan();
    pairing.pair(first);
    await settle();
    pairing.cancel();
    expect(pairing.store.state.busy).toBe(false);
    canceled.reject(new Error('aborted'));
    await settle();
    expect(pairing.store.state.error).toBeUndefined();
    scan();
    pairing.pair(first);
    await settle();
    expect(rescan).toHaveBeenCalledTimes(2);
  });

  it('offers Po Cloud only for a relay link failure and clears it on the next attempt', async () => {
    const { pairing, scan } = setup();
    const relay = new RelayLinkError();
    scan().reject(relay);
    pairing.pair(first);
    await settle();
    expect(pairing.store.state).toMatchObject({ busy: false, needsCloud: true, error: relay.message });
    scan().reject('no reason');
    pairing.pair(second);
    expect(pairing.store.state).toMatchObject({ busy: true, needsCloud: false, error: undefined });
    await settle();
    expect(pairing.store.state).toMatchObject({ needsCloud: false, error: 'Pairing failed.' });
  });

  it('does not connect a scan that outlives its host manager, and aborts one still waiting on unmount', async () => {
    const { pairing, connect, connection, loadHost, manager, rescan, scan } = setup();
    const { resolve } = scan();
    pairing.pair(first);
    await settle();
    pairing.stop();
    expect((rescan.mock.calls[0]![1] as AbortSignal).aborted).toBe(true);
    connection.detach(manager);
    resolve(a);
    await settle();
    expect(loadHost).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    pairing.pair(second);
    expect(rescan).toHaveBeenCalledOnce();
  });
});
