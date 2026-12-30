import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import {
  createTextLink,
  PoHubContract,
  PoSessionConsultContract,
  PoSessionContract,
  webSocketLink,
  type ProtocolClient,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { ownDeviceRemoteRoute } from '@agimon-ai/po-remote/remoteContract';
import {
  createSessionAccess,
  memberRouteNeed,
  parseSessionShare,
  sessionActorFrom,
} from '@agimon-ai/po-session/access';
import { createPoProtocolClient as createProtocolClient } from '@agimon-ai/po-transport';
import { poProtocol } from '@agimon-ai/po-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import {
  serveHeadlessServer,
  type AccessAuditEntry,
  type HeadlessServer,
  type SessionShare,
} from '../../src/builders/server/headlessServer';

const ISSUER = 'https://team.example';
const ORG = 'team';
const TOKEN = 'secret';
const WORKSPACE = 'test-workspace';
const PEOPLE = Array.from({ length: 20 }, (_, index) => `person-${index}`);

/** The stamps the host's own proxy writes for a teammate's paired device. */
function stamps(subject: string, access: 'owner' | 'member' = 'member', org = ORG): Record<string, string> {
  return {
    authorization: `Bearer ${TOKEN}`,
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': `device-${subject}`,
    'x-po-api-caller-step-up': 'not-required',
    'x-po-api-caller-access': access,
    'x-po-api-caller-federation': JSON.stringify({
      principal: { issuer: ISSUER, subject },
      org,
      device: { keyId: `key-${subject}` },
    }),
  };
}

function sessionHost(): HeadlessSessionHost {
  const runtime = {
    exited: new Promise<number>(() => undefined),
    readEntries: vi.fn(async () => ({ entries: [], leafId: null })),
    readState: vi.fn(async () => ({
      sessionId: 'session',
      model: { provider: 'test', id: 'model' },
      thinkingLevel: 'off',
      isStreaming: false,
    })),
    readLifecycle: vi.fn(async () => ({ revision: 0, operation: null, paused: false, queue: [] })),
    submitPrompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    prompt: vi.fn(async () => undefined),
    onPresentationFrame: () => () => undefined,
    listCommands: () => [],
    availableModels: async () => [],
    availableThinkingLevels: async () => [],
    getSessionStats: async () => ({}),
    agentLocked: () => true,
  } as unknown as HeadlessSessionHost['runtime'];
  return {
    runtime,
    host: undefined,
    preparePackages: async () => {},
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: vi.fn(async () => undefined),
  } as unknown as HeadlessSessionHost;
}

async function connect(url: string, headers: Record<string, string>): Promise<ProtocolClient> {
  const client = createProtocolClient({
    openLink: async () => {
      const socket = new WebSocket(url, { headers });
      const link = webSocketLink(socket as unknown as WebSocketLike);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      return link;
    },
  });
  await client.connect();
  return client;
}

const servers: HeadlessServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** Twenty teammates on one host, each with one session of their own, and one session nobody is recorded for. */
async function teamHost(
  waitForSave?: () => Promise<void>,
  coordination = false,
  setSessionRole?: Parameters<typeof serveHeadlessServer>[0]['setSessionRole'],
  overrides: Pick<
    Parameters<typeof serveHeadlessServer>[0],
    | 'workspaceCoordination'
    | 'positions'
    | 'teamMode'
    | 'humanInputAttribution'
    | 'collaboration'
    | 'positionResults'
    | 'readSessionAttention'
    | 'onNotice'
    | 'dormantSessions'
    | 'reviveSession'
  > = {},
  claimed?: Set<string>,
) {
  const hub = createHeadlessHub({
    computerUse: claimed && {
      available: true,
      enabled: true,
      request: vi.fn(),
      authorize: () => true,
      ownsSession: (id) => claimed.has(id),
    },
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  const hosts = new Map<string, HeadlessSessionHost>();
  for (const subject of PEOPLE) {
    const host = sessionHost();
    hosts.set(subject, host);
    hub.register({
      workspaceId: WORKSPACE,
      id: `of-${subject}`,
      name: subject,
      ...(coordination && subject === PEOPLE[0] ? { sessionProvenance: 'coordinator' } : {}),
      cwd: '/repo',
      createdAt: '2025-01-01',
      startedBy: { issuer: ISSUER, subject, org: ORG },
      host,
    });
  }
  hub.register({
    workspaceId: WORKSPACE,
    id: 'unattributed',
    name: 'Before the team',
    cwd: '/repo',
    createdAt: '2025-01-01',
    host: sessionHost(),
  });
  await hub.serveScope({ scope: 'workspace', workspaceId: WORKSPACE, workspaceRoot: '/repo', onNotice: vi.fn() });
  const shares = new Map<string, SessionShare>();
  const members = new Set(PEOPLE);
  const audit: AccessAuditEntry[] = [];
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    collaboration: {
      consult: {
        consultProfileOnce: vi.fn(),
        cancelConsult: vi.fn(),
        lookupConsultReceipt: async (_, { principal }) => {
          expect(principal).toMatchObject({
            humanActor: { kind: 'member', subject: 'person-1' },
            sessionId: 'of-person-0',
            canOwnSession: false,
            canHostOwner: false,
          });
          return { status: 'not_seen' as const };
        },
      },
    },
    port: 0,
    token: TOKEN,
    teamMode: () => true,
    setSessionRole,
    audit: (entry) => audit.push(entry),
    teamMember: (person) => person.issuer === ISSUER && person.org === ORG && members.has(person.subject),
    workspaceCoordination: coordination
      ? async () => ({ reviews: [], declarationErrors: new Map([[WORKSPACE, 'Private declaration error']]) })
      : undefined,
    sessionShares: {
      get: (sessionId) => shares.get(sessionId),
      set: async (sessionId, share) => {
        shares.set(sessionId, share);
        await waitForSave?.();
        return true;
      },
    },
    ...overrides,
  });
  servers.push(server);
  const session = (subject: string, rest = '') =>
    `${server.url}/api/workspaces/${WORKSPACE}/sessions/of-${subject}${rest}`;
  const listed = async (headers: Record<string, string>): Promise<string[]> => {
    const body = (await (await fetch(`${server.url}/api/workspaces/${WORKSPACE}/sessions`, { headers })).json()) as {
      sessions: { id: string }[];
    };
    return body.sessions.map((entry) => entry.id).sort();
  };
  const share = (owner: string, value: SessionShare, as = owner) =>
    fetch(session(owner, '/access'), { method: 'PUT', headers: stamps(as), body: JSON.stringify(value) });
  return {
    hub,
    hosts,
    server,
    members,
    audit,
    shares,
    session,
    listed,
    share,
    ws: `${server.url.replace('http:', 'ws:')}/api/ws`,
  };
}

