import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import {
  poHubCreatorPersonKey,
  type PoHubChannel,
  type PoHubSessionService,
} from '../../../../../src/exports/hubChannel';
import { createHeadlessHub } from '../../../../../src/server/headlessHub';
import type { HeadlessSessionHost } from '../../../../../src/systems/main/types/headlessSessionHost';

const saved = new Map<string, string | undefined>();

const ada = { issuer: 'https://issuer.example', subject: 'ada' };
const bob = { issuer: 'https://issuer.example', subject: 'bob' };
const person = ada;

const selections = new Map<string, (selection: { profile?: string }) => void>();
function fakeHost(id = '') {
  return {
    onSelection: (listener: (selection: { profile?: string }) => void) => {
      selections.set(id, listener);
      return () => selections.delete(id);
    },
    runtime: {
      exited: new Promise<number>(() => undefined),
      session: { snapshot: async () => ({}) },
    },
    toolSurface: {},
    mcpSurface: {},
    preparePackages: async () => {},
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: vi.fn(async () => undefined),
  } as unknown as HeadlessSessionHost;
}

type Dormant = {
  sessionId: string;
  name: string;
  workspaceId: string;
  startedBy?: typeof ada;
  interaction?: 'unattended';
};

function setup(dormant: Dormant[], updated: Record<string, number> = {}) {
  const revive = vi.fn(async () => undefined);
  const createSession = vi.fn(async () => ({
    sessionId: 'x',
    workspaceId: 'w',
    cwd: '/repo',
  }));
  const platform = createNodePlatform();
  const hub = createHeadlessHub({
    platform: {
      ...platform,
      sessions: {
        list: async () =>
          Object.entries(updated).map(([sessionId, updatedAt]) => ({
            sessionId,
            updatedAt,
          })),
      },
    } as never,
    manager: { closeSession: vi.fn() } as never,
    readSavedSelection: async (_storage, id) => {
      if (!saved.has(id)) throw new Error('unreadable');
      return { profile: saved.get(id) };
    },
    dormantSessions: () => dormant,
    removedSessions: async (workspaceId) =>
      workspaceId === 'w' ? [{ sessionId: 'gone', name: 'Gone', removedAt: '2026-01-02T00:00:00.000Z' }] : [],
    reviveSession: revive,
    createSession,
  });
  hub.registerWorkspace({ id: 'w', root: '/repo', available: true });
  hub.registerWorkspace({ id: 'other', root: '/other', available: true });
  const live = (
    id: string,
    workspaceId: string,
    extra: {
      startedBy?: typeof ada;
      profile?: string;
      updatedAt?: string;
      interaction?: 'unattended';
    } = {},
  ) => {
    hub.register({
      id,
      workspaceId,
      name: id,
      cwd: '/repo',
      createdAt: '2026-01-01T00:00:00Z',
      ...(extra.startedBy ? { startedBy: extra.startedBy } : {}),
      ...(extra.updatedAt ? { updatedAt: extra.updatedAt } : {}),
      ...(extra.interaction ? { interaction: extra.interaction } : {}),
      ...(extra.profile ? { profile: { name: extra.profile } } : {}),
      host: fakeHost(id),
    });
  };
  let service!: PoHubSessionService;
  hub.registerChannel({
    frameType: 'creator',
    start(api) {
      service = api.sessionService!;
      return { payloadFor: () => ({}), close: vi.fn() };
    },
  } as PoHubChannel);
  return { hub, live, revive, createSession, service: () => service };
}

