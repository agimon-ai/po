// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  readHostHome: vi.fn(),
  connectedListeners: new Set<(hostId: string | undefined, connected: boolean) => void>(),
}));

vi.mock('../../src/web/lib/transport', () => ({
  readHostHome: (...args: unknown[]) => state.readHostHome(...args),
  onHostConnected: () => () => undefined,
}));

vi.mock('../../src/web/lib/protocolHubSocket', () => ({
  subscribeHubAccessOwnerChange: () => () => undefined,
  subscribeHubConnection: (listener: (hostId: string | undefined, connected: boolean) => void) => {
    state.connectedListeners.add(listener);
    return () => state.connectedListeners.delete(listener);
  },
}));

import type { CachedHomeEntry } from '../../src/web/lib/homeReadState';
import { accountStore } from '../../src/web/stores/accountStore';
import { useHomeReads, type HomeRead } from '../../src/web/stores/useHomeReads';

const page1 = {
  version: 1,
  observedAt: '2026-01-01T00:00:00.000Z',
  total: 2,
  counts: { decision: 2, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
  sources: [],
  items: [
    {
      id: 'item-1',
      source: 'workflow',
      kind: 'decision',
      title: 'Approve 1',
      sessionId: 's-1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  nextOffset: 1,
};

const page2 = {
  ...page1,
  nextOffset: undefined,
  items: [
    {
      id: 'item-2',
      source: 'workflow',
      kind: 'decision',
      title: 'Approve 2',
      sessionId: 's-1',
      updatedAt: '2026-01-01T00:01:00.000Z',
    },
  ],
};

afterEach(() => {
  state.readHostHome.mockReset();
  state.connectedListeners.clear();
});

describe('useHomeReads', () => {
  it('normalizes host order, retains last-good snapshot on error, paginates per host, and reconnects via subscribeHubConnection', async () => {
    let latest: Readonly<Record<string, HomeRead>> = {};
    function Probe({ hosts }: { hosts: readonly (string | undefined)[] }) {
      latest = useHomeReads(hosts);
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    state.readHostHome.mockResolvedValueOnce(page1);
    await act(async () => {
      root.render(createElement(Probe, { hosts: ['host-a'] }));
    });
    await vi.waitFor(() => expect(latest['host-a']?.snapshot?.items).toHaveLength(1));
    expect(state.readHostHome).toHaveBeenCalledTimes(1);

    // Reordering/duplicating identical host set does not refetch.
    await act(async () => {
      root.render(createElement(Probe, { hosts: ['host-a', 'host-a'] }));
    });
    expect(state.readHostHome).toHaveBeenCalledTimes(1);

    // Per-host loadMore appends page 2.
    state.readHostHome.mockResolvedValueOnce(page2);
    await act(async () => {
      latest['host-a']?.loadMore?.();
    });
    await vi.waitFor(() => expect(latest['host-a']?.snapshot?.items).toHaveLength(2));

    // Reconnect error retains last-good snapshot and marks stale.
    state.readHostHome.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      for (const listener of state.connectedListeners) listener('host-a', true);
    });
    await vi.waitFor(() => expect(latest['host-a']?.error).toBe('offline'));
    expect(latest['host-a']?.snapshot?.items).toHaveLength(2);
    expect(latest['host-a']?.stale).toBe(true);

    // Unreadable payload reports error while keeping snapshot.
    state.readHostHome.mockResolvedValueOnce({ bad: true });
    await act(async () => {
      for (const listener of state.connectedListeners) listener('host-a', true);
    });
    await vi.waitFor(() => expect(latest['host-a']?.error).toBe('its summary was unreadable'));

    await act(async () => {
      root.unmount();
    });
  });

  it('coalesces concurrent refreshes into one trailing refresh and ignores duplicate loadMore', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    let resolveSecond: ((value: unknown) => void) | undefined;
    let resolveMore: ((value: unknown) => void) | undefined;
    state.readHostHome
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveMore = resolve;
          }),
      );

    let latest: Readonly<Record<string, HomeRead>> = {};
    function Probe({ hosts }: { hosts: readonly (string | undefined)[] }) {
      latest = useHomeReads(hosts);
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(Probe, { hosts: ['host-a'] }));
    });
    expect(state.readHostHome).toHaveBeenCalledTimes(1);

    // Two reconnect signals during in-flight refresh coalesce into a single trailing refresh.
    await act(async () => {
      for (const listener of state.connectedListeners) listener('host-a', true);
      for (const listener of state.connectedListeners) listener('host-a', true);
    });
    expect(state.readHostHome).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst?.(page1);
    });
    await vi.waitFor(() => expect(state.readHostHome).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveSecond?.(page1);
    });
    await vi.waitFor(() => expect(latest['host-a']?.loading).toBe(false));

    // Duplicate loadMore calls while append is in flight are ignored.
    await act(async () => {
      latest['host-a']?.loadMore?.();
      latest['host-a']?.loadMore?.();
    });
    expect(state.readHostHome).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveMore?.(page2);
    });
    await vi.waitFor(() => expect(latest['host-a']?.snapshot?.items).toHaveLength(2));

    await act(async () => {
      root.unmount();
    });
  });

  it('surfaces unreadable home snapshots and aborts an in-flight refresh when loadMore starts', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    state.readHostHome
      .mockResolvedValueOnce({ bad: true })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(page2);

    let latest: Readonly<Record<string, HomeRead>> = {};
    function Probe({ hosts }: { hosts: readonly (string | undefined)[] }) {
      latest = useHomeReads(hosts);
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(Probe, { hosts: ['host-a'] }));
    });
    await vi.waitFor(() => expect(latest['host-a']?.error).toContain('unreadable'));

    // Trigger refresh then loadMore while refresh is in flight.
    await act(async () => {
      for (const listener of state.connectedListeners) listener('host-a', true);
    });
    await act(async () => {
      latest['host-a']?.loadMore?.();
    });
    resolveFirst?.(page1);
    await vi.waitFor(() => expect(latest['host-a']?.loading).toBe(false));

    await act(async () => {
      root.unmount();
    });
  });
});

