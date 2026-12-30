import { afterEach, beforeEach, expect, it, vi } from 'vitest';

interface SocketHandlers {
  onSessions(sessions: Record<string, unknown>[]): void;
  onNotice(sessionId: string, frame: Record<string, unknown>): void;
  onOpen(): void;
  onClose(): void;
}

const runtime = vi.hoisted(() => ({
  handlers: undefined as SocketHandlers | undefined,
  cloudHandlers: undefined as SocketHandlers | undefined,
  presentation: undefined as ((sessionId: string, frame: Record<string, unknown>, replay: boolean) => void) | undefined,
  ackNotificationDelivery: vi.fn(),
}));

/** What the HTTP session list answers. */
const listState = vi.hoisted(() => ({ sessions: [] as Record<string, unknown>[] }));

vi.mock('../../src/web/app/protocolRuntime', () => ({
  startProtocolRuntime: (_location: unknown, presentation: NonNullable<typeof runtime.presentation>) => {
    runtime.presentation = presentation;
    return { client: {}, focus: () => undefined, stop: () => undefined };
  },
}));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/protocolHubSocket', () => ({
  createProtocolHubSocket: (_client: unknown, handlers: SocketHandlers, hostId?: string) => {
    if (hostId === CLOUD_HOST_ID) runtime.cloudHandlers = handlers;
    else runtime.handlers = handlers;
    return {
      watchSessions: () => undefined,
      watchThread: () => () => undefined,
      send: () => undefined,
      ackNotificationDelivery: runtime.ackNotificationDelivery,
      close: () => undefined,
    };
  },
  subscribeHubAccessOwnerChange: () => () => undefined,
}));
vi.mock('../../src/web/lib/pluginRuntime', () => ({
  beginHostInventoryRequest: () => () => true,
  bindInventoryRefresh: () => () => undefined,
  publishHostConnectivity: vi.fn(),
  focusSessionWebPlugins: () => Promise.resolve(),
  readRemoteWebCompositions: async () => ({ workspace: {}, session: {} }),
  evictUnheldSessionWebPlugins: () => undefined,
  removeSessionWebPluginRuntime: () => undefined,
}));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/pluginRegistry', () => ({
  dispatchChannelFrame: () => undefined,
  sessionToolRenderer: () => undefined,
  sessionWebPluginsInstalled: () => false,
  subscribeWebPluginRegistry: () => () => undefined,
}));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/browserTelemetry', () => ({
  browserReadyDuration: () => 0,
  recordBrowserPerformance: () => undefined,
}));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/hubApi', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listWorkspaces: async () => ({ workspaces: [{ id: 'w1', root: '/w1' }] }),
  listSessions: async () => ({ sessions: listState.sessions }),
}));

import {
  applySessionsSnapshot,
  getInAppNoticeState,
  registerVisibleNoticeTarget,
  resetInAppNotices,
  resetSessions,
  setActiveSession,
} from '@agimon-ai/po-web-dashboard';
import { dropSessionStore, sessionStoreFor } from '@agimon-ai/po-web-dashboard';

import { CLOUD_HOST_ID } from '../../src/types/cloud';
import { startSessionRuntime } from '../../src/web/app/sessionRuntime';

const notification = {
  version: 1,
  title: 'Approval needed',
  subtitle: '',
  body: 'Private details',
  level: 'info',
  attention: true as const,
  ref: { kind: 'approval', id: 'ap-1' },
};
const entry = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
  type: 'entry_appended',
  entry: { id, type: 'custom', customType: 'po-notification', data: { ...notification, body, ...extra } },
});
/** A fresh hub connection: the socket opens, HTTP lists the sessions, then Chord publishes their status. */
async function connect(sessions: Record<string, unknown>[]): Promise<void> {
  listState.sessions = sessions;
  runtime.handlers?.onOpen();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  runtime.handlers?.onSessions(sessions);
}

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static seen: Array<{ title: string; options?: NotificationOptions }> = [];
  static closed: string[] = [];
  constructor(
    title: string,
    private readonly options?: NotificationOptions,
  ) {
    FakeNotification.seen.push({ title, options });
  }
  close() {
    if (this.options?.tag) FakeNotification.closed.push(this.options.tag);
  }
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ hosts: [], session: { plugins: [] } })),
  );
});

