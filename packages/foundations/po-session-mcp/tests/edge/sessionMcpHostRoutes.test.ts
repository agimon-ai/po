import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { HeadlessHub, HeadlessHubEvent, HeadlessHubSession } from '@agimon-ai/po-core/headlessHub';
import type { PoHubSessionCreateRequest } from '@agimon-ai/po-core/hubChannel';
import { isPublicSessionMcpRoute, isSessionScopedOAuthRoute } from '@agimon-ai/po-core/sessionMcpContract';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';
import { Effect, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionMcpAuthorizationService } from '../../src/services/sessionMcpAuthorization';
import { sessionMcpConversationDigest } from '../../src/services/sessionMcpConversations';
import { createSessionMcpRoutes, type SessionMcpRoutes } from '../../src/services/sessionMcpRoutes';
import { createFileSystemSessionMcpState } from '../../src/services/sessionMcpState';
import { memoryFileSystem } from './fixtures/memoryFileSystem';

const testPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));
const testHostCrypto = createNodePlatform().hostCrypto;

const ORIGIN = 'https://host.example';
const SESSION_PATH = '/api/workspaces/workspace/sessions/parent/mcp';
const AUDIENCE = `${ORIGIN}${SESSION_PATH}`;
const VERIFIER = 'v'.repeat(43);
const STATE_DIR = '/virtual/state';
const CALLBACK = 'https://chatgpt.com/connector/oauth/callback';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function host(oauthRouting?: 'global' | 'session', organizationId?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-host-'));
  const database = (await openNodeSqliteDatabase(path.join(root, 'do.sqlite'))) as SqliteDatabase;
  const memory = memoryFileSystem({
    directories: [STATE_DIR, '/virtual/parent', '/virtual/parent/inner', '/virtual/real', '/virtual/real/child'],
    links: { '/virtual/link': '/virtual/real' },
  });
  const notices: string[] = [];
  const state = await createFileSystemSessionMcpState({
    path: testPath,
    fs: memory.fileSystem,
    database,
    stateDir: STATE_DIR,
    onNotice: (message) => notices.push(message),
  });
  const authorization = createSessionMcpAuthorizationService({ hostCrypto: testHostCrypto });
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const sessions = new Map<string, HeadlessHubSession>();
  const surface = {
    readSurface: () => ({ revision: 1, tools: [], skills: [], uiResources: [] }),
    invokeTool: vi.fn(),
    readSkill: vi.fn(),
    readUiResource: vi.fn(),
  };
  const addSession = (id: string, cwd: string, workspaceId: string, parentSessionId?: string): void => {
    const session = {
      id,
      cwd,
      name: id,
      workspaceId,
      createdAt: new Date().toISOString(),
      parentSessionId,
      host: { mcpSurface: surface, runtime: { agentLocked: () => true } },
    } as unknown as HeadlessHubSession;
    sessions.set(id, session);
    for (const listener of listeners) listener({ kind: 'upsert', session });
  };
  addSession('parent', '/virtual/parent', 'workspace');
  let routes!: SessionMcpRoutes;
  const create = vi.fn(async (request: PoHubSessionCreateRequest) => {
    const reserved = routes.reservations.read(request.reservationId!, request.parentSessionId!);
    addSession(reserved.sessionId, request.cwd, `workspace-${reserved.sessionId}`, request.parentSessionId);
    return { sessionId: reserved.sessionId, cwd: request.cwd, workspaceId: `workspace-${reserved.sessionId}` };
  });
  const hub = {
    snapshot: () => [...sessions.values()],
    session: (id: string) => sessions.get(id),
    workspaces: () => [{ id: 'workspace', root: '/virtual/parent' }],
    setPendingSessionSetups: vi.fn(),
    bumpRevision: vi.fn(),
    sessionService: { create },
    onEvent(listener: (event: HeadlessHubEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  routes = createSessionMcpRoutes({
    path: testPath,
    headlessHub: hub,
    publicOrigin: () => ORIGIN,
    authorization,
    directories: state.directories,
    registrationStore: state.registrationStore,
    conversationStore: state.conversationStore,
    activityStore: state.activityStore,
    ...(organizationId === undefined ? {} : { organizationId }),
    ...(oauthRouting === undefined ? {} : { oauthRouting }),
    onNotice: (message) => notices.push(message),
  });
  cleanups.push(async () => {
    try {
      await routes.close();
    } finally {
      try {
        await database.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
  const client = authorization.createClient({ name: 'client', redirectUri: CALLBACK });
  authorization.createAuthorizationBinding({
    clientId: client.clientId,
    sessionId: 'parent',
    sessionGeneration: 1,
    audience: organizationId === undefined ? AUDIENCE : AUDIENCE.replace('/api/', '/api/orgs/' + organizationId + '/'),
    scope: 'session',
    routing: 'conversation',
  });
  const publicRoute = (route: string, init?: RequestInit) =>
    routes.handlePublic(new Request(`${ORIGIN}${route}`, init));
  const hostRoute = (route: string, init?: RequestInit) => routes.handleHost(new Request(`${ORIGIN}${route}`, init));
  const authorizeUrl = (base: string) =>
    `${base}?${new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: CALLBACK,
      response_type: 'code',
      code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'abc',
    }).toString()}`;
  const tokenInit = (code: string): RequestInit => ({
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      redirect_uri: CALLBACK,
      code_verifier: VERIFIER,
    }),
  });
  return {
    routes,
    authorization,
    state,
    memory,
    notices,
    client,
    hub,
    publicRoute,
    hostRoute,
    authorizeUrl,
    tokenInit,
  };
}

const codeFrom = (response: Response | undefined): string => {
  expect(response?.status).toBe(302);
  const location = new URL(response!.headers.get('location')!);
  expect(location.searchParams.get('error')).toBeNull();
  return location.searchParams.get('code')!;
};

describe('session MCP routes scoped to one session subtree', () => {
  it('pins resources, discovery and code exchange to the exact organization URL', async () => {
    const { publicRoute, authorizeUrl, tokenInit, hostRoute } = await host('session', 'team');
    const path = SESSION_PATH.replace('/api/', '/api/orgs/team/');
    const audience = ORIGIN + path;
    const metadata = '/.well-known/oauth-authorization-server' + path;
    expect(isSessionScopedOAuthRoute('GET', metadata)).toBe(true);
    expect(await (await publicRoute(metadata))!.json()).toMatchObject({
      issuer: audience,
      authorization_endpoint: audience + '/oauth/authorize',
      token_endpoint: audience + '/oauth/token',
    });
    expect(await (await hostRoute(SESSION_PATH + '/config'))!.json()).toMatchObject({
      mcpUrl: audience,
      mcpAppUrl: audience + '-app',
    });
    for (const suffix of ['', '-app']) {
      const resource = path + suffix;
      expect(isPublicSessionMcpRoute('POST', resource + '/a.b.c')).toBe(true);
      expect((await publicRoute(resource, { method: 'POST' }))?.status).toBe(401);
      expect(await (await publicRoute('/.well-known/oauth-protected-resource' + resource))!.json()).toMatchObject({
        resource: audience + suffix,
        authorization_servers: [audience],
      });
    }
    const code = codeFrom(await publicRoute(authorizeUrl(path + '/oauth/authorize')));
    for (const other of [
      SESSION_PATH,
      path.replace('team', 'other'),
      path.replace('team', '%74eam'),
      path.replace('parent', '%70arent'),
    ]) {
      expect(await publicRoute('/.well-known/oauth-authorization-server' + other)).toBeUndefined();
      expect(await publicRoute(authorizeUrl(other + '/oauth/authorize'))).toBeUndefined();
      expect(await publicRoute(other + '/oauth/token', tokenInit(code))).toBeUndefined();
    }
    expect((await publicRoute(path + '/oauth/token', tokenInit(code)))?.status).toBe(200);
    expect(await (await host('session')).publicRoute(metadata)).toBeUndefined();
  });

  it('serves discovery, authorize and token under the session path, and nowhere else', async () => {
    const { publicRoute, authorizeUrl, tokenInit } = await host('session');

    const discovery = await publicRoute(`/.well-known/oauth-authorization-server${SESSION_PATH}`);
    expect(discovery?.status).toBe(200);
    expect(await discovery!.json()).toEqual({
      issuer: AUDIENCE,
      authorization_endpoint: `${AUDIENCE}/oauth/authorize`,
      token_endpoint: `${AUDIENCE}/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post'],
    });

    const code = codeFrom(await publicRoute(authorizeUrl(`${SESSION_PATH}/oauth/authorize`)));
    const token = await publicRoute(`${SESSION_PATH}/oauth/token`, tokenInit(code));
    expect(token?.status).toBe(200);
    expect(await token!.json()).toMatchObject({ token_type: 'Bearer', access_token: expect.any(String) });

    expect(await publicRoute('/.well-known/oauth-authorization-server')).toBeUndefined();
    expect(await publicRoute(authorizeUrl('/oauth/authorize'))).toBeUndefined();
    expect(await publicRoute('/oauth/token', tokenInit('x'))).toBeUndefined();
  });

  it('advertises the session as its own issuer from the protected resource metadata', async () => {
    const { publicRoute } = await host('session');
    for (const [suffix, resource] of [
      ['', AUDIENCE],
      ['-app', `${AUDIENCE}-app`],
    ] as const) {
      const response = await publicRoute(`/.well-known/oauth-protected-resource${SESSION_PATH}${suffix}`);
      expect(await response!.json()).toEqual({
        resource,
        authorization_servers: [AUDIENCE],
        bearer_methods_supported: ['header'],
      });
    }
  });

  it('refuses another session or workspace in the path as an unknown client, and keeps the code unspent', async () => {
    const { publicRoute, authorizeUrl, tokenInit } = await host('session');
    const code = codeFrom(await publicRoute(authorizeUrl(`${SESSION_PATH}/oauth/authorize`)));

    for (const other of ['/api/workspaces/workspace/sessions/other/mcp', '/api/workspaces/other/sessions/parent/mcp']) {
      const authorize = await publicRoute(authorizeUrl(`${other}/oauth/authorize`));
      expect(authorize?.status).toBe(401);
      expect(await authorize!.json()).toMatchObject({ error: 'invalid_client' });
      const token = await publicRoute(`${other}/oauth/token`, tokenInit(code));
      expect(token?.status).toBe(401);
      expect(await token!.json()).toMatchObject({ error: 'invalid_client' });
    }
    expect((await publicRoute(`${SESSION_PATH}/oauth/token`, tokenInit(code)))?.status).toBe(200);
  });

  it('hands the scoped endpoints to the settings page', async () => {
    const { hostRoute } = await host('session');
    const config = await hostRoute(`${SESSION_PATH}/config`);
    expect(await config!.json()).toMatchObject({
      audience: AUDIENCE,
      authorizationEndpoint: `${AUDIENCE}/oauth/authorize`,
      tokenEndpoint: `${AUDIENCE}/oauth/token`,
    });
  });

  it('classifies only the scoped OAuth paths, and leaves the Node public surface alone', () => {
    const scoped: [string, string][] = [
      ['GET', `${SESSION_PATH}/oauth/authorize`],
      ['POST', `${SESSION_PATH}/oauth/token`],
      ['GET', `/.well-known/oauth-authorization-server${SESSION_PATH}`],
    ];
    for (const [method, route] of scoped) {
      expect(isSessionScopedOAuthRoute(method, route)).toBe(true);
      expect(isPublicSessionMcpRoute(method, route)).toBe(false);
    }
    for (const [method, route] of [
      ['POST', `${SESSION_PATH}/oauth/authorize`],
      ['GET', `${SESSION_PATH}/oauth/token`],
      ['GET', `${SESSION_PATH}/oauth/other`],
      ['GET', `${SESSION_PATH}-app/oauth/authorize`],
      ['GET', '/oauth/authorize'],
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', `/.well-known/oauth-authorization-server${SESSION_PATH}/extra`],
    ] as const)
      expect(isSessionScopedOAuthRoute(method, route)).toBe(false);
  });
});

describe('session MCP routes with the default global OAuth endpoints', () => {
  it('keeps the Node URLs byte for byte and does not serve the scoped ones', async () => {
    const { publicRoute, hostRoute } = await host();
    const discovery = await publicRoute('/.well-known/oauth-authorization-server');
    expect(await discovery!.json()).toEqual({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post'],
    });
    const protectedResource = await publicRoute(`/.well-known/oauth-protected-resource${SESSION_PATH}`);
    expect(await protectedResource!.json()).toMatchObject({ authorization_servers: [ORIGIN] });
    expect(await (await hostRoute(`${SESSION_PATH}/config`))!.json()).toMatchObject({
      authorizationEndpoint: `${ORIGIN}/oauth/authorize`,
      tokenEndpoint: `${ORIGIN}/oauth/token`,
    });
    expect(await publicRoute(`/.well-known/oauth-authorization-server${SESSION_PATH}`)).toBeUndefined();
    expect(await publicRoute(`${SESSION_PATH}/oauth/authorize`)).toBeUndefined();
    expect(await publicRoute(`${SESSION_PATH}/oauth/token`, { method: 'POST' })).toBeUndefined();
  });
});

describe('session MCP routes on a host with no local disk', () => {
  it('refuse to start without the host directories', () => {
    const hub = { snapshot: () => [], onEvent: () => () => undefined } as unknown as HeadlessHub;
    expect(() =>
      createSessionMcpRoutes({
        path: testPath,
        headlessHub: hub,
        hostCrypto: testHostCrypto,
        publicOrigin: () => ORIGIN,
      }),
    ).toThrow('no local disk');
  });
});

describe('session MCP conversation setup over injected files', () => {
  async function reserved() {
    const fixture = await host();
    const record = await fixture.state.conversationStore.reserve(
      fixture.client.clientId,
      'parent',
      'workspace',
      sessionMcpConversationDigest({ 'openai/session': 'chat-a' })!,
    );
    const setup = (cwd: string) =>
      fixture.hostRoute(`${SESSION_PATH}/conversations/${record.id}`, {
        method: 'POST',
        body: JSON.stringify({ cwd }),
      });
    return { ...fixture, record, setup };
  }

  it('canonicalizes and binds the directory through the injected directories, not the host disk', async () => {
    const { setup, record, state, hub } = await reserved();
    const response = await setup('/virtual/link/child');

    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      session: { sessionId: record.id, workspaceId: `workspace-${record.id}`, cwd: '/virtual/real/child' },
    });
    expect(state.conversationStore.get(record.id, 'parent')).toMatchObject({
      state: 'bound',
      cwd: '/virtual/real/child',
      workspaceId: `workspace-${record.id}`,
    });
    expect(hub.session(record.id)?.cwd).toBe('/virtual/real/child');
    expect(fs.existsSync('/virtual')).toBe(false);
  });

  it('refuses a directory shared with the parent, a missing one, and a relative one', async () => {
    const { setup, record, state } = await reserved();

    const shared = await setup('/virtual/parent/inner');
    expect(shared?.status).toBe(409);
    expect(await shared!.json()).toMatchObject({ code: 'EXECUTION_DIRECTORY_SHARED' });

    const missing = await setup('/virtual/real/missing');
    expect(missing?.status).toBe(409);

    const relative = await setup('child');
    expect(relative?.status).toBe(409);
    expect(await relative!.json()).toMatchObject({ code: 'INVALID_EXECUTION_DIRECTORY' });
    expect(state.conversationStore.get(record.id, 'parent').state).not.toBe('bound');
  });

  it('reads a bound conversation history from an asynchronous ledger', async () => {
    const { setup, record, state, hostRoute } = await reserved();
    expect((await setup('/virtual/real/child'))?.status).toBe(200);
    const workspaceId = `workspace-${record.id}`;
    state.activityStore.record(workspaceId, record.id, 'ChatGPT', {
      id: 'call-1',
      toolName: 'write',
      startedAt: 5,
      status: 'succeeded',
      input: { path: 'a.txt' },
      clientId: 'client',
      parentSessionId: 'parent',
    } as never);

    const history = await hostRoute(`/api/workspaces/${workspaceId}/sessions/${record.id}/mcp/activity`);
    expect(history?.status).toBe(200);
    expect(await history!.json()).toMatchObject({
      enabled: true,
      total: 1,
      calls: [{ id: 'call-1', clientName: 'ChatGPT', toolName: 'write', status: 'succeeded' }],
    });
  });
});
