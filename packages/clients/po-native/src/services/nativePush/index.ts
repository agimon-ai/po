import { currentLocale, subscribeLocale, t } from '@agimon-ai/po-core/native';
import {
  ApplicationReleaseType,
  applicationId,
  getIosApplicationReleaseTypeAsync,
  getIosPushNotificationServiceEnvironmentAsync,
} from 'expo-application';
import * as Notifications from 'expo-notifications';
import { AppState, Platform } from 'react-native';

import { loadCloudHosts } from '../cloudHosts';
import { loadHosts, type TrustedSession } from '../deviceTrust';
import { nativeLogger } from '../nativeLogger';
import { trustedSessionTap, type SessionTapRefKind, type SessionTapTarget } from '../sessionTap';

const NATIVE_PUSH_ROUTE = '/api/remote/native-push';
const MAX_PRESENTED_EVENTS = 128;

export interface NativeVisibleTarget {
  readonly hostRef: string;
  readonly sessionId: string;
  readonly refKind?: string;
  readonly refId?: string;
  readonly isMessageVisible?: (id: string) => boolean;
}

export interface NativeForegroundBannerPayload {
  readonly hostRef: string;
  readonly sessionId: string;
  readonly title: string;
  readonly body: string;
  readonly refKind?: SessionTapRefKind;
  readonly refId?: string;
  readonly eventKey?: string;
}

let preferInApp = true;
const presentedEvents = new Set<string>();
let visibleTarget: NativeVisibleTarget | null = null;
let foregroundBannerPresenter: ((payload: NativeForegroundBannerPayload) => boolean) | undefined;

export function readNativePreferInApp(): boolean {
  return preferInApp;
}

export function writeNativePreferInApp(enabled: boolean): void {
  preferInApp = enabled;
}

export function markNativeEventPresented(hostRef: string, sessionId: string, eventKey: string): void {
  if (!hostRef || !sessionId || !eventKey) return;
  const key = JSON.stringify([hostRef, sessionId, eventKey]);
  presentedEvents.delete(key);
  presentedEvents.add(key);
  if (presentedEvents.size > MAX_PRESENTED_EVENTS) {
    const oldest = presentedEvents.values().next().value;
    if (oldest !== undefined) presentedEvents.delete(oldest);
  }
}

export function hasNativeEventPresented(hostRef: string, sessionId: string, eventKey: string): boolean {
  return presentedEvents.has(JSON.stringify([hostRef, sessionId, eventKey]));
}

export function setNativeVisibleTarget(target: NativeVisibleTarget | null) {
  visibleTarget = target;
  return () => {
    if (visibleTarget === target) visibleTarget = null;
  };
}

export function isNativeTargetVisible(target: {
  readonly hostRef: string;
  readonly sessionId: string;
  readonly refKind?: string;
  readonly refId?: string;
}): boolean {
  if (!visibleTarget) return false;
  if (visibleTarget.hostRef !== target.hostRef || visibleTarget.sessionId !== target.sessionId) return false;
  if (!target.refKind || !target.refId) return false;
  if (target.refKind === 'message' && visibleTarget.isMessageVisible)
    return visibleTarget.isMessageVisible(target.refId);
  return visibleTarget.refKind === target.refKind && visibleTarget.refId === target.refId;
}

export function setNativeForegroundBannerPresenter(
  presenter: ((payload: NativeForegroundBannerPayload) => boolean) | undefined,
): void {
  foregroundBannerPresenter = presenter;
}

/**
 * Drives foreground native in-app notice presentation directly from the live hub stream
 * (works even when OS push permission is denied while Po is open).
 */
export function presentNativeForegroundNotice(
  payload: NativeForegroundBannerPayload,
): 'visible' | 'presented' | 'skipped' {
  if (AppState.currentState !== 'active') return 'skipped';
  if (isNativeTargetVisible(payload)) {
    if (payload.eventKey) markNativeEventPresented(payload.hostRef, payload.sessionId, payload.eventKey);
    return 'visible';
  }
  if (!preferInApp) return 'skipped';
  if (payload.eventKey && hasNativeEventPresented(payload.hostRef, payload.sessionId, payload.eventKey))
    return 'presented';
  if (foregroundBannerPresenter?.(payload)) {
    if (payload.eventKey) markNativeEventPresented(payload.hostRef, payload.sessionId, payload.eventKey);
    return 'presented';
  }
  return 'skipped';
}

