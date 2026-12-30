import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import {
  COORDINATOR_SESSION_PROVENANCE,
  REMOTE_CONVERSATION_SESSION_PROVENANCE,
  type PoHubDormantSession,
  type PoPosition,
} from '@agimon-ai/po-core/hubChannel';
import { PO_EDIT_PRESENCE_CONTRACT, type PoEditPresenceAgent } from '@agimon-ai/po-core/packageApi';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { SESSION_GROUPS_CHANGED_FRAME } from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { assertCoordinatorStartScope, canSessionsCommunicate, sessionCoordinates } from '@agimon-ai/po-session';
import { expect, it, vi } from 'vitest';
type DirectHarnessFrame = Parameters<Parameters<HeadlessSessionHost['onPresentationFrame']>[0]>[0];

it('does not infer Home authority from two missing workspace identities', () => {
  expect(() => assertCoordinatorStartScope(undefined, undefined, { id: 'ws' }, false)).toThrow(
    'Only the home coordinator',
  );
});

function host() {
  let resolveExit: ((code: number) => void) | undefined;
  let presentationListener: ((frame: DirectHarnessFrame) => void) | undefined;
  const runtime = {
    exited: new Promise<number>((resolve) => {
      resolveExit = resolve;
    }),
    session: { snapshot: async () => ({}) },
  } as unknown as HeadlessSessionHost['runtime'];
  return {
    host: {
      runtime,
      host: undefined,
      toolSurface: {} as HeadlessSessionHost['toolSurface'],
      mcpSurface: {} as HeadlessSessionHost['mcpSurface'],
      preparePackages: async () => undefined,
      activatePackages: async () => undefined,
      canDispatch: () => true,
      onPresentationFrame: (listener) => {
        presentationListener = listener;
        return () => {
          if (presentationListener === listener) presentationListener = undefined;
        };
      },
      respondToExtensionUi: () => false,
      dispose: vi.fn(async () => undefined),
    } satisfies HeadlessSessionHost,
    exit(code = 0) {
      resolveExit?.(code);
    },
    emitFrame(frame: DirectHarnessFrame) {
      presentationListener?.(frame);
    },
  };
}

