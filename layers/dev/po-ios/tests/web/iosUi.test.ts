import type { WebPluginRuntime } from '@agimon-ai/po-core/web';
import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  iosActivityTab,
  IosActivityPanel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/IosActivityPanel';
import {
  IosDevicePanel,
  iosDeviceTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/IosDevicePanel';
import {
  iosActivity,
  iosActivityChannel,
  fetchIosFrame,
  shareIosBuild,
  startIosRuntime,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosActivityStore';
import * as webPort from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosActivityStore';
import * as nativePort from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosActivityStore.native';
import { pollIosFrames } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosFrames';
import { canViewDevice } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosViewModel';
import type { IosDeviceView, IosFrameReply } from '../../src/types/iosUi';

const SESSION_ID = 's1';
const FRAME_SRC = 'data:image/png;base64,YQ==';
const device: IosDeviceView = {
  id: 'sim',
  name: 'Actual simulator',
  kind: 'simulator',
  detail: 'iOS',
  state: 'owned',
  leaseId: 'lease',
  capture: 'available',
};
let stopRuntime: (() => void) | undefined;
afterEach(() => {
  stopRuntime?.();
  stopRuntime = undefined;
  iosActivity.reset();
  vi.useRealTimers();
});

function bind(reply: unknown) {
  const invokeServerMethod = vi.fn(async () => reply);
  stopRuntime = startIosRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
  return invokeServerMethod;
}

function publish(devices: IosDeviceView[]) {
  iosActivityChannel.apply(SESSION_ID, iosActivityChannel.parse({ supported: true, devices })!);
}

describe('session-owned iOS Activity', () => {
  it('admits only DTO fields and strips leases for other-session devices', () => {
    const parsed = iosActivityChannel.parse({
      supported: true,
      devices: [{ ...device, state: 'other-session', url: 'bearer' }],
      url: 'bearer',
    });
    expect(parsed).toEqual({
      supported: true,
      devices: [
        {
          id: 'sim',
          name: 'Actual simulator',
          kind: 'simulator',
          detail: 'iOS',
          state: 'other-session',
          capture: 'available',
        },
      ],
    });
    expect(iosActivityChannel.parse({ supported: true, devices: [{ ...device, state: 'invented' }] })).toBeNull();
  });

  it('hides screen-view actions for physical devices, unavailable inventory, missing leases or unsupported capture', () => {
    expect(canViewDevice(device)).toBe(true);
    for (const blocked of [
      { ...device, kind: 'device' },
      { ...device, state: 'available' },
      { ...device, state: 'other-session' },
      { ...device, state: 'disconnected' },
      { ...device, leaseId: undefined },
      { ...device, capture: 'unsupported' },
    ]) {
      expect(canViewDevice(blocked as IosDeviceView)).toBe(false);
      publish([blocked as IosDeviceView]);
      const rendered = renderPlugin(iosActivityTab().panel, slotPropsFixture({ sessionId: SESSION_ID }).props);
      expect(rendered.error).toBeUndefined();
      expect(rendered.includes(device.name)).toBe(true);
      expect(rendered.includes('View screen')).toBe(false);
    }
  });

  it('renders actual inventory, no fictional app/build, and retains the host composer', () => {
    publish([
      { ...device, model: 'iPhone 16 Pro', runtime: 'iOS 18.5', lifecycle: 'booted' },
      { ...device, id: 'free', name: 'po-pool-free', state: 'available', capture: 'unsupported' },
      { ...device, id: 'phone', kind: 'device', name: 'Actual phone', state: 'disconnected', capture: 'unsupported' },
    ]);
    const rendered = renderPlugin(iosActivityTab().panel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('iPhone 16 Pro')).toBe(true);
    expect(rendered.includes('This session')).toBe(true);
    expect(rendered.includes('iOS 18.5')).toBe(true);
    expect(rendered.includes('Simulators')).toBe(true);
    expect(rendered.includes('iPhones')).toBe(true);
    expect(rendered.includes('Not connected')).toBe(true);
    expect(rendered.html.match(/Screen view is available for simulators only/g)).toHaveLength(1);
    expect(rendered.includes('Screen capture unsupported')).toBe(false);

    const card = renderPlugin(IosActivityPanel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(card.error).toBeUndefined();
    expect(card.includes('iPhone 16 Pro')).toBe(true);
    expect(card.includes('View screen')).toBe(true);
    expect(card.includes('Open iOS')).toBe(true);
    expect(card.includes('Actual phone')).toBe(false);
    expect(card.includes('po-pool-free')).toBe(false);
    expect(rendered.html.match(/View screen/g)).toHaveLength(2);
    for (const text of [
      'Latest build',
      'No build is registered',
      'Download build',
      'Copy download link',
      'Open in Po',
    ]) {
      expect(rendered.includes(text)).toBe(false);
    }
    expect(rendered.includes('Meadow')).toBe(false);
    const tab = iosDeviceTab(device);
    expect(tab).toMatchObject({ id: 'ios-device-sim-lease', retainComposer: true, composerAside: true });
    expect(tab.composerContext).toBeUndefined();
  });

  it('shows a compact empty card with simulator guidance and no action when no devices exist', () => {
    iosActivityChannel.apply(SESSION_ID, { supported: true, devices: [] });
    const rendered = renderPlugin(IosActivityPanel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="ios-devices-empty"');
    expect(rendered.includes('No iOS devices found')).toBe(true);
    expect(rendered.includes('Po starts a simulator when it needs to run your app.')).toBe(true);
    iosActivityChannel.apply(SESSION_ID, { supported: false, devices: [] });
    const unsupported = renderPlugin(IosActivityPanel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(unsupported.includes('iOS is unavailable on this host.')).toBe(true);
    expect(unsupported.html).not.toContain('ios-devices-empty');
  });

  it('shows checking text while inventory is pending, not unavailable or released', () => {
    const card = renderPlugin(IosActivityPanel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(card.error).toBeUndefined();
    expect(card.includes('Checking iOS on this host.')).toBe(true);
    expect(card.includes('iOS is unavailable')).toBe(false);

    const viewer = renderPlugin(IosDevicePanel, {
      ...slotPropsFixture({ sessionId: SESSION_ID }).props,
      opened: device,
    });
    expect(viewer.error).toBeUndefined();
    expect(viewer.includes('Checking status')).toBe(true);
    expect(viewer.includes('Checking whether this session still holds the simulator.')).toBe(true);
    expect(viewer.includes('ownership changed')).toBe(false);
    expect(viewer.html).not.toContain('<img');
  });

  it('shows the latest build summary in the dock card and build actions in the iOS tab', () => {
    iosActivityChannel.apply(SESSION_ID, {
      supported: true,
      devices: [device],
      build: { id: 'build', name: 'App.ipa', artifactPath: 'app.ipa', size: 123, registeredAt: '2026-06-01' },
    });
    const card = renderPlugin(IosActivityPanel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(card.error).toBeUndefined();
    expect(card.includes('Latest build: App.ipa')).toBe(true);
    expect(card.includes('Open iOS')).toBe(true);
    expect(card.includes('Download build')).toBe(false);

    const tab = renderPlugin(iosActivityTab().panel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(tab.error).toBeUndefined();
    for (const text of ['Latest build', 'App.ipa', 'Download build', 'Copy download link', 'Open in Po']) {
      expect(tab.includes(text)).toBe(true);
    }
    expect(tab.includes('Install on iPhone')).toBe(false);
  });

  it('removes pixels when a viewer lease no longer belongs to this session', () => {
    publish([{ ...device, state: 'other-session', leaseId: undefined }]);
    const rendered = renderPlugin(IosDevicePanel, {
      ...slotPropsFixture({ sessionId: SESSION_ID }).props,
      opened: device,
    });
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('ownership changed')).toBe(true);
    expect(rendered.includes('This session')).toBe(false);
    expect(rendered.includes('Po controls')).toBe(false);
    expect(rendered.html).not.toContain('<img');
    expect(rendered.html).not.toContain('textarea');
    expect(rendered.includes('Meadow')).toBe(false);
  });

  it('uses authenticated session methods and rejects non-image frame URLs', async () => {
    const invoke = bind({ state: 'ok', src: 'https://untrusted.test/frame', hash: 'hash', capturedAt: 1 });
    expect(await fetchIosFrame(SESSION_ID, 'lease', 'old')).toMatchObject({ state: 'error' });
    expect(invoke).toHaveBeenCalledWith({
      mount: { scope: 'session', sessionId: SESSION_ID },
      service: 'ios',
      method: 'frame',
      input: { leaseId: 'lease', since: 'old' },
    });
  });

  it('returns real ephemeral share action results without changing the store', async () => {
    publish([device]);
    const before = iosActivity.store.state;
    bind({ ok: true, url: 'https://host.test/bearer', expiresAt: Date.now() + 10000 });
    expect(await shareIosBuild(SESSION_ID, 'build')).toMatchObject({ ok: true });
    expect(iosActivity.store.state).toBe(before);
    expect(JSON.stringify(iosActivity.store.state)).not.toContain('bearer');
  });
});

describe('visible-reader frame polling', () => {
  it('serializes requests, sends the last hash, and stops on release', async () => {
    vi.useFakeTimers();
    let resolve!: (reply: IosFrameReply) => void;
    const fetch = vi.fn(
      () =>
        new Promise<IosFrameReply>((done) => {
          resolve = done;
        }),
    );
    const receive = vi.fn();
    const stop = pollIosFrames(fetch, receive);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(1);
    resolve({ state: 'ok', src: FRAME_SRC, hash: 'one', capturedAt: 1 });
    await vi.advanceTimersByTimeAsync(750);
    expect(fetch).toHaveBeenLastCalledWith('one');
    resolve({ state: 'released' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(receive).toHaveBeenLastCalledWith({ state: 'released' });
    stop();
  });

  it('ignores an in-flight reply after unmount/visibility cleanup', async () => {
    let resolve!: (reply: IosFrameReply) => void;
    const receive = vi.fn();
    const stop = pollIosFrames(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      receive,
    );
    stop();
    resolve({ state: 'ok', src: FRAME_SRC, hash: 'late', capturedAt: 1 });
    await Promise.resolve();
    expect(receive).not.toHaveBeenCalled();
  });

  it('requests fresh pixels after an error instead of accepting unchanged for a cleared frame', async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn<() => Promise<IosFrameReply>>()
      .mockResolvedValueOnce({ state: 'ok', src: FRAME_SRC, hash: 'old', capturedAt: 1 })
      .mockResolvedValueOnce({ state: 'error', message: 'offline' })
      .mockResolvedValue({ state: 'released' });
    pollIosFrames(fetch, () => {});
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetch).toHaveBeenNthCalledWith(3, undefined);
  });
  it('backs off exponentially on consecutive frame errors up to 6000 ms and resets on ok or unchanged', async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn<() => Promise<IosFrameReply>>()
      .mockResolvedValueOnce({ state: 'error', message: 'e1' })
      .mockResolvedValueOnce({ state: 'error', message: 'e2' })
      .mockResolvedValueOnce({ state: 'error', message: 'e3' })
      .mockResolvedValueOnce({ state: 'error', message: 'e4' })
      .mockResolvedValueOnce({ state: 'error', message: 'e5' })
      .mockResolvedValueOnce({ state: 'ok', src: FRAME_SRC, hash: 'h1', capturedAt: 1 })
      .mockResolvedValueOnce({ state: 'unchanged', hash: 'h1', capturedAt: 2 })
      .mockResolvedValue({ state: 'released' });
    const stop = pollIosFrames(fetch, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(749);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1499);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5999);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(6000);
    expect(fetch).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(750);
    expect(fetch).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(750);
    expect(fetch).toHaveBeenCalledTimes(8);
    stop();
  });
});

describe.each([
  ['web', webPort],
  ['native', nativePort],
] as const)('%s iOS wire boundaries', (_name, port) => {
  let dispose: (() => void) | undefined;
  afterEach(() => {
    dispose?.();
    port.iosActivity.reset();
  });
  function activate(reply: unknown) {
    dispose?.();
    const invokeServerMethod = vi.fn(async () => reply);
    dispose = port.startIosRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
    return invokeServerMethod;
  }

  it('rejects malformed inventory and builds, and admits only public build metadata', () => {
    const build = { id: 'build', name: 'App', artifactPath: 'app.ipa', size: 123, registeredAt: '2026-06-01' };
    const invalid: unknown[] = [
      null,
      [],
      {},
      { supported: true, devices: null },
      { supported: true, devices: [null] },
      ...['id', 'name', 'detail', 'kind', 'state', 'capture', 'leaseId'].map((key) => ({
        supported: true,
        devices: [{ ...device, [key]: null }],
      })),
      ...Object.keys(build).map((key) => ({ supported: true, devices: [], build: { ...build, [key]: null } })),
    ];
    for (const value of invalid) expect(port.iosActivityChannel.parse(value)).toBeNull();
    expect(
      port.iosActivityChannel.parse({
        supported: true,
        devices: [{ ...device, leaseId: undefined }],
        build: { ...build, url: 'private' },
        error: 'Offline',
        url: 'private',
      }),
    ).toEqual({
      supported: true,
      devices: [
        {
          id: device.id,
          name: device.name,
          detail: device.detail,
          kind: device.kind,
          state: device.state,
          capture: device.capture,
        },
      ],
      build,
      error: 'Offline',
    });
    expect(port.iosActivityChannel.parse({ supported: false, devices: [], error: {} })).toEqual({
      supported: false,
      devices: [],
    });
  });

  it('notifies subscribers for session updates and stops notifying after unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = port.iosActivitySource.subscribe(listener);
    port.iosActivityChannel.apply(SESSION_ID, { supported: true, devices: [device] });
    expect(listener).toHaveBeenCalled();
    expect(port.iosActivitySource.isActive(SESSION_ID)).toBe(true);
    expect(port.iosActivitySource.isActive(null)).toBe(false);
    unsubscribe();
    listener.mockClear();
    port.iosActivityChannel.drop(SESSION_ID);
    expect(listener).not.toHaveBeenCalled();
    expect(port.iosActivitySource.isActive(SESSION_ID)).toBe(false);
  });

  it('admits PNG and matching-reader replies but sanitizes unavailable and malformed frames', async () => {
    const frame = { state: 'ok', src: FRAME_SRC, hash: 'new', capturedAt: 1 };
    activate(frame);
    await expect(port.fetchIosFrame(SESSION_ID, 'lease')).resolves.toEqual(frame);
    const unchanged = { state: 'unchanged', hash: 'new', capturedAt: 1 };
    activate(unchanged);
    await expect(port.fetchIosFrame(SESSION_ID, 'lease', 'new')).resolves.toEqual(unchanged);
    await expect(port.fetchIosFrame(SESSION_ID, 'lease')).resolves.toMatchObject({ state: 'error' });
    for (const reply of [
      null,
      { ...frame, src: 1 },
      { ...frame, src: 'https://host/private' },
      { ...frame, hash: null },
      { ...frame, capturedAt: null },
      { ...unchanged, hash: null },
      { ...unchanged, capturedAt: null },
    ]) {
      activate(reply);
      await expect(port.fetchIosFrame(SESSION_ID, 'lease', 'old')).resolves.toMatchObject({ state: 'error' });
    }
    activate({ state: 'capture-unavailable', message: 'https://host/private' });
    await expect(port.fetchIosFrame(SESSION_ID, 'lease')).resolves.toEqual({
      state: 'capture-unavailable',
      message: 'Screen capture is unavailable.',
    });
  });

  it('validates share expiry and URL scheme without persisting action results or server errors', async () => {
    const share = { ok: true, url: 'https://host/private', expiresAt: Date.now() + 10000 };
    const invoke = activate(share);
    await expect(port.shareIosBuild(SESSION_ID, 'build')).resolves.toEqual(share);
    expect(invoke).toHaveBeenCalledWith({
      mount: { scope: 'session', sessionId: SESSION_ID },
      service: 'ios',
      method: 'shareBuild',
      input: { buildId: 'build' },
    });
    for (const reply of [
      null,
      { ...share, url: null },
      { ...share, url: 'file:///private' },
      { ...share, expiresAt: 'later' },
      { ...share, expiresAt: 0 },
      { ok: false, reason: 'unavailable', message: 'https://host/private' },
    ]) {
      activate(reply);
      await expect(port.shareIosBuild(SESSION_ID, 'build')).resolves.toMatchObject({
        ok: false,
        reason: 'unavailable',
      });
    }
    activate({ ok: false, reason: 'remote-off', message: 'https://host/private' });
    await expect(port.shareIosBuild(SESSION_ID, 'build')).resolves.toEqual({
      ok: false,
      reason: 'remote-off',
      message: 'Remote access is off for this computer. Turn it on in Settings to share build links.',
    });
    activate({ ok: false, reason: 'missing', message: 'https://host/private' });
    await expect(port.shareIosBuild(SESSION_ID, 'build')).resolves.toMatchObject({
      ok: false,
      reason: 'missing',
    });
    activate({ ok: false, reason: 'changed', message: 'https://host/private' });
    await expect(port.shareIosBuild(SESSION_ID, 'build')).resolves.toMatchObject({
      ok: false,
      reason: 'changed',
    });
    expect(JSON.stringify(port.iosActivity.store.state)).not.toContain('private');
  });

  it('keeps a replacement invoker alive when an older runtime disposes', async () => {
    const oldDispose = port.startIosRuntime({ invokeServerMethod: vi.fn() } as unknown as WebPluginRuntime);
    const invoke = activate({ state: 'released' });
    oldDispose();
    await expect(port.fetchIosFrame(SESSION_ID, 'lease')).resolves.toEqual({ state: 'released' });
    expect(invoke).toHaveBeenCalledOnce();
    dispose!();
    await expect(port.fetchIosFrame(SESSION_ID, 'lease')).resolves.toMatchObject({ state: 'error' });
    await expect(port.shareIosBuild(SESSION_ID, 'build')).resolves.toMatchObject({ ok: false, reason: 'unavailable' });
    expect(invoke).toHaveBeenCalledOnce();
  });
});

it('localizes iOS controls and ownership while keeping device identity and lease state raw', async () => {
  const { registerLocaleCatalog, setLocale, resetLocaleForTests } = await import('@agimon-ai/po-core/web');
  registerLocaleCatalog('zh-CN', {
    'ios.ui.simulators': '模拟器',
    'ios.ui.viewScreen': '查看屏幕',
    'ios.ui.thisSessionText': '此会话',
  });
  setLocale('zh-CN');
  try {
    publish([device]);
    const rendered = renderPlugin(iosActivityTab().panel, slotPropsFixture({ sessionId: SESSION_ID }).props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('模拟器');
    expect(rendered.html).toContain('查看屏幕');
    expect(rendered.html).toContain('此会话');
    expect(rendered.html).toContain('Actual simulator');
    expect(iosActivity.select(iosActivity.store.state, SESSION_ID).devices[0]).toMatchObject({
      state: 'owned',
      leaseId: 'lease',
    });
  } finally {
    resetLocaleForTests();
  }
});
