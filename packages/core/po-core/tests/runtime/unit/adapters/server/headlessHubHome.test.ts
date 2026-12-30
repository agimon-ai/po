import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import type { HomeEntity, HomeProjection, PoHubChannelHost } from '../../../../../src/exports/hubChannel';
import { createHeadlessHub } from '../../../../../src/server/headlessHub';
import * as hubState from '../../../../../src/server/headlessHubState';
import type { HeadlessSessionHost } from '../../../../../src/systems/main/types/headlessSessionHost';

function host(): HeadlessSessionHost {
  return {
    runtime: { exited: new Promise(() => undefined), session: { snapshot: async () => ({}) } },
    toolSurface: {},
    mcpSurface: {},
    preparePackages: async () => {},
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: async () => undefined,
  } as unknown as HeadlessSessionHost;
}

it('hydrates approval counts before the dormant catalogue and retains them through a dormant close', async () => {
  let recorded = false;
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    dormantSessions: () => (recorded ? [{ sessionId: 'one', workspaceId: 'w', name: 'One' }] : []),
  });
  const changed = vi.fn();
  hub.onEvent(changed);
  hub.setSessionPendingApprovals?.('one', 2);
  expect(hub.session('one')).toBeUndefined();
  expect(hub.sessionPendingApprovalCount?.('one')).toBe(2);
  expect(changed).not.toHaveBeenCalled();
  recorded = true;
  hub.setSessionPendingApprovals?.('one', 3);
  expect(changed).toHaveBeenCalledWith({ kind: 'dormant_changed', sessionId: 'one' });
  hub.register({ id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: host() });
  expect(hub.session('one')?.pendingApprovalCount).toBe(3);
  await hub.closeSession('one', { keepDormant: true });
  expect(hub.sessionPendingApprovalCount?.('one')).toBe(3);
  hub.setSessionPendingApprovals?.('one', 0);
  expect(hub.sessionPendingApprovalCount?.('one')).toBeUndefined();
  await hub.close();
});

it('coalesces Home registration, projection publishes and removal per topic per microtask', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
  let channel!: PoHubChannelHost;
  let ordinary!: PoHubChannelHost;
  hub.registerChannel({
    frameType: 'home-source',
    start: (context) => {
      channel = context;
      return {
        payloadFor: () => undefined,
        homeFor: () => ({ coverage: 'ready', entities: [] }),
        close: () => undefined,
      };
    },
  });
  hub.registerChannel({
    frameType: 'ordinary',
    start: (context) => {
      ordinary = context;
      return { payloadFor: () => undefined, close: () => undefined };
    },
  });
  const bumps = vi.fn();
  hub.onEvent((event) => {
    if (event.kind === 'revisions') bumps();
  });
  const register = (id: string, workspaceId?: string) =>
    hub.register({ id, workspaceId, name: id, cwd: '/repo', createdAt: 'now', host: host() });
  register('one', 'w1');
  register('two', 'w2');
  register('three');
  expect(bumps).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(bumps).toHaveBeenCalledTimes(3);
  const registered = { ...hub.revisions!() };
  expect(Object.keys(registered).sort()).toEqual(['host:home', 'workspace:w1:home', 'workspace:w2:home']);

  ordinary.publish('one', {});
  channel.publish('missing', {});
  await Promise.resolve();
  expect(hub.revisions!()).toEqual(registered);

  channel.publish('one', {});
  channel.publish('one', {});
  expect(hub.revisions!()).toEqual(registered);
  await Promise.resolve();
  expect(hub.revisions!()).toEqual({
    ...registered,
    'host:home': registered['host:home']! + 1,
    'workspace:w1:home': registered['workspace:w1:home']! + 1,
  });
  expect(bumps).toHaveBeenCalledTimes(5);
  const published = { ...hub.revisions!() };
  await hub.closeSession('one');
  expect(hub.revisions!()).toEqual({
    ...published,
    'host:home': published['host:home']! + 1,
    'workspace:w1:home': published['workspace:w1:home']! + 1,
  });
  await hub.close();
});

it('bumps Home for a busy channel only when its Home projection changes', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
  let channel!: PoHubChannelHost;
  let entities: HomeEntity[] = [];
  hub.registerChannel({
    frameType: 'home-source',
    start: (context) => {
      channel = context;
      const homeFor = (): HomeProjection => ({ coverage: 'ready', entities });
      return { payloadFor: () => undefined, homeFor, close: () => undefined };
    },
  });
  hub.register({ id: 'one', name: 'one', cwd: '/repo', createdAt: 'now', host: host() });
  await Promise.resolve();
  const home = () => hub.revisions!()['host:home'];
  const start = home()!;

  channel.publish('one', {});
  await Promise.resolve();
  expect(home()).toBe(start + 1);
  channel.publish('one', {});
  await Promise.resolve();
  channel.publish('one', {});
  await Promise.resolve();
  expect(home()).toBe(start + 1);

  entities = [{ id: 'run-1', kind: 'running', title: 'Run', updatedAt: '2026-01-01T00:00:00Z', sessionId: 'one' }];
  channel.publish('one', {});
  await Promise.resolve();
  expect(home()).toBe(start + 2);
  await hub.close();
});