it('exposes unrelated sessions only after file overlap in their workspace, never just a shared checkout', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    communicationPolicy: canSessionsCommunicate,
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  try {
    const workspace = await hub.sessionParentScope('ws');
    const presence = workspace.resolve(PO_EDIT_PRESENCE_CONTRACT)!;
    const sessionScope = await PoServerScope.open('session', workspace);
    expect(sessionScope.resolve(PO_EDIT_PRESENCE_CONTRACT)).toBe(presence);
    const isolated = (await hub.sessionParentScope('other')).resolve(PO_EDIT_PRESENCE_CONTRACT)!;
    expect(isolated).not.toBe(presence);
    const add = (id: string, workspaceId = 'ws', sessionProvenance?: string) =>
      hub.register({
        id,
        workspaceId,
        name: id,
        cwd: '/repo',
        createdAt: 'now',
        ...(sessionProvenance === undefined ? {} : { sessionProvenance }),
        host: {
          ...host().host,
          sessionContext: {
            sessionId: id,
            workspaceId,
            workspaceRoot: '/repo',
            checkoutRoot: '/repo',
            cwd: '/repo',
          },
        },
      });
    add('a');
    add('b');
    add('foreign', 'other');
    add('remote', 'ws', 'remote-conversation');
    let editorLive = true;
    const agent = (id: string): PoEditPresenceAgent => ({
      key: `session:${id}`,
      contact: id,
      label: () => id,
      isLive: () => hub.sessionService.isLive(id) && (id !== 'a' || editorLive),
    });
    const a = hub.sessionService.bindCommunication!('a');
    const b = hub.sessionService.bindCommunication!('b');
    const received = vi.fn();
    b.subscribe('note', received);
    for (const id of ['a', 'b', 'foreign', 'remote'])
      hub.sessionService.bindCommunication!(id).onPeerReady(() => undefined);
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(false);
    expect(a.listPeers!()).toEqual([]);
    expect(a.publish('b', 'note', {})).toBe(false);
    presence.touch('/repo/f.ts', agent('a'));
    presence.touch('/repo/f.ts', agent('b'));
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(false);
    presence.record('/repo/f.ts', { agent: agent('a'), tag: 'file-tag', at: 0 });
    expect(presence.touch('/repo/f.ts', agent('b')).map((entry) => entry.agent.contact)).toEqual(['a']);
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(true);
    expect(hub.sessionService.canCommunicate!('b', 'a')).toBe(true);
    expect(a.listPeers!()).toEqual([{ sessionId: 'b', name: 'b', sharedGroups: [], phase: 'idle' }]);
    expect(a.publish('b', 'note', { value: 1 })).toBe(true);
    expect(received).toHaveBeenCalledWith('a', { value: 1 });
    presence.touch('/repo/f.ts', agent('foreign'));
    isolated.record('/repo/f.ts', { agent: agent('foreign'), tag: 'file-tag', at: 0 });
    isolated.touch('/repo/f.ts', agent('a'));
    presence.touch('/repo/f.ts', agent('remote'));
    expect(hub.sessionService.canCommunicate!('a', 'foreign')).toBe(false);
    expect(hub.sessionService.canCommunicate!('a', 'remote')).toBe(false);
    presence.forget('session:b');
    expect(a.listPeers!()).toEqual([]);
    expect(a.publish('b', 'note', {})).toBe(false);
    const shared = '/repo/.tmp/shared/brief.md';
    presence.record(shared, { agent: agent('a'), tag: 'artifact', at: 1 });
    presence.record('/repo/.tmp/other/brief.md', { agent: agent('b'), tag: 'artifact', at: 2 });
    expect(a.listPeers!()).toEqual([]);
    presence.record(shared, { agent: agent('b'), tag: 'artifact', at: 3 });
    expect(a.publish('b', 'note', { value: 2 })).toBe(true);
    expect(b.publish('a', 'note', {})).toBe(true);
    presence.forget('session:b');
    expect(a.listPeers!()).toEqual([]);
    presence.touch('/repo/f.ts', agent('b'));
    editorLive = false;
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(false);
    expect(a.listPeers!()).toEqual([]);
    expect(presence.touch('/repo/f.ts', agent('b'))).toEqual([]);
    editorLive = true;
    presence.record('/repo/f.ts', { agent: agent('a'), tag: 'file-tag', at: 1 });
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(true);
    await hub.closeSession('b');
    add('b');
    expect(hub.sessionService.canCommunicate!('a', 'b')).toBe(false);
    for (const id of ['a', 'b', 'remote']) await hub.closeSession(id);
    await hub.unloadWorkspaceScope!('ws');
    const replacement = (await hub.sessionParentScope('ws')).resolve(PO_EDIT_PRESENCE_CONTRACT)!;
    expect(replacement).not.toBe(presence);
    expect(presence.touch('/repo/f.ts', agent('b'))).toEqual([]);
  } finally {
    await hub.close();
  }
});

it('lets sessions sharing a group communicate once the group is set', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    communicationPolicy: canSessionsCommunicate,
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  const a = host();
  const remote = host();
  hub.register({ id: 'a', name: 'a', cwd: '/one', createdAt: 'now', host: a.host });
  hub.register({ id: 'b', name: 'b', cwd: '/two', createdAt: 'now', groups: ['review'], host: host().host });
  hub.register({
    id: 'remote',
    name: 'remote',
    cwd: '/three',
    createdAt: 'now',
    groups: ['review'],
    sessionProvenance: 'remote-conversation',
    host: remote.host,
  });
  const aCommunication = hub.sessionService.bindCommunication!('a');
  const bCommunication = hub.sessionService.bindCommunication!('b');
  aCommunication.onPeerReady(() => undefined);
  const peersOfB = vi.fn();
  bCommunication.onPeerReady(peersOfB);
  expect(hub.sessionService.canCommunicate?.('a', 'b')).toBe(false);
  expect(aCommunication.describePeer?.('b')).toBeUndefined();
  expect(aCommunication.groups).toEqual([]);
  expect(aCommunication.listPeers?.()).toEqual([]);
  expect(peersOfB).not.toHaveBeenCalled();

  const events: unknown[] = [];
  hub.onEvent((event) => events.push(event));
  a.emitFrame({ type: SESSION_GROUPS_CHANGED_FRAME, groups: ['review'] });

  expect(hub.session('a')?.groups).toEqual(['review']);
  expect(events).toContainEqual(
    expect.objectContaining({ kind: 'upsert', session: expect.objectContaining({ id: 'a' }) }),
  );
  expect(hub.sessionService.canCommunicate?.('a', 'b')).toBe(true);
  expect(hub.sessionService.canCommunicate?.('b', 'a')).toBe(true);
  expect(peersOfB).toHaveBeenCalledWith('a');
  expect(hub.sessionService.canCommunicate?.('a', 'remote')).toBe(false);
  expect(aCommunication.describePeer?.('b')).toEqual({
    sessionId: 'b',
    name: 'b',
    sharedGroups: ['review'],
    groupOnly: true,
    phase: 'idle',
  });
  expect(aCommunication.describePeer?.('remote')).toBeUndefined();
  expect(aCommunication.groups).toEqual(['review']);
  expect(aCommunication.listPeers?.()).toEqual([
    { sessionId: 'b', name: 'b', sharedGroups: ['review'], groupOnly: true, phase: 'idle' },
  ]);

  a.emitFrame({ type: SESSION_GROUPS_CHANGED_FRAME, groups: [] });
  expect(hub.sessionService.canCommunicate?.('a', 'b')).toBe(false);
  expect(aCommunication.listPeers?.()).toEqual([]);
  await hub.close();
});

