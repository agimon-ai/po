import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type { SessionShare } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol } from '@agimon-ai/po-transport';
import { afterEach, expect, it, vi } from 'vitest';

import { serveHeadlessServer, type HeadlessServer } from '../../src/builders/server/headlessServer';

const ISSUER = 'https://team.example';
const ORG = 'team';
const TOKEN = 'secret';
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** The stamps the host's own proxy writes for a paired device. */
function stamps(subject: string, access: 'owner' | 'member' = 'member'): Record<string, string> {
  return {
    authorization: `Bearer ${TOKEN}`,
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': `device-${subject}`,
    'x-po-api-caller-step-up': 'not-required',
    'x-po-api-caller-access': access,
    'x-po-api-caller-federation': JSON.stringify({
      principal: { issuer: ISSUER, subject },
      org: ORG,
      device: { keyId: `key-${subject}` },
    }),
  };
}

const relayPrincipal = {
  protocolVersion: 1,
  issuer: ISSUER,
  subject: 'starter',
  org: ORG,
  hostId: 'mac',
  linkBinding: 'binding',
  deviceAdmissionId: 'phone',
  enrollmentGeneration: '1',
  grantEpoch: '1',
};

/** Every kind of caller, from no proof at all to the computer itself. */
const CALLERS: Record<string, Record<string, string>> = {
  anonymous: {},
  badToken: { authorization: 'Bearer wrong' },
  unnamed: {
    authorization: `Bearer ${TOKEN}`,
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': 'device-unnamed',
    'x-po-api-caller-step-up': 'not-required',
  },
  former: stamps('former'),
  stranger: stamps('stranger'),
  viewer: stamps('viewer'),
  participant: stamps('participant'),
  starter: stamps('starter'),
  owner: stamps('boss', 'owner'),
  relay: {
    authorization: `Bearer ${TOKEN}`,
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': 'phone',
    'x-po-api-caller-step-up': 'unavailable',
    'x-po-api-caller-access': 'member',
    'x-po-api-caller-account-relay': JSON.stringify(relayPrincipal),
  },
  host: { authorization: `Bearer ${TOKEN}` },
};
const UNAUTHENTICATED = ['anonymous', 'badToken', 'unnamed', 'former'];
const TEAMMATES = ['stranger', 'viewer', 'participant', 'starter'];

const servers: HeadlessServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** One team host with one session, started by `starter` and shared with `viewer` and `participant`. */
async function teamHost() {
  const hub = createHeadlessHub({
    computerUse: {
      available: true,
      enabled: true,
      request: vi.fn(),
      authorize: () => false,
      ownsSession: () => false,
    },
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  hub.register({
    workspaceId: 'w',
    id: 's',
    name: 'Session',
    cwd: '/repo',
    createdAt: '2025-01-01',
    startedBy: { issuer: ISSUER, subject: 'starter', org: ORG },
    host: {
      runtime: { exited: new Promise(() => {}), onPresentationFrame: () => () => undefined },
      onPresentationFrame: () => () => undefined,
      dispose: vi.fn(async () => undefined),
    } as unknown as HeadlessSessionHost,
  });
  await hub.serveScope({ scope: 'workspace', workspaceId: 'w', workspaceRoot: '/repo', onNotice: vi.fn() });
  const requestApi = vi.spyOn(hub, 'requestApi').mockImplementation(async () => new Response(null, { status: 204 }));
  const share: SessionShare = { visibility: 'private', view: ['viewer'], interact: ['participant'] };
  const requestNetwork = vi.fn(async () => undefined);
  const setDormantAssistant = vi.fn(async () => undefined);
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: TOKEN,
    teamMode: () => true,
    teamMember: (person) => person.issuer === ISSUER && person.org === ORG && person.subject !== 'former',
    sessionShares: { get: () => share, set: async () => true },
    accountRelay: {
      scope: () => ({
        view: true,
        send: false,
        start: false,
        reviewApprovals: false,
        workspaces: [{ workspaceId: 'w', sessionIds: ['s'] }],
      }),
      includeCreated: async () => false,
    },
    clientDevices: {
      observe: vi.fn(async () => undefined),
      list: async () => [],
      rename: async () => undefined,
      flush: async () => undefined,
    } as never,
    workspaceHistory: async () => [],
    resumeWorkspaceSession: async () => 's',
    removedSessions: async () => [],
    restoreRemovedSession: async () => true,
    moveSession: async () => undefined,
    setSessionRole: async () => ({}) as never,
    restartSession: async () => undefined,
    resumeSession: async () => undefined as never,
    reviveSession: async () => undefined,
    setDormantAssistant,
    requestNetwork,
  });
  servers.push(server);
  const status = async (caller: string, method: string, path: string): Promise<number> => {
    // A null body fails every body check, so an allowed write is seen as passing authorization without changing state.
    const body = method === 'GET' || method === 'HEAD' ? undefined : 'null';
    const response = await fetch(`${server.url}${path}`, { method, headers: CALLERS[caller], body });
    await response.arrayBuffer();
    return response.status;
  };
  return { hub, server, status, requestApi, requestNetwork, setDormantAssistant };
}

