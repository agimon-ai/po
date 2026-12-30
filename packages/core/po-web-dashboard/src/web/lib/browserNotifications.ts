import { PO_IDLE_FEEDBACK_REF_KIND, type PoNotificationEntryData } from '@agimon-ai/po-core/notification';

import { dashboardLogger } from './dashboardLogger';

const PREFER_IN_APP_STORAGE_KEY = 'po.notifications.preferInApp';

export type BrowserNotificationDeliveryStatus =
  | 'delivered'
  | 'unsupported'
  | 'permission-default'
  | 'permission-denied'
  | 'constructor-error';

export type BrowserNotificationPermissionStatus = NotificationPermission | 'unsupported' | 'request-error';

export interface BrowserNotificationDeliveryOptions {
  readonly onClick?: () => void;
  /** When set, external OS alert copy is built strictly from generic allowlisted strings. */
  readonly genericCategory?: 'approvals' | 'input';
  readonly source?: string;
}

let preferInAppFallback: boolean | undefined;
const idleNotifications = new Map<Notification, { sessionId: string; refId: string }>();

/** Recall page-owned idle notices, not explicit questions or approvals. */
export function closeIdleBrowserNotifications(matchesSession: (sessionId: string) => boolean, refId?: string): void {
  for (const [notification, held] of idleNotifications) {
    if (!matchesSession(held.sessionId) || (refId !== undefined && held.refId !== refId)) continue;
    idleNotifications.delete(notification);
    notification.onclick = null;
    notification.onclose = null;
    notification.close();
  }
}

/** Reads this browser's device-local "prefer in-app notices while Po is active" preference (defaults true). */
export function readPreferInAppNotices(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return preferInAppFallback ?? true;
    const raw = window.localStorage.getItem(PREFER_IN_APP_STORAGE_KEY);
    return raw === 'false' ? false : raw === 'true' ? true : (preferInAppFallback ?? true);
  } catch {
    return preferInAppFallback ?? true;
  }
}

/** Saves this browser's device-local "prefer in-app notices while Po is active" preference. */
export function writePreferInAppNotices(enabled: boolean): void {
  preferInAppFallback = enabled;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(PREFER_IN_APP_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch (error) {
    dashboardLogger.warn('Could not persist browser in-app notification preference; keeping in-memory value.', {
      error,
    });
  }
}

/** Reports this browser's current permission without prompting. */
export function browserNotificationPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

/** Requests permission. Call only in a direct user interaction handler. */
export async function requestBrowserNotificationPermission(): Promise<BrowserNotificationPermissionStatus> {
  if (typeof Notification === 'undefined') return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return 'request-error';
  }
}

function externalBrowserCopy(
  data: PoNotificationEntryData,
  sessionName: string | undefined,
  sessionId: string,
  options?: BrowserNotificationDeliveryOptions,
): { title: string; body: string } {
  if (options?.genericCategory === 'approvals') {
    const cleanSource = options.source?.trim();
    return {
      title: 'Approval needed',
      body: cleanSource ? `${cleanSource} request` : 'Action waiting for your approval',
    };
  }
  if (options?.genericCategory === 'input') {
    return {
      title: 'Input needed',
      body: 'A question is waiting for your answer.',
    };
  }
  const body = data.subtitle === '' ? data.body : `${data.subtitle}\n${data.body}`;
  const owner = sessionName?.trim() || sessionId;
  return { title: `${owner}: ${data.title || 'Po'}`, body };
}

/** Delivers one validated live entry when the browser has already granted permission. */
export function deliverBrowserNotification(
  sessionId: string,
  entryId: string,
  data: PoNotificationEntryData,
  sessionName?: string,
  options?: BrowserNotificationDeliveryOptions,
): BrowserNotificationDeliveryStatus {
  if (typeof Notification === 'undefined') return 'unsupported';
  const permission = Notification.permission;
  if (permission !== 'granted') return permission === 'denied' ? 'permission-denied' : 'permission-default';

  try {
    const copy = externalBrowserCopy(data, sessionName, sessionId, options);
    const notification = new Notification(copy.title, {
      body: copy.body,
      tag: `po:${encodeURIComponent(sessionId)}:${encodeURIComponent(entryId)}`,
    });
    const recallable = data.ref?.kind === PO_IDLE_FEEDBACK_REF_KIND;
    if (recallable && data.ref) {
      idleNotifications.set(notification, { sessionId, refId: data.ref.id });
      notification.onclose = () => {
        idleNotifications.delete(notification);
      };
    }
    if (recallable || options?.onClick) {
      notification.onclick = () => {
        if (idleNotifications.delete(notification)) notification.close();
        if (typeof window !== 'undefined') window.focus();
        options?.onClick?.();
      };
    }
    return 'delivered';
  } catch {
    return 'constructor-error';
  }
}