it('links two sessions both ways once the person mentions one to the other', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    communicationPolicy: canSessionsCommunicate,
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  hub.register({ id: 'a', name: 'Main', cwd: '/one', createdAt: 'now', host: host().host });
  hub.register({ id: 'b', name: 'Architecture review', cwd: '/two', createdAt: 'now', host: host().host });
  hub.register({ id: 'c', name: 'c', cwd: '/three', createdAt: 'now', host: host().host });
  hub.register({
    id: 'remote',
    name: 'remote',
    cwd: '/four',
    createdAt: 'now',
    sessionProvenance: 'remote-conversation',
    host: host().host,
  });
  const a = hub.sessionService.bindCommunication!('a');
  const b = hub.sessionService.bindCommunication!('b');
  a.onPeerReady(() => undefined);
  const peersOfB = vi.fn();
  b.onPeerReady(peersOfB);
  const can = hub.sessionService.canCommunicate!;
  expect(can('a', 'b')).toBe(false);

  // Mid-word and unknown tokens link nothing; a remote conversation stays out even when named.
  hub.grantMentionedSessions!('a', 'me@session:architecture-review @session:nobody @session:remote');
  expect(can('a', 'b')).toBe(false);
  expect(can('a', 'remote')).toBe(false);

  hub.grantMentionedSessions!('a', 'tell @session:architecture-review, then @session:c.');
  expect(can('a', 'b')).toBe(true);
  expect(can('b', 'a')).toBe(true);
  expect(can('a', 'c')).toBe(true);
  expect(can('b', 'c')).toBe(false);
  expect(peersOfB).toHaveBeenCalledWith('a');
  expect(a.listPeers!()).toEqual([expect.objectContaining({ sessionId: 'b', name: 'Architecture review' })]);

  await hub.closeSession('b');
  hub.register({ id: 'b', name: 'Architecture review', cwd: '/two', createdAt: 'now', host: host().host });
  expect(can('a', 'b')).toBe(false);

  // Duplicate names: the sender's own name never collides, two others do and need the id.
  hub.register({ id: 'twin-1', name: 'Twin', cwd: '/five', createdAt: 'now', host: host().host });
  hub.register({ id: 'twin-2', name: 'twin', cwd: '/six', createdAt: 'now', host: host().host });
  hub.grantMentionedSessions!('b', 'ask @session:twin');
  expect(can('b', 'twin-1')).toBe(false);
  expect(can('b', 'twin-2')).toBe(false);
  hub.grantMentionedSessions!('b', 'ask @session:twin-2');
  expect(can('b', 'twin-2')).toBe(true);
  hub.grantMentionedSessions!('twin-1', 'ask @session:twin');
  expect(can('twin-1', 'twin-2')).toBe(true);
  await hub.close();
});

