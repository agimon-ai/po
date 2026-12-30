import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import {
  isPublicSessionMcpRoute,
  isSessionMcpHostRoute,
  isSessionMcpPhoneRoute,
  type SessionToolInvocation,
} from '@agimon-ai/po-core/sessionMcpContract';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { Effect, Exit, Tracer } from 'effect';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  fileSystemSessionMcpDirectories,
  fileSystemSessionMcpFiles,
} from '../../../src/services/sessionMcpFiles/fileSystem';
import {
  createSessionMcpRegistrationStore as createRawRegistrationStore,
  type SessionMcpRegistrationStoreOptions,
} from '../../../src/services/sessionMcpRegistrationStore';
import {
  createSessionMcpRoutes as createRawRoutes,
  type SessionMcpRoutesOptions,
} from '../../../src/services/sessionMcpRoutes';
import {
  createSessionMcpServer as createRawServer,
  type SessionMcpServerOptions,
} from '../../../src/services/sessionMcpServer';
import { modernMcpRequest } from './modernMcpRequest';

const testPlatform = createNodePlatform();
const testPath = testPlatform.path;
const testEnv = new NodeExecutionEnv({ cwd: os.tmpdir() });
const testFiles = fileSystemSessionMcpFiles(testPath, testEnv);
const testDirectories = fileSystemSessionMcpDirectories(testEnv);
const createSessionMcpRegistrationStore = (options: SessionMcpRegistrationStoreOptions) =>
  createRawRegistrationStore({ files: testFiles, ...options });
const createSessionMcpRoutes = (options: SessionMcpRoutesOptions) =>
  createRawRoutes({ hostCrypto: testPlatform.hostCrypto, directories: testDirectories, ...options });
const createSessionMcpServer = (options: SessionMcpServerOptions) =>
  createRawServer({
    fs: testEnv,
    sqlite: testPlatform.sqlite,
    hostCrypto: testPlatform.hostCrypto,
    temporaryDirectory: os.tmpdir(),
    ...options,
  });