it('forwards filters and hides the previous authority immediately', async () => {
  state.readHostHome.mockResolvedValueOnce(page1).mockImplementationOnce(() => new Promise(() => {}));
  let latest: HomeRead | undefined;
  function Probe({ authorityKey }: { authorityKey: string }) {
    latest = useHomeReads(['a'], { authorityKey, source: 'workflow', workspaceId: 'w' }).a;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe, { authorityKey: 'first' })));
  expect(latest?.snapshot).toBeDefined();
  expect(state.readHostHome.mock.calls[0][1]).toMatchObject({ source: 'workflow', workspaceId: 'w' });
  await act(async () => root.render(createElement(Probe, { authorityKey: 'second' })));
  expect(latest?.snapshot).toBeUndefined();
  await act(async () => root.unmount());
});

it('restores a scoped first page during a slow connection, then lets live data win', async () => {
  const rows = new Map<string, CachedHomeEntry>();
  const storage = {
    read: vi.fn(async (key: string) => rows.get(key)),
    write: vi.fn(async (key: string, entry: CachedHomeEntry) => {
      rows.set(key, entry);
    }),
    purgeAll: vi.fn(),
    purgeHost: vi.fn(),
  };
  let latest: HomeRead | undefined;
  function Probe({ owner }: { owner: string }) {
    latest = useHomeReads(['a'], { authorityKey: owner, storage }).a;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const render = (owner: string) => act(async () => root.render(createElement(Probe, { owner })));
  state.readHostHome.mockResolvedValueOnce(page1);
  await render('one');
  expect(rows.size).toBe(1);
  await act(async () => root.render(null));
  let resolve!: (page: unknown) => void;
  state.readHostHome.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await render('one');
  expect(latest).toMatchObject({
    loading: true,
    stale: true,
    snapshot: page1,
    cacheReadyMs: expect.any(Number),
    counts: { decisions: 2, affectedSessions: 1, queuedLocalPrompts: 0 },
  });
  await act(async () => resolve(page2));
  expect(latest?.stale).toBe(false);
  expect(latest?.snapshot?.items[0].id).toBe('item-2');
  state.readHostHome.mockRejectedValueOnce(new Error('offline'));
  await render('two');
  expect(latest?.snapshot).toBeUndefined();
  await act(async () => root.unmount());
});

it('does not use anonymous storage and purges a checked account on sign-out', async () => {
  const previous = accountStore.state;
  const storage = {
    read: vi.fn(async () => undefined),
    write: vi.fn(async () => {}),
    purgeAll: vi.fn(async () => {}),
    purgeHost: vi.fn(async () => {}),
  };
  const root = createRoot(document.createElement('div'));
  function Probe() {
    useHomeReads([undefined], { storage });
    return null;
  }
  state.readHostHome.mockResolvedValue(page1);
  try {
    await act(async () => root.render(createElement(Probe)));
    expect(storage.write).not.toHaveBeenCalled();
    await act(async () => {
      accountStore.setState((current) => ({
        ...current,
        checked: true,
        status: { signedIn: true, email: 'member@example.test' },
      }));
    });
    expect(storage.write).toHaveBeenCalledOnce();
    expect(JSON.stringify(storage.write.mock.calls)).not.toContain('member@example.test');
    await act(async () => {
      accountStore.setState(() => previous);
    });
    expect(storage.purgeAll).toHaveBeenCalledOnce();
    expect(storage.write).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    accountStore.setState(() => previous);
  }
});
