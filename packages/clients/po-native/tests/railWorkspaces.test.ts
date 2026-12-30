import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, expect, it, vi } from 'vitest';

const built = vi.hoisted(() => vi.fn((_input: { now: number; avatarUrls?: Record<string, string> }) => []));
const storeState = vi.hoisted(() => ({
  order: [] as string[],
  byId: {} as Record<string, { summary: { profile?: { name: string } } }>,
  avatarUrls: {} as Record<string, string>,
}));
vi.mock('react-native', () => ({ Image: { resolveAssetSource: (uri: string) => ({ uri }) } }));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useMemo: (callback: () => unknown) => callback(),
  useRef: <T>(initial: T) => ({ current: initial }),
}));
vi.mock('@tanstack/react-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-store')>()),
  useStore: (store: { state: unknown }, select: (state: unknown) => unknown) => select(store.state),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  sessionPortraits: { state: new Map([['a/same', { profile: 'po', icon: 'data:image/png;base64,AAAA' }]]) },
  sessionsStore: {
    get state() {
      return { order: storeState.order, activeId: null };
    },
  },
  workspacesStore: { state: { order: [], byId: {} } },
  useRailEntries: () => storeState.byId,
  buildRailWorkspaces: built,
  reuseRailWorkspaces: (_prev: unknown, next: unknown) => next,
  railParentIds: () => new Map(),
  splitHostId: (id: string) => ({ hostId: id.split('/')[0] }),
}));
vi.mock('../src/app/sessionAvatars', () => ({ useSessionAvatars: () => storeState.avatarUrls }));

import { retainLastKnown, useRailWorkspaces } from '../src/app/railWorkspaces';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  storeState.order = [];
  storeState.byId = {};
  storeState.avatarUrls = {};
});

it('builds the rail once per store change and keeps no clock of its own', () => {
  vi.useFakeTimers();
  useRailWorkspaces();
  expect(built).toHaveBeenCalledWith(
    expect.objectContaining({
      portraits: new Map([['a/same', { profile: 'po', icon: 'data:image/png;base64,AAAA' }]]),
    }),
  );
  expect(built).toHaveBeenCalledOnce();
  // Each card's LiveDuration ages its own status, so time passing re-renders nothing here.
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);
  expect(built).toHaveBeenCalledOnce();
});

it('retains offline rows without clocks, active status or restart activity', () => {
  const session = railSession({
    id: 'b/same',
    status: 'running',
    active: true,
    awaitingInput: true,
    restarting: true,
    clock: { label: 'running', since: 100 },
  });
  const workspaces = [
    { id: 'b/w', name: 'Po', root: '/b', available: true, legacy: false, sessions: [session] },
  ] as Parameters<typeof retainLastKnown>[0];
  const result = retainLastKnown(workspaces, [{ host: { id: 'b' }, status: 'disconnected' }]);
  expect(result[0]!.sessions[0]).toMatchObject({
    id: 'b/same',
    status: 'Last known',
    active: false,
    restarting: false,
    awaitingInput: false,
  });
  expect(result[0]!.sessions[0]).not.toHaveProperty('clock');
  expect(session.clock).toBeDefined();
  expect(retainLastKnown(workspaces, [{ host: { id: 'b' }, status: 'connected' }])[0]!.sessions[0]).toBe(session);
});

it('forwards session avatarUrls directly without injecting mascot images for unprofiled or profiled sessions', () => {
  storeState.order = ['h/unprofiled', 'h/profiled-no-img', 'h/profiled-img'];
  storeState.byId = {
    'h/unprofiled': { summary: {} },
    'h/profiled-no-img': { summary: { profile: { name: 'po' } } },
    'h/profiled-img': { summary: { profile: { name: 'ponytail' } } },
  };
  storeState.avatarUrls = {
    'h/profiled-img': 'https://example.test/ponytail.png',
  };
  useRailWorkspaces();
  expect(built).toHaveBeenCalledOnce();
  const input = built.mock.calls[0]![0];
  expect(input.avatarUrls).toEqual({
    'h/profiled-img': 'https://example.test/ponytail.png',
  });
});
