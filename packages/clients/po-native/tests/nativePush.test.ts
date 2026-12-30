import { resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { ApplicationReleaseType } from 'expo-application';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import config from '../app.config';
import type { SealedHttpRequest } from '../src/adapters/remoteHttp';
import type { TrustedSession } from '../src/services/deviceTrust';
import { canRouteSessionTap } from '../src/services/sessionTap';

const trust = vi.hoisted(() => ({ loadHosts: vi.fn(async () => [] as { id: string }[]) }));
vi.mock('../src/services/deviceTrust', () => trust);
vi.mock('../src/services/cloudHosts', () => ({ loadCloudHosts: async () => [{ id: 'cloud' }] }));
const os = vi.hoisted(() => ({ OS: 'ios' }));
const application = vi.hoisted(() => ({ id: 'ai.po.app' as string | null }));
const notifications = vi.hoisted(() => ({
  setNotificationHandler: vi.fn(),
  setNotificationChannelAsync: vi.fn(),
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  getDevicePushTokenAsync: vi.fn(),
  addPushTokenListener: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(),
  getLastNotificationResponseAsync: vi.fn(),
  DEFAULT_ACTION_IDENTIFIER: 'default',
  environment: vi.fn(),
  releaseType: vi.fn(),
  appState: vi.fn(),
}));
vi.mock('react-native', () => ({
  Platform: os,
  AppState: { currentState: 'active', addEventListener: notifications.appState },
}));
vi.mock('expo-application', () => ({
  get applicationId() {
    return application.id;
  },
  getIosPushNotificationServiceEnvironmentAsync: notifications.environment,
  getIosApplicationReleaseTypeAsync: notifications.releaseType,
  ApplicationReleaseType: { UNKNOWN: 0, SIMULATOR: 1, ENTERPRISE: 2, DEVELOPMENT: 3, AD_HOC: 4, APP_STORE: 5 },
}));
vi.mock('expo-notifications', () => ({
  ...notifications,
  AndroidImportance: { DEFAULT: 3 },
  IosAuthorizationStatus: { PROVISIONAL: 3, EPHEMERAL: 4 },
}));

import { startNativePush, startNativePushRouting, unregisterNativePush } from '../src/services/nativePush';

const sealed = vi.fn<(request: SealedHttpRequest) => Promise<Response>>();
const session = { sealed } as unknown as TrustedSession;
let rotated: (token: { type: string; data: string }) => void;
let foreground: (state: string) => void;
let stop: (() => void) | undefined;
const removeToken = vi.fn();
const removeForeground = vi.fn();
const granted = { granted: true, canAskAgain: false };
const denied = { granted: false, canAskAgain: false };
const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

beforeEach(() => {
  resetLocaleForTests();
  vi.clearAllMocks();
  os.OS = 'ios';
  application.id = 'ai.po.app';
  sealed.mockResolvedValue(Response.json({ notificationId: 'device-1' }));
  notifications.getPermissionsAsync.mockResolvedValue(granted);
  notifications.requestPermissionsAsync.mockResolvedValue(granted);
  notifications.getDevicePushTokenAsync.mockResolvedValue({ type: 'ios', data: 'token-1' });
  notifications.environment.mockResolvedValue('production');
  notifications.releaseType.mockResolvedValue(ApplicationReleaseType.UNKNOWN);
  notifications.addPushTokenListener.mockImplementation((listener) => {
    rotated = listener;
    return { remove: removeToken };
  });
  notifications.appState.mockImplementation((_event, listener) => {
    foreground = listener;
    return { remove: removeForeground };
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
});
const start = (prompt = false) => {
  stop = startNativePush(session, prompt).stop;
};

describe('native push enrollment', () => {
  it('refreshes the enrollment on language change and stops listening on disposal', async () => {
    start();
    await flush();
    sealed.mockClear();
    setLocale('zh-CN');
    await flush();
    expect(JSON.parse(String(sealed.mock.calls[0]?.[0].body))).toMatchObject({ locale: 'zh-CN' });
    stop?.();
    sealed.mockClear();
    setLocale('en');
    await flush();
    expect(sealed).not.toHaveBeenCalled();
  });

  it('pins the iOS company identity while preserving the Android package', () => {
    expect(config.ios?.bundleIdentifier).toBe('ai.po.app');
    expect(config.android?.package).toBe('ai.agimon.po');
  });

  it.each([null, 'ai.agimon.po'])('never enrolls an iOS token from an unexpected app identity: %s', async (id) => {
    application.id = id;
    start(true);
    await flush();
    expect(sealed).not.toHaveBeenCalled();
    expect(notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('requests permission only after explicit pairing and uses the provisioning-profile APNs environment', async () => {
    notifications.getPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    start(true);
    await flush();
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledOnce();
    expect(JSON.parse(String(sealed.mock.calls[0]?.[0].body))).toEqual({
      platform: 'ios',
      token: 'token-1',
      environment: 'production',
      locale: 'en',
    });
    expect(sealed.mock.calls[0]?.[0].target).toBe('/api/remote/native-push');
  });

  it('keeps pairing prompt intent when foreground reconciliation supersedes the initial permission read', async () => {
    let resolve!: (permission: object) => void;
    notifications.getPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true }).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    start(true);
    foreground('active');
    await flush();
    resolve(denied);
    await flush();
    expect(notifications.requestPermissionsAsync).toHaveBeenCalledOnce();
    expect(sealed.mock.lastCall?.[0].method).toBe('POST');
  });

  it('accepts iOS provisional authorization without another prompt', async () => {
    notifications.getPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false, ios: { status: 3 } });
    start();
    await flush();
    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(sealed.mock.lastCall?.[0].method).toBe('POST');
  });
  it('does not prompt during reconnect and removes denied registrations without failing', async () => {
    notifications.getPermissionsAsync.mockResolvedValue(denied);
    start();
    await flush();
    expect(notifications.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(notifications.getDevicePushTokenAsync).not.toHaveBeenCalled();
    expect(sealed).toHaveBeenCalledWith({ method: 'DELETE', target: '/api/remote/native-push' });
  });

  it('creates the Android channel before token acquisition', async () => {
    os.OS = 'android';
    application.id = 'ai.agimon.po';
    notifications.getDevicePushTokenAsync.mockImplementation(async () => {
      expect(notifications.setNotificationChannelAsync).toHaveBeenCalledWith('po-notifications', expect.anything());
      return { type: 'android', data: 'fcm-token' };
    });
    start();
    await flush();
    expect(JSON.parse(String(sealed.mock.calls[0]?.[0].body))).toEqual({
      platform: 'android',
      token: 'fcm-token',
      locale: 'en',
    });
    expect(notifications.environment).not.toHaveBeenCalled();
  });

  it('refreshes rotated tokens and removes enrollment when foreground permission is revoked', async () => {
    start();
    await flush();
    rotated({ type: 'ios', data: 'token-2' });
    await flush();
    expect(JSON.parse(String(sealed.mock.lastCall?.[0].body)).token).toBe('token-2');
    notifications.getPermissionsAsync.mockResolvedValue(denied);
    foreground('active');
    await flush();
    expect(sealed.mock.lastCall?.[0].method).toBe('DELETE');
  });

  it('discards an old token acquisition after rotation', async () => {
    let resolve!: (token: { type: string; data: string }) => void;
    notifications.getDevicePushTokenAsync.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    start();
    await flush();
    rotated({ type: 'ios', data: 'new-token' });
    await flush();
    resolve({ type: 'ios', data: 'old-token' });
    await flush();
    expect(sealed).toHaveBeenCalledOnce();
    expect(JSON.parse(String(sealed.mock.lastCall?.[0].body)).token).toBe('new-token');
  });

  it('cancels stale work and removes both listeners when its runtime stops', async () => {
    let resolve!: (token: { type: string; data: string }) => void;
    notifications.getDevicePushTokenAsync.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    start();
    await flush();
    stop?.();
    resolve({ type: 'ios', data: 'stale-token' });
    await flush();
    expect(sealed).not.toHaveBeenCalled();
    expect(removeToken).toHaveBeenCalledOnce();
    expect(removeForeground).toHaveBeenCalledOnce();
    stop = undefined;
  });

  it('keeps failures redacted and never rejects ordinary pairing', async () => {
    sealed.mockRejectedValueOnce(new Error('secret token and payload'));
    start();
    await flush();
    expect(console.warn).toHaveBeenCalledWith('Native push enrollment unavailable; pairing remains active.');
  });

  it('uses production for App Store and TestFlight installs without a provisioning profile', async () => {
    notifications.environment.mockResolvedValue(null);
    notifications.releaseType.mockResolvedValue(ApplicationReleaseType.APP_STORE);
    start();
    await flush();
    expect(sealed).toHaveBeenCalledOnce();
    expect(JSON.parse(String(sealed.mock.lastCall?.[0].body))).toEqual({
      platform: 'ios',
      token: 'token-1',
      environment: 'production',
      locale: 'en',
    });
  });

  it.each(['development', 'production'])('preserves explicit %s without querying release type', async (environment) => {
    notifications.environment.mockResolvedValue(environment);
    start();
    await flush();
    expect(JSON.parse(String(sealed.mock.lastCall?.[0].body)).environment).toBe(environment);
    expect(notifications.releaseType).not.toHaveBeenCalled();
  });

  it.each(['stop', 'rotation'])('discards a pending release-type read after %s', async (action) => {
    let resolve!: (value: ApplicationReleaseType) => void;
    notifications.environment.mockResolvedValue(null);
    notifications.releaseType.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    start();
    await flush();
    expect(notifications.releaseType).toHaveBeenCalledOnce();
    if (action === 'stop') stop?.();
    else rotated({ type: 'ios', data: 'new-token' });
    await flush();
    expect(sealed).not.toHaveBeenCalled();
    resolve(ApplicationReleaseType.APP_STORE);
    await flush();
    expect(sealed).not.toHaveBeenCalled();
    if (action === 'rotation') {
      notifications.releaseType.mockResolvedValue(ApplicationReleaseType.APP_STORE);
      foreground('active');
      await flush();
      expect(sealed).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ApplicationReleaseType.UNKNOWN,
    ApplicationReleaseType.SIMULATOR,
    ApplicationReleaseType.ENTERPRISE,
    ApplicationReleaseType.DEVELOPMENT,
    ApplicationReleaseType.AD_HOC,
  ])('refuses an unknown environment for non-store release %s', async (releaseType) => {
    notifications.releaseType.mockResolvedValue(releaseType);
    notifications.environment.mockResolvedValue(null);
    start();
    await flush();
    expect(sealed).not.toHaveBeenCalled();
  });
});

describe('host push attribution and taps', () => {
  it('registers independently per host and removes only the requested host enrollment', async () => {
    const otherSealed = vi.fn().mockResolvedValue(Response.json({}));
    const a = startNativePush(session, false, 'host-a');
    const b = startNativePush({ sealed: otherSealed } as unknown as TrustedSession, false, 'host-b');
    await flush();
    expect(JSON.parse(String(sealed.mock.lastCall?.[0].body)).hostRef).toBe('host-a');
    expect(JSON.parse(String(otherSealed.mock.lastCall?.[0].body)).hostRef).toBe('host-b');
    a.stop();
    b.stop();
    await unregisterNativePush(session);
    expect(sealed.mock.lastCall?.[0].method).toBe('DELETE');
    expect(otherSealed.mock.lastCall?.[0].method).toBe('POST');
  });

  it.each(['ios', 'android'])(
    'routes %s live and cold-start taps once, ignores forgotten and malformed hosts, and disposes',
    async (platform) => {
      os.OS = platform;
      const response = (data: object, identifier = 'push') => ({
        actionIdentifier: 'default',
        notification: { request: { identifier, content: { data } } },
      });
      const target = { hostRef: 'host-b', sessionId: 'session-b', refKind: 'message', refId: 'm1' };
      const cold = response(target);
      notifications.getLastNotificationResponseAsync.mockResolvedValue(cold);
      const remove = vi.fn();
      notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove });
      const openSession = vi.fn();
      const router = startNativePushRouting({ hasHost: (id) => id === 'host-b', openSession });
      const tap = notifications.addNotificationResponseReceivedListener.mock.lastCall![0];
      tap(cold);
      await flush();
      expect(openSession).toHaveBeenCalledExactlyOnceWith(target);
      for (const data of [
        { hostRef: 'forgotten', sessionId: 's' },
        { sessionId: 's' },
        { hostRef: '../b', sessionId: 's' },
        { hostRef: 'host-b', sessionId: '' },
        { hostRef: 'host-b', sessionId: 's', refKind: 'question', refId: ' ' },
      ])
        tap(response(data, JSON.stringify(data)));
      expect(openSession).toHaveBeenCalledOnce();
      router.stop();
      tap(response({ hostRef: 'host-b', sessionId: 'next' }, 'next'));
      expect(openSession).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledOnce();
    },
  );

  it('opens Objectives on the computer that sent an alert, and nowhere for an unknown one', async () => {
    notifications.getLastNotificationResponseAsync.mockResolvedValue(null);
    notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove: vi.fn() });
    const openObjectives = vi.fn();
    const openSession = vi.fn();
    const router = startNativePushRouting({ hasHost: (id) => id === 'host-b', openSession, openObjectives });
    const tap = notifications.addNotificationResponseReceivedListener.mock.lastCall![0];
    for (const hostRef of ['host-b', 'forgotten'])
      tap({
        actionIdentifier: 'default',
        notification: {
          request: { identifier: hostRef, content: { data: { hostRef, refKind: 'objectives', refId: 'alerts' } } },
        },
      });
    await flush();
    expect(openObjectives).toHaveBeenCalledExactlyOnceWith('host-b');
    expect(openSession).not.toHaveBeenCalled();
    router.stop();
  });

  it('checks origin, target and exact live question before navigation', () => {
    const tap = { hostRef: 'a', sessionId: 's', refKind: 'question' as const, refId: 'q' };
    const origin = { status: 'connected' };
    const entry = { attach: 'attached' };
    expect(canRouteSessionTap(tap, origin, 'a', entry, 'q')).toBe(true);
    expect(canRouteSessionTap(tap, { ...origin, admissionLost: true }, 'a', entry, 'q')).toBe(false);
    expect(canRouteSessionTap(tap, origin, 'b', entry, 'q')).toBe(false);
    expect(canRouteSessionTap(tap, origin, 'a', undefined)).toBe(false);
    expect(canRouteSessionTap(tap, origin, 'a', { ...entry, canInteract: false }, 'q')).toBe(false);
    expect(canRouteSessionTap(tap, origin, 'a', { attach: 'refused' }, 'q')).toBe(false);
    expect(canRouteSessionTap(tap, origin, 'a', entry, 'new')).toBe(false);
    expect(canRouteSessionTap(tap, origin, 'a', entry)).toBe(false);
    expect(canRouteSessionTap(tap, origin, 'a', { attach: 'connecting' })).toBe(true);
  });

  it('does not replace a live question tap with a delayed launch tap', async () => {
    const response = (refId: string) => ({
      actionIdentifier: 'default',
      notification: {
        request: {
          identifier: refId,
          content: {
            data: {
              hostRef: 'a',
              sessionId: 's',
              refKind: 'question',
              refId,
            },
          },
        },
      },
    });
    notifications.getLastNotificationResponseAsync.mockResolvedValue(response('old'));
    notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove: vi.fn() });
    const openSession = vi.fn();
    const router = startNativePushRouting({ hasHost: () => true, openSession });
    notifications.addNotificationResponseReceivedListener.mock.lastCall![0](response('new'));
    await flush();
    expect(openSession).toHaveBeenCalledExactlyOnceWith(response('new').notification.request.content.data);
    router.stop();
  });

  it('does not route a cold-start response after stopping', async () => {
    let resolve!: (value: unknown) => void;
    notifications.getLastNotificationResponseAsync.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove: vi.fn() });
    const openSession = vi.fn();
    const router = startNativePushRouting({ hasHost: () => true, openSession });
    router.stop();
    resolve({
      actionIdentifier: 'default',
      notification: { request: { identifier: 'p', content: { data: { hostRef: 'b', sessionId: 's' } } } },
    });
    await flush();
    expect(openSession).not.toHaveBeenCalled();
  });

  it('routes warm and cold-start taps for group-declared ref kinds like review', async () => {
    const makeResponse = (identifier: string, refId: string) => ({
      actionIdentifier: 'default',
      notification: {
        request: {
          identifier,
          content: {
            data: { hostRef: 'host-b', sessionId: 'session-b', refKind: 'review', refId },
          },
        },
      },
    });

    // Cold start via getLastNotificationResponseAsync.
    notifications.getLastNotificationResponseAsync.mockResolvedValue(makeResponse('cold-1', 'esc-cold'));
    notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove: vi.fn() });
    const openCold = vi.fn();
    const coldRouter = startNativePushRouting({ hasHost: (id) => id === 'host-b', openSession: openCold });
    await flush();
    expect(openCold).toHaveBeenCalledExactlyOnceWith({
      hostRef: 'host-b',
      sessionId: 'session-b',
      refKind: 'review',
      refId: 'esc-cold',
    });
    coldRouter.stop();

    // Warm tap via addNotificationResponseReceivedListener.
    notifications.getLastNotificationResponseAsync.mockResolvedValue(null);
    notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove: vi.fn() });
    const openWarm = vi.fn();
    const warmRouter = startNativePushRouting({ hasHost: (id) => id === 'host-b', openSession: openWarm });
    const listener = notifications.addNotificationResponseReceivedListener.mock.lastCall![0];
    listener(makeResponse('warm-1', 'esc-warm'));
    await flush();
    expect(openWarm).toHaveBeenCalledExactlyOnceWith({
      hostRef: 'host-b',
      sessionId: 'session-b',
      refKind: 'review',
      refId: 'esc-warm',
    });
    warmRouter.stop();
  });
});

