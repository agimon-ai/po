import { afterEach, describe, expect, it, vi } from 'vitest';

import { parsePoNotificationEntry } from '../../src/types/notification';
import {
  browserNotificationPermission,
  closeIdleBrowserNotifications,
  deliverBrowserNotification,
  requestBrowserNotificationPermission,
} from '../../src/web/lib/browserNotifications';
import {
  dismissIdleInAppNotices,
  getInAppNoticeState,
  pushInAppNotice,
  resetInAppNotices,
} from '../../src/web/stores/inAppNoticeStore';

const data = {
  version: 1 as const,
  title: 'Build finished',
  subtitle: 'workspace',
  body: 'All checks passed.',
  level: 'info' as const,
};

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn<() => Promise<NotificationPermission>>().mockResolvedValue('granted');
  static seen: Array<{ title: string; options?: NotificationOptions }> = [];
  static handles: FakeNotification[] = [];
  close = vi.fn();

  constructor(title: string, options?: NotificationOptions) {
    FakeNotification.seen.push({ title, options });
    FakeNotification.handles.push(this);
  }
}

afterEach(() => {
  closeIdleBrowserNotifications(() => true);
  resetInAppNotices();
  FakeNotification.handles = [];
  vi.unstubAllGlobals();
  FakeNotification.permission = 'granted';
  FakeNotification.requestPermission.mockReset().mockResolvedValue('granted');
  FakeNotification.seen = [];
});

describe('Po notification entry parsing', () => {
  it('accepts only direct validated custom entry frames with a Pi entry id', () => {
    const valid = {
      type: 'entry_appended',
      entry: { id: 'pi/entry 1', type: 'custom', customType: 'po-notification', data },
    };
    expect(parsePoNotificationEntry(valid)).toEqual({ entryId: 'pi/entry 1', data });
    expect(parsePoNotificationEntry({ type: 'replay', frame: valid })).toBeUndefined();
    expect(parsePoNotificationEntry({ ...valid, entry: { ...valid.entry, id: '' } })).toBeUndefined();
    expect(parsePoNotificationEntry({ ...valid, entry: { ...valid.entry, customType: 'other' } })).toBeUndefined();
    expect(
      parsePoNotificationEntry({ ...valid, entry: { ...valid.entry, data: { ...data, extra: true } } }),
    ).toBeUndefined();
  });
});

describe('browser notification delivery', () => {
  it('recalls only the exact idle notice and limits disconnect cleanup to the source', () => {
    vi.stubGlobal('Notification', FakeNotification);
    for (const [sessionId, kind, id] of [
      ['s', 'idle-feedback', 'one'],
      ['s', 'idle-feedback', 'two'],
      ['paired/s', 'idle-feedback', 'one'],
      ['s', 'feedback', 'one'],
    ]) {
      const ref = { kind, id };
      const eventKey = JSON.stringify([sessionId, kind, id]);
      deliverBrowserNotification(sessionId, eventKey, { ...data, ref });
      pushInAppNotice({ eventKey, sessionId, ref, title: data.title });
    }
    const local = (id: string) => id === 's';
    dismissIdleInAppNotices(local, 'one');
    closeIdleBrowserNotifications(local, 'one');
    expect(FakeNotification.handles.map((handle) => handle.close.mock.calls.length)).toEqual([1, 0, 0, 0]);
    expect(getInAppNoticeState().notices).toHaveLength(3);
    dismissIdleInAppNotices(local);
    closeIdleBrowserNotifications(local);
    expect(FakeNotification.handles.map((handle) => handle.close.mock.calls.length)).toEqual([1, 1, 0, 0]);
    expect(getInAppNoticeState().notices.map(({ sessionId, ref }) => [sessionId, ref?.kind])).toEqual([
      ['paired/s', 'idle-feedback'],
      ['s', 'feedback'],
    ]);
  });
  it('delivers granted notifications with a stable encoded tag', () => {
    vi.stubGlobal('Notification', FakeNotification);

    expect(deliverBrowserNotification('session/a', 'pi entry/1', data, 'Build session')).toBe('delivered');
    expect(FakeNotification.seen).toEqual([
      {
        title: 'Build session: Build finished',
        options: { body: 'workspace\nAll checks passed.', tag: 'po:session%2Fa:pi%20entry%2F1' },
      },
    ]);
  });

  it('uses compact fallback copy when optional notification labels are empty', () => {
    vi.stubGlobal('Notification', FakeNotification);

    expect(deliverBrowserNotification('s', 'e', { ...data, title: '', subtitle: '' })).toBe('delivered');
    expect(FakeNotification.seen).toEqual([{ title: 's: Po', options: { body: 'All checks passed.', tag: 'po:s:e' } }]);
  });

  it('returns silent outcomes when delivery is unavailable or not granted', async () => {
    expect(browserNotificationPermission()).toBe('unsupported');
    await expect(requestBrowserNotificationPermission()).resolves.toBe('unsupported');
    expect(deliverBrowserNotification('s', 'e', data)).toBe('unsupported');
    vi.stubGlobal('Notification', FakeNotification);
    FakeNotification.permission = 'default';
    expect(deliverBrowserNotification('s', 'e', data)).toBe('permission-default');
    FakeNotification.permission = 'denied';
    expect(deliverBrowserNotification('s', 'e', data)).toBe('permission-denied');
    expect(FakeNotification.seen).toHaveLength(0);
  });

  it('reports constructor and permission request failures', async () => {
    class ThrowingNotification extends FakeNotification {
      constructor(title: string, options?: NotificationOptions) {
        super(title, options);
        throw new Error('blocked');
      }
    }
    vi.stubGlobal('Notification', ThrowingNotification);
    expect(deliverBrowserNotification('s', 'e', data)).toBe('constructor-error');

    FakeNotification.requestPermission.mockRejectedValue(new Error('blocked'));
    vi.stubGlobal('Notification', FakeNotification);
    expect(browserNotificationPermission()).toBe('granted');
    await expect(requestBrowserNotificationPermission()).resolves.toBe('request-error');
  });
});
