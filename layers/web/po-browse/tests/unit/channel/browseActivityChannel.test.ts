import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DISMISS_IDENTITIES_EVENT, LIVE_VIEW_CLIENT_EVENT } from '../../../src/constants/poBrowse';
import { createBrowseActivityChannel } from '../../../src/extensions/workspaces/sessions/(backend)/channel/_lib/browse-activity.server';
import type { DaemonClient, SessionViewBrowser } from '../../../src/services/daemonClient';
import { createEdgeBrowseActivityChannel, type EdgeBrowseWatch } from '../../../src/services/edgeBrowsePlugin';

const NOW = 1_000_000;
const scope = { sessionId: 's1', cwd: '/repo' } as PoHubSessionScope;
const page = (id: string, lastAccessedAt = NOW) => ({
  id,
  url: 'https://a.test/',
  title: id,
  lastAccessedAt,
  current: true,
});

/** `answers` is keyed by owner; a missing owner answers no browsers. */
function setup(answers: Record<string, SessionViewBrowser[] | undefined>, listBrowsers?: DaemonClient['listBrowsers']) {
  const state = { answers };
  const client: DaemonClient = {
    contained: false,
    listBrowsers: vi.fn(
      listBrowsers ?? (async (owner: string) => (owner in state.answers ? state.answers[owner] : [])),
    ),
    fetchFrame: vi.fn(),
    closePage: vi.fn(),
    interact: vi.fn(),
  };
  const publish = vi.fn();
  const listeners = new Map<string, (value: unknown) => void>();
  const directEvents = {
    subscribe: (type: string, sessionId: string, listener: (value: unknown) => void) => {
      listeners.set(`${type}:${sessionId}`, listener);
      return () => listeners.delete(`${type}:${sessionId}`);
    },
  };
  const host = { publish, onNotice: vi.fn(), directEvents } as unknown as PoHubChannelHost;
  const source = createBrowseActivityChannel({ client, intervalMs: 2000, now: () => NOW }).start(host);
  source.viewerChanged!(scope, true);
  const dismiss = (ids: unknown) => listeners.get(`${DISMISS_IDENTITIES_EVENT}:s1`)?.(ids);
  return { state, client, publish, source, dismiss };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('edge browse activity channel', () => {
  it('starts a fresh poll on browser rebind instead of publishing a retired observer', async () => {
    const watch: EdgeBrowseWatch = { tools: 0 };
    const publish = vi.fn();
    let finish!: () => void;
    const old = new Promise<[]>((resolve) => {
      finish = () => resolve([]);
    });
    const read = vi.fn(async (): Promise<[] | undefined> => undefined).mockReturnValueOnce(old);
    const source = createEdgeBrowseActivityChannel('s1', read, watch).start({
      publish,
      onNotice: vi.fn(),
    } as unknown as PoHubChannelHost);
    source.viewerChanged!(scope, true);
    await vi.advanceTimersByTimeAsync(0);
    watch.rebind!();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledOnce();
    expect(source.payloadFor(scope)).toEqual({ identities: [] });
    source.close();
  });
  it('isolates a replacement viewer from a late read and leaves its wake callback registered', async () => {
    const watch: EdgeBrowseWatch = { tools: 0 };
    const publish = vi.fn();
    const host = { publish, onNotice: vi.fn() } as unknown as PoHubChannelHost;
    let finish!: () => void;
    const late = new Promise<undefined>((resolve) => {
      finish = () => resolve(undefined);
    });
    const old = createEdgeBrowseActivityChannel('s1', () => late, watch).start(host);
    old.viewerChanged!(scope, true);
    await vi.advanceTimersByTimeAsync(0);
    const read = vi.fn(async () => undefined);
    const current = createEdgeBrowseActivityChannel('s1', read, watch).start(host);
    current.viewerChanged!(scope, true);
    old.close();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    watch.wake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledOnce();
    current.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('publishes remote tabs and returns to empty on close, without reopening the browser', async () => {
    const publish = vi.fn();
    const onNotice = vi.fn();
    const read = vi.fn(
      async (): Promise<{ pageId: string; title: string; url: string; current: boolean }[] | undefined> => undefined,
    );
    const channel = createEdgeBrowseActivityChannel('s1', read, { tools: 1 });
    expect(channel.frameType).toBe('browse_activity');
    const source = channel.start({ publish, onNotice } as unknown as PoHubChannelHost);
    source.viewerChanged!(scope, true);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(publish).toHaveBeenLastCalledWith('s1', { identities: [] });
      read.mockResolvedValue([{ pageId: 'p1', title: 'Example', url: 'https://example.com/', current: true }]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(publish).toHaveBeenLastCalledWith('s1', {
        identities: [
          expect.objectContaining({
            id: 'remote-browser',
            name: 'Remote browser',
            profile: false,
            window: 'headless',
            tabs: [expect.objectContaining({ id: 'p1', title: 'Example', url: 'https://example.com/', current: true })],
          }),
        ],
      });
      expect(source.payloadFor(scope)).toEqual(publish.mock.lastCall![1]);
      expect(source.payloadFor({ ...scope, sessionId: 'other' })).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2000);
      expect(publish).toHaveBeenCalledTimes(2);
      read.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(publish.mock.lastCall![1].identities[0].tabs).toEqual([]);
      read.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(2000);
      expect(publish).toHaveBeenLastCalledWith('s1', { identities: [] });
      expect(onNotice).not.toHaveBeenCalled();
    } finally {
      source.close();
    }
    const calls = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).toHaveBeenCalledTimes(calls);
  });

  it('keeps the last payload after a failed poll and discards late reads on disposal', async () => {
    const publish = vi.fn();
    const onNotice = vi.fn();
    const read = vi.fn(async () => undefined);
    const source = createEdgeBrowseActivityChannel('s1', read, { tools: 1 }).start({
      publish,
      onNotice,
    } as unknown as PoHubChannelHost);
    source.viewerChanged!(scope, true);
    await vi.advanceTimersByTimeAsync(0);
    read.mockRejectedValueOnce(new Error('disconnected'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(onNotice).toHaveBeenCalledOnce();
    expect(source.payloadFor(scope)).toEqual({ identities: [] });
    let finish!: (value: undefined) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(2000);
    source.close();
    finish(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('leaves no timer while no tool runs and no browser is open, and looks again when woken', async () => {
    const publish = vi.fn();
    const watch: EdgeBrowseWatch = { tools: 0 };
    const read = vi.fn(
      async (): Promise<{ pageId: string; title: string; url: string; current: boolean }[] | undefined> => undefined,
    );
    const source = createEdgeBrowseActivityChannel('s1', read, watch).start({
      publish,
      onNotice: vi.fn(),
    } as unknown as PoHubChannelHost);
    // Zero polls before a viewer opens Activity.
    await vi.advanceTimersByTimeAsync(4000);
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    source.viewerChanged!(scope, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // A tool opens the browser: the channel polls for as long as it stays open.
    read.mockResolvedValue([{ pageId: 'p1', title: 'Example', url: 'https://example.com/', current: true }]);
    watch.wake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.payloadFor(scope)).toMatchObject({ identities: [{ tabs: [{ id: 'p1' }] }] });
    expect(vi.getTimerCount()).toBe(1);

    // Releasing the last viewer stops polling immediately.
    source.viewerChanged!(scope, false);
    expect(vi.getTimerCount()).toBe(0);
    const countBefore = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(read).toHaveBeenCalledTimes(countBefore);

    // Re-acquiring viewer interest resumes polling; browser close clears timer.
    source.viewerChanged!(scope, true);
    await vi.advanceTimersByTimeAsync(0);
    read.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(2000);
    expect(source.payloadFor(scope)).toEqual({ identities: [] });
    expect(vi.getTimerCount()).toBe(0);
    source.close();
    expect(watch.wake).toBeUndefined();
  });
});

describe('browse activity channel', () => {
  it('sends one empty list when the session has no browsers', async () => {
    const { publish, source } = setup({});
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledExactlyOnceWith('s1', { identities: [] });
    expect(source.payloadFor(scope)).toEqual({ identities: [] });
    source.close();
  });

  it('tells the page when the browser runs in a container with no window to show', async () => {
    const { client, publish, source } = setup({});
    Object.assign(client, { contained: true });
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledExactlyOnceWith('s1', { identities: [], contained: true });
    source.close();
  });

  it('asks as po-<sessionId> and publishes opaque page ids', async () => {
    const { client, publish, source } = setup({
      'po-s1': [
        { id: 'b1', profileName: 'work', headless: false, pages: [page('page-1')] },
        { id: 'b9', headless: true, pages: [page('page-2', NOW - 60_000)] },
      ],
    });
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.listBrowsers).toHaveBeenCalledWith('po-s1', expect.anything());
    const { identities } = publish.mock.calls[0]![1];
    expect(identities.map((identity: { id: string; state: string }) => [identity.id, identity.state])).toEqual([
      ['b9', 'idle'],
      ['work', 'active'],
    ]);
    expect(identities[1].tabs[0].id).toBe('page-1');
    source.close();
  });

  it("never shows one session another session's browsers", async () => {
    const { publish, source } = setup({
      'po-s1': [{ id: 'b1', headless: true, pages: [page('page-1')] }],
      'po-s2': [{ id: 'b2', headless: true, pages: [page('page-2')] }],
    });
    source.sessionAdded!(scope);
    const scope2 = { sessionId: 's2', cwd: '/repo' } as PoHubSessionScope;
    source.sessionAdded!(scope2);
    source.viewerChanged!(scope2, true);
    await vi.advanceTimersByTimeAsync(0);
    const published = Object.fromEntries(
      publish.mock.calls.map(([sessionId, payload]) => [
        sessionId,
        payload.identities.flatMap((identity: { tabs: { id: string }[] }) => identity.tabs.map((tab) => tab.id)),
      ]),
    );
    expect(published).toEqual({ s1: ['page-1'], s2: ['page-2'] });
    source.close();
  });

  it('polls the reader the session root publishes, once it arrives', async () => {
    const listeners = new Map<string, (value: unknown) => void>();
    const unsubscribe = vi.fn();
    const directEvents = {
      subscribe: vi.fn((type: string, sessionId: string, listener: (value: unknown) => void) => {
        listeners.set(`${type}:${sessionId}`, listener);
        return unsubscribe;
      }),
    };
    const publish = vi.fn();
    const host = { publish, onNotice: vi.fn(), directEvents } as unknown as PoHubChannelHost;
    const source = createBrowseActivityChannel({ intervalMs: 2000, now: () => NOW }).start(host);
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).not.toHaveBeenCalled();
    expect(directEvents.subscribe).toHaveBeenCalledWith(LIVE_VIEW_CLIENT_EVENT, 's1', expect.any(Function), {
      replayLatest: true,
    });

    const client: DaemonClient = {
      contained: false,
      listBrowsers: vi.fn(async () => []),
      fetchFrame: vi.fn(),
      closePage: vi.fn(),
      interact: vi.fn(),
    };
    listeners.get(`${LIVE_VIEW_CLIENT_EVENT}:s1`)!(client);
    await vi.advanceTimersByTimeAsync(4000);
    // Zero polls until a viewer opens Activity.
    expect(client.listBrowsers).not.toHaveBeenCalled();
    source.viewerChanged!(scope, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.listBrowsers).toHaveBeenCalledWith('po-s1', expect.anything());
    expect(publish).toHaveBeenCalledExactlyOnceWith('s1', { identities: [] });
    source.viewerChanged!(scope, false);
    const count = vi.mocked(client.listBrowsers).mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(client.listBrowsers).toHaveBeenCalledTimes(count);

    source.sessionRemoved!('s1');
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    source.close();
  });

  it('publishes only on change, keeps a gone profile asleep, drops a gone temporary browser', async () => {
    const { state, publish, source } = setup({
      'po-s1': [
        { id: 'b1', profileName: 'work', headless: false, pages: [page('page-1')] },
        { id: 'b2', headless: true, pages: [page('page-2')] },
      ],
    });
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenCalledTimes(1);

    state.answers = { 'po-s1': [] };
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenCalledTimes(2);
    const { identities } = publish.mock.calls[1]![1];
    expect(identities).toHaveLength(1);
    expect(identities[0]).toMatchObject({ id: 'work', state: 'asleep' });
    expect(identities[0].tabs[0].current).toBe(false);

    source.sessionRemoved!('s1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(source.payloadFor(scope)).toBeUndefined();
    source.close();
  });

  it('drops a dismissed profile until Po uses it again', async () => {
    const work = (lastAccessedAt: number) => ({
      id: 'b1',
      profileName: 'work',
      headless: false,
      pages: [page('page-1', lastAccessedAt)],
    });
    const { state, publish, source, dismiss } = setup({ 'po-s1': [work(NOW - 60_000)] });
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(0);

    // A poll that raced the close still sees the old page: it must not bring the profile back.
    dismiss(['work', 42]);
    await vi.advanceTimersByTimeAsync(0);
    state.answers = { 'po-s1': [] };
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenLastCalledWith('s1', { identities: [] });

    state.answers = { 'po-s1': [work(NOW + 1)] };
    await vi.advanceTimersByTimeAsync(2000);
    state.answers = { 'po-s1': [] };
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish.mock.lastCall![1].identities).toMatchObject([{ id: 'work', state: 'asleep' }]);
    source.close();
  });

  it('marks the last list stale once while polls go unanswered, and clears it on the next answer', async () => {
    const { state, publish, source } = setup({ 'po-s1': [{ id: 'b1', headless: true, pages: [page('page-1')] }] });
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(0);
    state.answers = { 'po-s1': undefined };
    await vi.advanceTimersByTimeAsync(4000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.lastCall![1]).toMatchObject({ stale: true, identities: [{ id: 'b1' }] });
    state.answers = { 'po-s1': [{ id: 'b1', headless: true, pages: [page('page-1')] }] };
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish.mock.lastCall![1].stale).toBeUndefined();
    source.close();
  });

  it('skips a session whose previous poll is still pending', async () => {
    let release: () => void = () => undefined;
    const { client, source } = setup(
      {},
      () => new Promise<SessionViewBrowser[]>((resolve) => (release = () => resolve([]))),
    );
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(6000);
    expect(client.listBrowsers).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(2000);
    expect(client.listBrowsers).toHaveBeenCalledTimes(2);
    source.close();
  });

  it('stops polling on close', async () => {
    const { client, source } = setup({});
    source.sessionAdded!(scope);
    await vi.advanceTimersByTimeAsync(0);
    source.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.listBrowsers).toHaveBeenCalledTimes(1);
  });
});

it('interrupts a pending viewer on removal and ignores its answer after same-ID remount', async () => {
  let finish!: (value: SessionViewBrowser[]) => void;
  let previous!: AbortSignal;
  let reads = 0;
  const { source, publish } = setup({}, (_owner, signal) => {
    if (++reads > 1) return Promise.resolve([]);
    previous = signal!;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  source.sessionAdded!(scope);
  source.sessionRemoved!('s1');
  source.sessionAdded!(scope);
  await vi.advanceTimersByTimeAsync(0);
  expect(previous.aborted).toBe(true);
  expect(reads).toBe(2);
  finish([{ id: 'old', headless: true, pages: [] }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenCalledExactlyOnceWith('s1', { identities: [] });
  source.close();
  await vi.advanceTimersByTimeAsync(5000);
  expect(reads).toBe(2);
});

it('refreshes immediately on activity invalidation, coalesces in-flight bursts, and cleans up subscriptions', async () => {
  let notify: (() => void) | undefined;
  const unsubscribe = vi.fn();
  let resolvePending: ((value: SessionViewBrowser[]) => void) | undefined;
  const state = { browsers: [{ id: 'b1', headless: true, pages: [page('page-1')] }] as SessionViewBrowser[] };
  const client: DaemonClient = {
    contained: false,
    listBrowsers: vi.fn((owner: string) => {
      expect(owner).toBe('po-s1');
      if (resolvePending) {
        const pending = new Promise<SessionViewBrowser[]>((resolve) => {
          resolvePending = resolve;
        });
        return pending;
      }
      return Promise.resolve(state.browsers);
    }),
    fetchFrame: vi.fn(),
    closePage: vi.fn(),
    interact: vi.fn(),
    subscribeActivity: vi.fn((owner: string, listener: () => void) => {
      expect(owner).toBe('po-s1');
      notify = listener;
      return unsubscribe;
    }),
  };
  const publish = vi.fn();
  const directEvents = { subscribe: () => () => undefined };
  const host = { publish, onNotice: vi.fn(), directEvents } as unknown as PoHubChannelHost;
  const source = createBrowseActivityChannel({ client, intervalMs: 10_000, now: () => NOW }).start(host);
  source.sessionAdded!(scope);
  source.viewerChanged!(scope, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.listBrowsers).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(client.subscribeActivity).toHaveBeenCalledOnce();

  // Idle invalidation refreshes once before the reconciliation timer fires.
  state.browsers = [{ id: 'b1', headless: true, pages: [page('page-2')] }];
  notify!();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.listBrowsers).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish.mock.lastCall![1].identities[0].tabs[0].id).toBe('page-2');

  // Identical payload from invalidation is deduplicated by Stream.changesWith.
  notify!();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.listBrowsers).toHaveBeenCalledTimes(3);
  expect(publish).toHaveBeenCalledTimes(2);

  // In-flight burst coalesces into a single follow-up read.
  let finishInFlight!: (value: SessionViewBrowser[]) => void;
  resolvePending = () => undefined;
  vi.mocked(client.listBrowsers).mockImplementationOnce(
    () =>
      new Promise<SessionViewBrowser[]>((resolve) => {
        finishInFlight = resolve;
      }),
  );
  resolvePending = undefined;
  notify!();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.listBrowsers).toHaveBeenCalledTimes(4);
  notify!();
  notify!();
  notify!();
  expect(client.listBrowsers).toHaveBeenCalledTimes(4);
  finishInFlight(state.browsers);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.listBrowsers).toHaveBeenCalledTimes(5);

  // Releasing viewer unsubscribes and leaves no active timer.
  source.viewerChanged!(scope, false);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);

  // Re-entering viewer does not duplicate an unchanged published snapshot.
  source.viewerChanged!(scope, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(client.subscribeActivity).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledTimes(2);

  source.close();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
