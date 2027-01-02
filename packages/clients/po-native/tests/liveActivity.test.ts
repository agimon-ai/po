import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

import type { SessionSummary } from '@agimon-ai/po-web-dashboard/types';
import { describe, expect, it, vi } from 'vitest';

import {
  activityStatus,
  bindActivityPush,
  ACTIVITY_STALE_MS,
  createActivityRefreshClock,
  createSessionActivityOwner,
  FINISHED_RETENTION_MS,
  type ActivitySnapshot,
  type SessionActivityProps,
} from '../src/services/liveActivity/lifecycle';
import { sessionActivityTarget, sessionActivityURL, trustedSessionTap } from '../src/services/sessionTap';

const props = (status: SessionActivityProps['status'] = 'working'): SessionActivityProps => ({
  name: 'Review',
  initials: 'D',
  status,
  approvalCount: 0,
  labels: {
    working: 'Working',
    question: 'Question waiting',
    approval: 'Approval needed',
    finished: 'Finished',
    stale: 'Status may be out of date',
    unavailable: 'Status unavailable',
  },
  approvalLabel: '0 approvals waiting',
  themes: {
    light: { hi: '', dim: '', panel: '', green: '', magenta: '', tint: '' },
    dark: { hi: '', dim: '', panel: '', green: '', magenta: '', tint: '' },
  },
  spacing: 4,
});
const snapshot = (sessionId: string | null, status: SessionActivityProps['status'] = 'working'): ActivitySnapshot => ({
  sessionId,
  hostId: 'host-a',
  hostIds: ['host-a'],
  url: 'po://session-activity?hostRef=host-a&sessionId=a',
  props: props(status),
});
const summary = (patch: Partial<SessionSummary> = {}): SessionSummary => ({
  id: 'a',
  name: 'Review',
  cwd: '/',
  createdAt: '',
  updatedAt: '',
  phase: 'idle',
  phaseSince: '',
  attach: 'attached',
  pendingMessageCount: 0,
  everPrompted: true,
  awaitingInput: false,
  backgroundWorkActive: false,
  lastSettledAt: '2026-11-27T00:00:00Z',
  ...patch,
});
function setup() {
  let id = 0;
  let instances: ReturnType<typeof handle>[] = [];
  const events: string[] = [];
  function handle() {
    const value = String(++id);
    return {
      getId: () => value,
      update: vi.fn(async () => {
        events.push(`update:${value}`);
      }),
      end: vi.fn(async () => {
        events.push(`end:${value}`);
        instances = instances.filter((item) => item.getId() !== value);
      }),
    };
  }
  const factory = {
    start: vi.fn(() => {
      const instance = handle();
      instances.push(instance);
      events.push(`start:${instance.getId()}`);
      return instance;
    }),
    getInstances: vi.fn(() => instances),
  };
  const owner = createSessionActivityOwner(factory, () => 1000);
  return {
    factory,
    owner,
    events,
    orphan: () => {
      const item = handle();
      instances.push(item);
      return item;
    },
    dismiss: () => {
      instances = [];
    },
  };
}