it('lets a coordinator reach its workspace and the home coordinator reach every coordinator', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    communicationPolicy: canSessionsCommunicate,
    coordinationPolicy: sessionCoordinates,
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  hub.registerWorkspace({ id: 'home', kind: 'session', root: '/home' });
  hub.registerWorkspace({ id: 'ws', root: '/ws' });
  hub.registerWorkspace({ id: 'other', root: '/other' });
  const add = (id: string, workspaceId: string, sessionProvenance?: string) =>
    hub.register({
      id,
      workspaceId,
      name: id,
      cwd: `/${workspaceId}`,
      createdAt: 'now',
      ...(sessionProvenance === undefined ? {} : { sessionProvenance }),
      host: host().host,
    });
  add('home-coordinator', 'home', COORDINATOR_SESSION_PROVENANCE);
  add('ws-coordinator', 'ws', COORDINATOR_SESSION_PROVENANCE);
  add('ws-plain', 'ws');
  add('ws-plain-2', 'ws');
  add('ws-remote', 'ws', 'remote-conversation');
  add('other-coordinator', 'other', COORDINATOR_SESSION_PROVENANCE);
  add('other-plain', 'other');
  const can = hub.sessionService.canCommunicate!;
  for (const [source, target] of [
    ['ws-coordinator', 'ws-plain'],
    ['ws-plain', 'ws-coordinator'],
    ['home-coordinator', 'ws-coordinator'],
    ['ws-coordinator', 'home-coordinator'],
    ['home-coordinator', 'other-coordinator'],
  ])
    expect(can(source!, target!), `${source} -> ${target}`).toBe(true);
  for (const [source, target] of [
    ['ws-plain', 'ws-plain-2'],
    ['home-coordinator', 'ws-plain'],
    ['ws-coordinator', 'other-plain'],
    ['ws-coordinator', 'other-coordinator'],
    ['ws-coordinator', 'ws-remote'],
    ['ws-remote', 'ws-coordinator'],
  ])
    expect(can(source!, target!), `${source} -> ${target}`).toBe(false);

  hub.setSessionSummary!('ws-plain', `  Fixing\u0007 the build\n${'x'.repeat(300)}  `);
  const summary = hub.session('ws-plain')?.summary;
  expect(summary).toHaveLength(160);
  expect(summary?.startsWith('Fixing  the build x')).toBe(true);
  const coordinator = hub.sessionService.bindCommunication!('ws-coordinator');
  coordinator.onPeerReady(() => undefined);
  hub.sessionService.bindCommunication!('ws-plain').onPeerReady(() => undefined);
  expect(coordinator.describePeer?.('ws-plain')).toEqual({
    sessionId: 'ws-plain',
    name: 'ws-plain',
    coordinated: true,
    sharedGroups: [],
    summary,
    phase: 'idle',
  });
  expect(coordinator.listPeers?.()).toEqual([expect.objectContaining({ sessionId: 'ws-plain', summary })]);
  // The plain session sees its coordinator flagged, so its logbook entries go there.
  expect(hub.sessionService.bindCommunication!('ws-plain').listPeers?.()).toEqual([
    expect.objectContaining({ sessionId: 'ws-coordinator', coordinator: true }),
  ]);
  hub.setSessionSummary!('ws-plain', '   ');
  expect(hub.session('ws-plain')?.summary).toBeUndefined();
  await hub.close();
});