describe('host creator resolution', () => {
  it('finds the exact creator live or dormant in the same workspace, never in another', async () => {
    const t = setup([
      { sessionId: 'asleep', name: 'Asleep', workspaceId: 'w' },
      { sessionId: 'away', name: 'Away', workspaceId: 'other' },
    ]);
    t.live('awake', 'w');
    t.live('abroad', 'other');
    const ask = (creatorSessionId: string) => t.service().resolveCreator!({ workspaceId: 'w', creatorSessionId });
    expect(await ask('awake')).toEqual({
      sessionId: 'awake',
      live: true,
      match: 'creator',
    });
    expect(await ask('asleep')).toEqual({
      sessionId: 'asleep',
      live: false,
      match: 'creator',
    });
    expect(await ask('abroad')).toBeUndefined();
    expect(await ask('away')).toBeUndefined();
    expect(await ask('gone')).toBeUndefined();
    expect(t.revive).not.toHaveBeenCalled();
    await t.hub.close();
  });

  it('replaces a gone creator by profile and person only, live before the newest dormant one', async () => {
    saved.clear();
    saved.set('old', 'pm');
    saved.set('new', 'pm');
    saved.set('tied', 'pm');
    saved.set('other-profile', 'dev');
    saved.set('stranger', 'pm');
    const t = setup(
      [
        { sessionId: 'old', name: 'Old', workspaceId: 'w', startedBy: ada },
        { sessionId: 'new', name: 'New', workspaceId: 'w', startedBy: ada },
        { sessionId: 'tied', name: 'Tied', workspaceId: 'w', startedBy: ada },
        {
          sessionId: 'other-profile',
          name: 'Dev',
          workspaceId: 'w',
          startedBy: ada,
        },
        {
          sessionId: 'stranger',
          name: 'Bob',
          workspaceId: 'w',
          startedBy: bob,
        },
        {
          sessionId: 'unattended',
          name: 'Job',
          workspaceId: 'w',
          startedBy: ada,
          interaction: 'unattended',
        },
        { sessionId: 'unattributed', name: 'Local', workspaceId: 'w' },
      ],
      {
        old: 1,
        new: 9,
        tied: 9,
        'other-profile': 20,
        stranger: 30,
        unattended: 40,
        unattributed: 50,
      },
    );
    saved.set('unattended', 'pm');
    saved.set('unattributed', 'pm');
    const ask = async (query: { profile?: string; person?: typeof ada }) =>
      t.service().resolveCreator!({
        workspaceId: 'w',
        creatorSessionId: 'gone',
        profile: query.profile,
        personKey: query.person ? await poHubCreatorPersonKey('gone', query.person) : undefined,
      });
    // Newest dormant wins; equal activity falls to the smaller id so the answer repeats.
    expect(await ask({ profile: 'pm', person })).toEqual({
      sessionId: 'new',
      live: false,
      match: 'profile',
    });
    // No verified person, no profile, or no matching profile fails closed to a top-level launch.
    expect(await ask({ profile: 'pm' })).toBeUndefined();
    expect(await ask({ person })).toBeUndefined();
    expect(await ask({ profile: 'writer', person })).toBeUndefined();
    expect(await ask({ profile: 'pm', person: { ...ada, subject: 'eve' } })).toBeUndefined();
    // A live session of the same profile and person beats any dormant one; another person's or workspace's does not.
    t.live('bob-live', 'w', { startedBy: bob, profile: 'pm' });
    t.live('abroad', 'other', { startedBy: ada, profile: 'pm' });
    t.live('unattributed-live', 'w', { profile: 'pm' });
    expect(await ask({ profile: 'pm', person })).toEqual({
      sessionId: 'new',
      live: false,
      match: 'profile',
    });
    t.live('older', 'w', {
      startedBy: ada,
      profile: 'pm',
      updatedAt: '2026-02-01T00:00:00Z',
    });
    t.live('newer', 'w', {
      startedBy: ada,
      profile: 'pm',
      updatedAt: '2026-03-01T00:00:00Z',
    });
    expect(await ask({ profile: 'pm', person })).toEqual({
      sessionId: 'newer',
      live: true,
      match: 'profile',
    });
    // The applied profile is the current one: a session that moved to another profile no longer matches.
    selections.get('newer')!({ profile: 'dev' });
    expect(await ask({ profile: 'pm', person })).toEqual({
      sessionId: 'older',
      live: true,
      match: 'profile',
    });
    expect(t.revive).not.toHaveBeenCalled();
    expect(t.createSession).not.toHaveBeenCalled();
    await t.hub.close();
  });

  it('keeps children running when the creator parent closes', async () => {
    const t = setup([]);
    t.live('parent', 'w');
    t.live('child', 'w');
    const child = t.hub.session('child')!;
    (child as { parentSessionId?: string }).parentSessionId = 'parent';
    await t.hub.closeSession('parent');
    expect(t.hub.session('child')).toBeDefined();
    expect(child.host.dispose).not.toHaveBeenCalled();
    await t.hub.close();
  });

  it('lists removed sessions to the host mount by workspace', async () => {
    const t = setup([]);
    expect(await t.service().removed!('w')).toEqual([
      { sessionId: 'gone', name: 'Gone', removedAt: '2026-01-02T00:00:00.000Z' },
    ]);
    expect(await t.service().removed!('other')).toEqual([]);
    await t.hub.close();
  });
});
