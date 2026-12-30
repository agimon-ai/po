import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { createHeadlessHub, type HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import {
  createProtocolClient,
  PoSessionContract,
  webSocketLink,
  type ProtocolClient,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform, NodePlatformLive } from '@agimon-ai/po-host-node';
import { createRemoteRuntime, type RemoteRuntime, type RemoteRuntimeOptions } from '@agimon-ai/po-remote';
import { createSessionMcpServer } from '@agimon-ai/po-session-mcp';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { serveHeadlessServer, type HeadlessServer } from '../../src/builders/server/headlessServer';
import { MODERN_ENVELOPE, MODERN_PROTOCOL_VERSION } from './modernMcpRequest';
import { remoteStores } from './remoteStores';

// Session MCP reached through the remote gateway's public tunnel, the way the CLI composes both.
const PUBLIC_ORIGIN = 'https://remote.example.com';
const testPlatform = createNodePlatform();
const temporaryDirectory = os.tmpdir();
const trust = { publicKey: Buffer.alloc(32, 7).toString('base64url'), revision: 1 };
const homes: string[] = [];
const runtimes: RemoteRuntime[] = [];
const headlessServers: HeadlessServer[] = [];
const hubs: HeadlessHub[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(headlessServers.splice(0).map((server) => server.close()));
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

async function connect(url: string, headers?: Record<string, string>): Promise<ProtocolClient> {
  const client = createProtocolClient({
    openLink: async () => {
      const socket = new WebSocket(url, { headers });
      // Link first: ws can emit the server's hello in the same tick as 'open', and Chord 1.3 refuses acks without it.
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

async function runtime(
  forward: (request: Request) => Promise<Response> = async () => Response.json({ ok: true }),
  overrides: Partial<RemoteRuntimeOptions> = {},
): Promise<RemoteRuntime> {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-test-'));
  homes.push(homeDirectory);
  const value = createRemoteRuntime({
    path: createNodePlatform().path,
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    webSecurityCrypto: testPlatform.webSecurityCrypto,
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    createWebSocketServer: (options) => new WebSocketServer(options),
    ...(await remoteStores(homeDirectory)),
    homeDirectory,
    registrationToken: 'isolated-registration-token',
    bundleTrust: () => trust,
    onNotice: () => undefined,
    forward,
    // Stands in for the protocol host: every relayed frame comes straight back.
    acceptProtocol: (_pathname, link) => {
      link.onMessage((message) => link.send(message));
      return true;
    },
    launchTunnel: async ({ acceptOrigin }) => {
      acceptOrigin?.(PUBLIC_ORIGIN);
      return { ok: true, publicOrigin: PUBLIC_ORIGIN, stop: async () => undefined };
    },
    ...overrides,
  });
  runtimes.push(value);
  return value;
}

function local(
  runtime: RemoteRuntime,
  path: string,
  method = 'GET',
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return runtime.fetchLocal(
    new Request(`http://po.local${path}`, {
      method,
      headers: { ...extraHeaders, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function tunnel(
  port: number,
  route: string,
  method = 'GET',
  body?: unknown,
  cookie?: string,
  includeOrigin = true,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const form = body instanceof URLSearchParams;
    const encodedBody = body === undefined ? undefined : form ? body.toString() : JSON.stringify(body);
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method,
        headers: {
          host: 'remote.example.com',
          ...(cookie === undefined ? {} : { cookie }),
          ...(method === 'GET'
            ? {}
            : {
                ...(includeOrigin ? { origin: PUBLIC_ORIGIN } : {}),
                'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
              }),
          ...extraHeaders,
        },
      },
      async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(Buffer.from(chunk));
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers))
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        resolve(
          new Response(Buffer.concat(chunks), {
            status: response.statusCode,
            headers,
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(encodedBody);
  });
}

describe('Session MCP through the remote gateway', () => {
  it('keeps preauthorized sibling MCP tools available through the public tunnel after stalled Pi admission exits', async () => {
    const reservations = new Map<string, { parentSessionId: string; cwd: string }>();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      sessionReservations: {
        read: (id, parentSessionId) => {
          const reservation = reservations.get(id);
          if (reservation?.parentSessionId !== parentSessionId) throw new Error('Reservation is unavailable.');
          return { sessionId: id, cwd: reservation.cwd };
        },
        prepare: async (id, parentSessionId, cwd) => {
          reservations.set(id, { parentSessionId, cwd });
          return { sessionId: id, cwd };
        },
        complete: async (id, parentSessionId) => {
          const reservation = reservations.get(id);
          if (reservation?.parentSessionId !== parentSessionId) throw new Error('Reservation is unavailable.');
          return { sessionId: id, workspaceId: 'test-workspace', cwd: reservation.cwd };
        },
      },
    });
    hubs.push(hub);
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: {
        runtime: {
          exited: new Promise<number>(() => undefined),
          readState: async () => ({ sessionId: 'one', fastMode: false }),
          agentLocked: () => true,
        } as never,
        host: undefined,
        toolSurface: {
          readSurface: () => ({
            revision: 1,
            tools: [
              { name: 'read', label: 'Read', description: 'Read a file', parameters: { type: 'object' } as never },
            ],
            skills: [],
          }),
          invokeTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] })),
          readSkill: vi.fn(),
        },
        mcpSurface: {
          readSurface: () => ({
            revision: 1,
            tools: [
              { name: 'read', label: 'Read', description: 'Read a file', parameters: { type: 'object' } as never },
            ],
            skills: [],
          }),
          invokeTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] })),
          readSkill: vi.fn(),
        },
        preparePackages: async () => undefined,
        activatePackages: async () => undefined,
        canDispatch: () => true,
        onPresentationFrame: () => () => undefined,
        respondToExtensionUi: () => false,
        dispose: vi.fn(async () => undefined),
      },
    });
    let exit!: (code: number) => void;
    const submitPrompt = vi.fn(() => new Promise<never>(() => undefined));
    const sibling = hub.session('one')!;
    hub.register({
      workspaceId: 'test-workspace',
      id: 'failing',
      name: 'Failing',
      cwd: '/repo',
      createdAt: 'now',
      host: {
        ...sibling.host,
        runtime: {
          exited: new Promise<number>((resolve) => {
            exit = resolve;
          }),
          readState: async () => ({ sessionId: 'failing', fastMode: false }),
          readLifecycle: async () => ({ revision: 0, operation: null, paused: false, queue: [] }),
          submitPrompt,
          abort: vi.fn(async () => undefined),
        } as never,
        dispose: vi.fn(async () => undefined),
      },
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    let server!: HeadlessServer;
    const control = await runtime(async (request) => {
      const source = new URL(request.url);
      return fetch(
        new URL(`${source.pathname}${source.search}`, server.url),
        new Request(request, { redirect: 'manual' }),
      );
    });
    server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'browser-secret',
      sessionMcp: createSessionMcpServer({
        path: testPlatform.path,
        fs: testPlatform.env(temporaryDirectory),
        sqlite: testPlatform.sqlite,
        hostCrypto: testPlatform.hostCrypto,
        temporaryDirectory,
        publicOrigin: {
          current: () => control.remote.publicOrigin(),
          revision: () => control.remote.publicOriginRevision(),
        },
      }),
    });
    headlessServers.push(server);
    hub.sessionService.registerReservedWorktreeProvisioner!(async ({ reservationId, parentSessionId }) => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-remote-conversation-'));
      homes.push(cwd);
      const prepared = await server.sessionReservations!.prepare(reservationId, parentSessionId, cwd);
      hub.register({
        workspaceId: 'test-workspace',
        id: prepared.sessionId,
        name: 'Conversation',
        cwd: prepared.cwd,
        createdAt: 'now',
        parentSessionId,
        host: sibling.host,
      });
      return server.sessionReservations!.complete(reservationId, parentSessionId);
    });
    await local(control, '/api/remote/settings', 'PUT', {
      tunnel: { kind: 'named', hostname: 'remote.example.com' },
    });
    expect((await local(control, '/api/remote/enable', 'POST')).status).toBe(200);

    const root = '/api/workspaces/test-workspace/sessions/one/mcp';
    const created = await fetch(`${server.url}${root}/clients`, {
      method: 'POST',
      headers: { 'x-po-token': 'browser-secret', 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'ChatGPT',
        redirectUri: 'https://chatgpt.com/connector/oauth/callback',
        tools: ['read'],
        skills: [],
      }),
    });
    expect(created.status).toBe(201);
    const client = (await created.json()) as {
      client: { clientId: string; clientSecret: string; redirectUri: string };
    };
    const verifier = 'v'.repeat(43);
    const authorize = new URL('/oauth/authorize', PUBLIC_ORIGIN);
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('client_id', client.client.clientId);
    authorize.searchParams.set('redirect_uri', client.client.redirectUri);
    authorize.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
    authorize.searchParams.set('code_challenge_method', 'S256');
    authorize.searchParams.set('resource', `${PUBLIC_ORIGIN}${root}`);
    authorize.searchParams.set('state', 'kept');
    const authorized = await tunnel(control.remote.tunnelPort()!, `${authorize.pathname}${authorize.search}`);
    expect(authorized.status).toBe(302);
    const callback = new URL(authorized.headers.get('location')!);
    expect(callback.origin + callback.pathname).toBe(client.client.redirectUri);
    expect(callback.searchParams.get('state')).toBe('kept');
    expect(callback.searchParams.get('code')).toBeTruthy();
    expect(callback.searchParams.get('error')).toBeNull();

    const token = await tunnel(
      control.remote.tunnelPort()!,
      '/oauth/token',
      'POST',
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client.clientId,
        client_secret: client.client.clientSecret,
        code: callback.searchParams.get('code')!,
        redirect_uri: client.client.redirectUri,
        code_verifier: verifier,
      }),
      undefined,
      false,
    );
    expect(token.status, await token.clone().text()).toBe(200);
    const tokens = (await token.json()) as { access_token: string };
    const port = control.remote.tunnelPort()!;
    const pi = await connect(`${server.url.replace('http:', 'ws:')}/api/ws`, { 'x-po-token': 'browser-secret' });
    try {
      const session = pi.hold(PoSessionContract, { sessionId: 'failing' });
      await session.ready;
      const pending = session.prompt('stalled');
      // Observe early rejection while waiting for admission, but assert on the original promise.
      void pending.catch(() => undefined);
      await vi.waitFor(() =>
        expect(submitPrompt).toHaveBeenCalledWith('stalled', undefined, 'steer', undefined, { kind: 'host' }),
      );
      exit(1);
      await expect(pending).rejects.toThrow();
      session.release();
    } finally {
      pi.dispose();
    }
    const mcp = await tunnel(
      control.remote.tunnelPort()!,
      root,
      'POST',
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_ENVELOPE } },
      undefined,
      false,
      {
        authorization: `Bearer ${tokens.access_token}`,
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
        'mcp-method': 'tools/list',
      },
    );
    expect(mcp.status, await mcp.clone().text()).toBe(200);
    await expect(mcp.json()).resolves.toMatchObject({ result: { tools: [{ name: 'one_read' }] } });
    const called = await tunnel(
      port,
      root,
      'POST',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'one_read',
          arguments: {},
          _meta: { ...MODERN_ENVELOPE, 'openai/session': 'surviving-chatgpt-conversation' },
        },
      },
      undefined,
      false,
      {
        authorization: `Bearer ${tokens.access_token}`,
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'one_read',
      },
    );
    expect(called.status, await called.clone().text()).toBe(200);
    await expect(called.json()).resolves.toMatchObject({ result: { content: [{ type: 'text', text: 'done' }] } });
    expect(sibling.host.mcpSurface.invokeTool).toHaveBeenCalledOnce();
    expect(control.remote.tunnelPort()).toBe(port);
  });
});
