import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import type { SessionToolInvocation } from '@agimon-ai/po-core/sessionMcpContract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createSessionMcpServer } from '@agimon-ai/po-session-mcp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serveHeadlessServer, type HeadlessServer } from '../../src/builders/server/headlessServer';
import { modernMcpRequest } from './modernMcpRequest';

const testPlatform = createNodePlatform();

// Session MCP served through po-core's headless server, the way the CLI composes it.
function host() {
  const listeners = new Set<(frame: Record<string, unknown>) => void>();
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const runtime = {
    exited,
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
    onPresentationFrame(listener: (frame: Record<string, unknown>) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listCommands: () => [],
    availableModels: async () => [],
    availableThinkingLevels: async () => [],
    getSessionStats: async () => ({}),
    agentLocked: () => true,
  } as unknown as HeadlessSessionHost['runtime'];
  return {
    host: {
      runtime,
      host: undefined,
      toolSurface: {
        readSurface: () => ({
          revision: 1,
          tools: [{ name: 'read', label: 'Read', description: 'Read a file', parameters: { type: 'object' } as never }],
          skills: [{ name: 'review', description: 'Review code', uri: 'po://session/session/skills/review' }],
        }),
        invokeTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'done' }] })),
        readSkill: vi.fn(() => '# Review'),
      },
      mcpSurface: {
        readSurface: () => ({
          revision: 1,
          tools: [{ name: 'read', label: 'Read', description: 'Read a file', parameters: { type: 'object' } as never }],
          skills: [{ name: 'review', description: 'Review code', uri: 'po://session/session/skills/review' }],
        }),
        invokeTool: vi.fn(async (_invocation: SessionToolInvocation) => ({
          content: [{ type: 'text' as const, text: 'done' }],
        })),
        readSkill: vi.fn(() => '# Review'),
      },
      preparePackages: async () => undefined,
      activatePackages: async () => undefined,
      canDispatch: () => true,
      onPresentationFrame(listener: (frame: Record<string, unknown>) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      respondToExtensionUi: () => false,
      dispose: vi.fn(async () => undefined),
    } satisfies HeadlessSessionHost,
    runtime,
    exit() {
      resolveExit(0);
    },
    emitFrame(frame: Record<string, unknown>) {
      for (const listener of listeners) listener(frame);
    },
  };
}

const servers: HeadlessServer[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.promises.rm(directory, { recursive: true })));
});