describe('session Live Activity lifecycle', () => {
  it('classifies blocking questions, approvals alongside work, owned work, stale and unknown without false completion', () => {
    expect(activityStatus(summary({ phase: 'turn', pendingApprovalCount: 2 }), true, true)).toBe('approval');
    expect(activityStatus(summary({ awaitingInput: true, phase: 'turn' }), true, true)).toBe('question');
    expect(activityStatus(summary({ backgroundWorkActive: true }), true, true)).toBe('working');
    expect(activityStatus(summary({ pendingMessageCount: 1 }), true, true)).toBe('working');
    expect(activityStatus(summary(), false, true)).toBe('stale');
    expect(activityStatus(summary(), true, false)).toBe('stale');
    for (const backgroundWorkActive of [undefined, null])
      expect(activityStatus(summary({ backgroundWorkActive }), true, true)).toBe('unavailable');
    expect(activityStatus(undefined, true, true)).toBe('unavailable');
    expect(activityStatus(summary({ dormant: true }), true, true)).toBe('unavailable');
    expect(activityStatus(summary({ dormant: true, phase: 'turn' }), true, true)).toBe('unavailable');
    expect(activityStatus(summary(), true, true)).toBe('finished');
  });
  it('ends unbound process leftovers using handles, starts with URL and stale Date, and serializes navigation', async () => {
    const { owner, factory, orphan, events } = setup();
    const old = orphan();
    const first = owner.reconcile(snapshot('a'));
    const second = owner.reconcile(snapshot('b'));
    await Promise.all([first, second]);
    expect(old.end).toHaveBeenCalledWith('immediate');
    expect(factory.start).toHaveBeenCalledWith(props(), snapshot('a').url, new Date(1000 + ACTIVITY_STALE_MS));
    expect(events).toEqual(['end:1', 'start:2', 'end:2', 'start:3']);
    await owner.reconcile(snapshot(null));
    expect(events.at(-1)).toBe('end:3');
  });
  it('updates stale or unavailable without ending and retains genuine Finished for 15 minutes', async () => {
    const { owner, factory } = setup();
    await owner.reconcile(snapshot('a'));
    const instance = factory.start.mock.results[0].value;
    await owner.reconcile(snapshot('a', 'stale'));
    await owner.reconcile({ ...snapshot('a'), props: undefined });
    expect(instance.update).toHaveBeenLastCalledWith(props('unavailable'), new Date(1000 + ACTIVITY_STALE_MS));
    await owner.reconcile(snapshot('a', 'unavailable'));
    expect(instance.end).not.toHaveBeenCalled();
    expect(instance.update).toHaveBeenLastCalledWith(props('unavailable'), new Date(1000 + ACTIVITY_STALE_MS));
    await owner.reconcile(snapshot('a', 'finished'));
    expect(instance.end).toHaveBeenCalledExactlyOnceWith(
      { after: new Date(1000 + FINISHED_RETENTION_MS) },
      props('finished'),
    );
    await owner.reconcile(snapshot(null));
    expect(instance.end).toHaveBeenCalledTimes(1);
    await owner.reconcile({ ...snapshot(null), hostIds: [] });
    expect(instance.end).toHaveBeenLastCalledWith('immediate');
  });
  it('does not start idle history, unknown or stale state, but permits new work after completion', async () => {
    const { owner, factory } = setup();
    for (const status of ['finished', 'stale', 'unavailable'] as const) await owner.reconcile(snapshot('a', status));
    expect(factory.start).not.toHaveBeenCalled();
    await owner.reconcile(snapshot('a'));
    await owner.reconcile(snapshot('a', 'finished'));
    await owner.reconcile(snapshot('a'));
    expect(factory.start).toHaveBeenCalledTimes(2);
  });
  it('does not recreate a user-dismissed card on snapshots, but allows a new visit', async () => {
    const { owner, factory, dismiss } = setup();
    await owner.reconcile(snapshot('a'));
    dismiss();
    await owner.reconcile(snapshot('a'));
    await owner.reconcile(snapshot('a', 'approval'));
    expect(factory.start).toHaveBeenCalledTimes(1);
    await owner.reconcile(snapshot(null));
    await owner.reconcile(snapshot('a'));
    expect(factory.start).toHaveBeenCalledTimes(2);
  });
  it('cleans up on host removal/sign-out and on stop', async () => {
    const { owner, factory } = setup();
    await owner.reconcile(snapshot('a'));
    const instance = factory.start.mock.results[0].value;
    await owner.reconcile({ ...snapshot('a'), hostIds: [] });
    expect(instance.end).toHaveBeenCalledWith('immediate');
    expect(factory.start).toHaveBeenCalledTimes(1);
    await owner.reconcile(snapshot('b'));
    await owner.stop();
    expect(factory.start.mock.results[1].value.end).toHaveBeenCalledWith('immediate');
  });
  it('does not retry denied starts on every snapshot, and a failed operation does not poison cleanup', async () => {
    const { owner, factory } = setup();
    factory.start.mockImplementationOnce(() => {
      throw new Error('not authorized');
    });
    await expect(owner.reconcile(snapshot('a'))).rejects.toThrow('not authorized');
    await owner.reconcile(snapshot('a'));
    expect(factory.start).toHaveBeenCalledTimes(1);
    await owner.reconcile(snapshot('b'));
    await owner.stop();
    expect(factory.start).toHaveBeenCalledTimes(2);
  });
});