it('routes direct position holders both ways, without turning the manager into a coordinator', async () => {
  const member: PoPosition = {
    id: 'editorial',
    title: 'Editor',
    workspaceId: 'w',
    role: 'member',
    holderSessionId: 'nell',
    tenure: 1,
    tenureOpen: true,
    revision: 1,
  };
  const lead: PoPosition = { ...member, id: 'manager', title: 'Manager', role: 'lead', holderSessionId: 'simon' };
  const holders = new Map([
    ['nell', member],
    ['simon', lead],
  ]);
  let projected = false;
  let suspended = false;
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn() } as never,
    communicationPolicy: canSessionsCommunicate,
    coordinationPolicy: sessionCoordinates,
    orgChartProjection: {
      projectForPeerGraph: vi.fn(),
      workspaceStructure: () => [
        { id: 'w', home: false, available: true, ...(projected && { reportsTo: { workspaceId: 'other', suspended } }) },
        { id: 'other', home: false, available: true },
      ],
    },
    positions: () => ({
      verifyCaller({ sessionId, main }) {
        const position = holders.get(sessionId);
        return position && main ? { ok: true, position } : { ok: false, reason: 'not-trusted' };
      },
    }),
    dormantSessions: () => [
      { sessionId: 'simon', name: 'Simon', workspaceId: holders.get('simon')?.workspaceId ?? 'w' },
    ],
  });
  try {
    hub.registerWorkspace({ id: 'w', root: '/repo' });
    hub.registerWorkspace({ id: 'other', root: '/other' });
    hub.register({ id: 'nell', workspaceId: 'w', name: 'Nell', cwd: '/repo', createdAt: 'now', host: host().host });
    const nell = hub.sessionService.bindCommunication!('nell');
    nell.onPeerReady(() => undefined);
    const manager = { sessionId: 'simon', name: 'Simon', state: 'dormant', sharedGroups: [], positionRole: 'manager' };
    expect(nell.listPeers!()).toEqual([manager]);
    holders.set('simon', { ...lead, workspaceId: 'other' });
    expect(nell.listPeers!()).toEqual([]);
    holders.set('nell', { ...member, role: 'lead' });
    // The org chart can change before the hub refreshes its workspace snapshot.
    projected = true;
    expect(hub.sessionService.canCommunicate!('nell', 'simon')).toBe(true);
    expect(nell.listPeers!()).toEqual([manager]);
    hub.registerWorkspace({ id: 'w', root: '/repo', reportsTo: { workspaceId: 'other' } });
    expect(nell.listPeers!()).toEqual([manager]);
    suspended = true;
    expect(nell.listPeers!()).toEqual([]);
    hub.registerWorkspace({ id: 'w', root: '/repo', reportsTo: { workspaceId: 'other', suspended: true } });
    expect(nell.listPeers!()).toEqual([]);
    holders.set('nell', { ...member, reportsTo: lead.id });
    expect(nell.listPeers!()).toEqual([manager]);
    hub.register({
      id: 'simon',
      workspaceId: 'other',
      name: 'Simon',
      cwd: '/other',
      createdAt: 'now',
      host: host().host,
    });
    const simon = hub.sessionService.bindCommunication!('simon');
    simon.onPeerReady(() => undefined);
    expect(simon.describePeer!('nell')).toEqual({
      sessionId: 'nell',
      name: 'Nell',
      phase: 'idle',
      sharedGroups: [],
      positionRole: 'report',
    });
    expect(nell.publish('simon', 'note', {})).toBe(true);
    expect(simon.publish('nell', 'note', {})).toBe(true);
    holders.set('nell', { ...member, reportsTo: lead.id, lineSuspended: true });
    expect(nell.publish('simon', 'note', {})).toBe(false);
    holders.set('nell', { ...member, reportsTo: lead.id });
    holders.delete('simon');
    expect(simon.publish('nell', 'note', {})).toBe(false);
  } finally {
    await hub.close();
  }
});

it('falls back to Home only while no live or dormant workspace coordinator is assigned', async () => {
  const dormant: PoHubDormantSession[] = [];
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    communicationPolicy: canSessionsCommunicate,
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    dormantSessions: () => dormant,
  });
  hub.registerWorkspace({ id: 'home', kind: 'session', root: '/home' });
  hub.registerWorkspace({ id: 'orphan', root: '/orphan' });
  hub.registerWorkspace({ id: 'sandbox', root: '/sandbox', sandbox: 'container' });
  const add = (id: string, workspaceId: string, sessionProvenance?: string) =>
    hub.register({
      id,
      workspaceId,
      name: id,
      cwd: `/${workspaceId}`,
      createdAt: 'now',
      sessionProvenance,
      host: host().host,
    });
  add('home-guide', 'home', COORDINATOR_SESSION_PROVENANCE);
  add('plain', 'orphan');
  add('other-plain', 'orphan');
  add('remote', 'orphan', 'remote-conversation');
  add('boxed', 'sandbox');
  const can = hub.sessionService.canCommunicate!;
  expect(can('home-guide', 'plain')).toBe(true);
  expect(can('plain', 'home-guide')).toBe(true);
  expect(can('plain', 'other-plain')).toBe(false);
  expect(can('home-guide', 'remote')).toBe(false);
  expect(can('home-guide', 'boxed')).toBe(false);
  const home = hub.sessionService.bindCommunication!('home-guide');
  const plain = hub.sessionService.bindCommunication!('plain');
  home.onPeerReady(() => undefined);
  plain.onPeerReady(() => undefined);
  const received = vi.fn();
  plain.subscribe('guidance', received);
  expect(home.listPeers?.()).toEqual([expect.objectContaining({ sessionId: 'plain' })]);
  expect(home.publish('plain', 'guidance', 'Go')).toBe(true);
  expect(received).toHaveBeenCalledWith('home-guide', 'Go');
  dormant.push({
    sessionId: 'workspace-guide',
    workspaceId: 'orphan',
    name: 'guide',
    sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
  });
  expect(can('home-guide', 'plain')).toBe(false);
  expect(home.listPeers?.()).toEqual([expect.objectContaining({ sessionId: 'workspace-guide', state: 'dormant' })]);
  expect(plain.describePeer?.('workspace-guide')).toMatchObject({ state: 'dormant' });
  expect(home.publish('plain', 'guidance', 'No')).toBe(false);
  dormant.pop();
  add('workspace-guide', 'orphan', COORDINATOR_SESSION_PROVENANCE);
  expect(can('home-guide', 'plain')).toBe(false);
  expect(can('home-guide', 'workspace-guide')).toBe(true);
  await hub.closeSession('workspace-guide');
  expect(can('home-guide', 'plain')).toBe(true);
  await hub.close();
});