describe('forgotten computer push suppression', () => {
  it('drops notifications when the host is no longer paired', async () => {
    vi.resetModules();
    await import('../src/services/nativePush');
    const handler = notifications.setNotificationHandler.mock.calls.at(-1)![0];
    trust.loadHosts.mockResolvedValue([]);
    expect(
      await handler.handleNotification({ request: { content: { data: { hostRef: 'forgotten' } } } }),
    ).toMatchObject({ shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false });
    trust.loadHosts.mockResolvedValue([{ id: 'paired' }]);
    expect(await handler.handleNotification({ request: { content: { data: { hostRef: 'paired' } } } })).toMatchObject({
      shouldShowBanner: true,
    });
  });

  it('suppresses only a viewable message in the same host and session and preserves other banner targets', async () => {
    vi.resetModules();
    const push = await import('../src/services/nativePush');
    const handler = notifications.setNotificationHandler.mock.calls.at(-1)![0];
    trust.loadHosts.mockResolvedValue([{ id: 'paired' }, { id: 'other' }]);
    const target = { hostRef: 'paired', sessionId: 's1', refKind: 'message' as const, refId: 'm1' };
    const clear = push.setNativeVisibleTarget({
      hostRef: 'paired',
      sessionId: 's1',
      isMessageVisible: (id) => id === 'm1',
    });
    const banner = vi.fn(() => true);
    push.setNativeForegroundBannerPresenter(banner);
    const deliver = (data: object) =>
      handler.handleNotification({ request: { content: { data, title: 'Notice', body: '' } } });
    expect(await deliver(target)).toMatchObject({ shouldShowBanner: false });
    expect(banner).not.toHaveBeenCalled();
    for (const change of [{ hostRef: 'other' }, { hostRef: 'cloud' }, { sessionId: 's2' }, { refId: 'm2' }]) {
      await deliver({ ...target, ...change });
      expect(banner).toHaveBeenLastCalledWith(expect.objectContaining({ ...target, ...change }));
    }
    expect(push.presentNativeForegroundNotice({ ...target, title: 'Notice', body: '' })).toBe('visible');
    clear();
    expect(push.presentNativeForegroundNotice({ ...target, title: 'Notice', body: '' })).toBe('presented');
    push.resetNativePushForegroundState();
  });

  it('keeps generic OS alert when foreground live stream is disconnected, suppresses exact visible item or duplicate eventKey, and allows a second prompt', async () => {
    vi.resetModules();
    const nativePush = await import('../src/services/nativePush');
    const handler = notifications.setNotificationHandler.mock.calls.at(-1)![0];
    trust.loadHosts.mockResolvedValue([{ id: 'paired' }]);
    nativePush.resetNativePushForegroundState();

    // Disconnected live stream (no banner presenter, not visible) -> 1 incoming push allows generic OS alert.
    expect(
      await handler.handleNotification({
        request: {
          content: {
            title: 'Input needed',
            body: 'A question is waiting for your answer.',
            data: { hostRef: 'paired', sessionId: 's1', eventKey: 'dialog:s1:d1' },
          },
        },
      }),
    ).toMatchObject({ shouldShowBanner: true, shouldPlaySound: true });

    // Late duplicate push for an already-presented (hostRef, eventKey) -> suppressed.
    nativePush.markNativeEventPresented('paired', 's1', 'dialog:s1:d1');
    expect(nativePush.hasNativeEventPresented('paired', 's2', 'dialog:s1:d1')).toBe(false);
    expect(nativePush.hasNativeEventPresented('other', 's1', 'dialog:s1:d1')).toBe(false);
    expect(
      await handler.handleNotification({
        request: { content: { data: { hostRef: 'paired', sessionId: 's1', eventKey: 'dialog:s1:d1' } } },
      }),
    ).toMatchObject({ shouldShowBanner: false, shouldPlaySound: false });

    // Second prompt in the same session with a different eventKey -> NOT suppressed.
    expect(
      await handler.handleNotification({
        request: { content: { data: { hostRef: 'paired', sessionId: 's1', eventKey: 'dialog:s1:d2' } } },
      }),
    ).toMatchObject({ shouldShowBanner: true, shouldPlaySound: true });

    // Exact referenced approval card is visible on screen -> suppressed.
    nativePush.setNativeVisibleTarget({ hostRef: 'paired', sessionId: 's1', refKind: 'approval', refId: 'ap-1' });
    expect(
      await handler.handleNotification({
        request: {
          content: {
            data: { hostRef: 'paired', sessionId: 's1', refKind: 'approval', refId: 'ap-1', eventKey: 'entry:s1:e1' },
          },
        },
      }),
    ).toMatchObject({ shouldShowBanner: false, shouldPlaySound: false });

    nativePush.resetNativePushForegroundState();
  });
});
