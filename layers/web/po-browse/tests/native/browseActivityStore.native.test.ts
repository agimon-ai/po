import { registerLocaleCatalog, setLocale, type WebPluginRuntime } from '@agimon-ai/po-core/native';
import { afterEach, describe, expect, it, vi } from 'vitest';

// These shallow element-shape assertions call views without a React renderer.
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const core = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...core, useT: () => core.t };
});

vi.mock('react-native', () => ({ Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}), hairlineWidth: 1 } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  ...Object.fromEntries(
    [
      'AlertIcon',
      'Button',
      'ChevronDownIcon',
      'ChevronRightIcon',
      'CloseIcon',
      'Dot',
      'DropdownMenu',
      'DropdownMenuContent',
      'DropdownMenuItem',
      'DropdownMenuSeparator',
      'DropdownMenuTrigger',
      'EmptyState',
      'GlobeIcon',
      'KebabIcon',
      'LiveDuration',
      'LoadingState',
      'Panel',
    ].map((name) => [name, name]),
  ),
  fontOf: () => '',
}));

import { BrowserActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserActivitySection.native';
import { BrowsersPanelView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowsersPanelView.native';
import {
  browseActivity,
  browseActivityChannel,
  browseActivitySource,
  browseLiveFrameChannel,
  closeBrowse,
  fetchBrowseFrame,
  findBrowseTab,
  listenBrowseLiveFrames,
  manageBrowse,
  sendBrowseLiveFrame,
  startBrowseRuntime,
  takeBrowseSnapshot,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseActivityStore.native';
import { visibleIdentities } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseModel';
import type { BrowseActivityPayload } from '../../src/types/webBrowseActivity';

const tab = (id: string, current = false) => ({
  id,
  title: id,
  url: `https://${id}.test/`,
  current,
  lastAccessedAt: 0,
});
const identity = (id: string, state = 'idle', tabs: unknown[] = []) => ({
  id,
  name: id,
  state,
  window: 'headed',
  lastUsedAt: 0,
  tabs,
});
const session = (sessionId: string | null) => browseActivity.select(browseActivity.store.state, sessionId);

function bind(reply: (call: unknown, signal?: AbortSignal) => Promise<unknown>) {
  const invokeServerMethod = vi.fn(reply);
  const stop = startBrowseRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
  return { invokeServerMethod, stop };
}

afterEach(() => browseActivity.reset());

describe('the browse native store channel', () => {
  it('keeps each session separately and drops one with its session', () => {
    // Before the hub's first list the browsers are unknown, not absent.
    expect(session('s2').loaded).toBe(false);
    browseActivityChannel.apply('s1', browseActivityChannel.parse({ identities: [identity('work')] })!);
    browseActivityChannel.apply('s2', browseActivityChannel.parse({ identities: [] })!);
    expect(session('s2').loaded).toBe(true);
    expect(session('s1').identities).toHaveLength(1);
    expect(session('s2').identities).toEqual([]);
    expect(session(null).identities).toEqual([]);

    browseActivityChannel.drop('s1');
    expect(browseActivity.store.state.s1).toBeUndefined();
    expect(browseActivityChannel.parse('junk')).toBeNull();
    expect(browseActivityChannel.parse({ identities: 'no' })).toBeNull();
    expect(browseActivityChannel.parse({ identities: [{ id: 1 }] })).toEqual({ identities: [] });
  });

  it('drops identities with an unknown state or window, and malformed tabs', () => {
    const parsed = browseActivityChannel.parse({
      identities: [
        identity('ok', 'active', [tab('a'), { id: 'b' }]),
        identity('odd', 'dreaming'),
        { ...identity('nowin'), window: 'floating' },
      ],
    }) as BrowseActivityPayload | null;
    expect(parsed?.identities.map((item) => item.id)).toEqual(['ok']);
    expect(parsed?.identities[0]?.tabs.map((item) => item.id)).toEqual(['a']);
  });

  it('lights the rail only while an identity is active, and finds a tab by id', () => {
    browseActivityChannel.apply(
      's1',
      browseActivityChannel.parse({ identities: [identity('work', 'idle', [tab('t')])] })!,
    );
    expect(browseActivitySource.isActive('s1')).toBe(false);
    const listener = vi.fn();
    const stop = browseActivitySource.subscribe(listener);
    browseActivityChannel.apply(
      's1',
      browseActivityChannel.parse({ identities: [identity('work', 'active', [tab('t')])] })!,
    );
    expect(listener).toHaveBeenCalled();
    expect(browseActivitySource.isActive('s1')).toBe(true);
    expect(browseActivitySource.isActive('s2')).toBe(false);
    stop();

    expect(findBrowseTab('s1', 'work', 't')?.tab?.id).toBe('t');
    expect(findBrowseTab('s1', 'work', 'gone')?.tab).toBeUndefined();
    expect(findBrowseTab('s1', 'nobody', 't')).toBeUndefined();
  });
});

describe('the browse method callers', () => {
  it('reports errors before the runtime binds and after it disposes', async () => {
    expect(await fetchBrowseFrame('s1', '1.p')).toEqual({ state: 'error' });
    expect(await takeBrowseSnapshot('s1', { tabId: '1.p', identity: 'work', host: 'x' })).toEqual({
      ok: false,
      message: 'The browser view is not connected.',
    });
  });

  it('calls the session-scoped browse service and accepts only well-formed replies', async () => {
    const replies: unknown[] = [
      { state: 'ok', src: 'data:image/jpeg;base64,AAAA' },
      { state: 'ok', src: 'javascript:alert(1)' },
      { state: 'closed' },
      { state: 'timeout' },
      'junk',
    ];
    const { invokeServerMethod, stop } = bind(async () => replies.shift());
    expect(await fetchBrowseFrame('s1', '1.p')).toEqual({ state: 'ok', src: 'data:image/jpeg;base64,AAAA' });
    expect(invokeServerMethod).toHaveBeenCalledWith({
      mount: { scope: 'session', sessionId: 's1' },
      service: 'browse',
      method: 'frame',
      input: { tabId: '1.p' },
    });
    expect(await fetchBrowseFrame('s1', '1.p')).toEqual({ state: 'error' });
    expect(await fetchBrowseFrame('s1', '1.p')).toEqual({ state: 'closed' });
    expect(await fetchBrowseFrame('s1', '1.p')).toEqual({ state: 'timeout' });
    expect(await fetchBrowseFrame('s1', '1.p')).toEqual({ state: 'error' });
    stop();
    expect(await fetchBrowseFrame('s1', '1.p')).toEqual({ state: 'error' });
  });

  it('passes snapshot replies through and turns anything else into a message', async () => {
    const replies: unknown[] = [
      { ok: true, path: '.tmp/po-browse/snapshots/work/a.png' },
      { ok: false, message: 'This tab has closed.' },
      { ok: true, path: '' },
    ];
    const { stop } = bind(async () => replies.shift());
    const input = { tabId: '1.p', identity: 'work', host: 'a.test' };
    expect(await takeBrowseSnapshot('s1', input)).toEqual({ ok: true, path: '.tmp/po-browse/snapshots/work/a.png' });
    expect(await takeBrowseSnapshot('s1', input)).toEqual({ ok: false, message: 'This tab has closed.' });
    expect(await takeBrowseSnapshot('s1', input)).toEqual({ ok: false, message: 'Po could not take the snapshot.' });
    stop();
  });

  it('closes tabs and browsers and reports a partial or failed close as a sentence', async () => {
    expect(await closeBrowse('s1', { tabIds: ['1.p'] })).toBe('Po could not close this tab.');
    const replies: unknown[] = [{ closed: 2 }, { closed: 0 }, { closed: 1 }, 'junk', 'junk'];
    const { invokeServerMethod, stop } = bind(async () => replies.shift());
    expect(await closeBrowse('s1', { tabIds: ['1.p', '2.p'] })).toBeUndefined();
    expect(invokeServerMethod).toHaveBeenCalledWith({
      mount: { scope: 'session', sessionId: 's1' },
      service: 'browse',
      method: 'close',
      input: { tabIds: ['1.p', '2.p'] },
    });
    expect(await closeBrowse('s1', { tabIds: [], identityIds: ['work'] })).toBeUndefined();
    expect(invokeServerMethod).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: { tabIds: [], identityIds: ['work'] } }),
    );
    browseActivityChannel.apply('s1', browseActivityChannel.parse({ identities: [] })!);
    expect(await closeBrowse('s1', { tabIds: ['1.p', '2.p'] })).toBe('Po could not close every tab.');
    expect(await closeBrowse('s1', { tabIds: [], identityIds: ['work'] })).toBe('Po could not close this browser.');
    expect(await closeBrowse('s1', { tabIds: [], identityIds: ['a', 'b'] })).toBe('Po could not close these browsers.');
    expect(await closeBrowse('s1', { tabIds: [] })).toBeUndefined();
    expect(invokeServerMethod).toHaveBeenCalledTimes(5);
    stop();
  });

  it('hides a close at once, keeps it hidden through a mid-close publish, and shows a failure again', async () => {
    const publish = () =>
      browseActivityChannel.apply(
        's1',
        browseActivityChannel.parse({
          identities: [identity('work', 'active', [tab('a'), tab('b')]), identity('old', 'asleep')],
        })!,
      );
    const shown = () =>
      visibleIdentities(session('s1')).map((item) => `${item.id}:${item.tabs.map((t) => t.id).join(',')}`);
    publish();
    let answer: (reply: unknown) => void = () => undefined;
    const { stop } = bind(() => new Promise((resolve) => (answer = resolve)));

    const closing = closeBrowse('s1', { tabIds: ['a'], identityIds: ['old'] });
    expect(shown()).toEqual(['work:b']);
    publish();
    expect(shown()).toEqual(['work:b']);
    answer({ closed: 1 });
    expect(await closing).toBeUndefined();
    publish();
    expect(shown()).toEqual(['work:a,b', 'old:']);

    const failing = closeBrowse('s1', { tabIds: ['b'] });
    expect(shown()).toEqual(['work:a', 'old:']);
    answer({ closed: 0 });
    expect(await failing).toBe('Po could not close this tab.');
    expect(shown()).toEqual(['work:a,b', 'old:']);
    expect(session('s1').error).toBe('Po could not close this tab.');
    stop();
  });
});