it('lets live roles override saved roles and excludes unavailable Home fallback targets', () => {
  const source = { id: 'home', workspaceId: 'home-ws', sessionProvenance: COORDINATOR_SESSION_PROVENANCE };
  const target = { id: 'plain', workspaceId: 'ws' };
  const input = {
    source,
    target,
    sessions: [source, target],
    filesOverlap: false,
    workspaces: [{ id: 'home-ws', kind: 'session' as const }, { id: 'ws' }],
    dormantSessions: [
      { sessionId: 'demoted', workspaceId: 'ws', name: 'Guide', sessionProvenance: COORDINATOR_SESSION_PROVENANCE },
    ],
  };
  expect(canSessionsCommunicate(input)).toBe(false);
  const live = { ...input, sessions: [...input.sessions, { id: 'demoted', workspaceId: 'ws' }] };
  expect(canSessionsCommunicate(live)).toBe(true);
  expect(
    canSessionsCommunicate({
      ...live,
      workspaces: [
        { id: 'home-ws', kind: 'session' },
        { id: 'ws', available: false },
      ],
    }),
  ).toBe(false);
});

it('lets a session placed for its owner message it, never reaching a remote conversation or granting coordination', () => {
  const owner = { id: 'owner', workspaceId: 'ws' };
  const placed = { id: 'placed', workspaceId: 'ws' };
  const input = {
    source: owner,
    target: placed,
    sessions: [owner, placed],
    dormantSessions: [],
    filesOverlap: false,
    workspaces: [{ id: 'ws' }],
  };
  expect(canSessionsCommunicate(input)).toBe(false);
  expect(canSessionsCommunicate({ ...input, launched: true })).toBe(true);
  expect(sessionCoordinates({ ...input, launched: true })).toBe(false);
  const remote = { ...placed, sessionProvenance: REMOTE_CONVERSATION_SESSION_PROVENANCE };
  expect(canSessionsCommunicate({ ...input, target: remote, launched: true })).toBe(false);
  // A coordinator already reaches what it starts in its own workspace, so its start records no link.
  const coordinator = { ...owner, sessionProvenance: COORDINATOR_SESSION_PROVENANCE };
  expect(canSessionsCommunicate({ ...input, source: coordinator })).toBe(true);
});

it('coordinates only along the hierarchy, never through a group, a mention, shared files or a parent link', () => {
  const coordinator = (id: string, workspaceId: string) => ({
    id,
    workspaceId,
    sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
  });
  const home = coordinator('home', 'home-ws');
  const wsCoordinator = coordinator('ws-coordinator', 'ws');
  const otherCoordinator = { ...coordinator('other-coordinator', 'other'), groups: ['review'] };
  const plain = { id: 'plain', workspaceId: 'ws', groups: ['review'] };
  const orphan = { id: 'orphan', workspaceId: 'orphaned', parentSessionId: 'ws-coordinator' };
  const sessions = [home, wsCoordinator, otherCoordinator, plain, orphan];
  const coordinates = (
    source: (typeof sessions)[number],
    target: (typeof sessions)[number],
    extra: { mentioned?: boolean; filesOverlap?: boolean } = {},
  ) =>
    sessionCoordinates({
      source,
      target,
      sessions,
      dormantSessions: [],
      filesOverlap: extra.filesOverlap ?? false,
      ...(extra.mentioned === undefined ? {} : { mentioned: extra.mentioned }),
      workspaces: [{ id: 'home-ws', kind: 'session' }, { id: 'ws' }, { id: 'other' }, { id: 'orphaned' }],
    });

  expect(coordinates(plain, wsCoordinator)).toBe(true);
  expect(coordinates(wsCoordinator, home)).toBe(true);
  expect(coordinates(orphan, home)).toBe(true);
  // Peers, not hierarchy: a shared group, a mention, shared files, a parent link.
  expect(
    canSessionsCommunicate({
      source: plain,
      target: otherCoordinator,
      sessions,
      dormantSessions: [],
      filesOverlap: false,
      workspaces: [],
    }),
  ).toBe(true);
  expect(coordinates(plain, otherCoordinator, { mentioned: true, filesOverlap: true })).toBe(false);
  expect(coordinates(orphan, wsCoordinator)).toBe(false);
  // Never upward the other way, never Home over itself, never a session over its coordinator.
  expect(coordinates(home, wsCoordinator)).toBe(false);
  expect(coordinates(wsCoordinator, plain)).toBe(false);
  expect(coordinates(plain, home)).toBe(false);
  expect(coordinates(wsCoordinator, otherCoordinator)).toBe(false);
});