describe('a team on one host', () => {
  it('joins only a verified, admitted, live shared chat and never inherits host privileges', async () => {
    const onNotice = vi.fn();
    const team = await teamHost(undefined, false, undefined, { onNotice });
    const target = team.session('person-0', '/chat/join');
    const caller = stamps('person-1');
    const headers = { 'x-po-token': TOKEN, 'x-po-api-caller-federation': caller['x-po-api-caller-federation']! };
    const join = () => fetch(target, { headers });
    expect((await join()).status).toBe(404);
    team.shares.set('of-person-0', { visibility: 'private', view: ['person-1'], interact: [] });
    expect((await fetch(target, { headers: caller })).status).toBe(401);
    expect((await fetch(target, { headers: { ...headers, 'x-po-token': 'wrong' } })).status).toBe(401);
    expect((await fetch(target, { headers: { ...headers, 'x-po-api-caller-federation': 'bad' } })).status).toBe(401);
    expect((await fetch(target, { headers, method: 'POST' })).status).toBe(404);
    expect((await fetch(target.replace(WORKSPACE, 'unknown'), { headers })).status).toBe(404);
    const chat = (operation: string) =>
      fetch(target.replace('/join', '/' + operation), {
        headers,
        method: 'POST',
        body: JSON.stringify({ limit: 10 }),
      });
    expect((await chat('post')).status).toBe(403);
    expect((await chat('prompt')).status).toBe(404);
    // A session without a durable journal never falls back to the assistant transcript or prompt.
    expect((await chat('read')).status).toBe(503);
    expect((await chat('observe')).status).toBe(503);
    const host = team.hosts.get('person-0')!;
    const runtime = host.runtime;
    Object.defineProperty(host, 'runtime', {
      configurable: true,
      get() {
        throw new Error('private chat');
      },
    });
    const refused = await chat('read');
    Object.defineProperty(host, 'runtime', { configurable: true, value: runtime });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Chat request refused.' });
    expect(onNotice.mock.calls).toEqual([['Remote chat request failed.']]);
    const joined = await join();
    expect(joined.headers.get('cache-control')).toBe('no-store');
    expect(await joined.json()).toEqual({ workspaceId: WORKSPACE, sessionId: 'of-person-0', level: 'view' });
    headers['x-po-api-caller-federation'] = JSON.stringify({
      ...JSON.parse(headers['x-po-api-caller-federation']),
      via: { callingHostId: 'peer', grantId: 'delegated' },
    });
    expect(await (await join()).json()).toMatchObject({ level: 'view' });
    expect((await chat('post')).status).toBe(403);
    team.shares.set('of-person-0', { visibility: 'private', interact: ['person-1'] });
    expect(await (await join()).json()).toMatchObject({ level: 'interact' });
    expect((await chat('post')).status).toBe(503);
    expect(team.hosts.get('person-0')!.runtime.submitPrompt).not.toHaveBeenCalled();
    team.members.delete('person-1');
    expect((await join()).status).toBe(404);
  });

  it('batches readable summary metadata without waking dormant sessions or exposing grants to viewers', async () => {
    const item = { kind: 'mention' as const, messageId: 'message', mentionId: 'mention', createdAt: 12 };
    const onNotice = vi.fn();
    const readSessionAttention = vi.fn(async () => [{ ...item, body: 'private' }]);
    const reviveSession = vi.fn();
    const team = await teamHost(
      undefined,
      false,
      undefined,
      {
        readSessionAttention,
        onNotice,
        reviveSession,
        dormantSessions: () => [
          {
            sessionId: 'asleep',
            workspaceId: WORKSPACE,
            name: 'Dormant',
            cwd: '/repo',
            createdAt: '2025-01-01',
            startedBy: { issuer: ISSUER, org: ORG, subject: 'person-1' },
          },
        ],
      },
      new Set(['of-person-3']),
    );
    const shared = { visibility: 'private' as const, view: ['person-1', 'former'], interact: [] };
    team.shares.set('of-person-0', shared);
    team.shares.set('of-person-3', shared);
    const url = team.server.url + '/api/session-summaries?';
    const headers = stamps('person-1');
    const ids =
      'sessionId=of-person-0&sessionId=of-person-0&sessionId=of-person-2&sessionId=of-person-3&sessionId=missing&sessionId=asleep';
    const response = await fetch(url + ids, { headers });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const row = { hostMode: 'team', activeActorIds: [], presentActorIds: [], attention: [item] };
    expect(await response.json()).toEqual({
      summaries: [
        { ...row, sessionId: 'of-person-0' },
        { ...row, sessionId: 'asleep', grantActorIds: [] },
      ],
    });
    expect(readSessionAttention).toHaveBeenCalledTimes(2);
    expect(readSessionAttention).toHaveBeenCalledWith(
      'asleep',
      JSON.stringify([ISSUER, 'person-1']),
      expect.any(Function),
    );
    expect(reviveSession).not.toHaveBeenCalled();
    const owner = await fetch(url + 'sessionId=of-person-0', { headers: stamps('person-0') });
    expect(await owner.json()).toEqual({
      summaries: [{ ...row, sessionId: 'of-person-0', grantActorIds: [JSON.stringify([ISSUER, 'person-1'])] }],
    });
    readSessionAttention.mockRejectedValueOnce(new Error('private journal'));
    expect(await (await fetch(url + ids, { headers })).json()).toEqual({
      summaries: [{ ...row, sessionId: 'asleep', grantActorIds: [] }],
    });
    expect(onNotice.mock.calls).toEqual([['Session attention journal read failed; skipping summary.']]);
    onNotice.mockClear();
    const expectedErrors = [
      Object.assign(new Error('missing file'), { code: 'ENOENT' }),
      new Error('SQLite session not found: of-person-0'),
      new Error('Postgres session not found: of-person-0'),
      Object.assign(new Error('revoked'), { _tag: 'CollaborationStoreError', code: 'access_revoked' }),
      Object.assign(new Error('forbidden'), { _tag: 'CollaborationStoreError', code: 'forbidden' }),
      Object.assign(new Error('missing'), { _tag: 'CollaborationStoreError', code: 'not_found' }),
    ];
    for (const error of expectedErrors) {
      readSessionAttention.mockRejectedValueOnce(error);
      expect(await (await fetch(url + ids, { headers })).json()).toEqual({
        summaries: [{ ...row, sessionId: 'asleep', grantActorIds: [] }],
      });
    }
    expect(onNotice).not.toHaveBeenCalled();
    readSessionAttention.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { _tag: 'CollaborationStoreError', code: 'unavailable' }),
    );
    expect(await (await fetch(url + ids, { headers })).json()).toEqual({
      summaries: [{ ...row, sessionId: 'asleep', grantActorIds: [] }],
    });
    expect(onNotice.mock.calls).toEqual([['Session attention journal read failed; skipping summary.']]);
    readSessionAttention
      .mockImplementationOnce(async () => [])
      .mockImplementationOnce(async () => {
        team.shares.delete('of-person-0');
        return [];
      });
    expect(await (await fetch(url + ids, { headers })).json()).toEqual({
      summaries: [{ ...row, sessionId: 'asleep', grantActorIds: [], attention: [] }],
    });
    expect((await fetch(url + 'sessionId=x&'.repeat(51), { headers })).status).toBe(400);
    expect((await fetch(url + ids, { headers, method: 'POST' })).status).toBe(403);
    team.members.delete('person-1');
    expect((await fetch(url + ids, { headers })).status).toBe(401);
  });

  it('rejects malformed shares without replacing existing grants', async () => {
    const team = await teamHost();
    const original: SessionShare = { visibility: 'private', view: ['person-1'], interact: [] };
    expect((await team.share('person-0', original)).status).toBe(200);
    const response = await fetch(team.session('person-0', '/access'), {
      method: 'PUT',
      headers: stamps('person-0'),
      body: JSON.stringify({ visibility: 'team', interact: [false] }),
    });
    expect(response.status).toBe(400);
    expect(team.shares.get('of-person-0')).toEqual(original);
  });

  it('refuses missing or ambiguous profile identity and out-of-scope organization reads', async () => {
    const team = await teamHost(undefined, true);
    const read = async (query: string) =>
      fetch(team.server.url + '/api/profile-organization?' + query, { headers: stamps('person-1') });
    for (const query of [
      '',
      'name=ada',
      'name=ada&sourceId=test&origin=unknown',
      'name=ada&sourceId=test&origin=repository',
    ]) {
      expect((await read(query)).status).toBe(400);
    }
    expect((await read('name=ada&sourceId=test&origin=plugin&workspace=absent')).status).toBe(404);
  });

  it('does not expose profile organization without a provider', async () => {
    const team = await teamHost();
    expect((await fetch(team.server.url + '/api/profile-organization', { headers: stamps('person-1') })).status).toBe(
      501,
    );
  });
  it('shows a position as filled without naming a holder the viewer cannot see', async () => {
    const position = {
      workspaceId: WORKSPACE,
      role: 'member' as const,
      tenure: 1,
      revision: 1,
    };
    // Numbers are business data. Only the host owner gets them.
    const positionResults = vi.fn(async () => [{ positionId: 'p1', health: 'blocked' as const }]);
    const team = await teamHost(undefined, true, undefined, {
      workspaceCoordination: async () => ({ reviews: [], declarationErrors: new Map() }),
      positionResults,
      positions: () => [
        { ...position, id: 'p0', title: 'Director', holderSessionId: 'of-person-0', tenureOpen: true },
        { ...position, id: 'p1', title: 'Analyst', holderSessionId: 'of-person-1', tenureOpen: true, reportsTo: 'p0' },
        { ...position, id: 'p2', title: 'Closer', holderSessionId: 'of-person-0', tenureOpen: false, reportsTo: 'p0' },
        { ...position, id: 'p3', title: 'Hidden', workspaceId: 'hidden', tenureOpen: false },
        { ...position, id: 'p4', title: 'Scout', tenureOpen: false, reportsTo: 'p3', lineSuspended: true },
      ],
    });
    team.hub.registerWorkspace({ id: WORKSPACE, root: '/repo' });
    const response = await fetch(team.server.url + '/api/workspace-coordination', { headers: stamps('person-1') });
    const { workspaces } = (await response.json()) as { workspaces: { id: string; positions?: unknown }[] };
    expect(workspaces.find(({ id }) => id === WORKSPACE)?.positions).toEqual([
      { id: 'p0', title: 'Director', role: 'member', filled: true, team: 2 },
      {
        id: 'p1',
        title: 'Analyst',
        role: 'member',
        reportsTo: 'p0',
        filled: true,
        holderSessionId: 'of-person-1',
        team: 0,
      },
      { id: 'p2', title: 'Closer', role: 'member', reportsTo: 'p0', filled: false, team: 0 },
      // The supervisor sits in a workspace this viewer cannot see, so only that fact is sent.
      { id: 'p4', title: 'Scout', role: 'member', supervisorHidden: true, lineSuspended: true, filled: false, team: 0 },
    ]);
    expect(JSON.stringify(workspaces)).not.toContain('"Hidden"');
    expect(JSON.stringify(workspaces)).not.toContain('p3');
    expect(positionResults).not.toHaveBeenCalled();
  });
  it('redacts private author sessions and owner review tokens independently of workspace delegation', async () => {
    const sessionId = 'of-person-0';
    const delegation = {
      status: 'active' as const,
      epoch: 3,
      coordinationRevision: 4,
      eligibleWorkspaceIds: [WORKSPACE, 'hidden'],
      reviewToken: 'private-review',
    };
    const team = await teamHost(undefined, true, undefined, {
      workspaceCoordination: async () => ({
        reviews: [],
        declarationErrors: new Map(),
        decisionBoundaries: new Map([
          [
            WORKSPACE,
            {
              decisionBoundary: 'Review',
              decisionBoundaryRevision: 1,
              decisionBoundaryAuthor: { kind: 'member' as const, sessionId },
              reviewToken: 'private-boundary',
            },
          ],
          ['other', { decisionBoundaryRevision: 2, decisionBoundaryAuthor: { kind: 'owner' as const } }],
          ['third', { decisionBoundaryRevision: 0 }],
        ]),
        delegationAuthority: new Map([
          [WORKSPACE, { ...delegation, workspaceId: 'hidden' }],
          ['other', { ...delegation, workspaceId: WORKSPACE }],
          ['third', { ...delegation, workspaceId: null, status: 'none' as const }],
        ]),
        nomineeWorkspaceIds: new Set([WORKSPACE]),
      }),
    });
    team.hub.registerWorkspace({ id: WORKSPACE, root: '/repo' });
    team.hub.registerWorkspace({ id: 'other', root: '/other', reportsTo: { workspaceId: WORKSPACE } });
    team.hub.registerWorkspace({ id: 'third', root: '/third', reportsTo: { workspaceId: WORKSPACE, suspended: true } });
    const read = async (headers: Record<string, string>) => {
      const response = await fetch(team.server.url + '/api/workspace-coordination', { headers });
      expect(response.status).toBe(200);
      return ((await response.json()) as { workspaces: { id: string }[] }).workspaces;
    };
    const member = await read(stamps('person-1'));
    expect(JSON.stringify(member)).not.toMatch(/hidden|private-review|private-boundary|of-person-0/u);
    expect(member).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: WORKSPACE,
          decisionBoundaryAuthor: { kind: 'member' },
          isDelegationAuthorityNominee: true,
          delegationAuthority: expect.objectContaining({
            workspaceId: null,
            status: 'unavailable',
            eligibleWorkspaceIds: [WORKSPACE],
          }),
        }),
        expect.objectContaining({
          id: 'other',
          decisionBoundaryAuthor: { kind: 'owner' },
          reporting: expect.objectContaining({ status: 'approved' }),
          delegationAuthority: expect.objectContaining({ workspaceId: WORKSPACE, status: 'active' }),
        }),
        expect.objectContaining({
          id: 'third',
          reporting: expect.objectContaining({ status: 'suspended' }),
          delegationAuthority: expect.objectContaining({ status: 'none', workspaceId: null }),
        }),
      ]),
    );
    const starter = await read(stamps('person-0'));
    expect(starter.find((row) => row.id === WORKSPACE)).toMatchObject({
      decisionBoundaryAuthor: { kind: 'member', sessionId },
      seat: { status: 'live', sessionId },
    });
    expect(JSON.stringify(starter)).not.toContain('private-');
    const host = await read({ authorization: 'Bearer ' + TOKEN });
    expect(host.find((row) => row.id === WORKSPACE)).toMatchObject({
      decisionBoundaryToken: 'private-boundary',
      delegationAuthority: { reviewToken: 'private-review' },
    });
  });

  it.each(['/api/workspace-coordination', '/api/profile-organization?origin=personal&name=test&sourceId=test'])(
    'rechecks membership after loading %s',
    async (path) => {
      const team = await teamHost(undefined, true, undefined, {
        workspaceCoordination: async () => {
          team.members.delete('person-1');
          return { reviews: [], declarationErrors: new Map() };
        },
      });
      expect((await fetch(team.server.url + path, { headers: stamps('person-1') })).status).toBe(403);
    },
  );
  it('never grants linked chat a Desktop exception to a computer-use claim', async () => {
    const claimed = new Set<string>();
    const team = await teamHost(undefined, false, undefined, {}, claimed);
    const path = new URL(team.session('person-0', '/ws')).pathname;
    const headers = { ...stamps('person-0'), 'x-po-desktop': 'native-proof' };
    const close = vi.fn();
    const { link } = createTextLink({ send: vi.fn(), close });
    expect(team.server.acceptProtocol(path, link, headers, undefined, 'cloud-chat')).toBe(true);
    claimed.add('of-person-0');
    team.server.reauthorize();
    expect(close).toHaveBeenCalledWith(4403, 'access_revoked');
    const retry = createTextLink({ send: vi.fn(), close });
    expect(team.server.acceptProtocol(path, retry.link, headers, undefined, 'cloud-chat')).toBe(false);
    await team.hub.close();
  });

  it('closes linked chat on revocation and refuses a stale reconnect with the same reason', async () => {
    const team = await teamHost();
    const path = new URL(team.session('person-0', '/ws')).pathname;
    const open = () => {
      const close = vi.fn();
      const { link } = createTextLink({ send: vi.fn(), close });
      const admitted = team.server.acceptProtocol(path, link, stamps('person-1'), undefined, 'cloud-chat');
      return { admitted, close };
    };
    await team.share('person-0', { visibility: 'private', interact: ['person-1'] });
    const live = open();
    expect(live.admitted).toBe(true);
    await team.share('person-0', { visibility: 'private', view: ['person-1'], interact: [] });
    expect(live.close).not.toHaveBeenCalled();
    await team.share('person-0', { visibility: 'private', interact: [] });
    expect(live.close).toHaveBeenCalledWith(4403, 'access_revoked');
    const retry = open();
    expect(retry.admitted).toBe(false);
    expect(retry.close).toHaveBeenCalledWith(4403, 'access_revoked');
    await team.hub.close();
  });

  it('binds linked chat receipts to the verified viewer without granting generic session controls', async () => {
    const team = await teamHost();
    expect((await team.share('person-0', { visibility: 'team', interact: ['person-1'] })).status).toBe(200);
    const client = createTextLink({
      send: (text) => queueMicrotask(() => server.deliver(text)),
      close: () => server.ended('closed'),
    });
    const server = createTextLink({
      send: (text) => queueMicrotask(() => client.deliver(text)),
      close: () => client.ended('closed'),
    });
    const path = new URL(team.session('person-0', '/ws')).pathname;
    expect(team.server.acceptProtocol(path, server.link, stamps('person-1'), undefined, 'cloud-chat')).toBe(true);
    const linked = createProtocolClient({ openLink: async () => client.link });
    try {
      await linked.connect();
      const params = { sessionId: 'of-person-0' };
      const consult = await linked.get(PoSessionConsultContract, params);
      await expect(
        consult.lookupConsultReceipt({ clientRequestId: '00000000-0000-7000-8000-000000000001', expiresAt: 1000 }),
      ).resolves.toEqual({ status: 'not_seen' });
      const session = await linked.get(PoSessionContract, params);
      await expect(session.extensionUiResponse({ id: 'question', confirmed: true })).rejects.toThrow();
      session.release();
      consult.release();
    } finally {
      linked.dispose();
    }
  });

  it.each([true, false])('binds personal receipts only with attribution enabled: %s', async (enabled) => {
    const lookupConsultReceipt = vi.fn(async () => ({ status: 'expired' as const }));
    const team = await teamHost(undefined, false, undefined, {
      teamMode: () => false,
      humanInputAttribution: enabled,
      collaboration: { consult: { consultProfileOnce: vi.fn(), cancelConsult: vi.fn(), lookupConsultReceipt } },
    });
    const client = await connect(team.ws, { authorization: 'Bearer ' + TOKEN });
    try {
      const read = async () => {
        const consult = await client.get(PoSessionConsultContract, { sessionId: 'of-person-0' });
        try {
          return await consult.lookupConsultReceipt({
            clientRequestId: '00000000-0000-7000-8000-000000000001',
            expiresAt: 1000,
          });
        } finally {
          consult.release();
        }
      };
      if (!enabled) {
        await expect(read()).rejects.toThrow();
        expect(lookupConsultReceipt).not.toHaveBeenCalled();
        return;
      }
      await expect(read()).resolves.toEqual({ status: 'expired' });
      expect(lookupConsultReceipt).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          principal: expect.objectContaining({
            humanActor: expect.objectContaining({ kind: 'host' }),
            canOwnSession: true,
            canHostOwner: true,
          }),
        }),
      );
    } finally {
      client.dispose();
    }
  });
  it('keeps coordination reads uncached and hides private seats and declaration diagnostics', async () => {
    const team = await teamHost(undefined, true);
    team.hub.registerWorkspace({ id: WORKSPACE, root: '/repo', reportsTo: { workspaceId: 'absent' } });
    const url = `${team.server.url}/api/workspace-coordination`;
    const response = await fetch(url, { headers: stamps(PEOPLE[1]!) });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body).toHaveProperty('reviews', []);
    expect(body).toHaveProperty('workspaces', [
      { id: WORKSPACE, available: true, seat: { status: 'not-visible' }, reporting: { status: 'unavailable' } },
    ]);
    expect(JSON.stringify(body)).not.toContain(PEOPLE[0]);
    const owner = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(await owner.json()).toHaveProperty('workspaces.0.declarationError', 'Private declaration error');
  });

  it('validates and forwards the reviewed coordinator set, and returns a conflict without retrying', async () => {
    const setSessionRole = vi
      .fn()
      .mockResolvedValueOnce({ conflict: 'Seat changed.' })
      .mockResolvedValueOnce({ ok: true });
    const team = await teamHost(undefined, true, setSessionRole);
    const sessionId = `of-${PEOPLE[0]}`;
    const write = (body: unknown, headers = { authorization: `Bearer ${TOKEN}` } as Record<string, string>) =>
      fetch(team.session(PEOPLE[0]!, '/role'), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    expect((await write({ coordinator: false, expectedCoordinatorSessionIds: [1] })).status).toBe(400);
    expect(setSessionRole).not.toHaveBeenCalled();
    const reviewed = { coordinator: false, expectedCoordinatorSessionIds: [] };
    expect((await write(reviewed, stamps(PEOPLE[0]!))).status).toBe(403);
    const owner = stamps(PEOPLE[0]!, 'owner');
    expect((await write(reviewed, owner)).status).toBe(403);
    expect(setSessionRole).not.toHaveBeenCalled();
    const stale = await write(reviewed, { ...owner, 'x-po-api-caller-step-up': 'verified' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'Seat changed.' });
    expect(setSessionRole).toHaveBeenCalledExactlyOnceWith(sessionId, false, {
      workspaceId: WORKSPACE,
      coordinatorSessionIds: [],
    });
    expect((await write({ coordinator: false })).status).toBe(200);
    expect(setSessionRole).toHaveBeenLastCalledWith(sessionId, false, undefined);
    expect((await write({ coordinator: true, assistant: false })).status).toBe(400);
    expect((await write({ coordinator: false, assistant: true }, stamps(PEOPLE[0]!))).status).toBe(403);
    setSessionRole.mockResolvedValueOnce({ ok: true });
    expect((await write({ coordinator: false, assistant: true })).status).toBe(200);
    expect(setSessionRole).toHaveBeenLastCalledWith(sessionId, false, undefined, true);
  });
  it('returns a distinct unsupported response when the host has no coordination provider', async () => {
    const { server } = await teamHost();
    const response = await fetch(`${server.url}/api/workspace-coordination`, { headers: stamps(PEOPLE[0]!) });
    expect(response.status).toBe(501);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('shows each of twenty teammates only their own session, over HTTP and over the socket', async () => {
    const team = await teamHost();
    for (const subject of PEOPLE) {
      expect(await team.listed(stamps(subject))).toEqual([`of-${subject}`]);
      const other = PEOPLE[(PEOPLE.indexOf(subject) + 1) % PEOPLE.length]!;
      // A session that is not theirs answers as one that does not exist, whatever is asked of it.
      expect((await fetch(team.session(other), { headers: stamps(subject) })).status).toBe(404);
      expect((await fetch(team.session(other, '/transcript'), { headers: stamps(subject) })).status).toBe(404);
      expect((await fetch(team.session(other), { method: 'DELETE', headers: stamps(subject) })).status).toBe(404);
      expect((await fetch(team.session(other, '/access'), { headers: stamps(subject) })).status).toBe(404);
    }
    const client = await connect(team.ws, stamps('person-3'));
    const hubRef = await client.get(PoHubContract, {});
    expect(Object.keys(hubRef.sessions.value)).toEqual(['of-person-3']);
    await expect(client.get(PoSessionContract, { sessionId: 'of-person-4' })).rejects.toThrow();
    await expect(client.get(PoSessionContract, { sessionId: 'unattributed' })).rejects.toThrow();
    hubRef.release();
    client.dispose();
    await team.hub.close();
  });

  it('keeps work nobody is recorded for, and the host itself, with the owner', async () => {
    const team = await teamHost();
    const member = stamps('person-1');
    expect(
      (await fetch(`${team.server.url}/api/workspaces/${WORKSPACE}/sessions/unattributed`, { headers: member })).status,
    ).toBe(404);
    for (const [method, path] of [
      ['GET', '/api/plugins/po/logins'],
      ['PUT', '/api/plugins/po/providers'],
      ['POST', '/api/workspaces'],
      ['DELETE', `/api/workspaces/${WORKSPACE}`],
      ['GET', `/api/workspaces/${WORKSPACE}/sessions/of-person-1/mcp/config`],
      ['GET', `/api/workspaces/${WORKSPACE}/history`],
      ['GET', '/api/remote'],
      ['GET', '/api/something-new'],
    ] as const)
      expect((await fetch(`${team.server.url}${path}`, { method, headers: member })).status, `${method} ${path}`).toBe(
        403,
      );
    // A teammate starts sessions in the host's workspaces, never in a folder they name.
    const folder = await fetch(`${team.server.url}/api/sessions`, {
      method: 'POST',
      headers: member,
      body: JSON.stringify({ cwd: '/etc' }),
    });
    expect(folder.status).toBe(403);
    // At the computer, and for the owner's unbound loopback token, everything is there.
    expect(await team.listed({ authorization: `Bearer ${TOKEN}` })).toHaveLength(21);
    // Away from it the owner keeps the host's own work and their own, and sees a teammate's only when it is shared.
    expect(await team.listed(stamps('person-0', 'owner'))).toEqual(['of-person-0', 'unattributed']);
    expect((await fetch(team.session('person-7'), { headers: stamps('person-0', 'owner') })).status).toBe(404);
    expect(
      (await fetch(team.session('person-7', '/mcp/config'), { headers: stamps('person-0', 'owner') })).status,
    ).toBe(404);
    await team.hub.close();
  });

  it('lets a shared session be watched by the team and acted in only by the teammates its starter named', async () => {
    const team = await teamHost();
    // Only the person who started it may share it. A team admin is a teammate like any other here.
    expect((await team.share('person-0', { visibility: 'team', interact: [] }, 'person-1')).status).toBe(404);
    expect((await team.share('person-0', { visibility: 'team', interact: ['person-2'] })).status).toBe(200);
    expect(await team.listed(stamps('person-1'))).toEqual(['of-person-0', 'of-person-1']);
    expect((await team.share('person-0', { visibility: 'private', interact: [] }, 'person-2')).status).toBe(403);
    const access = (await (
      await fetch(team.session('person-0', '/access'), { headers: stamps('person-1') })
    ).json()) as {
      level: string;
    };
    expect(access.level).toBe('view');

    const viewer = await connect(team.ws, stamps('person-1'));
    const watching = await viewer.get(PoSessionContract, { sessionId: 'of-person-0' });
    await expect(watching.getState()).resolves.toBeDefined();
    const consult = await viewer.get(PoSessionConsultContract, { sessionId: 'of-person-0' });
    await expect(
      consult.lookupConsultReceipt({ clientRequestId: '00000000-0000-7000-8000-000000000001', expiresAt: 1000 }),
    ).resolves.toEqual({ status: 'not_seen' });
    consult.release();
    await expect(watching.prompt({ text: 'mine now', waitFor: 'accepted' })).rejects.toThrow(/view this session/u);
    expect(team.hosts.get('person-0')!.runtime.submitPrompt).not.toHaveBeenCalled();
    expect(
      (await fetch(team.session('person-0', '/restart'), { method: 'POST', headers: stamps('person-1') })).status,
    ).toBe(403);
    expect((await fetch(team.session('person-0'), { method: 'DELETE', headers: stamps('person-1') })).status).toBe(403);

    const helper = await connect(team.ws, stamps('person-2'));
    const acting = await helper.get(PoSessionContract, { sessionId: 'of-person-0' });
    // The first viewer opened the shared runtime, but only the helper can answer.
    const answer = vi.fn(() => true);
    Object.assign(team.hosts.get('person-0')!, { respondToExtensionUi: answer });
    const response = { id: 'shared-question', confirmed: true };
    await expect(watching.extensionUiResponse(response)).rejects.toThrow(/view this session/u);
    expect(answer).not.toHaveBeenCalled();
    await acting.extensionUiResponse(response);
    expect(answer).toHaveBeenCalledOnce();
    await acting.prompt({ text: 'helping', waitFor: 'accepted' });
    expect(team.hosts.get('person-0')!.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    // Acting in a session is not owning it.
    expect((await fetch(team.session('person-0'), { method: 'DELETE', headers: stamps('person-2') })).status).toBe(403);

    // Taking the share back drops whoever held the session, before their next call.
    expect((await team.share('person-0', { visibility: 'private', interact: [] })).status).toBe(200);
    await expect(watching.getState()).rejects.toThrow();
    await expect(acting.prompt({ text: 'again', waitFor: 'accepted' })).rejects.toThrow();
    expect(await team.listed(stamps('person-1'))).toEqual(['of-person-1']);
    // Sharing, and each refusal, left a line naming who and what, and nothing that was typed.
    const person = (subject: string) => ({ issuer: ISSUER, subject, org: ORG });
    const shared = `/api/workspaces/${WORKSPACE}/sessions/of-person-0/access`;
    expect(team.audit).toContainEqual({
      actor: person('person-0'),
      device: 'device-person-0',
      action: 'PUT',
      resource: shared,
      outcome: 'allowed',
    });
    expect(team.audit).toContainEqual({
      actor: person('person-1'),
      device: 'device-person-1',
      action: 'PUT',
      resource: shared,
      outcome: 'denied',
    });
    expect(JSON.stringify(team.audit)).not.toMatch(/secret|helping|mine now/u);
    viewer.dispose();
    helper.dispose();
    await team.hub.close();
  });

  it('checks the socket binding on probe and upgrade and closes revoked mounts before any hold', async () => {
    const team = await teamHost();
    const url = team.session('person-0', '/ws');
    const headers = stamps('person-1');
    const probe = () => fetch(url, { headers });
    expect((await fetch(url)).status).toBe(401);
    expect((await probe()).status).toBe(403);
    await expect(connect(url.replace('http:', 'ws:'), headers)).rejects.toThrow('403');
    await team.share('person-0', { visibility: 'private', interact: ['person-1'] });
    expect((await probe()).status).toBe(204);
    const socket = new WebSocket(url, { headers });
    const closed = new Promise<unknown[]>((resolve) =>
      socket.once('close', (code, reason) => resolve([code, reason.toString()])),
    );
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    await team.share('person-0', { visibility: 'private', view: ['person-1'], interact: [] });
    expect((await probe()).status).toBe(204);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    await team.share('person-0', { visibility: 'private', interact: [] });
    await expect(closed).resolves.toEqual([4403, 'access_revoked']);
    expect((await probe()).status).toBe(403);
    await team.hub.close();
  });

  it('shares privately with named viewers, downgrades live interactors and revokes both kinds of access', async () => {
    const team = await teamHost();
    expect(
      (await team.share('person-0', { visibility: 'private', view: ['person-1'], interact: ['person-2'] })).status,
    ).toBe(200);
    expect(await team.listed(stamps('person-1'))).toEqual(['of-person-0', 'of-person-1']);
    expect(await team.listed(stamps('person-3'))).toEqual(['of-person-3']);
    const viewer = await connect(team.ws, stamps('person-1'));
    const watching = await viewer.get(PoSessionContract, { sessionId: 'of-person-0' });
    await expect(watching.getState()).resolves.toBeDefined();
    await expect(watching.prompt({ text: 'not allowed', waitFor: 'accepted' })).rejects.toThrow();
    expect((await team.share('person-0', { visibility: 'team', interact: [] }, 'person-1')).status).toBe(403);
    const helper = await connect(team.ws, stamps('person-2'));
    const acting = await helper.get(PoSessionContract, { sessionId: 'of-person-0' });
    await acting.prompt({ text: 'allowed', waitFor: 'accepted' });
    expect(
      (await team.share('person-0', { visibility: 'private', view: ['person-1', 'person-2'], interact: [] })).status,
    ).toBe(200);
    await expect(acting.getState()).resolves.toBeDefined();
    await expect(acting.prompt({ text: 'no longer allowed', waitFor: 'accepted' })).rejects.toThrow();
    expect(team.hosts.get('person-0')!.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect((await team.share('person-0', { visibility: 'private', view: [], interact: [] })).status).toBe(200);
    await expect(watching.getState()).rejects.toThrow();
    await expect(acting.getState()).rejects.toThrow();
    viewer.dispose();
    helper.dispose();
    await team.hub.close();
  });

  it('does not serialize access metadata to an owner removed while the share save was awaiting persistence', async () => {
    let saved!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      saved = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const team = await teamHost(async () => {
      saved();
      await pending;
    });
    const response = team.share('person-0', { visibility: 'private', view: ['person-1'], interact: [] });
    await started;
    team.members.delete('person-0');
    release();
    const result = await response;
    expect(result.status).toBe(403);
    const body = await result.json();
    expect(body).not.toHaveProperty('owner');
    expect(body).not.toHaveProperty('view');
    await team.hub.close();
  });
  it('refuses unknown, membership-row and removed recipient subjects without changing the saved share', async () => {
    const team = await teamHost();
    const before = { visibility: 'private' as const, view: ['person-1'], interact: [] };
    expect((await team.share('person-0', before)).status).toBe(200);
    for (const subject of ['other-team-user', 'membership-row-id']) {
      expect((await team.share('person-0', { visibility: 'private', view: [subject], interact: [] })).status).toBe(400);
      expect((await team.share('person-0', { visibility: 'private', view: [], interact: [subject] })).status).toBe(400);
    }
    team.members.delete('person-2');
    expect((await team.share('person-0', { visibility: 'private', view: ['person-2'], interact: [] })).status).toBe(
      400,
    );
    expect(team.shares.get('of-person-0')).toEqual(before);
    team.members.delete('person-1');
    team.server.reauthorize();
    expect((await fetch(team.session('person-0'), { headers: stamps('person-1') })).status).toBe(401);
    await team.hub.close();
  });
  it('reaches the work a session started as it reaches the session', async () => {
    const team = await teamHost();
    team.hub.register({
      workspaceId: WORKSPACE,
      id: 'child',
      name: 'Child',
      cwd: '/repo',
      createdAt: '2025-01-02',
      parentSessionId: 'of-person-0',
      startedBy: { issuer: ISSUER, subject: 'person-7', org: ORG },
      host: sessionHost(),
    });
    const child = `${team.server.url}/api/workspaces/${WORKSPACE}/sessions/child`;
    expect((await fetch(child, { headers: stamps('person-0') })).status).toBe(200);
    team.shares.set('child', { visibility: 'team', interact: [] });
    expect((await fetch(child, { headers: stamps('person-1') })).status).toBe(404);
    expect((await team.share('person-0', { visibility: 'private', view: ['person-1'], interact: [] })).status).toBe(
      200,
    );
    expect((await fetch(child, { headers: stamps('person-1') })).status).toBe(200);
    const access = await fetch(`${child}/access`, { headers: stamps('person-1') });
    expect(await access.json()).toMatchObject({
      visibility: 'private',
      view: ['person-1'],
      interact: [],
      level: 'view',
      owner: { subject: 'person-0', issuer: ISSUER, org: ORG },
      inheritedFrom: { sessionId: 'of-person-0', workspaceId: WORKSPACE },
    });
    expect(
      (
        await fetch(`${child}/access`, {
          method: 'PUT',
          headers: stamps('person-0'),
          body: JSON.stringify({ visibility: 'team', interact: [] }),
        })
      ).status,
    ).toBe(409);
    expect((await fetch(`${child}/restart`, { method: 'POST', headers: stamps('person-1') })).status).toBe(403);
    expect((await team.share('person-0', { visibility: 'private', interact: [] })).status).toBe(200);
    expect((await fetch(child, { headers: stamps('person-1') })).status).toBe(404);
    await team.hub.close();
  });

  it('admits nobody it cannot name, and nobody from another team', async () => {
    const team = await teamHost();
    const { authorization, ...remote } = stamps('person-1');
    const { 'x-po-api-caller-access': _access, 'x-po-api-caller-federation': _person, ...unbound } = stamps('person-1');
    const sessions = `${team.server.url}/api/workspaces/${WORKSPACE}/sessions`;
    // A paired device bound to nobody.
    expect((await fetch(sessions, { headers: unbound })).status).toBe(401);
    // Stamps without the host's token are a stranger's word.
    expect((await fetch(sessions, { headers: remote })).status).toBe(401);
    // A member stamp with no person, and one that contradicts itself.
    expect((await fetch(sessions, { headers: { ...unbound, 'x-po-api-caller-access': 'member' } })).status).toBe(401);
    expect(
      (await fetch(sessions, { headers: { ...stamps('person-1'), 'x-po-api-caller-locality': 'local' } })).status,
    ).toBe(401);
    // The same subject in another team reaches nothing here, by list or by a guessed id.
    expect((await fetch(sessions, { headers: stamps('person-1', 'member', 'another-team') })).status).toBe(401);
    expect(
      (await fetch(team.session('person-1'), { headers: stamps('person-1', 'member', 'another-team') })).status,
    ).toBe(401);
    expect(authorization).toBeDefined();
    await team.hub.close();
  });

  it('drops a removed teammate at once and keeps them out', async () => {
    const team = await teamHost();
    const probe = () => fetch(team.server.url + '/api/ws', { headers: stamps('person-5') });
    expect((await probe()).status).toBe(204);
    const client = await connect(team.ws, stamps('person-5'));
    const own = await client.get(PoSessionContract, { sessionId: 'of-person-5' });
    await own.prompt({ text: 'still here', waitFor: 'accepted' });
    team.members.delete('person-5');
    team.server.reauthorize();
    expect((await probe()).status).toBe(403);
    await expect(own.prompt({ text: 'gone', waitFor: 'accepted' })).rejects.toThrow();
    expect(team.hosts.get('person-5')!.runtime.submitPrompt).toHaveBeenCalledTimes(1);
    expect((await fetch(team.session('person-5'), { headers: stamps('person-5') })).status).toBe(401);
    client.dispose();
    await team.hub.close();
  });
});

describe('the access rules', () => {
  it('keeps legacy shares and validates bounded named viewers without silently discarding malformed grants', () => {
    expect(parseSessionShare({ visibility: 'private', interact: ['person-1'] })).toEqual({
      visibility: 'private',
      interact: ['person-1'],
    });
    expect(parseSessionShare({ visibility: 'private', view: ['person-1', 'person-1'], interact: [] })).toEqual({
      visibility: 'private',
      view: ['person-1'],
      interact: [],
    });
    for (const view of [null, 'person-1', [1], ['bad subject'], Array.from({ length: 65 }, (_, i) => `person-${i}`)])
      expect(parseSessionShare({ visibility: 'private', view, interact: [] })).toBeUndefined();
  });
  it('treats a personal host as before: every caller is the host', () => {
    const paired = new Headers({
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'paired',
      'x-po-api-caller-step-up': 'not-required',
    });
    expect(sessionActorFrom(paired, false)).toEqual({ kind: 'host' });
    expect(sessionActorFrom(paired, true)).toEqual({ kind: 'refused' });
    expect(sessionActorFrom(new Headers(), true)).toEqual({ kind: 'host' });
  });

  it('gives the computer itself every session without walking its ancestry', () => {
    const starter = vi.fn(() => null);
    const access = createSessionAccess({ teamMode: () => true, member: () => true, starter, share: () => undefined });
    expect(access.permits({ kind: 'host' }, 'child', 'own')).toBe(true);
    expect(starter).not.toHaveBeenCalled();
  });

  it('denies a teammate every route that is not listed', () => {
    expect(memberRouteNeed('GET', '/api/workspaces/w/sessions/s/transcript')).toEqual({
      kind: 'session',
      sessionId: 's',
      level: 'view',
    });
    expect(memberRouteNeed('POST', '/api/workspaces/w/sessions/s/plugins/runner/run')).toMatchObject({
      level: 'interact',
    });
    expect(memberRouteNeed('POST', '/api/workspaces/w/sessions/s/move')).toMatchObject({ level: 'own' });
    expect(memberRouteNeed('GET', '/api/workspaces/w/sessions/%E0%A4%A/transcript')).toEqual({ kind: 'deny' });
    expect(memberRouteNeed('GET', '/api/workspaces/w/plugins/git/status')).toEqual({ kind: 'deny' });
    expect(memberRouteNeed('POST', '/api/workspaces/w/sessions/s/resume')).toEqual({ kind: 'deny' });
    expect(memberRouteNeed('GET', '/api/plugins/po/providers')).toEqual({ kind: 'allow' });
    expect(memberRouteNeed('PUT', '/api/plugins/po/providers')).toEqual({ kind: 'deny' });
  });

  it('routes self profile requests with only server-trusted caller stamps', async () => {
    const team = await teamHost();
    const dispatch = vi
      .spyOn(team.hub, 'requestApi')
      .mockImplementation(async (_mount, base, request) =>
        Response.json({ base, path: new URL(request.url).pathname, caller: Object.fromEntries(request.headers) }),
      );
    const url = `${team.server.url}/api/plugins/profile/me`;
    const response = await fetch(url, { headers: stamps('person-1') });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      base: 'profile',
      path: '/me',
      caller: {
        'x-po-api-caller-access': 'member',
        'x-po-api-caller-federation': stamps('person-1')['x-po-api-caller-federation'],
      },
    });
    expect((await fetch(`${url}/avatar`, { method: 'PUT', headers: stamps('person-2'), body: '{}' })).status).toBe(200);
    dispatch.mockClear();
    for (const path of ['/management', '/profiles', '/me/other'])
      expect(
        (await fetch(`${team.server.url}/api/plugins/profile${path}`, { headers: stamps('person-1') })).status,
      ).toBe(403);
    const { authorization: _token, ...forged } = stamps('person-2');
    expect((await fetch(url, { headers: forged })).status).toBe(401);
    expect(dispatch).not.toHaveBeenCalled();
    team.members.delete('person-1');
    expect((await fetch(url, { headers: stamps('person-1') })).status).toBe(401);
    await team.hub.close();
  });

  it('never lets a teammate apply a staged update', () => {
    expect(memberRouteNeed('POST', '/api/staged-update/apply')).toEqual({ kind: 'deny' });
  });

  it('allows exactly the self profile paths and methods, not profile administration', () => {
    for (const path of ['/api/plugins/profile/me', '/api/plugins/profile/me/avatar']) {
      for (const method of ['GET', 'PUT']) expect(memberRouteNeed(method, path)).toEqual({ kind: 'allow' });
      for (const method of ['HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'])
        expect(memberRouteNeed(method, path)).toEqual({ kind: 'deny' });
    }
    for (const path of [
      '/api/plugins/profile',
      '/api/plugins/profile/me/',
      '/api/plugins/profile/me/avatar/',
      '/api/plugins/profile/me/other',
      '/api/plugins/profile/me/avatar/other',
      '/api/plugins/profile/profiles',
      '/api/plugins/profile/management',
      '/api/plugins/profile/management/profile',
      '/api/plugins/profile/management/default',
      '/api/plugins/profile/launch-profiles',
      '/api/plugins/profile/people/u-123',
      '/api/workspaces/w/plugins/profile/me',
    ])
      for (const method of ['GET', 'PUT', 'POST', 'DELETE'])
        expect(memberRouteNeed(method, path)).toEqual({ kind: 'deny' });
  });

  it('leaves a teammate only the remote routes that set up their own device', () => {
    expect(ownDeviceRemoteRoute('POST', '/api/remote/federation/enroll')).toBe(true);
    expect(ownDeviceRemoteRoute('GET', '/api/remote')).toBe(true);
    for (const [method, path] of [
      ['POST', '/api/remote/codes'],
      ['POST', '/api/remote/disable'],
      ['DELETE', '/api/remote/devices/other'],
      ['PUT', '/api/remote/settings'],
      ['POST', '/api/remote/federation/claim'],
      ['POST', '/api/remote/federation/unlink'],
      ['POST', '/api/remote/pairing/x/approve'],
    ] as const)
      expect(ownDeviceRemoteRoute(method, path), path).toBe(false);
  });

  it('projects /api/profile-organization by full applied source identity, enforces visibility, and tracks state-neutral unattributedBots', async () => {
    const dormantList: Array<{
      sessionId: string;
      workspaceId: string;
      cwd: string;
      name: string;
      createdAt: string;
      bot?: Record<string, never>;
      sessionProvenance?: string;
      appliedProfile?: {
        name: string;
        origin: 'personal' | 'repository' | 'plugin';
        sourceId: string;
        sourceRoot?: string;
      };
    }> = [
      {
        sessionId: 'dormant-personal-bot',
        workspaceId: 'ws-a',
        cwd: '/repo/a',
        name: 'dormant-personal',
        createdAt: '2026-01-01T00:00:00Z',
        bot: {},
        appliedProfile: { name: 'dev-po', origin: 'personal', sourceId: 'files' },
      },
    ];
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      dormantSessions: () => dormantList,
    });
    hub.registerWorkspace({ id: 'ws-home', name: 'Home', kind: 'session', root: '/home' });
    hub.registerWorkspace({ id: 'ws-a', name: 'po-studio', root: '/repo/a' });
    hub.registerWorkspace({
      id: 'ws-b',
      name: 'po-docs',
      root: '/repo/b',
      reportsTo: { workspaceId: 'ws-a', suspended: true },
    });

    const registerLive = async (
      id: string,
      name: string,
      workspaceId: string,
      opts: {
        bot?: Record<string, never>;
        coordinator?: boolean;
        identity?: {
          name: string;
          origin: 'personal' | 'repository' | 'plugin';
          sourceId: string;
          sourceRoot?: string;
        };
        startedBy?: { issuer: string; subject: string; org: string };
      } = {},
    ) => {
      hub.register({
        id,
        name,
        workspaceId,
        cwd: `/repo/${workspaceId}`,
        createdAt: '2026-01-01T00:00:00Z',
        ...(opts.bot ? { bot: opts.bot } : {}),
        ...(opts.coordinator ? { sessionProvenance: 'coordinator' } : {}),
        ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
        host: sessionHost(),
      });
      const comm = hub.sessionService.bindCommunication!(id);
      if (opts.identity) {
        await comm.setPeerProfile!({
          catalogKey: JSON.stringify([`/repo/${workspaceId}`, opts.identity.name]),
          label: opts.identity.name,
          identity: opts.identity,
          capabilities: [],
        });
      }
    };

    const identity = { name: 'dev-po', origin: 'personal', sourceId: 'files' } as const;
    await registerLive('home-coord', 'Po', 'ws-home', { coordinator: true, identity });
    await registerLive('home-member', 'Po', 'ws-home', { bot: {}, identity });
    // Two assistants sharing personal dev-po in ws-a: one coordinator assistant, one plain assistant
    await registerLive('bot-lead', 'dev-po-lead', 'ws-a', {
      bot: {},
      coordinator: true,
      identity: { name: 'dev-po', origin: 'personal', sourceId: 'files' },
      startedBy: { issuer: ISSUER, subject: 'person-0', org: ORG },
    });
    await registerLive('bot-triage', 'dev-po-triage', 'ws-a', {
      bot: {},
      identity: { name: 'dev-po', origin: 'personal', sourceId: 'files' },
    });
    // Ordinary non-bot chat with the same profile (must NOT appear)
    await registerLive('ordinary-chat', 'regular-chat', 'ws-a', {
      identity: { name: 'dev-po', origin: 'personal', sourceId: 'files' },
    });
    // Live assistant in ws-b missing appliedProfile (tests state-neutral unattributedBots with zero dormant assistants in ws-b)
    await registerLive('live-unattributed', 'mystery-bot', 'ws-b', { bot: {} });

    let positions: PoPosition[] = [];
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: TOKEN,
      teamMode: () => true,
      teamMember: (person) => person.issuer === ISSUER && person.org === ORG && PEOPLE.includes(person.subject),
      dormantSessions: () => dormantList,
      workspaceCoordination: async () => ({ reviews: [], declarationErrors: new Map() }),
      positions: () => positions,
    });
    const ownerHeaders = { authorization: `Bearer ${TOKEN}` };
    try {
      // 1. Host personal query: sees ws-a live assistants + dormant personal assistant, omits ordinary chat, reports partial coverage (1 live unattributed assistant)
      const personalRes = await fetch(
        `${server.url}/api/profile-organization?name=dev-po&origin=personal&sourceId=files`,
        { headers: ownerHeaders },
      );
      expect(personalRes.status).toBe(200);
      const personalBody = (await personalRes.json()) as {
        coverage: string;
        unattributedBots: number;
        workspaces: Array<{
          workspaceId: string;
          bots: Array<{
            sessionId: string;
            name: string;
            state: string;
            coordinator: boolean;
            reporting: { status: string; bot?: boolean };
          }>;
        }>;
      };
      expect(personalBody.coverage).toBe('partial');
      expect(personalBody.unattributedBots).toBe(1);
      expect(personalBody.workspaces).toHaveLength(2);
      const membersOf = (id: string) => personalBody.workspaces.find((ws) => ws.workspaceId === id)?.bots;
      expect(membersOf('ws-home')).toMatchObject([
        { sessionId: 'home-coord', coordinator: true, reporting: { status: 'none' } },
        {
          sessionId: 'home-member',
          reporting: { status: 'workspace-coordinator', sessionId: 'home-coord', bot: true },
        },
      ]);
      expect(hub.snapshot().find(({ id }) => id === 'home-coord')?.bot).toBeUndefined();
      expect(membersOf('ws-a')?.map((b) => [b.sessionId, b.state, b.coordinator])).toEqual([
        ['bot-lead', 'live', true],
        ['bot-triage', 'live', false],
        ['dormant-personal-bot', 'dormant', false],
      ]);
      expect(membersOf('ws-a')?.[0]?.reporting).toMatchObject({
        status: 'implicit-home',
        sessionId: 'home-coord',
        bot: true,
      });
      // Non-coordinator assistant in ws-a reports to local workspace coordinator bot-lead
      expect(membersOf('ws-a')?.[1]?.reporting).toMatchObject({
        status: 'workspace-coordinator',
        sessionId: 'bot-lead',
        bot: true,
      });

      // 2. Shadowing repository profile with the same name in ws-a MUST NOT match dormant-personal-bot!
      const repoRes = await fetch(
        `${server.url}/api/profile-organization?name=dev-po&origin=repository&sourceId=files&workspace=ws-a`,
        { headers: ownerHeaders },
      );
      expect(repoRes.status).toBe(200);
      const repoBody = (await repoRes.json()) as { coverage: string; unattributedBots: number; workspaces: unknown[] };
      expect(repoBody.coverage).toBe('complete');
      expect(repoBody.unattributedBots).toBe(0);
      expect(repoBody.workspaces).toEqual([]);

      // 3. Live-only unattributed assistant in ws-b (no dormant assistants in ws-b) reports state-neutral unattributedBots: 1
      const wsBRes = await fetch(
        `${server.url}/api/profile-organization?name=dev-po&origin=personal&sourceId=files&workspace=ws-b`,
        { headers: ownerHeaders },
      );
      expect(wsBRes.status).toBe(200);
      expect(await wsBRes.json()).toMatchObject({ coverage: 'partial', unattributedBots: 1, workspaces: [] });

      dormantList.push({
        sessionId: 'stopped-coord',
        workspaceId: 'ws-b',
        cwd: '/repo/b',
        name: 'Po',
        createdAt: '2026-01-01T00:00:00Z',
        sessionProvenance: 'coordinator',
        appliedProfile: identity,
      });
      const stopped = await fetch(wsBRes.url, { headers: ownerHeaders });
      expect(await stopped.json()).toMatchObject({
        workspaces: [
          {
            bots: [
              {
                sessionId: 'stopped-coord',
                state: 'dormant',
                coordinator: true,
                reporting: { status: 'suspended', sessionId: 'bot-lead' },
              },
            ],
          },
        ],
      });

      // An explicit line crosses workspaces and beats the workspace structure, in both directions.
      const line = { tenure: 1, tenureOpen: true, revision: 1 };
      positions = [
        { ...line, id: 'boss', title: 'Boss', workspaceId: 'ws-home', role: 'member', holderSessionId: 'home-member' },
        {
          ...line,
          id: 'triage',
          title: 'Triage',
          workspaceId: 'ws-a',
          role: 'lead',
          holderSessionId: 'bot-triage',
          reportsTo: 'boss',
        },
      ];
      const lines = (await (await fetch(personalRes.url, { headers: ownerHeaders })).json()) as {
        workspaces: { bots: { sessionId: string; reporting: object; coordinates: { sessionId?: string }[] }[] }[];
      };
      const person = (id: string) =>
        lines.workspaces.flatMap(({ bots }) => bots).find(({ sessionId }) => sessionId === id)!;
      expect(person('bot-triage').reporting).toMatchObject({
        status: 'approved',
        workspaceId: 'ws-home',
        sessionId: 'home-member',
      });
      expect(person('home-member').coordinates.map(({ sessionId }) => sessionId)).toEqual(['bot-triage']);
      expect(person('home-coord').coordinates.map(({ sessionId }) => sessionId)).not.toContain('bot-triage');
      // The workspace's lead position speaks for it, even while another session holds the coordinator seat.
      expect(person('dormant-personal-bot').reporting).toMatchObject({ sessionId: 'bot-triage' });
      positions = [];

      // 4. Member sees only sessions they can reach (bot-lead started by person-0, not bot-triage or dormant-personal-bot)
      const memberRes = await fetch(
        `${server.url}/api/profile-organization?name=dev-po&origin=personal&sourceId=files`,
        { headers: stamps('person-0') },
      );
      expect(memberRes.status).toBe(200);
      const memberBody = (await memberRes.json()) as {
        coverage: string;
        unattributedBots: number;
        workspaces: Array<{ bots: Array<{ sessionId: string }> }>;
      };
      expect(memberBody.coverage).toBe('complete');
      expect(memberBody.unattributedBots).toBe(0);
      expect(memberBody.workspaces[0]?.bots.map((b) => b.sessionId)).toEqual(['bot-lead']);
    } finally {
      await server.close();
      await hub.close();
    }
  });

  it('enforces view-only refusal and rechecks team access on session group mutations', async () => {
    const members = new Set(['owner', 'viewer', 'editor']);
    const first = sessionHost();
    const firstRuntime = first.runtime as unknown as Record<string, unknown>;
    const setGroupsFirst = vi.fn(async () => undefined);
    firstRuntime.setGroups = setGroupsFirst;
    const second = sessionHost();
    const secondRuntime = second.runtime as unknown as Record<string, unknown>;
    const setGroupsSecond = vi.fn(async () => undefined);
    secondRuntime.setGroups = setGroupsSecond;
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.registerWorkspace({ id: 'ws', root: '/repo' });
    hub.register({
      id: 'shared-view',
      name: 'View',
      workspaceId: 'ws',
      cwd: '/repo',
      createdAt: 'now',
      groups: ['team'],
      startedBy: { issuer: ISSUER, subject: 'owner', org: ORG },
      host: first,
    });
    hub.register({
      id: 'shared-edit-1',
      name: 'Edit 1',
      workspaceId: 'ws',
      cwd: '/repo',
      createdAt: 'now',
      groups: ['team'],
      startedBy: { issuer: ISSUER, subject: 'owner', org: ORG },
      host: first,
    });
    hub.register({
      id: 'shared-edit-2',
      name: 'Edit 2',
      workspaceId: 'ws',
      cwd: '/repo',
      createdAt: 'now',
      groups: ['team'],
      startedBy: { issuer: ISSUER, subject: 'owner', org: ORG },
      host: second,
    });
    const shares = new Map<string, SessionShare>([
      ['shared-view', { visibility: 'private', view: ['viewer'], interact: [] }],
      ['shared-edit-1', { visibility: 'private', interact: ['editor'] }],
      ['shared-edit-2', { visibility: 'private', interact: ['editor'] }],
    ]);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      token: TOKEN,
      teamMode: () => true,
      teamMember: (person) => members.has(person.subject),
      sessionShares: {
        get: (id) => shares.get(id),
        set: async (id, share) => {
          shares.set(id, share);
          return true;
        },
      },
      port: 0,
    });
    try {
      // View-only member is refused on PUT and updates 0 sessions on PATCH.
      const viewerPut = await fetch(`${server.url}/api/workspaces/ws/sessions/shared-view/groups`, {
        method: 'PUT',
        headers: { ...stamps('viewer'), 'content-type': 'application/json' },
        body: JSON.stringify({ groups: ['changed'] }),
      });
      expect(viewerPut.status).toBe(403);
      const viewerPatch = await fetch(`${server.url}/api/session-groups/team`, {
        method: 'PATCH',
        headers: { ...stamps('viewer'), 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      });
      expect(viewerPatch.status).toBe(200);
      expect(await viewerPatch.json()).toEqual({ sessions: 0 });
      expect(setGroupsFirst).not.toHaveBeenCalled();

      // Mid-bulk revocation stops subsequent writes and reports partial failure (409).
      setGroupsFirst.mockImplementationOnce(async () => {
        members.delete('editor');
      });
      const revokedMidBulk = await fetch(`${server.url}/api/session-groups/team`, {
        method: 'PATCH',
        headers: { ...stamps('editor'), 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      });
      expect(revokedMidBulk.status).toBe(409);
      expect(await revokedMidBulk.json()).toMatchObject({ sessions: 1, failed: ['shared-edit-2'] });
      expect(setGroupsSecond).not.toHaveBeenCalled();

      // Already-revoked member is refused on both PUT and PATCH.
      const revokedPut = await fetch(`${server.url}/api/workspaces/ws/sessions/shared-edit-1/groups`, {
        method: 'PUT',
        headers: { ...stamps('editor'), 'content-type': 'application/json' },
        body: JSON.stringify({ groups: ['changed'] }),
      });
      expect(revokedPut.status).toBe(401);
      const revokedPatch = await fetch(`${server.url}/api/session-groups/team`, {
        method: 'PATCH',
        headers: { ...stamps('editor'), 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      });
      expect(revokedPatch.status).toBe(401);
    } finally {
      await server.close();
      await hub.close();
    }
  });
});