const SESSION = '/api/workspaces/w/sessions/s';
const PATHS = [
  '/api',
  '/api/',
  '/api/unknown',
  '/api/directory',
  '/api/sessions',
  '/api/session-groups/g',
  '/api/client-devices/d',
  '/api/plugins',
  '/api/plugins/po/providers',
  '/api/plugins/git/status',
  '/api/plugins/space/sessions/s/preview',
  '/api/settings',
  '/api/settings/theme',
  '/api/network/voters',
  '/api/networks',
  '/api/networks/n/network/voters',
  '/api/networks/n/relay',
  '/api/workspaces',
  '/api/workspaces/',
  '/api/workspaces/w',
  '/api/workspaces/w/',
  '/api/workspaces/missing',
  '/api/workspaces/w/history',
  '/api/workspaces/w/history/',
  '/api/workspaces/w/resume',
  '/api/workspaces/w/removed',
  '/api/workspaces/w/removed/r/restore',
  '/api/workspaces/w/plugins/git/status',
  '/api/workspaces/w/settings',
  '/api/workspaces/w/sessions',
  '/api/workspaces/w/sessions/',
  '/api/workspaces//sessions/s',
  '/api/workspaces/w/sessions//s',
  `${SESSION}/`,
  ...[
    'access',
    'attachments',
    'avatar',
    'bot',
    'chat',
    'chat/read',
    'file',
    'groups',
    'history',
    'move',
    'plugins',
    'plugins/',
    'plugins/runner/run',
    'recovery',
    'restart',
    'resume',
    'revive',
    'role',
    'settings',
    'sidebar',
    'submit',
    'summary',
    'transcript',
    'transcript/',
    'unknown',
  ].map((operation) => `${SESSION}/${operation}`),
  // An escaped id names the same session; an id escaped twice names another one.
  '/api/workspaces/%77/sessions/%73/access',
  '/api/workspaces/w/sessions/%2573/access',
  '/api/workspaces/w/sessions/missing/access',
  SESSION,
];

it('answers every method, path and caller as it did before the shared path parser', { timeout: 120_000 }, async () => {
  const columns = Object.keys(CALLERS);
  const cells = new Map<string, number[]>();
  for (const caller of columns) {
    // A fresh host for each caller, with the session itself last: only its DELETE changes anything.
    const team = await teamHost();
    for (const path of PATHS)
      for (const method of METHODS) {
        const key = `${method.padEnd(6)} ${path}`;
        cells.set(key, [...(cells.get(key) ?? []), await team.status(caller, method, path)]);
      }
    await team.hub.close();
  }
  const width = Math.max(...[...cells.keys()].map((key) => key.length));
  const table = [
    `${'route'.padEnd(width)} ${columns.join(' ')}`,
    ...[...cells].map(([key, statuses]) =>
      `${key.padEnd(width)} ${statuses.map((status, index) => String(status).padEnd(columns[index]!.length)).join(' ')}`.trimEnd(),
    ),
  ].join('\n');
  // Recorded from the per-file path patterns. A changed cell is a changed authorization answer.
  await expect(`${table}\n`).toMatchFileSnapshot('../fixtures/resource-authorization.txt');
});