describe('the native browser views before the first list', () => {
  it('show a loading state while loading, and the empty state once the list is known', () => {
    expect(BrowsersPanelView({ identities: [], loading: true }).type).toBe('LoadingState');
    expect(BrowsersPanelView({ identities: [] }).type).toBe('EmptyState');
    expect(BrowserActivitySection({ identities: [], loading: true }).type).toBe('LoadingState');
    expect(BrowserActivitySection({ identities: [] }).type).toBe('EmptyState');
    expect(BrowserActivitySection({ identities: [], loading: true, stale: true }).type).not.toBe('LoadingState');
    expect(BrowserActivitySection({ identities: [], error: 'Could not close' }).type).not.toBe('EmptyState');
  });
});

it('tracks a pending profile action and reports server and transport failures', async () => {
  let answer: (reply: unknown) => void = () => undefined;
  const { invokeServerMethod, stop } = bind(() => new Promise((resolve) => (answer = resolve)));
  const sleep = { method: 'sleep', profileName: 'work' } as const;
  try {
    const pending = manageBrowse('s1', sleep, 'Putting to sleep');
    expect(session('s1').busy).toEqual({ work: 'Putting to sleep' });
    expect(session('s2').busy).toBeUndefined();
    expect(invokeServerMethod).toHaveBeenCalledWith({
      mount: { scope: 'session', sessionId: 's1' },
      service: 'browse',
      method: 'sleep',
      input: { profileName: 'work' },
    });
    answer({ ok: false, message: 'Another session is using this browser.' });
    await pending;
    expect(session('s1').busy).toEqual({});
    expect(session('s1').error).toBe('Po could not reach this browser.');

    invokeServerMethod.mockResolvedValueOnce({ ok: true });
    const urls = ['https://mail.test/'];
    await manageBrowse('s1', { method: 'relaunch', profileName: 'work', headless: true, urls }, 'Waking');
    expect(invokeServerMethod).toHaveBeenLastCalledWith({
      mount: { scope: 'session', sessionId: 's1' },
      service: 'browse',
      method: 'relaunch',
      input: { profileName: 'work', headless: true, urls },
    });
    expect(session('s1').error).toBeUndefined();

    invokeServerMethod.mockRejectedValueOnce(new Error('transport down'));
    await manageBrowse('s1', sleep, 'Putting to sleep');
    expect(session('s1').busy).toEqual({});
    expect(session('s1').error).toBe('Po could not reach this browser.');
  } finally {
    stop();
  }
});

