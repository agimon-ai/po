import { describe, expect, it, vi } from 'vitest';

import { createHomeReader } from '../src/app/homeState';

const snapshot = () => ({
  version: 1,
  observedAt: '2026-01-01T00:00:00.000Z',
  sources: [],
  items: [],
  total: 0,
  counts: { decision: 0, failure: 0, blocked: 0, running: 0, queued: 0, paused: 0, completed: 0 },
});

describe('Home connection reader', () => {
  it('does not call an older host and coalesces overlapping reads', async () => {
    const read = vi.fn(async () => snapshot());
    const home = createHomeReader(read);
    await home.refresh();
    home.setSupported(false);
    await home.refresh();
    expect(read).not.toHaveBeenCalled();
    home.setSupported(true);
    const first = home.refresh();
    expect(home.refresh()).toBe(first);
    await first;
    expect(read).toHaveBeenCalledTimes(2);
    expect(home.store.state.snapshot?.total).toBe(0);
  });

  it('runs one trailing refresh per burst, including after a failed read', async () => {
    const finishes: ((value: unknown) => void)[] = [];
    const read = vi.fn(() => new Promise((resolve) => finishes.push(resolve)));
    const home = createHomeReader(read);
    home.setSupported(true);
    const pending = home.refresh();
    await Promise.resolve();
    expect(home.refresh()).toBe(pending);
    expect(home.refresh()).toBe(pending);
    finishes[0]({ version: 99 });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    finishes[1]({ ...snapshot(), total: 2, counts: { ...snapshot().counts, failure: 2 } });
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(home.store.state.snapshot?.total).toBe(2);
    expect(home.store.state.error).toBeUndefined();
  });

  it.each(['cancel', 'clear', 'close', 'unsupported', 'different-key'] as const)(
    'discards queued trailing work on %s without clearing a newer read',
    async (operation) => {
      const finishes: ((value: unknown) => void)[] = [];
      const signals: AbortSignal[] = [];
      const read = vi.fn((_request, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise((resolve) => finishes.push(resolve));
      });
      const home = createHomeReader(read);
      home.setSupported(true);
      const pending = home.refresh();
      await Promise.resolve();
      void home.refresh();
      let newer: Promise<void> | undefined;
      if (operation === 'unsupported') home.setSupported(false);
      else if (operation === 'different-key') newer = home.refresh({ workspaceId: 'new' });
      else home[operation]();
      await Promise.resolve();
      expect(signals[0].aborted).toBe(true);
      finishes[0]({ ...snapshot(), total: 99 });
      await pending;
      if (newer) {
        expect(home.store.state.loading).toBe(true);
        finishes[1](snapshot());
        await newer;
      }
      expect(read).toHaveBeenCalledTimes(newer ? 2 : 1);
      expect(home.store.state.snapshot?.total).not.toBe(99);
      expect(home.store.state.loading).toBe(false);
    },
  );

  it('deduplicates append reads without scheduling trailing pages', async () => {
    let finish!: (value: unknown) => void;
    const read = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const home = createHomeReader(read);
    home.setSupported(true);
    const pending = home.refresh({ offset: 50 }, true);
    await Promise.resolve();
    expect(home.refresh({ offset: 50 }, true)).toBe(pending);
    finish(snapshot());
    await pending;
    expect(read).toHaveBeenCalledOnce();
  });

  it('discards late prior-host and removed-workspace results', async () => {
    let finish!: (value: unknown) => void;
    const home = createHomeReader(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    home.setSupported(true);
    const pending = home.refresh();
    await Promise.resolve();
    home.clear();
    finish(snapshot());
    await pending;
    expect(home.store.state.snapshot).toBeUndefined();
    expect(home.store.state.loading).toBe(false);
    home.close();
    await home.refresh();
    expect(home.store.state.supported).toBeNull();
  });

  it('keeps a failed refresh distinct from an empty healthy result', async () => {
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValueOnce({ version: 99 });
    const home = createHomeReader(read);
    home.setSupported(true);
    await home.refresh();
    await home.refresh();
    expect(home.store.state.snapshot).toBeDefined();
    expect(home.store.state.error).toMatch(/invalid/);
  });
  it('appends pages without duplicates and clears the prior filter before reading another', async () => {
    const page = (id: string, nextOffset?: number) => ({
      ...snapshot(),
      total: 2,
      nextOffset,
      counts: { ...snapshot().counts, failure: 2 },
      items: [{ id, kind: 'failure', source: 'runs', title: id, sessionId: 's', updatedAt: snapshot().observedAt }],
    });
    const read = vi
      .fn()
      .mockResolvedValueOnce(page('one', 1))
      .mockResolvedValueOnce(page('two'))
      .mockResolvedValueOnce(page('two'))
      .mockResolvedValueOnce(snapshot());
    const home = createHomeReader(read);
    home.setSupported(true);
    await home.refresh({ workspaceId: 'a' });
    await home.refresh({ workspaceId: 'a', offset: 1 }, true);
    await home.refresh({ workspaceId: 'a', offset: 1 }, true);
    expect(home.store.state.snapshot?.items.map((item) => item.id)).toEqual(['one', 'two']);
    const next = home.refresh({ workspaceId: 'b' });
    expect(home.store.state.snapshot).toBeUndefined();
    await next;
    home.cancel();
    expect(home.store.state.snapshot?.total).toBe(0);
    const queued = home.refresh();
    home.close();
    await queued;
    expect(read).toHaveBeenCalledTimes(4);
  });

  it.each(['resume', 'cancel', 'clear'] as const)(
    'settles a paused refresh on %s without performing a read',
    async (action) => {
      const read = vi.fn(async () => snapshot());
      const home = createHomeReader(read);
      home.setSupported(true);
      home.pause();
      expect(home.store.state.paused).toBe(true);
      let settled = false;
      const pending = home.refresh().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(read).not.toHaveBeenCalled();
      home[action]();
      await pending;
      expect(settled).toBe(true);
      expect(read).not.toHaveBeenCalled();
      if (action === 'resume') expect(home.store.state.paused).toBeUndefined();
    },
  );
});

it('hydrates only the current authority, host and filter and rejects older revisions', () => {
  const home = createHomeReader(async () => snapshot(), { authorityKey: 'owner', hostId: 'host' });
  home.setSupported(true);
  const entry = {
    snapshot: { ...snapshot(), version: 1 as const },
    query: JSON.stringify(['owner', 'host', '[null,null]']),
    savedAt: Date.now(),
    revision: 2,
  };
  home.hydrate({ ...entry, query: JSON.stringify(['other', 'host', '[null,null]']) });
  expect(home.store.state.snapshot).toBeUndefined();
  home.hydrate(entry);
  expect(home.store.state.snapshot).toEqual(snapshot());
  home.hydrate({ ...entry, revision: 1 });
  expect(home.store.state.revision).toBe(2);
});