describe('Session MCP through the headless server', () => {
  it('routes host-managed session MCP and public confidential OAuth without the browser token', async () => {
    const first = host();
    const reservedWorktrees = new Map<string, { parentSessionId: string; cwd: string }>();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      sessionReservations: {
        read: (id, parentSessionId) => {
          const reservation = reservedWorktrees.get(id);
          if (reservation?.parentSessionId !== parentSessionId) throw new Error('Reservation is unavailable.');
          return { sessionId: id, cwd: reservation.cwd };
        },
        prepare: async (id, parentSessionId, cwd) => {
          reservedWorktrees.set(id, { parentSessionId, cwd });
          return { sessionId: id, cwd };
        },
        complete: async (id, parentSessionId) => {
          const reservation = reservedWorktrees.get(id);
          if (reservation?.parentSessionId !== parentSessionId) throw new Error('Reservation is unavailable.');
          return { sessionId: id, workspaceId: 'test-workspace', cwd: reservation.cwd };
        },
      },
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: first.host,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const stateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'po-session-mcp-'));
    temporaryDirectories.push(stateDir);
    const conversationHost = host();
    hub.sessionService.registerReservedWorktreeProvisioner!(async ({ reservationId, parentSessionId }) => {
      const reservations = server.sessionReservations!;
      const cwd = path.join(stateDir, reservationId);
      fs.mkdirSync(cwd);
      const prepared = await reservations.prepare(reservationId, parentSessionId, cwd);
      hub.register({
        workspaceId: 'test-workspace',
        id: prepared.sessionId,
        name: 'Conversation',
        cwd: prepared.cwd,
        createdAt: 'now',
        parentSessionId,
        host: conversationHost.host,
      });
      return reservations.complete(reservationId, parentSessionId);
    });
    const conversation = 'chatgpt-conversation';
    let publicOrigin = 'https://remote.example.com';
    let publicOriginRevision = 0;
    const root = '/api/workspaces/test-workspace/sessions/one/mcp';
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'browser-secret',
      sessionMcp: createSessionMcpServer({
        path: testPlatform.path,
        fs: testPlatform.env(stateDir),
        sqlite: testPlatform.sqlite,
        hostCrypto: testPlatform.hostCrypto,
        stateDir,
        publicOrigin: { current: () => publicOrigin, revision: () => publicOriginRevision },
      }),
    });
    servers.push(server);
    const hostHeaders = { 'x-po-token': 'browser-secret' };

    expect((await fetch(`${server.url}${root}/config`)).status).toBe(401);
    const config = await fetch(`${server.url}${root}/config`, { headers: hostHeaders });
    await expect(config.json()).resolves.toMatchObject({
      audience: `${publicOrigin}${root}`,
      authorizationEndpoint: `${publicOrigin}/oauth/authorize`,
      tools: [
        { name: 'read' },
        { name: 'load_extra_tools' },
        { name: 'use_extra_tools' },
        { name: 'session_capabilities' },
      ],
      skills: [{ name: 'review' }],
    });
    expect(
      (
        await fetch(`${server.url}${root}/config`, {
          headers: { authorization: 'Bearer unrelated-application-token', ...hostHeaders },
        })
      ).status,
    ).toBe(200);
    const invalid = await fetch(`${server.url}${root}/clients`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        name: 'ChatGPT',
        redirectUri: 'https://chatgpt.com/connector/oauth/callback',
        tools: ['missing'],
        skills: [],
      }),
    });
    expect(invalid.status).toBe(400);
    const created = await fetch(`${server.url}${root}/clients`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        name: 'ChatGPT',
        redirectUri: 'https://chatgpt.com/connector/oauth/callback',
        scope: 'session',
        routing: 'conversation',
      }),
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const createdClient = (await created.json()) as {
      client: { clientId: string; clientSecret: string; redirectUri: string };
    };
    const listed = (await (await fetch(`${server.url}${root}/clients`, { headers: hostHeaders })).json()) as {
      clients: Record<string, unknown>[];
    };
    expect(listed.clients).toHaveLength(1);
    expect(listed.clients[0]).not.toHaveProperty('clientSecret');

    const verifier = 'v'.repeat(43);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = new URL('/oauth/authorize', server.url);
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('client_id', createdClient.client.clientId);
    authorize.searchParams.set('redirect_uri', createdClient.client.redirectUri);
    authorize.searchParams.set('code_challenge', challenge);
    authorize.searchParams.set('code_challenge_method', 'S256');
    authorize.searchParams.set('resource', `${publicOrigin}${root}`);
    authorize.searchParams.set('scope', 'tool:missing');
    authorize.searchParams.set('state', 'kept');
    const invalidAuthorize = new URL(authorize);
    invalidAuthorize.searchParams.set('response_type', 'token');
    const rejectedAuthorization = await fetch(invalidAuthorize, { redirect: 'manual' });
    const rejectedCallback = new URL(rejectedAuthorization.headers.get('location')!);
    expect(rejectedCallback.searchParams.get('error')).toBe('invalid_request');
    expect(rejectedCallback.searchParams.get('state')).toBe('kept');

    const authorized = await fetch(authorize, { redirect: 'manual' });
    expect(authorized.status).toBe(302);
    const callback = new URL(authorized.headers.get('location')!);
    expect(callback.searchParams.get('state')).toBe('kept');
    const token = await fetch(`${server.url}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: createdClient.client.clientId,
        client_secret: createdClient.client.clientSecret,
        code: callback.searchParams.get('code')!,
        redirect_uri: createdClient.client.redirectUri,
        code_verifier: verifier,
      }),
    });
    expect(token.status).toBe(200);
    const tokens = (await token.json()) as { access_token: string };
    const mcp = await fetch(
      await modernMcpRequest(
        new Request(`${server.url}${root}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokens.access_token}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      ),
    );
    const mcpCatalog = (await mcp.json()) as { result: { tools: { name: string }[] } };
    expect(mcpCatalog.result.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'one_read' })]));
    expect(mcpCatalog.result.tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['one_load_extra_tools', 'one_use_extra_tools']),
    );
    expect(
      (
        await fetch(`${server.url}${root}`, {
          method: 'POST',
          headers: { 'x-po-token': 'browser-secret', 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(401);

    const routed = await fetch(
      await modernMcpRequest(
        new Request(`${server.url}${root}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokens.access_token}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 42,
            method: 'tools/call',
            params: { name: 'one_read', _meta: { 'openai/session': conversation } },
          }),
        }),
      ),
    );
    await expect(routed.json()).resolves.toMatchObject({ result: { content: [{ text: 'done' }] } });
    expect(conversationHost.host.mcpSurface.invokeTool).toHaveBeenCalledOnce();
    expect(first.host.mcpSurface.invokeTool).not.toHaveBeenCalled();

    await hub.closeSession('one');
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'Replacement',
      cwd: '/repo',
      createdAt: 'later',
      host: host().host,
    });
    expect(
      (
        await fetch(
          await modernMcpRequest(
            new Request(`${server.url}${root}`, {
              method: 'POST',
              headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
            }),
          ),
        )
      ).status,
    ).toBe(401);

    publicOrigin = 'https://replacement.example.com';
    const replacedConfig = await fetch(`${server.url}${root}/config`, { headers: hostHeaders });
    expect(replacedConfig.status).toBe(200);
    const replacementListed = (await (
      await fetch(`${server.url}${root}/clients`, { headers: hostHeaders })
    ).json()) as {
      clients: Record<string, unknown>[];
    };
    expect(replacementListed.clients).toHaveLength(0);
    const replacementClient = await fetch(`${server.url}${root}/clients`, {
      method: 'POST',
      headers: hostHeaders,
      body: JSON.stringify({
        name: 'Replacement ChatGPT',
        redirectUri: 'https://chatgpt.com/connector/oauth/replacement',
        scope: 'session',
      }),
    });
    expect(replacementClient.status).toBe(201);
    publicOriginRevision += 1;
    const reenabledClients = await fetch(`${server.url}${root}/clients`, { headers: hostHeaders });
    await expect(reenabledClients.json()).resolves.toEqual({ clients: [] });
    await hub.close();
  });

  it('accepts only host-created API keys and restores them without OAuth after restart', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-key-'));
    temporaryDirectories.push(stateDir);
    const root = '/api/workspaces/test-workspace/sessions/one/mcp';
    const origin = 'https://remote.example.com';
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: host().host,
    });
    const start = () =>
      serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        token: 'browser-secret',
        sessionMcp: createSessionMcpServer({
          path: testPlatform.path,
          fs: testPlatform.env(stateDir),
          sqlite: testPlatform.sqlite,
          hostCrypto: testPlatform.hostCrypto,
          stateDir,
          publicOrigin: { current: () => origin, revision: () => 0 },
        }),
      });
    const first = await start();
    const create = () =>
      fetch(`${first.url}${root}/clients`, {
        method: 'POST',
        headers: { 'x-po-token': 'browser-secret' },
        body: JSON.stringify({ authMethod: 'api_key', scope: 'session', routing: 'conversation' }),
      });
    expect((await fetch(`${first.url}${root}/clients`, { method: 'POST', body: '{}' })).status).toBe(401);
    const created = await create();
    expect(created.status).toBe(201);
    const { client } = (await created.json()) as { client: { clientId: string; clientSecret: string } };
    const rpc = async (url: string, key: string) =>
      fetch(
        await modernMcpRequest(
          new Request(`${url}${root}`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${key}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          }),
        ),
      );
    const listed = await rpc(first.url, client.clientSecret);
    expect(listed.status).toBe(200);
    const catalog = (await listed.json()) as { result: { tools: { name: string }[] } };
    expect(catalog.result.tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['one_read', 'one_load_extra_tools', 'one_use_extra_tools']),
    );
    expect((await rpc(first.url, 'wrong')).status).toBe(401);
    // A malformed id never reaches the MCP routes, which answer before the host token is checked.
    const malformed = `${first.url}/api/workspaces/%ZZ/sessions/one/mcp`;
    expect((await fetch(malformed, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(malformed, { headers: { 'x-po-token': 'browser-secret' } })).status).toBe(400);
    expect((await fetch(`${first.url}/oauth/authorize?client_id=${client.clientId}&redirect_uri=`)).status).toBe(401);
    await first.close();
    const second = await start();
    servers.push(second);
    expect((await rpc(second.url, client.clientSecret)).status).toBe(200);
    expect(
      await fetch(`${second.url}${root}/clients`, { headers: { 'x-po-token': 'browser-secret' } }).then((response) =>
        response.text(),
      ),
    ).not.toContain(client.clientSecret);
    expect(
      (
        await fetch(`${second.url}${root}/clients/${client.clientId}`, {
          method: 'DELETE',
          headers: { 'x-po-token': 'browser-secret' },
        })
      ).status,
    ).toBe(200);
    expect((await rpc(second.url, client.clientSecret)).status).toBe(401);
    await hub.close();
  });

  it('accepts a host-created signed MCP URL and restores it after restart', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-url-'));
    temporaryDirectories.push(stateDir);
    const root = '/api/workspaces/test-workspace/sessions/one/mcp';
    const origin = 'https://remote.example.com';
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: host().host,
    });
    const start = () =>
      serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        token: 'browser-secret',
        sessionMcp: createSessionMcpServer({
          path: testPlatform.path,
          fs: testPlatform.env(stateDir),
          sqlite: testPlatform.sqlite,
          hostCrypto: testPlatform.hostCrypto,
          stateDir,
          publicOrigin: { current: () => origin, revision: () => 0 },
        }),
      });
    const first = await start();
    const created = await fetch(`${first.url}${root}/clients`, {
      method: 'POST',
      headers: { 'x-po-token': 'browser-secret' },
      body: JSON.stringify({ authMethod: 'url_token', scope: 'session' }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      client: { clientId: string; connectionUrl: string; clientSecret?: string };
    };
    expect(body.client.clientSecret).toBeUndefined();
    expect(body.client.connectionUrl.startsWith(`${origin}${root}/`)).toBe(true);

    const signedPath = new URL(body.client.connectionUrl).pathname;
    const rpc = async (url: string, path: string) =>
      fetch(
        await modernMcpRequest(
          new Request(`${url}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          }),
        ),
      );
    const listed = await rpc(first.url, signedPath);
    expect(listed.status).toBe(200);
    const catalog = (await listed.json()) as { result: { tools: { name: string }[] } };
    expect(catalog.result.tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['one_read', 'one_load_extra_tools', 'one_use_extra_tools']),
    );

    const legacy = (path: string, method: string, params?: Record<string, unknown>) =>
      fetch(`${first.url}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
    const initialized = await legacy(signedPath, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'gemini-compatible', version: '1' },
    });
    expect(initialized.status).toBe(200);
    expect(await initialized.text()).toContain('"protocolVersion":"2025-11-25"');
    const legacyListed = await legacy(signedPath, 'tools/list');
    expect(legacyListed.status).toBe(200);
    expect(await legacyListed.text()).toContain('"name":"one_read"');
    const legacyCall = await legacy(signedPath, 'tools/call', { name: 'one_read' });
    expect(legacyCall.status).toBe(200);
    expect(await legacyCall.text()).toContain('"text":"done"');

    const token = signedPath.slice(signedPath.lastIndexOf('/') + 1);
    const [header, payload] = token.split('.');
    const invalidPath = `${root}/${header}.${payload}.${'A'.repeat(43)}`;
    expect((await rpc(first.url, invalidPath)).status).toBe(401);
    expect((await legacy(invalidPath, 'tools/list')).status).toBe(401);

    await first.close();
    const second = await start();
    servers.push(second);
    expect((await rpc(second.url, signedPath)).status).toBe(200);
    expect(
      await fetch(`${second.url}${root}/clients`, { headers: { 'x-po-token': 'browser-secret' } }).then((response) =>
        response.text(),
      ),
    ).not.toContain(token);

    expect(
      (
        await fetch(`${second.url}${root}/clients/${body.client.clientId}`, {
          method: 'DELETE',
          headers: { 'x-po-token': 'browser-secret' },
        })
      ).status,
    ).toBe(200);
    expect((await rpc(second.url, signedPath)).status).toBe(401);
    await hub.close();
  });

  it('restores a verified Session MCP client after a fresh server starts from the same state directory', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-restart-'));
    temporaryDirectories.push(stateDir);
    const root = '/api/workspaces/test-workspace/sessions/one/mcp';
    const origin = 'https://remote.example.com';
    const headers = { 'x-po-token': 'browser-secret' };
    const first = host();
    const firstHub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    firstHub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: first.host,
    });
    const firstServer = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: firstHub,
      port: 0,
      token: 'browser-secret',
      sessionMcp: createSessionMcpServer({
        path: testPlatform.path,
        fs: testPlatform.env(stateDir),
        sqlite: testPlatform.sqlite,
        hostCrypto: testPlatform.hostCrypto,
        stateDir,
        publicOrigin: { current: () => origin, revision: () => 0 },
      }),
    });
    const created = await fetch(`${firstServer.url}${root}/clients`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'ChatGPT',
        redirectUri: 'https://chatgpt.com/connector/oauth/callback',
        scope: 'session',
      }),
    });
    const client = (await created.json()) as {
      client: { clientId: string; clientSecret: string; redirectUri: string };
    };
    const verifier = 'v'.repeat(43);
    const authorize = async (server: HeadlessServer): Promise<string> => {
      const request = new URL('/oauth/authorize', server.url);
      request.searchParams.set('response_type', 'code');
      request.searchParams.set('client_id', client.client.clientId);
      request.searchParams.set('redirect_uri', client.client.redirectUri);
      request.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
      request.searchParams.set('code_challenge_method', 'S256');
      request.searchParams.set('resource', `${origin}${root}`);
      const callback = new URL((await fetch(request, { redirect: 'manual' })).headers.get('location')!);
      const token = await fetch(`${server.url}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: client.client.clientId,
          client_secret: client.client.clientSecret,
          code: callback.searchParams.get('code')!,
          redirect_uri: client.client.redirectUri,
          code_verifier: verifier,
        }),
      });
      return ((await token.json()) as { access_token: string }).access_token;
    };
    const firstToken = await authorize(firstServer);
    const firstMcp = await fetch(
      await modernMcpRequest(
        new Request(`${firstServer.url}${root}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${firstToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      ),
    );
    expect(firstMcp.status).toBe(200);
    await firstServer.close();

    const second = host();
    const secondHub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    secondHub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: second.host,
    });
    const secondServer = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: secondHub,
      port: 0,
      token: 'browser-secret',
      sessionMcp: createSessionMcpServer({
        path: testPlatform.path,
        fs: testPlatform.env(stateDir),
        sqlite: testPlatform.sqlite,
        hostCrypto: testPlatform.hostCrypto,
        stateDir,
        publicOrigin: { current: () => origin, revision: () => 0 },
      }),
    });
    servers.push(secondServer);
    const listed = (await (await fetch(`${secondServer.url}${root}/clients`, { headers })).json()) as {
      clients: Record<string, unknown>[];
    };
    expect(listed.clients).toHaveLength(1);
    expect(listed.clients[0]).toMatchObject({ clientId: client.client.clientId });
    expect(listed.clients[0]).not.toHaveProperty('clientSecret');
    const oldToken = await fetch(`${secondServer.url}${root}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${firstToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(oldToken.status).toBe(401);
    const secondToken = await authorize(secondServer);
    const secondMcp = await fetch(
      await modernMcpRequest(
        new Request(`${secondServer.url}${root}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${secondToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      ),
    );
    expect(secondMcp.status).toBe(200);
  });
});
