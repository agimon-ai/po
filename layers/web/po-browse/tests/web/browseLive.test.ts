import { runBrowserCallback, t } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginRuntime } from '@agimon-ai/po-core/web';
import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  browserComposerContext,
  BrowserLivePanel,
  browserLiveTab,
  switchLiveTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserLivePanel';
import { authorSourceActionSlot } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorSourceAction';
import {
  browseActivity,
  browseActivityChannel,
  browseActivitySource,
  fetchBrowseFrame,
  findBrowseTab,
  sendBrowseLiveFrame,
  startBrowseRuntime,
  takeBrowseSnapshot,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseActivityStore';
import {
  FRAME_BACKOFF_MAX_MS,
  FRAME_INTERVAL_MS,
  pollFrames,
  rebindTab,
  snapshotToAuthor,
  WAKE_REBIND_TIMEOUT_MS,
  wakeAndWatch,
  wakeRequest,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseLive';
import { notCurrentCause } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseModel';
import { timeAgo } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseView';
import {
  BrowserActivityFill,
  openLiveTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrowserActivityFill';
import type { BrowseFrameOutput, BrowseIdentityWire } from '../../src/types/webBrowseActivity';

const tab = { id: '9001.p1', title: 'Checkout', url: 'https://shop.test/cart', current: true, lastAccessedAt: 0 };
const work: BrowseIdentityWire = {
  id: 'work',
  name: 'work',
  state: 'active',
  window: 'headed',
  lastUsedAt: 0,
  tabs: [tab],
};

function publish(identities: BrowseIdentityWire[]) {
  browseActivityChannel.apply('s1', browseActivityChannel.parse({ identities })!);
}

function bind(reply: (call: { method: string; input: unknown }) => unknown) {
  const invokeServerMethod = vi.fn(async (call: { method: string; input: unknown }) => reply(call));
  const stop = startBrowseRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
  return { invokeServerMethod, stop };
}

const authorSlot = (createTab: (input: { sessionId: string; path: string }) => TransientTab) => ({
  'author.open-source': [{ pluginId: 'author', id: 'author', order: 0, data: { version: 1, createTab } }],
});

let stopRuntime: (() => void) | undefined;
beforeEach(() => publish([work]));
afterEach(() => {
  stopRuntime?.();
  stopRuntime = undefined;
  browseActivity.reset();
  vi.useRealTimers();
});

describe('the browser dock group', () => {
  it('renders the hub identities and opens browse-live-<identity>-<tab> for a row', () => {
    const fixture = slotPropsFixture({ sessionId: 's1' });
    const rendered = renderPlugin(BrowserActivityFill, fixture.props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Checkout')).toBe(true);
    expect(rendered.includes('Po is here · shop.test')).toBe(true);

    const open = vi.fn();
    openLiveTab([work], 'work', '9001.p1', open);
    expect(open.mock.calls[0]?.[0]).toMatchObject({
      id: 'browse-live-work-9001-p1',
      retainComposer: true,
      composerAside: true,
    });
    openLiveTab([work], 'work', 'gone', open);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('draws asleep, crashed, idle and empty sessions in their own words', () => {
    const tabs = ['a', 'b', 'c'].map((id) => ({ ...tab, id, title: `Tab ${id}`, current: false }));
    publish([
      { ...work, id: 'sleepy', name: 'sleepy', state: 'asleep', tabs },
      { ...work, id: 'broken', name: 'broken', state: 'crashed', window: 'headless', tabs: [] },
      { ...work, id: 'calm', name: 'calm', state: 'idle', tabs: [{ ...tab, current: false, url: 'not a url' }] },
    ]);
    const rendered = renderPlugin(BrowserActivityFill, slotPropsFixture({ sessionId: 's1' }).props);
    expect(rendered.includes('1 open, 1 asleep, 1 closed unexpectedly')).toBe(true);
    expect(rendered.includes('keeps Tab a and 2 more')).toBe(true);
    expect(rendered.includes('Closed unexpectedly')).toBe(true);
    expect(rendered.includes('Open and waiting, used')).toBe(true);
    expect(rendered.html.includes('aria-label="Manage calm"')).toBe(true);
    expect(rendered.html.includes('aria-label="Manage broken"')).toBe(false);
    const empty = renderPlugin(BrowserActivityFill, slotPropsFixture({ sessionId: null }).props);
    expect(empty.includes('No browser yet')).toBe(true);
    expect(empty.includes('Po opens one when a task needs the web.')).toBe(true);
    expect(empty.html).toMatch(
      /data-testid="activity-summary-browser"[^>]*data-slot="empty-state"|data-slot="empty-state"[^>]*data-testid="activity-summary-browser"/u,
    );
    expect(empty.html).not.toContain('<button');
  });

  it('formats last use against the clock', () => {
    expect(timeAgo(t, 0, 30_000)).toBe('just now');
    expect(timeAgo(t, 0, 4 * 60_000)).toBe('4 min ago');
    expect(timeAgo(t, 0, 3 * 3_600_000)).toBe('3 h ago');
    expect(timeAgo(t, 0, 2 * 86_400_000)).toBe('2 d ago');
  });
});

describe('the live tab', () => {
  it('routes controls as hub channel payloads and clears a replaced transport', () => {
    const sendSessionFrame = vi.fn();
    const stop = startBrowseRuntime({ sendSessionFrame } as unknown as WebPluginRuntime);
    const payload = { v: 1, action: 'subscribe', viewerId: 'v1', pageId: 'p1' } as const;
    expect(sendBrowseLiveFrame('s1', payload)).toBe(true);
    expect(sendSessionFrame).toHaveBeenCalledWith('s1', { type: 'browse_live_frame', payload });
    const stopLegacy = startBrowseRuntime({} as WebPluginRuntime);
    expect(sendBrowseLiveFrame('s1', payload)).toBe(false);
    expect(sendSessionFrame).toHaveBeenCalledOnce();
    stop();
    stopLegacy();
  });
  it('aborts the outstanding frame RPC on stop without publishing an error or scheduling a retry', async () => {
    vi.useFakeTimers();
    const aborted = vi.fn();
    const invokeServerMethod = vi.fn(
      (_call: unknown, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted();
              reject(new Error('viewer stopped'));
            },
            { once: true },
          );
        }),
    );
    stopRuntime = startBrowseRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
    const onReply = vi.fn();
    const stop = pollFrames((since, signal) => fetchBrowseFrame('s1', 'p1', since, signal), onReply);
    expect(invokeServerMethod.mock.calls[0]?.[0]).toMatchObject({ input: { tabId: 'p1' } });
    stop();
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(aborted).toHaveBeenCalledOnce();
    expect(onReply).not.toHaveBeenCalled();
    expect(invokeServerMethod).toHaveBeenCalledOnce();
  });

  it('polls one frame at a time and stops when the tab closes or the view stops', async () => {
    vi.useFakeTimers();
    const replies: unknown[] = [
      { state: 'ok', src: 'data:image/jpeg;base64,AA' },
      { state: 'timeout' },
      { state: 'closed' },
    ];
    const { invokeServerMethod, stop } = bind(() => replies.shift());
    stopRuntime = stop;
    const seen: unknown[] = [];
    pollFrames(
      (since) => fetchBrowseFrame('s1', '9001.p1', since),
      (reply) => seen.push(reply),
    );
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS * 5);
    expect(seen).toEqual([
      { state: 'ok', src: 'data:image/jpeg;base64,AA' },
      { state: 'timeout' },
      { state: 'closed' },
    ]);
    expect(invokeServerMethod).toHaveBeenCalledTimes(3);

    invokeServerMethod.mockClear();
    const stopPolling = pollFrames(
      (since) => fetchBrowseFrame('s1', '9001.p1', since),
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(0);
    stopPolling();
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS * 5);
    expect(invokeServerMethod).toHaveBeenCalledTimes(1);
  });

  it('names the frame it shows so an unchanged page skips the image', async () => {
    vi.useFakeTimers();
    const replies: unknown[] = [
      { state: 'ok', src: 'data:image/jpeg;base64,AA', seq: 4 },
      { state: 'unchanged', seq: 4 },
      { state: 'closed' },
    ];
    const { invokeServerMethod, stop } = bind(() => replies.shift());
    stopRuntime = stop;
    const seen: unknown[] = [];
    pollFrames(
      (since) => fetchBrowseFrame('s1', '9001.p1', since),
      (reply) => seen.push(reply),
    );
    await vi.advanceTimersByTimeAsync(FRAME_INTERVAL_MS * 5);
    expect(seen[1]).toEqual({ state: 'unchanged', seq: 4 });
    const inputs = invokeServerMethod.mock.calls.map(([call]) => (call as { input: unknown }).input);
    expect(inputs).toEqual([{ tabId: '9001.p1' }, { tabId: '9001.p1', since: 4 }, { tabId: '9001.p1', since: 4 }]);
  });

  it('tells Po the page it is on at send time, not at open time', () => {
    const live = browserLiveTab(work, tab);
    expect(live.composerContext?.('s1')?.content).toContain('https://shop.test/cart');
    publish([{ ...work, tabs: [{ ...tab, title: 'Payment', url: 'https://shop.test/pay' }] }]);
    expect(live.composerContext?.('s1')).toMatchObject({
      kind: 'browser-tab',
      id: 'work/9001.p1',
      label: 'work · Payment',
    });
    expect(live.composerContext?.('s1')?.content).toContain('https://shop.test/pay');
    const open = vi.fn<(tab: TransientTab) => void>();
    switchLiveTab({ identity: work, tab }, { identity: work, tab }, open, vi.fn());
    const reopened = open.mock.calls[0]?.[0];
    expect(reopened).toMatchObject({ id: live.id, retainComposer: true, composerAside: true });
    expect(reopened?.composerContext?.('s1')).toEqual(live.composerContext?.('s1'));
    // Once the tab is gone, the values from when it opened stay.
    publish([]);
    expect(browserComposerContext('s1', { identity: work, tab }).label).toBe('work · Checkout');
  });

  it('shows snapshots when Author is installed and a closed tab once the hub drops it', () => {
    const absent = renderPlugin(BrowserLivePanel, {
      ...slotPropsFixture({ sessionId: 's1' }).props,
      opened: { identity: work, tab },
    });
    expect(absent.includes('Snapshot to Author')).toBe(false);
    expect(absent.includes('Turn on Author to annotate')).toBe(false);

    const installed = slotPropsFixture({ sessionId: 's1', slotData: authorSlot(vi.fn()) }).props;
    const installedRender = renderPlugin(BrowserLivePanel, {
      ...installed,
      opened: { identity: work, tab },
    });
    expect(installedRender.includes('Snapshot to Author')).toBe(true);
    // The host runs the declaration's parse gate before a fill reaches slotData.
    expect(authorSourceActionSlot.parse!({ version: 2, createTab: () => null })).toBeNull();
    expect(authorSourceActionSlot.parse!(null)).toBeNull();

    publish([{ ...work, tabs: [] }]);
    const closed = renderPlugin(BrowserLivePanel, {
      ...slotPropsFixture({ sessionId: 's1' }).props,
      opened: { identity: work, tab },
    });
    expect(closed.includes('This tab is closed')).toBe(true);
    expect(closed.includes('The last frame stays here.')).toBe(false);
  });

  it('shows an asleep identity as closed and a tab Po left as watched', () => {
    const opened = { opened: { identity: work, tab } };
    publish([{ ...work, tabs: [{ ...tab, current: false }] }]);
    expect(
      renderPlugin(BrowserLivePanel, { ...slotPropsFixture({ sessionId: 's1' }).props, ...opened }).includes(
        'Watching',
      ),
    ).toBe(true);
    publish([{ ...work, state: 'asleep' }]);
    expect(
      renderPlugin(BrowserLivePanel, { ...slotPropsFixture({ sessionId: 's1' }).props, ...opened }).includes('Closed'),
    ).toBe(true);
    publish([]);
    expect(
      renderPlugin(BrowserLivePanel, { ...slotPropsFixture({ sessionId: null }).props, ...opened }).error,
    ).toBeUndefined();
  });

  it('opens the snapshot in the tab Author returns, and shows a failure message', async () => {
    const replies: unknown[] = [
      { ok: true, path: '.tmp/po-browse/snapshots/work/shop.png' },
      { ok: false, message: 'This tab has closed.' },
      { ok: true, path: '.tmp/x.png' },
    ];
    const { invokeServerMethod, stop } = bind(() => replies.shift());
    stopRuntime = stop;
    const authorTab = { id: 'author-x', label: 'shop.png', panel: () => null };
    const createTab = vi.fn(() => authorTab);
    const open = vi.fn();
    const target = { sessionId: 's1', tabId: '9001.p1', identity: 'work', url: 'https://shop.test/cart' };

    expect(await snapshotToAuthor(t, takeBrowseSnapshot, target, { createTab }, open)).toBe('idle');
    expect(invokeServerMethod.mock.calls[0]?.[0]).toMatchObject({
      method: 'snapshot',
      input: { tabId: '9001.p1', identity: 'work', host: 'shop.test' },
    });
    expect(createTab).toHaveBeenCalledWith({ sessionId: 's1', path: '.tmp/po-browse/snapshots/work/shop.png' });
    expect(open).toHaveBeenCalledWith(authorTab);

    expect(await snapshotToAuthor(t, takeBrowseSnapshot, target, { createTab }, open)).toEqual({
      error: 'This tab has closed.',
    });
    const refusing = {
      createTab: () => {
        throw new Error('Author source opening requires a session and a repository-relative path.');
      },
    };
    expect(await snapshotToAuthor(t, takeBrowseSnapshot, target, refusing, open)).toEqual({
      error: 'Author source opening requires a session and a repository-relative path.',
    });
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('waking a browser from the live tab', () => {
  const asleep: BrowseIdentityWire = { ...work, state: 'asleep', tabs: [{ ...tab, current: false }] };
  const find = (fallback: boolean) => {
    const identity = findBrowseTab('s1', 'work', '')?.identity;
    const next = identity && rebindTab(identity, tab.url, fallback);
    return identity && next ? { identity, tab: next } : undefined;
  };
  const subscribe = (listener: () => void) => browseActivitySource.subscribe(listener);

  it('names the cause, waking first, then a failed wake, then the browser state', () => {
    expect(notCurrentCause(work, false, 'idle')).toBeUndefined();
    expect(notCurrentCause(work, true, 'idle')).toEqual({ cause: 'closed' });
    expect(notCurrentCause(asleep, true, 'idle')).toEqual({ cause: 'asleep' });
    expect(notCurrentCause({ state: 'crashed' }, true, 'idle')).toEqual({ cause: 'crashed' });
    expect(notCurrentCause(asleep, true, 'waking')).toEqual({ cause: 'waking' });
    expect(notCurrentCause(asleep, true, { error: 'No' })).toEqual({ cause: 'wake-failed', error: 'No' });
  });

  it('relaunches with the kept web pages and the same window', () => {
    const kept = { ...asleep, window: 'headless' as const, tabs: [tab, { ...tab, id: 'x', url: 'about:blank' }] };
    expect(wakeRequest(kept)).toEqual({
      method: 'relaunch',
      profileName: 'work',
      headless: true,
      urls: ['https://shop.test/cart'],
    });
  });

  it('picks the watched page once running, or the current or first tab as a fallback', () => {
    expect(rebindTab(asleep, tab.url, true)).toBeUndefined();
    const other = { ...tab, id: 'o', url: 'https://other.test/', current: true };
    const running = { ...work, tabs: [{ ...tab, id: 'n' }, other] };
    expect(rebindTab(running, tab.url, false)?.id).toBe('n');
    expect(rebindTab({ ...work, tabs: [other] }, tab.url, false)).toBeUndefined();
    expect(rebindTab({ ...work, tabs: [other] }, tab.url, true)?.id).toBe('o');
    expect(rebindTab({ ...work, tabs: [] }, tab.url, true)).toBeUndefined();
  });

  it('keeps the tab and shows the reason when the wake fails', async () => {
    publish([asleep]);
    const listen = vi.fn(subscribe);
    const result = await wakeAndWatch(
      t,
      runBrowserCallback,
      async () => ({ ok: false, error: 'No screen' }),
      find,
      listen,
    );
    expect(result).toEqual({ error: 'No screen' });
    expect(listen).not.toHaveBeenCalled();
  });

  it('rebinds as soon as the hub lists the watched page in the woken browser', async () => {
    vi.useFakeTimers();
    publish([asleep]);
    const pending = wakeAndWatch(t, runBrowserCallback, async () => ({ ok: true }), find, subscribe);
    await vi.advanceTimersByTimeAsync(0);
    // Still asleep: the kept tab with the same URL must not count.
    publish([{ ...asleep, tabs: [{ ...tab, id: 'kept' }] }]);
    await vi.advanceTimersByTimeAsync(0);
    publish([{ ...work, tabs: [{ ...tab, id: 'new' }] }]);
    await expect(pending).resolves.toMatchObject({ target: { tab: { id: 'new' } } });
  });

  it('settles for the current tab after the timeout, or says the page did not come back', async () => {
    vi.useFakeTimers();
    publish([{ ...work, tabs: [{ ...tab, id: 'other', url: 'https://other.test/' }] }]);
    const fallback = wakeAndWatch(t, runBrowserCallback, async () => ({ ok: true }), find, subscribe);
    await vi.advanceTimersByTimeAsync(WAKE_REBIND_TIMEOUT_MS);
    await expect(fallback).resolves.toMatchObject({ target: { tab: { id: 'other' } } });

    publish([{ ...work, tabs: [] }]);
    const empty = wakeAndWatch(t, runBrowserCallback, async () => ({ ok: true }), find, subscribe);
    await vi.advanceTimersByTimeAsync(WAKE_REBIND_TIMEOUT_MS);
    await expect(empty).resolves.toEqual({
      error: 'The browser woke up, but this page did not come back.',
    });
  });

  it('closes the old live tab only when the woken tab has a new id', () => {
    const open = vi.fn();
    const close = vi.fn();
    switchLiveTab({ identity: work, tab }, { identity: work, tab }, open, close);
    expect(open.mock.calls[0]?.[0]).toMatchObject({ id: 'browse-live-work-9001-p1' });
    expect(close).not.toHaveBeenCalled();
    switchLiveTab({ identity: work, tab }, { identity: work, tab: { ...tab, id: '9002.p1' } }, open, close);
    expect(open.mock.calls[1]?.[0]).toMatchObject({ id: 'browse-live-work-9002-p1' });
    expect(close).toHaveBeenCalledWith('browse-live-work-9001-p1');
  });

  it('offers Wake and watch for an asleep profile browser and only Open Browsers for a temporary one', () => {
    publish([asleep]);
    const props = { ...slotPropsFixture({ sessionId: 's1' }).props, opened: { identity: work, tab } };
    const sleeping = renderPlugin(BrowserLivePanel, props);
    expect(sleeping.includes('This browser is asleep')).toBe(true);
    expect(sleeping.html).toContain('data-testid="browser-live-wake"');
    expect(sleeping.html).toContain('data-testid="browser-live-open-browsers"');

    publish([{ ...asleep, profile: false }]);
    const temporary = renderPlugin(BrowserLivePanel, props);
    expect(temporary.html).not.toContain('data-testid="browser-live-wake"');
    expect(temporary.html).toContain('data-testid="browser-live-open-browsers"');

    publish([{ ...work, tabs: [] }]);
    const closed = renderPlugin(BrowserLivePanel, props);
    expect(closed.includes('This tab is closed')).toBe(true);
    expect(closed.html).not.toContain('data-testid="browser-live-wake"');
  });
});

describe('frame polling backoff', () => {
  it('doubles the wait on failures up to the cap, resets on a frame and stops on close', async () => {
    vi.useFakeTimers();
    const replies: BrowseFrameOutput[] = [
      ...Array.from({ length: 6 }, () => ({ state: 'timeout' }) as BrowseFrameOutput),
      { state: 'unchanged', seq: 1 },
      { state: 'error' },
      { state: 'closed' },
    ];
    const at: number[] = [];
    pollFrames(
      async () => {
        at.push(Date.now());
        return replies.shift()!;
      },
      () => {},
    );
    await vi.advanceTimersByTimeAsync(FRAME_BACKOFF_MAX_MS * 10);
    const gaps = at.slice(1).map((time, index) => time - at[index]!);
    const doubled = (n: number) => Math.min(FRAME_INTERVAL_MS * 2 ** n, FRAME_BACKOFF_MAX_MS);
    expect(gaps).toEqual([1, 2, 3, 4, 5, 6].map(doubled).concat(FRAME_INTERVAL_MS, doubled(1)));
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