async function mcpRequest(
  url: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Request> {
  return modernMcpRequest(
    new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
}

const ORIGIN = 'https://host.example';
const VERIFIER = 'v'.repeat(43);

const temporaryDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-servers-'));
  temporaryDirs.push(dir);
  return dir;
}

function makeHost(
  sessionId: string,
  options: {
    revision?: number;
    invoke?: (invocation: SessionToolInvocation) => Promise<{ content: Array<{ type: 'text'; text: string }> }>;
  } = {},
) {
  let revision = options.revision ?? 1;
  const invokeTool = vi.fn(
    options.invoke ??
      (async () => ({
        content: [{ type: 'text' as const, text: `ran-on:${sessionId}` }],
      })),
  );
  const surface = {
    readSurface: () => ({
      revision,
      tools: [
        {
          name: 'ping',
          label: 'Ping',
          description: 'Ping the session.',
          parameters: Type.Object({}),
        },
      ],
      skills: [],
    }),
    invokeTool,
    readSkill: () => '',
  };
  let resolveExit!: (code: number) => void;
  const runtime = {
    exited: new Promise<number>((resolve) => {
      resolveExit = resolve;
    }),
    agentLocked: () => true,
  } as unknown as HeadlessSessionHost['runtime'];
  const host: HeadlessSessionHost = {
    runtime,
    host: undefined,
    toolSurface: surface,
    mcpSurface: surface,
    preparePackages: async () => undefined,
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: vi.fn(async () => undefined),
  };
  return {
    host,
    invokeTool,
    bumpRevision() {
      revision += 1;
      return revision;
    },
    exit() {
      resolveExit(0);
    },
  };
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('durable MCP server identity and atomic binding move', () => {
  it.each([true, false])(
    'removes temporary state on failed startup and closes a restarted server only once (hosted: %s)',
    async (hosted) => {
      const root = tempDir();
      const hub = createHeadlessHub({
        platform: createNodePlatform(),
        manager: { closeSession: async () => undefined } as never,
      });
      const tmp = vi.spyOn(os, 'tmpdir').mockReturnValue(root);
      const failure = new Error('subscribe failed');
      const unsubscribe = vi.fn();
      const platform = createNodePlatform();
      const server = createSessionMcpServer({
        path: testPath,
        fs: platform.env(root),
        sqlite: platform.sqlite,
        hostCrypto: platform.hostCrypto,
        temporaryDirectory: root,
        invocation: hosted ? { runExit: (effect, options) => Effect.runPromiseExit(effect, options) } : undefined,
      });
      try {
        await expect(
          server.start({
            headlessHub: {
              ...hub,
              onEvent() {
                throw failure;
              },
            },
          }),
        ).rejects.toBe(failure);
        expect(fs.readdirSync(root)).toEqual([]);
        const running = await server.start({ headlessHub: { ...hub, onEvent: () => unsubscribe } });
        expect(fs.readdirSync(root)).toHaveLength(1);
        await Promise.all([running.close(), running.close()]);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(fs.readdirSync(root)).toEqual([]);
      } finally {
        tmp.mockRestore();
      }
    },
  );

  it('lists durable servers through the started host route without exporting records or failures', async () => {
    const stateDir = tempDir();
    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    const record = {
      serverId: 'private-server',
      workspaceId: 'ws-1',
      targetSessionId: 'private-session',
      bindingRevision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(await store.saveServer(record)).toBe(true);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: async () => undefined } as never,
    });
    const spans: Tracer.Span[] = [];
    let failTracing = false;
    const tracer = Tracer.make({
      span(options) {
        if (failTracing) throw new Error('tracer unavailable');
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const serverPlatform = createNodePlatform();
    const server = await createSessionMcpServer({
      path: testPath,
      fs: serverPlatform.env(stateDir),
      sqlite: serverPlatform.sqlite,
      hostCrypto: serverPlatform.hostCrypto,
      stateDir,
      invocation: {
        runExit: (effect, options) => Effect.runPromiseExit(effect.pipe(Effect.withTracer(tracer)), options),
      },
    }).start({ headlessHub: hub });
    const url = `${ORIGIN}/api/workspaces/ws-1/mcp-servers?sessionId=${record.targetSessionId}`;
    try {
      const response = await server.handleHost(new Request(url));
      expect(response?.status).toBe(200);
      expect(await response?.json()).toEqual({ servers: [{ ...record, targetStatus: 'unavailable', clients: [] }] });
      const failure = new Error('private-storage-detail');
      const session = vi.spyOn(hub, 'session').mockImplementationOnce(() => {
        throw failure;
      });
      await expect(server.handleHost(new Request(url))).rejects.toBe(failure);
      failTracing = true;
      session.mockClear();
      const repeated = await server.handleHost(new Request(url));
      expect(repeated?.status).toBe(200);
      expect(await repeated?.json()).toEqual({ servers: [{ ...record, targetStatus: 'unavailable', clients: [] }] });
      expect(session).toHaveBeenCalledOnce();
      const controller = new AbortController();
      controller.abort();
      await expect(server.handleHost(new Request(url, { signal: controller.signal }))).rejects.toMatchObject({
        name: 'AbortError',
      });
    } finally {
      await server.close();
      await hub.close();
    }
    expect(spans.map((span) => [span.name, [...span.attributes]])).toEqual([
      ['po_session_mcp.list_servers', [['outcome', 'success']]],
      ['po_session_mcp.list_servers', [['outcome', 'failure']]],
    ]);
    for (const span of spans) expect(span.status._tag === 'Ended' && span.status.exit).toEqual(Exit.void);
  });
  it('enforces the route boundary: public stable endpoints, host-only management, phone allowlist unchanged', () => {
    const serverMcp = '/api/workspaces/ws/mcp-servers/srv-1/mcp';
    const serverApp = '/api/workspaces/ws/mcp-servers/srv-1/mcp-app';
    const serverSigned = `${serverMcp}/aaa.bbb.ccc`;
    const serverManage = '/api/workspaces/ws/mcp-servers';
    const serverPreview = '/api/workspaces/ws/mcp-servers/srv-1/move-preview';
    const serverMove = '/api/workspaces/ws/mcp-servers/srv-1/move';

    expect(isPublicSessionMcpRoute('POST', serverMcp)).toBe(true);
    expect(isPublicSessionMcpRoute('POST', serverApp)).toBe(true);
    expect(isPublicSessionMcpRoute('POST', serverSigned)).toBe(true);
    expect(isPublicSessionMcpRoute('GET', `/.well-known/oauth-protected-resource${serverMcp}`)).toBe(true);

    expect(isSessionMcpHostRoute(serverManage)).toBe(true);
    expect(isSessionMcpHostRoute(serverPreview)).toBe(true);
    expect(isSessionMcpHostRoute(serverMove)).toBe(true);

    // Phone allowlist MUST NOT expose server creation, preview, or move
    expect(isSessionMcpPhoneRoute('GET', serverManage)).toBe(false);
    expect(isSessionMcpPhoneRoute('POST', serverManage)).toBe(false);
    expect(isSessionMcpPhoneRoute('DELETE', '/api/workspaces/ws/mcp-servers/srv-1')).toBe(false);
    expect(isSessionMcpPhoneRoute('POST', serverPreview)).toBe(false);
    expect(isSessionMcpPhoneRoute('POST', serverMove)).toBe(false);
    // Existing session-scoped list/revoke still allowed on phone
    expect(isSessionMcpPhoneRoute('GET', '/api/workspaces/ws/sessions/s1/mcp/clients')).toBe(true);
    expect(isSessionMcpPhoneRoute('DELETE', '/api/workspaces/ws/sessions/s1/mcp/clients/c1')).toBe(true);
  });

  it('persists server identity across cold-hub restart without waking or substituting stopped sessions', async () => {
    const stateDir = tempDir();
    const hub1 = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: async () => undefined } as never,
    });
    const sessionA = makeHost('session-a');
    hub1.register({
      id: 'session-a',
      name: 'Alpha',
      cwd: stateDir,
      workspaceId: 'ws-1',
      createdAt: '2026-01-01T00:00:00Z',
      host: sessionA.host,
    });
    const store1 = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    const routes1 = createSessionMcpRoutes({
      path: testPath,
      headlessHub: hub1,
      publicOrigin: () => ORIGIN,
      registrationStore: store1,
    });

    // Create durable server on session-a
    const createdRes = await routes1.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetSessionId: 'session-a' }),
      }),
    );
    expect(createdRes?.status).toBe(201);
    const { server } = (await createdRes!.json()) as {
      server: { serverId: string; mcpUrl: string; bindingRevision: number };
    };
    expect(server.mcpUrl).toBe(`${ORIGIN}/api/workspaces/ws-1/mcp-servers/${server.serverId}/mcp`);
    expect(server.bindingRevision).toBe(1);

    // Attach a signed URL client and an API key client to the durable server
    const urlRes = await routes1.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/sessions/session-a/mcp/clients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'session',
          authMethod: 'url_token',
          routing: 'single_session',
          serverId: server.serverId,
        }),
      }),
    );
    expect(urlRes?.status).toBe(201);
    const urlClient = (
      (await urlRes!.json()) as { client: { connectionUrl: string; clientId: string; toolPrefix: string } }
    ).client;

    const keyRes = await routes1.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/sessions/session-a/mcp/clients`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Key client',
          scope: 'session',
          authMethod: 'api_key',
          routing: 'single_session',
          serverId: server.serverId,
        }),
      }),
    );
    expect(keyRes?.status).toBe(201);
    const keyClient = (
      (await keyRes!.json()) as { client: { clientSecret: string; clientId: string; toolPrefix: string } }
    ).client;

    // Call ping via signed URL before restart
    const preCall = await routes1.handlePublic(
      await mcpRequest(urlClient.connectionUrl, 'tools/call', { name: `${urlClient.toolPrefix}_ping`, arguments: {} }),
    );
    expect(preCall?.status).toBe(200);
    expect(await preCall!.json()).toMatchObject({ result: { content: [{ text: 'ran-on:session-a' }] } });
    await routes1.close();
    await hub1.close();

    // Cold-hub restart: empty hub, same stateDir
    const hub2 = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: async () => undefined } as never,
    });
    const otherSession = makeHost('session-other');
    hub2.register({
      id: 'session-other',
      name: 'Other',
      cwd: stateDir,
      workspaceId: 'ws-1',
      createdAt: '2026-01-01T00:00:00Z',
      host: otherSession.host,
    });
    const store2 = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    const routes2 = createSessionMcpRoutes({
      path: testPath,
      headlessHub: hub2,
      publicOrigin: () => ORIGIN,
      registrationStore: store2,
    });

    // While session-a is stopped, endpoint returns 503 and does NOT substitute session-other
    const stoppedRes = await routes2.handlePublic(
      await mcpRequest(urlClient.connectionUrl, 'tools/call', { name: `${urlClient.toolPrefix}_ping`, arguments: {} }),
    );
    expect(stoppedRes?.status).toBe(503);
    expect(otherSession.invokeTool).not.toHaveBeenCalled();

    // Restore session-a at the same origin -> both signed URL and API key work again unchanged!
    const restoredA = makeHost('session-a');
    hub2.register({
      id: 'session-a',
      name: 'Alpha',
      cwd: stateDir,
      workspaceId: 'ws-1',
      createdAt: '2026-01-01T00:00:00Z',
      host: restoredA.host,
    });

    const afterUrl = await routes2.handlePublic(
      await mcpRequest(urlClient.connectionUrl, 'tools/call', { name: `${urlClient.toolPrefix}_ping`, arguments: {} }),
    );
    expect(afterUrl?.status).toBe(200);
    expect(await afterUrl!.json()).toMatchObject({ result: { content: [{ text: 'ran-on:session-a' }] } });

    const afterKey = await routes2.handlePublic(
      await mcpRequest(
        server.mcpUrl,
        'tools/call',
        { name: `${keyClient.toolPrefix}_ping`, arguments: {} },
        { authorization: `Bearer ${keyClient.clientSecret}` },
      ),
    );
    expect(afterKey?.status).toBe(200);
    expect(await afterKey!.json()).toMatchObject({ result: { content: [{ text: 'ran-on:session-a' }] } });

    await routes2.close();
    await hub2.close();
  });

  it('previews, refuses busy/stale moves, moves atomically, preserves signed URL/API key, and invalidates OAuth', async () => {
    const stateDir = tempDir();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: async () => undefined } as never,
    });
    let pauseA = false;
    let pausedResolve!: () => void;
    let releaseA!: () => void;
    const paused = new Promise<void>((resolve) => {
      pausedResolve = resolve;
    });
    const sessionA = makeHost('session-a', {
      invoke: async () => {
        if (pauseA) {
          pauseA = false;
          pausedResolve();
          await new Promise<void>((resolve) => {
            releaseA = resolve;
          });
        }
        return { content: [{ type: 'text', text: 'ran-on:session-a' }] };
      },
    });
    const sessionB = makeHost('session-b', { revision: 3 });
    hub.register({
      id: 'session-a',
      name: 'Alpha',
      cwd: stateDir,
      workspaceId: 'ws-1',
      createdAt: '2026-01-01T00:00:00Z',
      host: sessionA.host,
    });
    hub.register({
      id: 'session-b',
      name: 'Beta',
      cwd: stateDir,
      workspaceId: 'ws-1',
      createdAt: '2026-01-01T00:00:00Z',
      host: sessionB.host,
    });

    const store = await createSessionMcpRegistrationStore({ path: testPath, stateDir });
    const routes = createSessionMcpRoutes({
      path: testPath,
      headlessHub: hub,
      publicOrigin: () => ORIGIN,
      registrationStore: store,
    });

    const { server } = (await (await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetSessionId: 'session-a' }),
      }),
    ))!.json()) as { server: { serverId: string; mcpUrl: string; bindingRevision: number } };

    // Attach signed URL, API key, and OAuth client to the same server
    const urlClient = (
      (await (await routes.handleHost(
        new Request(`${ORIGIN}/api/workspaces/ws-1/sessions/session-a/mcp/clients`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            scope: 'session',
            authMethod: 'url_token',
            routing: 'single_session',
            serverId: server.serverId,
          }),
        }),
      ))!.json()) as { client: { connectionUrl: string; toolPrefix: string } }
    ).client;

    const keyClient = (
      (await (await routes.handleHost(
        new Request(`${ORIGIN}/api/workspaces/ws-1/sessions/session-a/mcp/clients`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Key',
            scope: 'session',
            authMethod: 'api_key',
            routing: 'single_session',
            serverId: server.serverId,
          }),
        }),
      ))!.json()) as { client: { clientSecret: string; toolPrefix: string } }
    ).client;

    const oauthClient = (
      (await (await routes.handleHost(
        new Request(`${ORIGIN}/api/workspaces/ws-1/sessions/session-a/mcp/clients`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            scope: 'session',
            authMethod: 'oauth',
            redirectUri: 'https://client.example/callback',
            routing: 'single_session',
            serverId: server.serverId,
          }),
        }),
      ))!.json()) as { client: { clientId: string; clientSecret: string; toolPrefix: string } }
    ).client;

    // Authorize OAuth client on session-a
    const challenge = createHash('sha256').update(VERIFIER).digest('base64url');
    const authRes = await routes.handlePublic(
      new Request(
        `${ORIGIN}/oauth/authorize?response_type=code&client_id=${oauthClient.clientId}&redirect_uri=${encodeURIComponent('https://client.example/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(server.mcpUrl)}`,
      ),
    );
    expect(authRes?.status).toBe(302);
    const code = new URL(authRes!.headers.get('location')!).searchParams.get('code')!;
    const form = new FormData();
    form.set('grant_type', 'authorization_code');
    form.set('client_id', oauthClient.clientId);
    form.set('client_secret', oauthClient.clientSecret);
    form.set('code', code);
    form.set('redirect_uri', 'https://client.example/callback');
    form.set('code_verifier', VERIFIER);
    form.set('resource', server.mcpUrl);
    const tokenRes = await routes.handlePublic(new Request(`${ORIGIN}/oauth/token`, { method: 'POST', body: form }));
    expect(tokenRes?.status).toBe(200);
    const oldTokens = (await tokenRes!.json()) as { access_token: string; refresh_token: string };

    // Move preview
    const previewRes = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers/${server.serverId}/move-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ destinationSessionId: 'session-b' }),
      }),
    );
    expect(previewRes?.status).toBe(200);
    const { preview } = (await previewRes!.json()) as {
      preview: {
        bindingRevision: number;
        impactToken: string;
        source: { revision: number };
        destination: { revision: number };
        changes: { oauthReauthRequired: boolean };
        affectedClients: unknown[];
      };
    };
    expect(preview.changes.oauthReauthRequired).toBe(true);
    expect(preview.affectedClients).toHaveLength(3);

    // Busy refusal while an MCP call is in flight
    pauseA = true;
    const inFlight = routes.handlePublic(
      await mcpRequest(urlClient.connectionUrl, 'tools/call', { name: `${urlClient.toolPrefix}_ping`, arguments: {} }),
    );
    await paused;
    const busyMove = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers/${server.serverId}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          destinationSessionId: 'session-b',
          expectedBindingRevision: preview.bindingRevision,
          expectedSourceRevision: preview.source.revision,
          expectedDestinationRevision: preview.destination.revision,
          expectedImpactToken: preview.impactToken,
        }),
      }),
    );
    expect(busyMove?.status).toBe(409);
    expect(await busyMove!.json()).toMatchObject({ code: 'SERVER_BUSY' });
    releaseA();
    await inFlight;

    // Stale destination revision refusal
    const nextDestRev = sessionB.bumpRevision();
    const staleMove = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers/${server.serverId}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          destinationSessionId: 'session-b',
          expectedBindingRevision: preview.bindingRevision,
          expectedSourceRevision: preview.source.revision,
          expectedDestinationRevision: preview.destination.revision,
          expectedImpactToken: preview.impactToken,
        }),
      }),
    );
    expect(staleMove?.status).toBe(409);
    expect(await staleMove!.json()).toMatchObject({ code: 'STALE_DESTINATION_REVISION' });

    // Execute atomic move with current destination revision
    const movedRes = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers/${server.serverId}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          destinationSessionId: 'session-b',
          expectedBindingRevision: preview.bindingRevision,
          expectedSourceRevision: preview.source.revision,
          expectedDestinationRevision: nextDestRev,
          expectedImpactToken: preview.impactToken,
        }),
      }),
    );
    expect(movedRes?.status).toBe(200);
    expect(await movedRes!.json()).toMatchObject({
      movedFrom: 'session-a',
      movedTo: 'session-b',
      server: { serverId: server.serverId, bindingRevision: 2, targetSessionId: 'session-b' },
    });

    // Signed URL and API key now hit session-b at the exact same URL!
    const movedUrlCall = await routes.handlePublic(
      await mcpRequest(urlClient.connectionUrl, 'tools/call', { name: `${urlClient.toolPrefix}_ping`, arguments: {} }),
    );
    expect(movedUrlCall?.status).toBe(200);
    expect(await movedUrlCall!.json()).toMatchObject({ result: { content: [{ text: 'ran-on:session-b' }] } });

    const movedKeyCall = await routes.handlePublic(
      await mcpRequest(
        server.mcpUrl,
        'tools/call',
        { name: `${keyClient.toolPrefix}_ping`, arguments: {} },
        { authorization: `Bearer ${keyClient.clientSecret}` },
      ),
    );
    expect(movedKeyCall?.status).toBe(200);
    expect(await movedKeyCall!.json()).toMatchObject({ result: { content: [{ text: 'ran-on:session-b' }] } });

    // Old OAuth access token is invalidated -> 401
    const oldOAuthCall = await routes.handlePublic(
      await mcpRequest(
        server.mcpUrl,
        'tools/call',
        { name: `${oauthClient.toolPrefix}_ping`, arguments: {} },
        { authorization: `Bearer ${oldTokens.access_token}` },
      ),
    );
    expect(oldOAuthCall?.status).toBe(401);

    // OAuth client can re-authorize at the same URL and hit session-b
    const reauthRes = await routes.handlePublic(
      new Request(
        `${ORIGIN}/oauth/authorize?response_type=code&client_id=${oauthClient.clientId}&redirect_uri=${encodeURIComponent('https://client.example/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(server.mcpUrl)}`,
      ),
    );
    expect(reauthRes?.status).toBe(302);
    const nextCode = new URL(reauthRes!.headers.get('location')!).searchParams.get('code')!;
    const form2 = new FormData();
    form2.set('grant_type', 'authorization_code');
    form2.set('client_id', oauthClient.clientId);
    form2.set('client_secret', oauthClient.clientSecret);
    form2.set('code', nextCode);
    form2.set('redirect_uri', 'https://client.example/callback');
    form2.set('code_verifier', VERIFIER);
    form2.set('resource', server.mcpUrl);
    const tokenRes2 = await routes.handlePublic(new Request(`${ORIGIN}/oauth/token`, { method: 'POST', body: form2 }));
    expect(tokenRes2?.status).toBe(200);
    const newTokens = (await tokenRes2!.json()) as { access_token: string };
    const newOAuthCall = await routes.handlePublic(
      await mcpRequest(
        server.mcpUrl,
        'tools/call',
        { name: `${oauthClient.toolPrefix}_ping`, arguments: {} },
        { authorization: `Bearer ${newTokens.access_token}` },
      ),
    );
    expect(newOAuthCall?.status).toBe(200);
    expect(await newOAuthCall!.json()).toMatchObject({ result: { content: [{ text: 'ran-on:session-b' }] } });

    // If destination stops after move, endpoint waits for destination (503), never falls back to session-a
    sessionB.exit();
    await new Promise((resolve) => setImmediate(resolve));
    const waitingRes = await routes.handlePublic(
      await mcpRequest(urlClient.connectionUrl, 'tools/call', { name: `${urlClient.toolPrefix}_ping`, arguments: {} }),
    );
    expect(waitingRes?.status).toBe(503);

    // Permanent delete requires reviewed preconditions (bindingRevision + clientIds) and tombstones the server
    const serverListRes = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers`, { method: 'GET' }),
    );
    const listed = (
      (await serverListRes!.json()) as {
        servers: { serverId: string; bindingRevision: number; clients: { clientId: string }[] }[];
      }
    ).servers.find((s) => s.serverId === server.serverId)!;
    const delRes = await routes.handleHost(
      new Request(`${ORIGIN}/api/workspaces/ws-1/mcp-servers/${server.serverId}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedBindingRevision: listed.bindingRevision,
          expectedClientIds: listed.clients.map((c) => c.clientId),
        }),
      }),
    );
    expect(delRes?.status).toBe(200);
    expect(store.isDeletedServer(server.serverId)).toBe(true);
    const afterDel = await routes.handlePublic(
      await mcpRequest(urlClient.connectionUrl, 'tools/call', { name: `${urlClient.toolPrefix}_ping`, arguments: {} }),
    );
    expect(afterDel?.status).toBe(404);

    await routes.close();
    await hub.close();
  });
});