export function resetNativePushForegroundState(): void {
  preferInApp = true;
  presentedEvents.clear();
  visibleTarget = null;
  foregroundBannerPresenter = undefined;
}

export type NativePushPermissionSummary =
  | { readonly state: 'granted' }
  | { readonly state: 'requestable' }
  | { readonly state: 'denied' };

export async function getNativePushPermissionStatus(): Promise<NativePushPermissionSummary> {
  const permission = await Notifications.getPermissionsAsync();
  if (authorized(permission)) return { state: 'granted' };
  return permission.canAskAgain ? { state: 'requestable' } : { state: 'denied' };
}

export async function requestNativePushPermission(): Promise<NativePushPermissionSummary> {
  const permission = await Notifications.requestPermissionsAsync();
  if (authorized(permission)) return { state: 'granted' };
  return permission.canAskAgain ? { state: 'requestable' } : { state: 'denied' };
}

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    const data = notification.request.content.data;
    const hostRef = data?.hostRef;
    const hosts = await loadHosts().catch(() => []);
    const allowed =
      typeof hostRef === 'string' &&
      (hosts.some((host) => host.id === hostRef) ||
        (data?.refKind === 'message' && (await loadCloudHosts().catch(() => [])).some((host) => host.id === hostRef)));
    if (!allowed) {
      return {
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      };
    }
    if (AppState.currentState === 'active' && preferInApp) {
      const target = trustedSessionTap(data, () => true);
      const exactVisible = target !== undefined && isNativeTargetVisible(target);
      const alreadyPresented =
        target?.eventKey !== undefined && hasNativeEventPresented(target.hostRef, target.sessionId, target.eventKey);
      let replacedInApp = alreadyPresented;
      if (!exactVisible && !alreadyPresented && target && foregroundBannerPresenter) {
        const title = notification.request.content.title ?? t('native.push.defaultTitle', 'Notification');
        const body = notification.request.content.body ?? '';
        replacedInApp = foregroundBannerPresenter({
          hostRef: target.hostRef,
          sessionId: target.sessionId,
          title,
          body,
          ...(target.refKind && target.refId ? { refKind: target.refKind, refId: target.refId } : {}),
          ...(target.eventKey ? { eventKey: target.eventKey } : {}),
        });
        if (replacedInApp && target.eventKey)
          markNativeEventPresented(target.hostRef, target.sessionId, target.eventKey);
      }
      if (exactVisible || replacedInApp) {
        return {
          shouldShowBanner: false,
          shouldShowList: false,
          shouldPlaySound: false,
          shouldSetBadge: false,
        };
      }
    }
    return {
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    };
  },
});

function authorized(permission: Notifications.NotificationPermissionsStatus): boolean {
  return (
    permission.granted ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL ||
    permission.ios?.status === Notifications.IosAuthorizationStatus.EPHEMERAL
  );
}

/** The OS push token and APNs environment, ready for whoever stores this phone's enrollment. */
export interface NativePushDevice {
  platform: 'ios' | 'android';
  token: string;
  environment?: 'development' | 'production';
}

/** Where one enrollment lives: a paired computer's sealed route, or the Po Cloud account. */
export interface PushEnrollment {
  register(device: NativePushDevice): Promise<Response>;
  unregister(): Promise<Response>;
}

/** One trusted runtime owns the listeners, but never owns a second sealed HTTP queue. */
export function startNativePush(
  session: TrustedSession,
  requestPermission = false,
  hostRef?: string,
): { stop(): void } {
  if (hostRef !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(hostRef))
    throw new Error('Invalid push host reference.');
  return startPushEnrollment(
    {
      register: (device) =>
        session.sealed({
          method: 'POST',
          target: NATIVE_PUSH_ROUTE,
          headers: [['content-type', 'application/json']],
          body: JSON.stringify({ ...device, ...(hostRef ? { hostRef } : {}), locale: currentLocale() }),
        }),
      unregister: () => session.sealed({ method: 'DELETE', target: NATIVE_PUSH_ROUTE }),
    },
    requestPermission,
  );
}