describe('trusted Live Activity taps, shared with native push', () => {
  const known = (id: string) => id === 'host-a';
  it('round trips exact qualified routing data for both cold and warm callers', () => {
    const target = { hostRef: 'host-a', sessionId: 'session:with / unicode 雪' };
    expect(sessionActivityTarget(sessionActivityURL(target), known)).toEqual(target);
    expect(trustedSessionTap(target, known)).toEqual(target);
  });
  it('opens a direct review only for one exact approval or feedback revision', () => {
    const direct = {
      hostRef: 'host-a',
      sessionId: 's',
      refKind: 'approval',
      refId: 'a1',
      refRevision: 3,
      directReview: true,
    };
    expect(trustedSessionTap(direct, known)).toEqual(direct);
    expect(trustedSessionTap({ ...direct, refKind: 'feedback' }, known)).toMatchObject({ refKind: 'feedback' });
    for (const change of [
      { refRevision: undefined },
      { refRevision: 0 },
      { refRevision: 1.5 },
      { refRevision: '3' },
      { refId: '' },
      { refKind: 'message' },
      { hostRef: 'forgotten' },
    ])
      expect(trustedSessionTap({ ...direct, ...change }, known)).toBeUndefined();
    // Ordinary notices keep working without a revision.
    expect(trustedSessionTap({ ...direct, directReview: undefined, refRevision: undefined }, known)).toEqual({
      hostRef: 'host-a',
      sessionId: 's',
      refKind: 'approval',
      refId: 'a1',
    });
  });
  it('rejects unknown, malformed, duplicate, foreign and control-bearing links', () => {
    for (const url of [
      'https://session-activity?hostRef=host-a&sessionId=a',
      'po://session-activity/path?hostRef=host-a&sessionId=a',
      'po://session-activity?hostRef=host-a&sessionId=a#fragment',
      'po://session-activity?hostRef=host-a&sessionId=a&sessionId=b',
      'po://session-activity?hostRef=host-a&sessionId=a&other=x',
      'po://session-activity?hostRef=forgotten&sessionId=a',
      'po://session-activity?hostRef=host-a&sessionId=%00',
      'po://session-activity?hostRef=host-a&sessionId=',
      sessionActivityURL({ hostRef: 'host-a', sessionId: 'a'.repeat(513) }),
      'not a url',
    ])
      expect(sessionActivityTarget(url, known), url).toBeUndefined();
  });
});

describe('isolated Expo widget contract', () => {
  it('serializes with the installed Expo Babel preset and renders every region without app state', () => {
    const require = createRequire(import.meta.url);
    const { transformSync } = require('@babel/core') as {
      transformSync(source: string, options: Record<string, unknown>): { code: string };
    };
    const source = readFileSync(
      new URL('../src/services/liveActivity/SessionActivity.ios.tsx', import.meta.url),
      'utf8',
    );
    const { code } = transformSync(source, {
      filename: 'SessionActivity.ios.tsx',
      babelrc: false,
      configFile: false,
      presets: ['babel-preset-expo'],
      caller: { name: 'metro', platform: 'ios', isDev: false },
    });
    let serialized = '';
    runInNewContext(code, {
      exports: {},
      require: (name: string) =>
        name === 'expo-widgets'
          ? {
              createLiveActivity: (name: string, layout: string) => {
                expect(name).toBe('SessionActivity');
                serialized = layout;
              },
            }
          : {},
    });
    expect(typeof serialized).toBe('string');
    expect(serialized).not.toContain('sessionsStore');
    const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props });
    const globals: Record<string, unknown> = { _jsx: jsx, _jsxs: jsx };
    for (const name of ['HStack', 'VStack', 'Text', 'Image', 'Circle', 'Spacer']) globals[name] = name;
    for (const name of [
      'accessibilityLabel',
      'background',
      'clipShape',
      'font',
      'foregroundStyle',
      'frame',
      'lineLimit',
      'padding',
      'resizable',
    ])
      globals[name] = (value: unknown) => ({ name, value });
    const render = runInNewContext(`(${serialized})`, globals) as (
      props: SessionActivityProps,
      environment: { colorScheme: string; isStale?: boolean },
    ) => Record<string, { type: string; props: Record<string, unknown> }>;
    const activity = { ...props('approval'), approvalCount: 2, avatar: 'file:///shared/profile.png' };
    const layout = render(activity, { colorScheme: 'dark' });
    expect(Object.keys(layout)).toEqual([
      'banner',
      'minimal',
      'compactLeading',
      'compactTrailing',
      'expandedLeading',
      'expandedCenter',
      'expandedTrailing',
    ]);
    expect(layout.minimal.props.uiImage).toBe(activity.avatar);
    expect(layout.minimal.props.modifiers).toContainEqual({ name: 'resizable', value: undefined });
    expect(layout.expandedTrailing.props.children).toBe(2);
    expect(JSON.stringify(render(activity, { colorScheme: 'light', isStale: true }))).toContain(
      'Status may be out of date',
    );
    expect(
      JSON.stringify(
        render({ ...activity, status: 'finished', avatar: undefined }, { colorScheme: 'light', isStale: true }),
      ),
    ).toContain('Finished');
    expect(render({ ...activity, avatar: undefined }, { colorScheme: 'dark' }).minimal.props.children).toBe('D');
  });
});