it('lists the newest working and finished items as recent, outside the attention page', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
  const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`;
  const entities: HomeEntity[] = [
    { id: 'failed', kind: 'failure', title: 'Failed', updatedAt: at(59), sessionId: 'one' },
    ...Array.from({ length: 25 }, (_, minute): HomeEntity => ({
      id: `done-${minute}`,
      kind: minute % 2 === 0 ? 'completed' : 'running',
      title: `Work ${minute}`,
      updatedAt: at(minute),
      sessionId: 'one',
    })),
  ];
  hub.registerChannel({
    frameType: 'work',
    start: () => ({
      payloadFor: () => undefined,
      homeFor: () => ({ coverage: 'ready', entities }),
      close: () => undefined,
    }),
  });
  hub.register({ id: 'one', workspaceId: 'w', name: 'one', cwd: '/repo', createdAt: 'now', host: host() });
  const home = await hub.readHome!({ limit: 1 }, () => true);
  expect(home.items.map((item) => item.id)).toEqual(['failed']);
  expect(home.recent).toHaveLength(20);
  expect(home.recent?.[0]).toMatchObject({ id: 'done-24', kind: 'completed', source: 'work', workspaceId: 'w' });
  expect(home.recent?.at(-1)?.id).toBe('done-5');
  expect(home.counts.completed + home.counts.running).toBe(25);
  expect((await hub.readHome!({}, () => false)).recent).toEqual([]);
  await hub.close();
});

it('filters unique working churn, retains attention and coverage, and tracks competing candidates through failure and removal', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
  const entity = (sessionId: string, kind: HomeEntity['kind'], second: number): HomeEntity => ({
    id: 'shared',
    sessionId,
    kind,
    title: 'Title',
    detail: 'Tool',
    updatedAt: `2026-01-01T00:00:0${second}Z`,
  });
  const projections = new Map<string, HomeProjection>([
    ['one', { coverage: 'ready', entities: [entity('one', 'running', 1)] }],
    ['two', { coverage: 'ready', entities: [] }],
  ]);
  let failing = false;
  let channel!: PoHubChannelHost;
  const release = hub.registerChannel({
    frameType: 'work',
    start: (context) => {
      channel = context;
      return {
        payloadFor: () => undefined,
        homeFor: (scope) => {
          if (failing && scope.sessionId === 'two') throw new Error('projector failed');
          return projections.get(scope.sessionId)!;
        },
        close: () => undefined,
      };
    },
  });
  for (const id of ['one', 'two'])
    hub.register({ id, workspaceId: 'w', name: id, cwd: '/repo', createdAt: 'now', host: host() });
  const revision = () => hub.revisions!()['host:home']!;
  const publish = async (id = 'one') => {
    channel.publish(id, {});
    await Promise.resolve();
  };
  await publish();
  let before = revision();
  projections.set('one', {
    coverage: 'ready',
    entities: [{ ...entity('one', 'running', 2), title: 'Hidden', detail: 'New tool' }],
  });
  await publish();
  expect(revision()).toBe(before);
  for (const kind of ['queued', 'completed', 'decision'] as const) {
    projections.set('one', { coverage: 'ready', entities: [entity('one', kind, 2)] });
    await publish();
    expect(revision()).toBe(++before);
  }
  for (const change of [{ title: 'Changed' }, { detail: 'Changed' }, { updatedAt: '2026-01-01T00:00:03Z' }]) {
    projections.set('one', { coverage: 'ready', entities: [{ ...entity('one', 'decision', 2), ...change }] });
    await publish();
    expect(revision()).toBe(++before);
  }
  projections.set('one', { coverage: 'partial', entities: [entity('one', 'running', 1)] });
  await publish();
  expect(revision()).toBe(++before);
  projections.set('two', { coverage: 'ready', entities: [entity('two', 'completed', 2)] });
  await publish('two');
  before = revision();
  projections.set('one', { coverage: 'partial', entities: [entity('one', 'running', 3)] });
  await publish();
  expect(revision()).toBe(before + 1);
  before = revision();
  projections.set('one', { coverage: 'partial', entities: [entity('one', 'running', 4)] });
  await publish();
  expect(revision()).toBe(before + 1);
  failing = true;
  await publish('two');
  before = revision();
  await publish(); // competing to unique changes signature shape
  expect(revision()).toBe(before + 1);
  before = revision();
  projections.set('one', { coverage: 'partial', entities: [entity('one', 'running', 5)] });
  await publish();
  expect(revision()).toBe(before);
  failing = false;
  await publish('two');
  await hub.closeSession('two');
  before = revision();
  await publish();
  expect(revision()).toBe(before); // one was already unique at its last publish
  release();
  await Promise.resolve();
  expect(revision()).toBe(before + 1);
  await hub.close();
});

it('indexes unpublished competitors and invalidates selected source overrides on start and release', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
  for (const id of ['one', 'two'])
    hub.register({ id, workspaceId: 'w', name: id, cwd: '/repo', createdAt: 'now', host: host() });
  await Promise.resolve();
  const revision = () => hub.revisions!()['host:home']!;
  let before = revision();
  let channel!: PoHubChannelHost;
  let updatedAt = '2026-01-01T00:00:01Z';
  hub.registerChannel({
    frameType: 'work',
    start: (context) => {
      channel = context;
      return {
        payloadFor: () => undefined,
        homeFor: (scope) => ({
          coverage: 'ready',
          entities: [
            {
              id: 'shared',
              sessionId: scope.sessionId,
              title: 'Work',
              kind: scope.sessionId === 'one' ? 'running' : 'completed',
              updatedAt: scope.sessionId === 'one' ? updatedAt : '2026-01-01T00:00:02Z',
            },
          ],
        }),
        close: () => undefined,
      };
    },
  });
  await Promise.resolve();
  expect(revision()).toBe(before + 1);
  channel.publish('one', {});
  await Promise.resolve();
  expect((await hub.readHome!({}, () => true)).counts.completed).toBe(1);
  before = revision();
  updatedAt = '2026-01-01T00:00:03Z';
  channel.publish('one', {}); // two has never published, but still competes
  await Promise.resolve();
  expect(revision()).toBe(before + 1);
  expect((await hub.readHome!({}, () => true)).counts.running).toBe(1);
  expect((await hub.readHome!({}, (id) => id === 'two')).counts.completed).toBe(1);
  before = revision();
  const release = hub.registerChannel(
    {
      frameType: 'work',
      start: () => ({
        payloadFor: () => undefined,
        homeFor: () => ({ coverage: 'unavailable', entities: [] }),
        close: () => undefined,
      }),
    },
    { scope: 'workspace', workspaceId: 'w' },
  );
  await Promise.resolve();
  expect(revision()).toBe(before + 1);
  expect((await hub.readHome!({}, () => true)).counts.running).toBe(0);
  release();
  await Promise.resolve();
  expect(revision()).toBe(before + 2);
  expect((await hub.readHome!({}, () => true)).counts.running).toBe(1);
  before = revision();
  channel.publish('one', {});
  await Promise.resolve();
  expect(revision()).toBe(before + 1); // fallback signature was cleared
  await hub.close();
});

it('memoizes caller-neutral homeFor projections across repeated reads and invalidates on publish', async () => {
  const creation = vi.spyOn(hubState, 'createHeadlessHubData');
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
  const revisions = creation.mock.results[0]!.value.homeSourceRevisions;
  creation.mockRestore();
  hub.register({ id: 'one', workspaceId: 'w', name: 'one', cwd: '/repo', createdAt: 'now', host: host() });
  let channel!: PoHubChannelHost;
  let calls = 0;
  let label = 'First';
  hub.registerChannel({
    frameType: 'work',
    start: (context) => {
      channel = context;
      return {
        payloadFor: () => undefined,
        homeFor: () => {
          calls += 1;
          return {
            coverage: 'ready',
            entities: [
              {
                id: 'item-1',
                kind: 'decision',
                title: label,
                sessionId: 'one',
                updatedAt: '2026-01-01T00:00:01Z',
              },
            ],
          };
        },
        close: () => undefined,
      };
    },
  });
  expect(revisions.size).toBe(1);
  // Channel start indexes once; repeated reads hit the cache without re-invoking homeFor.
  const callsAfterStart = calls;
  const [first, second, denied] = await Promise.all([
    hub.readHome!({}, () => true),
    hub.readHome!({}, () => true),
    hub.readHome!({}, () => false),
  ]);
  expect(first.items[0]?.title).toBe('First');
  expect(second.items[0]?.title).toBe('First');
  expect(denied.items).toEqual([]);
  expect(calls).toBe(callsAfterStart);
  let authorized = true;
  const pending = hub.readHome!({}, () => authorized);
  authorized = false;
  await expect(pending).rejects.toThrow('Home access changed');

  // Publishing invalidates and re-projects once.
  label = 'Second';
  channel.publish('one', {});
  const third = await hub.readHome!({}, () => true);
  expect(third.items[0]?.title).toBe('Second');
  expect(calls).toBe(callsAfterStart + 1);
  await hub.closeSession('one');
  expect(revisions.size).toBe(0);
  label = 'Reopened';
  hub.register({ id: 'one', workspaceId: 'w', name: 'one', cwd: '/repo', createdAt: 'now', host: host() });
  expect((await hub.readHome!({}, () => true)).items[0]?.title).toBe('Reopened');
  await hub.close();
});