/** Keeps one enrollment current with the OS permission and token until stop(). */
export function startPushEnrollment(enrollment: PushEnrollment, requestPermission = false): { stop(): void } {
  let stopped = false;
  let epoch = 0;
  let promptPending = requestPermission;
  const current = (generation: number) => !stopped && generation === epoch;
  const reconcile = async (rotated?: Notifications.DevicePushToken) => {
    const generation = ++epoch;
    try {
      if (Platform.OS !== 'ios' && Platform.OS !== 'android') return;
      if (Platform.OS === 'ios' && applicationId !== 'ai.po.app') {
        throw new Error('The iOS app identity does not match the APNs topic.');
      }
      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('po-notifications', {
          name: t('native.push.channel', 'Po notifications'),
          importance: Notifications.AndroidImportance.DEFAULT,
        });
        if (!current(generation)) return;
      }
      let permission = await Notifications.getPermissionsAsync();
      if (!current(generation)) return;
      const prompt = promptPending && !authorized(permission) && permission.canAskAgain;
      promptPending = false;
      if (prompt) {
        permission = await Notifications.requestPermissionsAsync();
        // The OS permission dialog can itself emit an active event. Re-read after it closes.
        if (!current(generation)) {
          if (!stopped) void reconcile();
          return;
        }
      }
      if (!authorized(permission)) {
        const response = await enrollment.unregister();
        if (!response.ok) throw new Error('Push deregistration failed.');
        return;
      }
      const token = rotated ?? (await Notifications.getDevicePushTokenAsync());
      if (!current(generation)) return;
      if (token.type !== Platform.OS || typeof token.data !== 'string' || !token.data) {
        throw new Error('Native push token unavailable.');
      }
      let environment = Platform.OS === 'ios' ? await getIosPushNotificationServiceEnvironmentAsync() : undefined;
      if (!current(generation)) return;
      // App Store and TestFlight installs have no provisioning profile. Both use production APNs.
      if (
        Platform.OS === 'ios' &&
        environment === null &&
        (await getIosApplicationReleaseTypeAsync()) === ApplicationReleaseType.APP_STORE
      )
        environment = 'production';
      if (!current(generation)) return;
      if (Platform.OS === 'ios' && environment !== 'development' && environment !== 'production') {
        throw new Error('Push environment unavailable.');
      }
      const response = await enrollment.register({
        platform: Platform.OS,
        token: token.data,
        ...(environment ? { environment } : {}),
      });
      if (!response.ok) throw new Error('Push registration failed.');
    } catch {
      // Tokens, provider errors and notification text must never reach diagnostics.
      if (current(generation)) nativeLogger.warn('Native push enrollment unavailable; pairing remains active.');
    }
  };

  const tokens = Notifications.addPushTokenListener((token) => void reconcile(token));
  const foreground = AppState.addEventListener('change', (state) => {
    if (state === 'active') void reconcile();
  });
  const locale = subscribeLocale(() => void reconcile());
  void reconcile();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      epoch += 1;
      tokens.remove();
      foreground.remove();
      locale();
    },
  };
}

/** Call before closing a forgotten host's sealed session. stop() alone only detaches listeners. */
export async function unregisterNativePush(session: TrustedSession): Promise<void> {
  const response = await session.sealed({ method: 'DELETE', target: NATIVE_PUSH_ROUTE });
  if (!response.ok) throw new Error('Push deregistration failed.');
}

/** App-owned router, separate from each host's enrollment lifetime. Legacy pushes only open the app. */
export function startNativePushRouting(options: {
  hasHost(hostRef: string): boolean;
  openSession(target: SessionTapTarget): void;
  /** An alert belongs to no session, so it opens the page of the computer that sent it. */
  openObjectives?(hostRef: string): void;
}): { stop(): void } {
  let stopped = false;
  const handled = new Set<string>();
  const route = (response: Notifications.NotificationResponse | null) => {
    if (stopped || !response || response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const { identifier, content } = response.notification.request;
    if (handled.has(identifier)) return;
    const { refKind, hostRef } = content.data ?? {};
    if (refKind === 'objectives') {
      if (typeof hostRef !== 'string' || !options.hasHost(hostRef)) return;
      handled.add(identifier);
      options.openObjectives?.(hostRef);
      return;
    }
    const target = trustedSessionTap(content.data, (id) => options.hasHost(id));
    if (!target) return;
    handled.add(identifier);
    options.openSession(target);
  };
  const listener = Notifications.addNotificationResponseReceivedListener(route);
  void Notifications.getLastNotificationResponseAsync()
    .then((response) => {
      // A newer live tap supersedes a delayed launch response.
      if (!handled.size) route(response);
    })
    .catch(() => {
      if (!stopped) nativeLogger.warn('Native push tap unavailable.');
    });
  return {
    stop() {
      stopped = true;
      listener.remove();
      handled.clear();
    },
  };
}