it('binds per-activity token readiness and rotation, cleans listeners, and ignores stale initial token reads', async () => {
  let resolveToken!: (token: string) => void;
  const initialToken = new Promise<string>((resolve) => {
    resolveToken = resolve;
  });
  let listener!: (event: { activityId: string; pushToken: string }) => void;
  const remove = vi.fn();
  const register = vi.fn(async () => {});
  const unregister = vi.fn(async () => {});
  const handle = {
    getId: () => 'activity-a',
    getPushToken: () => initialToken,
    addPushTokenListener: (callback: typeof listener) => {
      listener = callback;
      return { remove };
    },
    update: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
  };
  const ports = {
    environment: async () => 'development' as const,
    register,
    unregister,
    onError: vi.fn(),
    presentation: (value: SessionActivityProps) => {
      const { name: _name, status: _status, approvalCount: _count, ...presentation } = value;
      return presentation;
    },
  };
  const bound = bindActivityPush(handle, 'paired-host', 'local-session', props(), ports, () => 1000);
  listener({ activityId: 'other', pushToken: 'aa' });
  listener({ activityId: 'activity-a', pushToken: 'bb' });
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
  listener({ activityId: 'activity-a', pushToken: 'BB' });
  listener({ activityId: 'activity-a', pushToken: 'cc' });
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
  resolveToken('aa');
  await Promise.resolve();
  expect(register).toHaveBeenLastCalledWith(
    'paired-host',
    expect.objectContaining({
      activityId: 'activity-a',
      token: 'cc',
      sessionId: 'local-session',
      startedAt: 1000,
      expiresAt: 1000 + 12 * 60 * 60 * 1000,
      presentation: expect.not.objectContaining({ status: expect.anything() }),
    }),
  );
  await bound.stop();
  await bound.stop();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(unregister).toHaveBeenCalledExactlyOnceWith('paired-host', 'activity-a', 'cc');
  listener({ activityId: 'activity-a', pushToken: 'dd' });
  await Promise.resolve();
  expect(register).toHaveBeenCalledTimes(2);
});

it('never enrolls a late activity token after listener cleanup', async () => {
  let resolveToken!: (token: string) => void;
  const read = new Promise<string>((resolve) => {
    resolveToken = resolve;
  });
  const register = vi.fn(async () => {});
  const remove = vi.fn();
  const bound = bindActivityPush(
    {
      getId: () => 'a',
      getPushToken: () => read,
      addPushTokenListener: () => ({ remove }),
      update: async () => {},
      end: async () => {},
    },
    'paired',
    'session',
    props(),
    {
      environment: async () => 'production',
      register,
      unregister: vi.fn(async () => {}),
      onError: vi.fn(),
      presentation: () => {
        const { name: _name, status: _status, approvalCount: _count, ...value } = props();
        return value;
      },
    },
  );
  await bound.stop();
  resolveToken('aa');
  await Promise.resolve();
  await Promise.resolve();
  expect(register).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
});

