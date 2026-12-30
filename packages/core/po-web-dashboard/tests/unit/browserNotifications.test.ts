import { PO_IDLE_FEEDBACK_REF_KIND } from '@agimon-ai/po-core/notification';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  closeIdleBrowserNotifications,
  deliverBrowserNotification,
  readPreferInAppNotices,
  writePreferInAppNotices,
} from '../../src/web/lib/browserNotifications';

const data = { version: 1 as const, title: 'Done', subtitle: '', body: 'Body', level: 'info' as const };

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static last: FakeNotification | undefined;
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options?: NotificationOptions,
  ) {
    FakeNotification.last = this;
  }
}

afterEach(() => {
  closeIdleBrowserNotifications(() => true);
  vi.unstubAllGlobals();
});

describe('browser notification copy and clicks', () => {
  it('uses generic copy for approval and input alerts', () => {
    vi.stubGlobal('Notification', FakeNotification);
    deliverBrowserNotification('s', 'e1', data, 'Build', { genericCategory: 'approvals', source: ' Deploy ' });
    expect(FakeNotification.last).toMatchObject({ title: 'Approval needed', options: { body: 'Deploy request' } });
    deliverBrowserNotification('s', 'e2', data, undefined, { genericCategory: 'approvals' });
    expect(FakeNotification.last?.options?.body).toBe('Action waiting for your approval');
    deliverBrowserNotification('s', 'e3', data, '  ', { genericCategory: 'input' });
    expect(FakeNotification.last).toMatchObject({ title: 'Input needed' });
  });

  it('runs the click handler and focuses the window for an ordinary notice', () => {
    vi.stubGlobal('Notification', FakeNotification);
    const focus = vi.fn();
    vi.stubGlobal('window', { focus });
    const onClick = vi.fn();
    deliverBrowserNotification('s', 'e', data, undefined, { onClick });
    FakeNotification.last!.onclick!();
    expect(focus).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledOnce();
    expect(FakeNotification.last!.close).not.toHaveBeenCalled();
  });

  it('closes an idle notice on click, and forgets one the system closed', () => {
    vi.stubGlobal('Notification', FakeNotification);
    const idle = { ...data, ref: { kind: PO_IDLE_FEEDBACK_REF_KIND, id: 'r' } };
    deliverBrowserNotification('s', 'clicked', idle);
    const clicked = FakeNotification.last!;
    clicked.onclick!();
    expect(clicked.close).toHaveBeenCalledOnce();
    deliverBrowserNotification('s', 'closed', idle);
    const closed = FakeNotification.last!;
    closed.onclose!();
    closeIdleBrowserNotifications(() => true);
    expect(closed.close).not.toHaveBeenCalled();
  });
});

describe('prefer in-app notices', () => {
  it('reads and writes the stored preference, defaulting to true', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });
    expect(readPreferInAppNotices()).toBe(true);
    writePreferInAppNotices(false);
    expect(readPreferInAppNotices()).toBe(false);
    writePreferInAppNotices(true);
    expect(readPreferInAppNotices()).toBe(true);
  });

  it('keeps the in-memory value when storage is missing or throws', () => {
    writePreferInAppNotices(false);
    expect(readPreferInAppNotices()).toBe(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('blocked');
        },
      },
    });
    writePreferInAppNotices(true);
    expect(warn).toHaveBeenCalledOnce();
    expect(readPreferInAppNotices()).toBe(true);
    warn.mockRestore();
  });
});