afterEach(() => {
  runtime.handlers = undefined;
  runtime.cloudHandlers = undefined;
  runtime.presentation = undefined;
  runtime.ackNotificationDelivery.mockReset();
  FakeNotification.seen = [];
  FakeNotification.closed = [];
  vi.unstubAllGlobals();
  resetInAppNotices();
  resetSessions();
  listState.sessions = [];
  dropSessionStore('session-a');
  dropSessionStore('session-b');
});

it('notifies once per attention hub frame with generic OS copy when backgrounded, keeping non-attention entries silent', async () => {
  vi.stubGlobal('Notification', FakeNotification);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
  const stop = startSessionRuntime();
  try {
    await connect([
      { id: 'session-a', name: 'A', createdAt: '1' },
      { id: 'session-b', name: 'B', createdAt: '2' },
    ]);
    setActiveSession('session-a');
    runtime.presentation?.('session-a', entry('a-live', 'A live'), true);
    runtime.handlers?.onNotice('session-a', entry('a-live', 'A live'));
    // Non-attention entry carrying an approval ref stays transcript-only (0 alerts).
    runtime.handlers?.onNotice('session-a', {
      type: 'entry_appended',
      entry: {
        id: 'a-silent',
        type: 'custom',
        customType: 'po-notification',
        data: {
          version: 1,
          title: 'Logged',
          subtitle: '',
          body: 'Silent',
          level: 'info',
          ref: { kind: 'approval', id: 'ap-2' },
        },
      },
    });
    setActiveSession('session-b');
    runtime.handlers?.onNotice('session-a', entry('a-background', 'A background'));
    runtime.presentation?.('session-b', entry('b-history', 'B history'), true);

    expect(FakeNotification.seen).toEqual([
      { title: 'Approval needed', options: { body: 'Action waiting for your approval', tag: 'po:session-a:a-live' } },
      {
        title: 'Approval needed',
        options: { body: 'Action waiting for your approval', tag: 'po:session-a:a-background' },
      },
    ]);
    expect(
      sessionStoreFor('session-a')
        .state.entries.filter((item) => item.kind === 'notice')
        .map((item) => item.text),
    ).toEqual(['A live', 'A background']);
    expect(
      sessionStoreFor('session-b')
        .state.entries.filter((item) => item.kind === 'notice')
        .map((item) => item.text),
    ).toEqual(['B history']);
  } finally {
    stop();
  }
});

it('prefers in-app toast when active with ackNotificationDelivery, and stays silent only when exact target is visible', async () => {
  vi.stubGlobal('Notification', FakeNotification);
  vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
  const stop = startSessionRuntime();
  try {
    await connect([
      { id: 'session-a', name: 'A', createdAt: '1' },
      { id: 'session-b', name: 'B', createdAt: '2' },
    ]);
    setActiveSession('session-a');
    // Exact card is visible -> silent (0 OS alerts, 0 toasts), still sends ack.
    registerVisibleNoticeTarget('card-1', { sessionId: 'session-a', kind: 'approval', id: 'ap-1' });
    runtime.handlers?.onNotice('session-a', entry('a-seen', 'A seen'));
    expect(FakeNotification.seen).toEqual([]);
    expect(getInAppNoticeState().notices).toHaveLength(0);
    expect(runtime.ackNotificationDelivery).toHaveBeenCalledWith('session-a', 'entry:session-a:a-seen');

    // Same session with Activity closed (target not visible) -> shows 1 in-app Review toast, 0 OS alerts.
    registerVisibleNoticeTarget('card-1', null);
    runtime.handlers?.onNotice('session-a', entry('a-closed', 'A closed', { ref: { kind: 'approval', id: 'ap-2' } }));
    expect(FakeNotification.seen).toEqual([]);
    expect(getInAppNoticeState().notices).toHaveLength(1);
    expect(runtime.ackNotificationDelivery).toHaveBeenCalledWith('session-a', 'entry:session-a:a-closed');
  } finally {
    stop();
  }
});