it('puts an approved repository coordinator over its direct members only, and suspends rather than handing them to Home', () => {
  const coordinator = (id: string, workspaceId: string) => ({
    id,
    workspaceId,
    sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
  });
  const home = coordinator('home', 'home-ws');
  const repo = coordinator('repo', 'repo-ws');
  const memberCoordinator = coordinator('member-coordinator', 'member-ws');
  const plain = { id: 'plain', workspaceId: 'member-ws' };
  const nested = { id: 'nested', workspaceId: 'nested-ws' };
  const sessions = [home, repo, memberCoordinator, plain, nested];
  const workspaces = (suspended?: true) => [
    { id: 'home-ws', kind: 'session' as const },
    { id: 'repo-ws' },
    { id: 'member-ws', reportsTo: { workspaceId: 'repo-ws', ...(suspended ? { suspended } : {}) } },
    // Never transitive: a member of the member is not under the repository coordinator.
    { id: 'nested-ws', reportsTo: { workspaceId: 'member-ws' } },
  ];
  const input = (source: (typeof sessions)[number], target: (typeof sessions)[number], suspended?: true) => ({
    source,
    target,
    sessions,
    dormantSessions: [],
    filesOverlap: false,
    workspaces: workspaces(suspended),
  });

  const sibling = coordinator('sibling', 'sibling-ws');
  const pair = {
    ...input(memberCoordinator, sibling),
    sessions: [...sessions, sibling],
    workspaces: [...workspaces(), { id: 'sibling-ws', reportsTo: { workspaceId: 'repo-ws' } }],
  };
  expect(canSessionsCommunicate(pair)).toBe(true);
  expect(canSessionsCommunicate({ ...pair, source: sibling, target: memberCoordinator })).toBe(true);
  expect(sessionCoordinates(pair)).toBe(false);
  expect(canSessionsCommunicate({ ...pair, source: plain })).toBe(false);
  expect(canSessionsCommunicate({ ...pair, workspaces: [...workspaces(true), pair.workspaces[4]] })).toBe(false);
  expect(canSessionsCommunicate({ ...pair, workspaces: [...workspaces(), { id: 'sibling-ws' }] })).toBe(false);
  expect(sessionCoordinates(input(memberCoordinator, repo))).toBe(true);
  expect(sessionCoordinates(input(memberCoordinator, home))).toBe(false);
  expect(sessionCoordinates(input(nested, repo))).toBe(false);
  expect(canSessionsCommunicate(input(repo, memberCoordinator))).toBe(true);
  expect(canSessionsCommunicate(input(home, memberCoordinator))).toBe(false);
  // A suspended approval withdraws the edge without handing the member back to Home.
  expect(sessionCoordinates(input(memberCoordinator, repo, true))).toBe(false);
  expect(sessionCoordinates(input(memberCoordinator, home, true))).toBe(false);
  expect(canSessionsCommunicate(input(home, plain, true))).toBe(false);

  const target = workspaces()[2];
  expect(() => assertCoordinatorStartScope('repo-ws', 'home-ws', target, false)).not.toThrow();
  expect(() => assertCoordinatorStartScope('home-ws', 'home-ws', target, false)).toThrow('repository coordinator');
  expect(() => assertCoordinatorStartScope('repo-ws', 'home-ws', workspaces(true)[2], false)).toThrow(
    'repository coordinator',
  );
});