it('shows profile-control wrappers in the selected language without changing the request', async () => {
  const message = 'Po could not reopen this browser.';
  const { stop, invokeServerMethod } = bind(async () => ({ ok: false, message }));
  const remove = registerLocaleCatalog('zh-CN', { 'browse.manage.relaunchFailed': 'Po 无法重新打开此浏览器。' });
  const request = {
    method: 'relaunch' as const,
    profileName: 'work',
    headless: false,
    urls: ['https://mail.test/原文'],
  };
  try {
    for (const locale of ['en', 'zh-CN', 'en'] as const) {
      setLocale(locale);
      await manageBrowse('s1', request, 'busy');
      expect(session('s1').error).toBe(locale === 'zh-CN' ? 'Po 无法重新打开此浏览器。' : message);
      expect(invokeServerMethod).toHaveBeenLastCalledWith({
        mount: { scope: 'session', sessionId: 's1' },
        service: 'browse',
        method: 'relaunch',
        input: { profileName: request.profileName, headless: false, urls: request.urls },
      });
    }
  } finally {
    setLocale('en');
    remove();
    stop();
  }
});

it('keeps the replacement runtime connected when the old runtime disposes', async () => {
  const old = bind(async () => ({ state: 'closed' }));
  const replacement = bind(async () => ({ state: 'unchanged', seq: 3 }));
  try {
    old.stop();
    expect(await fetchBrowseFrame('s1', '1.p', 3)).toEqual({ state: 'unchanged', seq: 3 });
    expect(old.invokeServerMethod).not.toHaveBeenCalled();
    expect(replacement.invokeServerMethod).toHaveBeenCalledExactlyOnceWith({
      mount: { scope: 'session', sessionId: 's1' },
      service: 'browse',
      method: 'frame',
      input: { tabId: '1.p', since: 3 },
    });
  } finally {
    replacement.stop();
  }
});