it.each(['end', 'switch', 'trust-removal'] as const)(
  'unenrolls and cleans the activity token listener on %s',
  async (action) => {
    const state = setup();
    const remove = vi.fn();
    const unregister = vi.fn(async () => {});
    const register = vi.fn(async () => {});
    const start = state.factory.start.bind(state.factory);
    const factory = {
      ...state.factory,
      start: (...args: Parameters<typeof state.factory.start>) => ({
        ...start(...args),
        getPushToken: async () => 'aa',
        addPushTokenListener: () => ({ remove }),
      }),
    };
    const owner = createSessionActivityOwner(factory, () => 1000, {
      environment: async () => 'production',
      register,
      unregister,
      onError: vi.fn(),
      presentation: () => {
        const { name: _name, status: _status, approvalCount: _count, ...value } = props();
        return value;
      },
    });
    await owner.reconcile({ ...snapshot('a'), enrollmentSessionId: 'local-a' });
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    if (action === 'end') await owner.reconcile(snapshot('a', 'finished'));
    if (action === 'switch') await owner.reconcile(snapshot(null));
    if (action === 'trust-removal') await owner.reconcile({ ...snapshot('a'), hostIds: [] });
    expect(remove).toHaveBeenCalledOnce();
    expect(unregister).toHaveBeenCalledExactlyOnceWith('host-a', '1', 'aa');
    await owner.stop();
  },
);

it('separates semantic changes, connected freshness and stale retention through expiry', async () => {
  let time = 0;
  const { factory } = setup();
  const owner = createSessionActivityOwner(factory, () => time);
  const active = { ...snapshot('a'), freshnessTick: 0 };
  await owner.reconcile(active);
  const handle = factory.getInstances()[0];
  await owner.reconcile(active);
  expect(handle.update).not.toHaveBeenCalled();
  const changed = { ...active, props: { ...props(), approvalCount: 2, avatar: 'file:///avatar' } };
  await owner.reconcile(changed);
  time = 60000;
  await owner.reconcile({ ...changed, freshnessTick: 1 });
  expect(handle.update).toHaveBeenCalledTimes(2);
  expect(handle.update).toHaveBeenLastCalledWith(changed.props, new Date(time + ACTIVITY_STALE_MS));
  const lost = { ...active, disconnected: true, props: undefined };
  await owner.reconcile(lost);
  await owner.reconcile({ ...lost, freshnessTick: 2 });
  expect(handle.update).toHaveBeenCalledTimes(3);
  expect(handle.update).toHaveBeenLastCalledWith({ ...changed.props, status: 'stale' }, new Date(time));
  await owner.reconcile(changed);
  expect(handle.update).toHaveBeenCalledTimes(4);
  expect(handle.end).not.toHaveBeenCalled();
  time = 12 * 60 * 60 * 1000;
  await owner.reconcile(changed);
  expect(handle.end).toHaveBeenCalledExactlyOnceWith('immediate');
  expect(factory.start).toHaveBeenCalledOnce();
});

it('expires a quiet disconnected activity without freshness ticks', async () => {
  vi.useFakeTimers();
  try {
    const { factory } = setup();
    const owner = createSessionActivityOwner(factory);
    await owner.reconcile(snapshot('a'));
    const handle = factory.getInstances()[0];
    await owner.reconcile({ ...snapshot('a'), disconnected: true });
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000);
    expect(handle.end).toHaveBeenCalledExactlyOnceWith('immediate');
  } finally {
    vi.useRealTimers();
  }
});

it('removes the freshness timer while inactive and refreshes once per resume', () => {
  vi.useFakeTimers();
  try {
    const refresh = vi.fn();
    const clock = createActivityRefreshClock(refresh);
    clock.setActive(false, false);
    expect(vi.getTimerCount()).toBe(0);
    clock.setActive(true, false);
    clock.setActive(true);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    clock.setActive(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(600_000);
    clock.setActive(true);
    clock.setActive(true);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    clock.setActive(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