it('alerts with generic OS copy when a running agent opens a dialog while backgrounded', async () => {
  vi.stubGlobal('Notification', FakeNotification);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: {} } });
  const stop = startSessionRuntime();
  try {
    await connect([
      { id: 'session-a', name: 'A', createdAt: '1', phase: 'turn' },
      { id: 'session-b', name: 'B', createdAt: '2', phase: 'idle' },
    ]);
    const dialog = (id: string, extra: Record<string, unknown>) => ({
      type: 'extension_ui_request',
      id,
      method: 'select',
      ...extra,
    });
    runtime.handlers?.onNotice('session-a', dialog('q1', { title: 'Private secret?', message: 'details' }));
    runtime.handlers?.onNotice('session-a', dialog('q2', {}));
    // An idle session's dialog came from a command the user just ran.
    runtime.handlers?.onNotice('session-b', dialog('q3', { title: 'Pick' }));
    expect(FakeNotification.seen).toEqual([
      {
        title: 'Input needed',
        options: { body: 'A question is waiting for your answer.', tag: 'po:session-a:input%3Aq1' },
      },
      {
        title: 'Input needed',
        options: { body: 'A question is waiting for your answer.', tag: 'po:session-a:input%3Aq2' },
      },
    ]);
    expect(sessionStoreFor('session-a').state.entries).toEqual([]);
  } finally {
    stop();
  }
});

it.each([true, false])(
  'recalls only the matching idle notice across local and focused cloud sockets (foreground: %s)',
  async (foreground) => {
    vi.stubGlobal('Notification', FakeNotification);
    vi.stubGlobal('document', { visibilityState: foreground ? 'visible' : 'hidden', hasFocus: () => foreground });
    vi.stubGlobal('window', { location: { protocol: 'http:', host: 'localhost' } });
    const stop = startSessionRuntime();
    const local = 'session-a';
    const cloud = `${CLOUD_HOST_ID}/${local}`;
    const ref = { kind: 'idle-feedback', id: 'epoch' };
    const invalidate = { type: 'idle_notice_invalidated', ref };
    try {
      await connect([{ id: local, name: 'A', createdAt: '1' }]);
      applySessionsSnapshot(
        {
          sessions: [
            { id: cloud, workspaceId: `${CLOUD_HOST_ID}/workspace`, name: 'Cloud', createdAt: '1', phase: 'idle' },
          ],
        },
        CLOUD_HOST_ID,
      );
      setActiveSession(cloud);
      expect(runtime.cloudHandlers).toBeDefined();
      runtime.handlers!.onNotice(local, entry('idle', 'Local', { ref }));
      runtime.handlers!.onNotice(local, entry('other', 'Other epoch', { ref: { ...ref, id: 'other' } }));
      runtime.handlers!.onNotice(local, entry('approval', 'Approval'));
      runtime.cloudHandlers!.onNotice(cloud, entry('idle', 'Cloud', { ref }));
      runtime.handlers!.onNotice(local, invalidate);
      if (foreground) {
        expect(getInAppNoticeState().notices.map((notice) => [notice.sessionId, notice.ref?.id])).toEqual(
          expect.arrayContaining([
            [local, 'other'],
            [local, 'ap-1'],
            [cloud, 'epoch'],
          ]),
        );
        expect(getInAppNoticeState().notices).toHaveLength(3);
      } else {
        expect(FakeNotification.closed).toEqual(['po:session-a:idle']);
      }
      setActiveSession(local);
      runtime.handlers!.onClose();
      if (foreground) {
        expect(getInAppNoticeState().notices.map((notice) => notice.ref?.id)).toEqual(['ap-1']);
      } else {
        expect(FakeNotification.closed).toEqual([
          'po:session-a:idle',
          `po:${encodeURIComponent(cloud)}:idle`,
          'po:session-a:other',
        ]);
      }
    } finally {
      stop();
    }
  },
);