it('uses a generic snapshot error for a transport rejection without an error message', async () => {
  const { stop } = bind(() => Promise.reject(null));
  try {
    expect(await takeBrowseSnapshot('s1', { tabId: '1.p', identity: 'work', host: 'mail.test' })).toEqual({
      ok: false,
      message: 'Po could not take the snapshot.',
    });
  } finally {
    stop();
  }
});

describe('the browse native live frame adapter', () => {
  it('declares an ephemeral browse_live_frame channel that validates versioned server payloads', () => {
    expect(browseLiveFrameChannel.ephemeral).toBe(true);
    expect(browseLiveFrameChannel.channel).toBe('browse_live_frame');
    expect(
      browseLiveFrameChannel.parse({ v: 1, kind: 'frame', viewerId: 'v_1', pageId: 'p1', seq: 1, jpeg: 'abc' }),
    ).toEqual({ v: 1, kind: 'frame', viewerId: 'v_1', pageId: 'p1', seq: 1, jpeg: 'abc' });
    expect(browseLiveFrameChannel.parse({ v: 1, kind: 'end', viewerId: 'v_1', pageId: 'p1' })).toEqual({
      v: 1,
      kind: 'end',
      viewerId: 'v_1',
      pageId: 'p1',
    });
    expect(browseLiveFrameChannel.parse({ v: 2, kind: 'end', viewerId: 'v_1', pageId: 'p1' })).toBeNull();
    expect(
      browseLiveFrameChannel.parse({ v: 1, kind: 'frame', viewerId: 'v_1', pageId: 'p1', seq: -1, jpeg: '' }),
    ).toBeNull();
  });

  it('routes targeted payloads by session and viewer and drops only the closed session', () => {
    const s1A: unknown[] = [];
    const s1Pending: unknown[] = [];
    const s2A: unknown[] = [];
    const off1A = listenBrowseLiveFrames('s1', 'v_a', (payload) => s1A.push(payload));
    const off1Pending = listenBrowseLiveFrames('s1', 'v_pending', (payload) => s1Pending.push(payload));
    const off2A = listenBrowseLiveFrames('s2', 'v_b', (payload) => s2A.push(payload));
    try {
      const frame = { v: 1 as const, kind: 'frame' as const, viewerId: 'v_a', pageId: 'p1', seq: 1, jpeg: 'AAAA' };
      browseLiveFrameChannel.apply('s2', frame);
      expect(s1A).toEqual([]);
      expect(s2A).toEqual([]);

      browseLiveFrameChannel.apply('s1', frame);
      expect(s1A).toEqual([frame]);
      expect(s1Pending).toEqual([]);
      expect(s2A).toEqual([]);

      browseLiveFrameChannel.drop('s1');
      // Only a viewer that has already received a frame gets a synthetic end on drop.
      expect(s1A).toEqual([frame, { v: 1, kind: 'end', viewerId: 'v_a', pageId: 'p1' }]);
      expect(s1Pending).toEqual([]);

      const frameB = { v: 1 as const, kind: 'frame' as const, viewerId: 'v_b', pageId: 'p2', seq: 2, jpeg: 'BBBB' };
      browseLiveFrameChannel.apply('s2', frameB);
      expect(s2A).toEqual([frameB]);
    } finally {
      off1A();
      off1Pending();
      off2A();
    }
  });

  it('handles missing, throwing, replaced, and disposed sendSessionFrame runtimes safely', () => {
    const subscribe = { v: 1 as const, action: 'subscribe' as const, pageId: 'p1', viewerId: 'v_1' };
    expect(sendBrowseLiveFrame('s1', subscribe)).toBe(false);

    const legacyStop = startBrowseRuntime({
      invokeServerMethod: vi.fn(),
    } as unknown as WebPluginRuntime);
    expect(sendBrowseLiveFrame('s1', subscribe)).toBe(false);
    legacyStop();

    const sendA = vi.fn(() => {
      throw new Error('closed');
    });
    const stopA = startBrowseRuntime({
      invokeServerMethod: vi.fn(),
      sendSessionFrame: sendA,
    } as unknown as WebPluginRuntime);
    expect(sendBrowseLiveFrame('s1', subscribe)).toBe(false);
    expect(sendA).toHaveBeenCalledExactlyOnceWith('s1', { type: 'browse_live_frame', payload: subscribe });

    const sendB = vi.fn();
    const stopB = startBrowseRuntime({
      invokeServerMethod: vi.fn(),
      sendSessionFrame: sendB,
    } as unknown as WebPluginRuntime);
    stopA();
    expect(sendBrowseLiveFrame('s1', subscribe)).toBe(true);
    expect(sendB).toHaveBeenCalledExactlyOnceWith('s1', { type: 'browse_live_frame', payload: subscribe });

    // Replacing a push-capable runtime with a non-push runtime clears the old sender.
    const stopLegacyReplacement = startBrowseRuntime({
      invokeServerMethod: vi.fn(),
    } as unknown as WebPluginRuntime);
    stopB();
    expect(sendBrowseLiveFrame('s1', subscribe)).toBe(false);
    stopLegacyReplacement();
  });

  it('forwards AbortSignal to fetchBrowseFrame and reports abort rejections as error', async () => {
    const controller = new AbortController();
    const { invokeServerMethod, stop } = bind((_call, signal) => {
      expect(signal).toBe(controller.signal);
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    });
    try {
      expect(await fetchBrowseFrame('s1', '1.p', 2, controller.signal)).toEqual({ state: 'error' });
      expect(invokeServerMethod).toHaveBeenCalledExactlyOnceWith(
        {
          mount: { scope: 'session', sessionId: 's1' },
          service: 'browse',
          method: 'frame',
          input: { tabId: '1.p', since: 2 },
        },
        controller.signal,
      );
    } finally {
      stop();
    }
  });
});