it('refuses a malformed id with 400 only after the caller is authenticated', { timeout: 60_000 }, async () => {
  const team = await teamHost();
  const paths = ['%', '%ZZ', '%E0%A4%A'].flatMap((id) => [
    `/api/workspaces/${id}`,
    `/api/workspaces/${id}/history`,
    `/api/workspaces/${id}/sessions`,
    `/api/workspaces/${id}/plugins/git/status`,
    `/api/workspaces/${id}/sessions/s`,
    `/api/workspaces/${id}/sessions/s/ws`,
    `/api/workspaces/w/sessions/${id}`,
    `/api/workspaces/w/sessions/${id}/transcript`,
    `/api/workspaces/w/sessions/${id}/submit`,
    `/api/workspaces/w/sessions/${id}/plugins/runner/run`,
    `/api/networks/${id}/network/voters`,
  ]);
  for (const path of paths)
    for (const method of ['GET', 'POST', 'DELETE'])
      for (const caller of Object.keys(CALLERS)) {
        // An account relay reaches only canonical paths, so it learns nothing about any other.
        const expected = UNAUTHENTICATED.includes(caller) ? 401 : caller === 'relay' ? 404 : 400;
        expect(await team.status(caller, method, path), `${caller} ${method} ${path}`).toBe(expected);
      }
  expect(team.requestApi).not.toHaveBeenCalled();
  expect(team.requestNetwork).not.toHaveBeenCalled();
  await team.hub.close();
});

it('keeps each route policy for a malformed name below its resource', async () => {
  const team = await teamHost();
  for (const [method, path] of [
    ['POST', '/api/workspaces/w/removed/%ZZ/restore'],
    ['GET', '/api/plugins/%ZZ/status'],
  ] as const) {
    for (const caller of UNAUTHENTICATED) expect(await team.status(caller, method, path), caller).toBe(401);
    for (const caller of TEAMMATES) expect(await team.status(caller, method, path), caller).toBe(403);
    for (const caller of ['owner', 'host']) expect(await team.status(caller, method, path), caller).toBe(400);
  }
  for (const caller of TEAMMATES)
    expect(await team.status(caller, 'GET', '/api/plugins/space/sessions/%ZZ/preview'), caller).toBe(403);
  const rename = (name: string, headers: Record<string, string>) =>
    fetch(`${team.server.url}/api/client-devices/${name}`, {
      method: 'PATCH',
      headers: { ...headers, 'x-po-csrf': '1' },
      body: JSON.stringify({ deviceName: 'Phone' }),
    });
  expect((await rename('%ZZ', CALLERS.host!)).status).toBe(400);
  expect((await rename('%ZZ', {})).status).toBe(401);
  // Chat proves its own caller and never says why a path is not one of its routes.
  for (const caller of ['starter', 'owner', 'host'])
    expect(await team.status(caller, 'GET', '/api/workspaces/w/sessions/%ZZ/chat/join'), caller).toBe(404);
  expect(await team.status('anonymous', 'GET', '/api/workspaces/w/sessions/%ZZ/chat/join')).toBe(401);
  expect(team.requestApi).not.toHaveBeenCalled();
  await team.hub.close();
});

it('denies every teammate the legacy assistant route, even on a session they started', async () => {
  const team = await teamHost();
  for (const caller of TEAMMATES)
    for (const method of ['GET', 'PUT'])
      for (const path of [`${SESSION}/bot`, '/api/workspaces/%77/sessions/%73/bot'])
        expect(await team.status(caller, method, path), `${caller} ${method} ${path}`).toBe(403);
  expect(await team.status('host', 'GET', `${SESSION}/bot`)).toBe(200);
  expect(team.setDormantAssistant).not.toHaveBeenCalled();
  await team.hub.close();
});
