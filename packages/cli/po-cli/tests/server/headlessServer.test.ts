import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { PoConfigScopeError } from '@agimon-ai/po-config/config';
import { createClientDeviceRegistry } from '@agimon-ai/po-core/clientDevices';
import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import { PoSessionSetupError } from '@agimon-ai/po-core/headless';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import type {
  PoHubChannel,
  PoHubMediaRegistration,
  PoHubSessionApiRequest,
  PoHubSessionReviveOptions,
  PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import type { PoApi, PoApiSocket } from '@agimon-ai/po-core/packageApi';
import { defineEffectServerPlugin, defineRoot, type PoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { profileOwnerKey, type SessionProfileIdentityOutcome } from '@agimon-ai/po-core/profileIdentity';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { SESSION_FILES_API } from '@agimon-ai/po-core/sessionFilesApi';
import type { SessionToolInvocation } from '@agimon-ai/po-core/sessionMcpContract';
import {
  PoChannelsContract,
  PoHubContract,
  PoSessionContract,
  webSocketLink,
  type ProtocolClient,
  type ProtocolLink as Link,
  type SessionRef,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import { writeContextDetail } from '@agimon-ai/po-core/testing';
import { createFileAccess, readAccessibleFile } from '@agimon-ai/po-core/testing';
import { createNodePlatform, nodeAttachmentFiles, nodeLocalFiles, nodePrivateDocuments } from '@agimon-ai/po-host-node';
import { createPublicOAuthRedirects } from '@agimon-ai/po-remote';
import { createPoProtocolClient as createProtocolClient } from '@agimon-ai/po-transport';
import { poProtocol } from '@agimon-ai/po-transport';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';

import {
  RESTART_WHILE_RUNNING_ERROR,
  serveHeadlessServer,
  type HeadlessServer,
  type HeadlessServerOptions,
} from '../../src/builders/server/headlessServer';
import { createOpeningAdmissions } from '../../src/builders/server/openingAdmission';
import { DormantRecoveryError } from '../../src/dataTypes/dormantRecoveryErrors';

/** A host and workspace plugin whose root mounts `api` through the level's server host until it unwinds. */
function apiPlugin(name: string, api: PoApi): PoEffectServerPlugin {
  const root = defineRoot(
    Effect.gen(function* () {
      const host = yield* PO_SERVER_HOST_CONTRACT;
      const registration = host.registerApi(api);
      yield* Effect.addFinalizer(() => Effect.sync(() => registration.dispose()));
    }),
  );
  const level = { roots: [root], contributions: {} };
  return defineEffectServerPlugin({ name, host: level, workspace: level });
}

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
      preparePackages: async () => {},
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

async function websocketLink(url: string, headers?: Record<string, string>): Promise<Link> {
  const socket = new WebSocket(url, { headers });
  // Link first: ws can emit the server's hello in the same tick as 'open', and the client refuses acks without it.
  const link = webSocketLink(socket as unknown as WebSocketLike);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return link;
}

async function connect(url: string, headers?: Record<string, string>): Promise<ProtocolClient> {
  const client = createProtocolClient({ openLink: () => websocketLink(url, headers) });
  await client.connect();
  return client;
}

const servers: HeadlessServer[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.promises.rm(directory, { recursive: true })));
});

describe('serveHeadlessServer', () => {
  it('closes a socket that went silent and keeps the ones that answer', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const heartbeats: unknown[] = [];
    const server = await serveHeadlessServer({
      protocol: {
        createServer(serverOptions) {
          heartbeats.push(serverOptions.heartbeat);
          // The same wiring on a test clock.
          return poProtocol.createServer({ ...serverOptions, heartbeat: { intervalMs: 100, timeoutMs: 300 } });
        },
      },
      headlessHub: hub,
      port: 0,
    });
    servers.push(server);
    expect(heartbeats).toEqual([{ intervalMs: 15_000, timeoutMs: 45_000 }]);
    const url = `${server.url.replace('http:', 'ws:')}/api/ws`;
    const client = await connect(url);
    onTestFinished(() => client.dispose());
    const responsive = await client.get(PoHubContract, {});
    const silent = new WebSocket(url);
    const received: string[] = [];
    silent.on('message', (data: Buffer) => received.push(data.toString()));
    const closed = new Promise((resolve) => silent.once('close', resolve));
    await new Promise((resolve) => silent.once('open', resolve));
    silent.send('["h",2]');
    await closed;
    expect(received).toContain('["p"]');
    expect(responsive.status).toBe('live');
    expect(client.connected).toBe(true);
    await hub.close();
  });
  it('authenticates inventory reads with the ordinary API gate before federation dispatch', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {} as never,
      readGitStatus: async () => undefined,
    });
    const requestNetwork = vi.fn(async () =>
      Response.json({ hostId: 'home', networkId: 'n', webPlugins: {} }, { headers: { 'cache-control': 'no-store' } }),
    );
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      requestNetwork,
    });
    servers.push(server);
    expect((await fetch(`${server.url}/api/web-plugin-inventory`)).status).toBe(401);
    expect(requestNetwork).not.toHaveBeenCalled();
    const response = await fetch(`${server.url}/api/web-plugin-inventory`, { headers: { 'x-po-token': 'secret' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(requestNetwork).toHaveBeenCalledOnce();
  });

  it.each(['/api/network/probe', '/api/networks/home/network/probe'])(
    'writes the network adapter response for %s',
    async (pathname) => {
      const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
      const requestNetwork = vi.fn(async () => Response.json({ error: 'Remote unavailable' }, { status: 503 }));
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        token: 'secret',
        requestNetwork,
      });
      servers.push(server);
      const response = await fetch(`${server.url}${pathname}`);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Remote unavailable' });
      expect(requestNetwork).toHaveBeenCalledOnce();
    },
  );
  it('authenticates registry observations and requires CSRF for durable offline renames', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {} as never,
      readGitStatus: async () => undefined,
    });
    const registry = createClientDeviceRegistry({ load: async () => [], save: async () => undefined });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      clientDevices: registry,
    });
    servers.push(server);
    const metadata = encodePoClientMetadata({
      version: 1,
      deviceId: 'device-a',
      clientKind: 'web',
      deviceName: 'Phone',
      nameUpdatedAt: 1,
    });
    const endpoint = `${server.url}/api/client-devices`;
    expect((await fetch(endpoint, { headers: { [PO_CLIENT_METADATA_HEADER]: metadata } })).status).toBe(401);
    expect(await registry.list()).toEqual([]);
    const headers = { 'x-po-token': 'secret', [PO_CLIENT_METADATA_HEADER]: metadata };
    expect(((await (await fetch(endpoint, { headers })).json()) as { devices: unknown[] }).devices).toHaveLength(1);
    const rename = { method: 'PATCH', body: JSON.stringify({ deviceName: 'Kitchen' }) };
    expect((await fetch(`${endpoint}/device-a`, { ...rename, headers: { 'x-po-token': 'secret' } })).status).toBe(403);
    expect(
      (
        await fetch(`${endpoint}/device-a`, {
          ...rename,
          headers: { 'x-po-token': 'secret', 'x-po-csrf': '1', origin: 'https://evil.invalid' },
        })
      ).status,
    ).toBe(403);
    const localHeaders = { 'x-po-token': 'secret', 'x-po-csrf': '1', origin: new URL(server.url).origin };
    const invalid = await fetch(`${endpoint}/device-a`, { ...rename, body: 'null', headers: localHeaders });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'Invalid client device name.' });
    const missing = await fetch(`${endpoint}/unknown`, { ...rename, headers: localHeaders });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Device not found.' });
    const response = await fetch(`${endpoint}/device-a`, {
      ...rename,
      headers: { 'x-po-token': 'secret', 'x-po-csrf': '1' },
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { device: { deviceName: string } }).device.deviceName).toBe('Kitchen');
  });
  it('serves Session MCP through the injected server and closes it with the listener', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {} as never,
      readGitStatus: async () => undefined,
    });
    const handled: string[] = [];
    const close = vi.fn(async () => undefined);
    const start = vi.fn(async () => ({
      handlePublic: async (request: Request) => {
        handled.push(`public ${new URL(request.url).pathname}`);
        return Response.json({ public: true });
      },
      handleHost: async (request: Request) => {
        handled.push(`host ${new URL(request.url).pathname}`);
        return Response.json({ host: true });
      },
      reservations: {} as never,
      closeSessionBinding: async () => undefined,
      close,
    }));
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      sessionMcp: {
        isPublicRoute: (method, pathname) => method === 'POST' && pathname === '/public-mcp',
        isHostRoute: (pathname) => pathname === '/api/host-mcp',
        isPhoneRoute: () => false,
        start,
      },
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ headlessHub: hub }));
    expect(await (await fetch(`${server.url}/public-mcp`, { method: 'POST' })).json()).toEqual({ public: true });
    expect((await fetch(`${server.url}/api/host-mcp`)).status).toBe(401);
    const host = await fetch(`${server.url}/api/host-mcp`, { headers: { 'x-po-token': 'secret' } });
    expect(await host.json()).toEqual({ host: true });
    expect(handled).toEqual(['public /public-mcp', 'host /api/host-mcp']);
    await server.close();
    expect(close).toHaveBeenCalledOnce();
  });
  it('resolves voice registration only through a current socket and ignores forged HTTP actor headers', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    hub.registerWorkspace({ id: 'w', root: '/repo' });
    hub.register({ id: 'one', name: 'One', workspaceId: 'w', cwd: '/repo', createdAt: 'now', host: host().host });
    const metadata = {
      version: 1,
      deviceId: 'device-a',
      instanceId: 'instance-a',
      clientKind: 'web',
      deviceName: 'Phone',
      nameUpdatedAt: 1,
    } as const;
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      originHostId: 'host-1',
    });
    servers.push(server);
    vi.spyOn(hub, 'requestApi').mockImplementation(async (_scope, _feature, request, transport) => {
      expect(request.headers.has('x-po-voice-actor')).toBe(false);
      expect(transport).not.toHaveProperty('voiceAuthority');
      const registration = transport?.resolveMediaRegistration?.(metadata, _feature === 'modes');
      expect(transport?.resolveMediaRegistration?.({ ...metadata, instanceId: 'different' })).toBeUndefined();
      return Response.json(registration ?? null);
    });
    const lookup = async (scope = '/api') =>
      (
        await fetch(server.url + scope + '/plugins/voice-media/client/status', {
          headers: { 'x-po-token': 'secret', 'x-po-voice-actor': '{"kind":"host"}' },
        })
      ).json() as Promise<PoHubMediaRegistration | null>;
    expect(await lookup()).toBeNull();
    const client = await connect(
      server.url.replace('http:', 'ws:') + '/api/ws?token=secret&poClient=' + encodePoClientMetadata(metadata),
    );
    try {
      const registered = await lookup();
      expect(registered).toMatchObject({
        originHostId: 'host-1',
        logicalDeviceId: 'device-a',
        instanceId: 'instance-a',
      });
      // Each scope owns its registration even when the socket is shared.
      const sessionRegistration = await lookup('/api/workspaces/w/sessions/one');
      if (!registered || !sessionRegistration) throw new Error('Missing voice registration');
      expect(sessionRegistration.hubConnectionId).toBe(registered.hubConnectionId);
      expect(sessionRegistration.registrationGeneration).toBeGreaterThan(registered.registrationGeneration);
      for (const path of ['action', 'pick']) {
        const response = await fetch(server.url + '/api/workspaces/w/sessions/one/plugins/modes/' + path, {
          method: 'POST',
          headers: { 'x-po-token': 'secret', 'x-po-csrf': '1' },
        });
        expect(await response.json()).toEqual(sessionRegistration);
      }
      expect(await lookup()).toEqual(registered);
    } finally {
      client.dispose();
    }
    await vi.waitFor(async () => expect(await lookup()).toBeNull());
    expect(await lookup('/api/workspaces/w/sessions/one')).toBeNull();
  });

  it('forwards authenticated /api/remote calls to the host remote API without the caller credentials', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {} as never,
      readGitStatus: async () => undefined,
    });
    const seen: { scope: unknown; feature: string; request: Request; body: string }[] = [];
    vi.spyOn(hub, 'requestApi').mockImplementation(async (scope, feature, request) => {
      seen.push({ scope, feature, request, body: await request.text() });
      return Response.json({ forwarded: true });
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    expect((await fetch(`${server.url}/api/remote/codes`, { method: 'POST' })).status).toBe(401);
    expect(seen).toEqual([]);
    const response = await fetch(`${server.url}/api/remote/codes?label=phone`, {
      method: 'POST',
      headers: {
        'x-po-token': 'secret',
        'x-po-csrf': '1',
        authorization: 'Bearer leaked',
        'x-custom': 'kept',
        'x-po-voice-actor': '{"kind":"host"}',
      },
      body: '{"a":1}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ forwarded: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.scope).toEqual({ scope: 'host' });
    expect(seen[0]!.feature).toBe('remote');
    expect(seen[0]!.request.url).toBe('http://po.local/codes?label=phone');
    expect(seen[0]!.request.method).toBe('POST');
    expect(seen[0]!.request.headers.get('authorization')).toBeNull();
    expect(seen[0]!.request.headers.get('x-po-token')).toBeNull();
    expect(seen[0]!.request.headers.get('x-custom')).toBe('kept');
    expect(seen[0]!.request.headers.get('x-po-voice-actor')).toBeNull();
    expect(seen[0]!.body).toBe('{"a":1}');
  });
  it('finishes closing the listener when the registry flush fails, then reports the failure', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {} as never,
      readGitStatus: async () => undefined,
    });
    const registry = createClientDeviceRegistry({ load: async () => [], save: async () => undefined });
    const failing = {
      ...registry,
      flush: async () => {
        throw new Error('disk full');
      },
    };
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      clientDevices: failing,
    });
    await expect(server.close()).rejects.toThrow('disk full');
    await expect(fetch(`${server.url}/api/client-devices`)).rejects.toThrow();
  });
  it('closes the listener when Session MCP and the registry both fail, and shares one close result', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {} as never,
      readGitStatus: async () => undefined,
    });
    const registry = createClientDeviceRegistry({ load: async () => [], save: async () => undefined });
    const flush = vi.fn(async () => {
      throw new Error('disk full');
    });
    const mcpClose = vi.fn(async () => {
      throw new Error('mcp stuck');
    });
    const sessionMcp = {
      isPublicRoute: () => false,
      isHostRoute: () => false,
      isPhoneRoute: () => false,
      start: async () => ({
        handlePublic: async () => undefined,
        handleHost: async () => undefined,
        reservations: {} as never,
        closeSessionBinding: async () => undefined,
        close: mcpClose,
      }),
    };
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      clientDevices: { ...registry, flush },
      sessionMcp,
    });
    const first = server.close();
    const second = server.close();
    expect(second).toBe(first);
    await expect(first).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: 'mcp stuck' }), expect.objectContaining({ message: 'disk full' })],
    });
    await expect(fetch(`${server.url}/api/client-devices`)).rejects.toThrow();
    expect(mcpClose).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });
  it('mounts composed identity before attach authorization, without admitting adjacent routes', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {} as never,
      readGitStatus: async () => undefined,
    });
    const fetchIdentity = vi.fn(async (request: Request) => Response.json({ path: new URL(request.url).pathname }));
    vi.spyOn(hub, 'publicApi').mockImplementation((basePath) =>
      basePath === 'auth' || basePath === 'networks' || basePath === 'account'
        ? {
            routes: { paths: ['/'], authenticate: () => true },
            handler: { fetch: fetchIdentity, close() {} },
          }
        : undefined,
    );
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    expect(await (await fetch(`${server.url}/api/auth/jwks`)).json()).toEqual({ path: '/api/auth/jwks' });
    // Identity keys its limits on the socket peer, so a value the caller sent is replaced.
    await fetch(`${server.url}/api/auth/jwks`, { headers: { 'x-po-api-peer-address': '203.0.113.9' } });
    expect(fetchIdentity.mock.lastCall?.[0].headers.get('x-po-api-peer-address')).toMatch(
      /^(?:::ffff:)?127\.0\.0\.1$|^::1$/,
    );
    // The identity home's own network routes link a computer to an account, so they reach it too.
    for (const route of ['/api/networks/own-hub-link', '/api/networks/n1/hosts', '/api/networks/n1/roster'])
      expect(await (await fetch(`${server.url}${route}`, { method: 'POST' })).json()).toEqual({ path: route });
    // So do a member's own settings, which the identity home keeps.
    expect(await (await fetch(`${server.url}/api/account/settings?org=n1`)).json()).toEqual({
      path: '/api/account/settings',
    });
    for (const route of [
      '/api/auth',
      '/api/authentic/jwks',
      '/api/workspaces',
      '/anything',
      '/api/networks',
      '/api/account',
      '/api/accounts/settings',
      '/api/networks/n1/network/coordinator.vote',
      '/api/networks/n1/relay',
    ])
      expect((await fetch(`${server.url}${route}`)).status).toBe(401);
    vi.mocked(hub.publicApi).mockReturnValue(undefined);
    expect((await fetch(`${server.url}/api/auth/jwks`)).status).toBe(401);
    expect((await fetch(`${server.url}/api/networks/own-hub-link`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${server.url}/api/account/settings?org=n1`)).status).toBe(401);
    const contained = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      publicRoutes: false,
    });
    servers.push(contained);
    expect((await fetch(`${contained.url}/api/auth/jwks`)).status).toBe(401);
  });

  it('cleans output only on explicit Remove after stop, retaining a dormant cleanup retry on failure', async () => {
    const steps: string[] = [];
    const closeSession = vi.fn(async () => {
      steps.push('stopped');
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      readGitStatus: async () => undefined,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      cwd: '/repo',
      onNotice: vi.fn(),
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: host().host,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'two',
      name: 'Two',
      cwd: '/repo',
      createdAt: 'now',
      host: host().host,
    });
    let records = [{ sessionId: 'one', workspaceId: 'test-workspace', cwd: '/repo', name: 'One', createdAt: 'now' }];
    let failCleanup = true;
    const removeFiles = vi.fn(async (id: string) => {
      expect(steps).toContain('stopped');
      steps.push('cleanup');
      if (failCleanup) throw new Error('Output is busy.');
      records = records.filter((record) => record.sessionId !== id);
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
      removeSessionFiles: removeFiles,
      removeDormantSession: (record) => removeFiles(record.sessionId),
    });
    servers.push(server);
    const url = `${server.url}/api/workspaces/test-workspace/sessions/one`;
    hub.setSessionPendingApprovals?.('one', 2);
    const failed = await fetch(url, { method: 'DELETE' });
    expect(failed.status).toBe(500);
    expect(closeSession).toHaveBeenCalledWith('one', { keepDormant: true });
    expect(steps).toEqual(['stopped', 'cleanup']);
    expect(records.map((record) => record.sessionId)).toEqual(['one']);
    expect(hub.sessionPendingApprovalCount?.('one')).toBe(2);
    failCleanup = false;
    expect((await fetch(`${url}/history`, { method: 'DELETE' })).status).toBe(404);
    expect(removeFiles).toHaveBeenCalledTimes(1);
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(200);
    expect(records).toEqual([]);
    expect(hub.sessionPendingApprovalCount?.('one')).toBeUndefined();
    expect(removeFiles).toHaveBeenCalledTimes(2);
    await hub.closeSession('two', { keepDormant: true });
    await hub.close();
    expect(removeFiles).toHaveBeenCalledTimes(2);
  });

  it('hides a live session from the dormant list and refuses revive while Remove runs', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      cwd: '/repo',
      onNotice: vi.fn(),
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: host().host,
    });
    let records = [{ sessionId: 'one', workspaceId: 'test-workspace', cwd: '/repo', name: 'One', createdAt: 'now' }];
    let cleanupStarted!: () => void;
    const started = new Promise<void>((resolve) => (cleanupStarted = resolve));
    let finishCleanup!: (error?: Error) => void;
    const removeFiles = vi.fn(
      (id: string) =>
        new Promise<void>((resolve, reject) => {
          cleanupStarted();
          finishCleanup = (error) => {
            if (error) return reject(error);
            records = records.filter((record) => record.sessionId !== id);
            resolve();
          };
        }),
    );
    const reviveSession = vi.fn(async () => undefined);
    const events: string[] = [];
    hub.onEvent((event) => {
      if (event.kind === 'dormant_changed') events.push(event.sessionId);
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
      removeSessionFiles: removeFiles,
      removeDormantSession: (record) => removeFiles(record.sessionId),
      reviveSession,
    });
    servers.push(server);
    const url = `${server.url}/api/workspaces/test-workspace/sessions/one`;

    // Failed cleanup: hidden while it runs, listed again afterwards so the person can retry.
    const failing = fetch(url, { method: 'DELETE' });
    await started;
    expect((await fetch(`${url}/revive`, { method: 'POST' })).status).toBe(404);
    expect(reviveSession).not.toHaveBeenCalled();
    finishCleanup(new Error('Output is busy.'));
    expect((await failing).status).toBe(500);
    expect(events).toEqual(['one']);

    // Successful cleanup: a revive racing it never reaches the host.
    const removing = fetch(url, { method: 'DELETE' });
    await vi.waitFor(() => expect(removeFiles).toHaveBeenCalledTimes(2));
    expect((await fetch(`${url}/revive`, { method: 'POST' })).status).toBe(404);
    finishCleanup();
    expect((await removing).status).toBe(200);
    expect(reviveSession).not.toHaveBeenCalled();
    expect(records).toEqual([]);
    await hub.close();
  });
  it('never cleans output after a failed live stop, including a later dormant Remove retry', async () => {
    const closeSession = vi.fn(async () => {
      throw new Error('Runtime did not stop.');
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      readGitStatus: async () => undefined,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      cwd: '/repo',
      onNotice: vi.fn(),
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: host().host,
    });
    const cleanup = vi.fn(async () => undefined);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => [
        { sessionId: 'one', workspaceId: 'test-workspace', cwd: '/repo', name: 'One', createdAt: 'now' },
      ],
      removeSessionFiles: cleanup,
      removeDormantSession: () => cleanup(),
    });
    servers.push(server);
    const url = `${server.url}/api/workspaces/test-workspace/sessions/one`;
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(500);
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(500);
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace?removeSessions=true`, { method: 'DELETE' })).status,
    ).toBe(500);
    expect(hub.workspaces().some((workspace) => workspace.id === 'test-workspace')).toBe(true);
    expect(cleanup).not.toHaveBeenCalled();
    expect(closeSession).toHaveBeenCalledTimes(1);
    await hub.close();
  });

  it('announces permanent deletion over DELETE only after cleanup succeeded', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      cwd: '/repo',
      onNotice: vi.fn(),
    });
    for (const id of ['one', 'two'])
      hub.register({
        workspaceId: 'test-workspace',
        id,
        name: id,
        cwd: '/repo',
        createdAt: 'now',
        host: host().host,
      });
    const events: string[] = [];
    hub.registerChannel({
      frameType: 'lifecycle',
      start: () => ({
        payloadFor: () => undefined,
        sessionPermanentlyDeleted: (id) => events.push(`session:${id}`),
        workspaceDeleted: (id) => events.push(`workspace:${id}`),
        close: vi.fn(),
      }),
    });
    let failing = true;
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      // A failed live cleanup leaves the session dormant, and the retry removes that record.
      dormantSessions: () =>
        failing || events.includes('session:one')
          ? []
          : [{ sessionId: 'one', workspaceId: 'test-workspace', cwd: '/repo', name: 'one', createdAt: 'now' }],
      removeSessionFiles: async () => {
        if (failing) throw new Error('disk');
      },
      removeDormantSession: async () => undefined,
    });
    servers.push(server);
    const base = `${server.url}/api/workspaces/test-workspace`;
    expect((await fetch(`${base}/sessions/one`, { method: 'DELETE' })).status).toBe(500);
    expect(events).toEqual([]);
    failing = false;
    expect((await fetch(`${base}/sessions/one`, { method: 'DELETE' })).status).toBeLessThan(300);
    expect(events).toEqual(['session:one']);
    expect((await fetch(`${base}?removeSessions=true`, { method: 'DELETE' })).status).toBe(200);
    expect(events).toEqual(['session:one', 'session:two', 'workspace:test-workspace']);
    await hub.close();
  });

  it('carries background ownership in HTTP and unsubscribed protocol summaries across reconnects', async () => {
    let publish!: (active: boolean | null) => void;
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: {
        ...host().host,
        onBackgroundWork(listener) {
          publish = listener;
          listener(true);
          return () => undefined;
        },
      },
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const httpSummary = async () => {
      const response = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one`);
      return response.json();
    };
    expect(await httpSummary()).toMatchObject({ backgroundWorkActive: true });
    const socketUrl = `${server.url.replace('http:', 'ws:')}/api/ws`;
    const client = await connect(socketUrl);
    const hubRef = await client.get(PoHubContract, {});
    try {
      expect(hubRef.sessions.value.one).toMatchObject({ id: 'one', backgroundWorkActive: true });
      // No session subscription: the hub's session rows must be sufficient for the rail.
      for (const backgroundWorkActive of [false, true, null]) {
        publish(backgroundWorkActive);
        // null (not reported) leaves the field out of the protocol row.
        await vi.waitFor(() =>
          expect(hubRef.sessions.value.one?.backgroundWorkActive).toBe(backgroundWorkActive ?? undefined),
        );
        expect(await httpSummary()).toMatchObject({ backgroundWorkActive });
      }
    } finally {
      hubRef.release();
      client.dispose();
    }
    publish(false);
    const reconnected = await connect(socketUrl);
    const rebound = await reconnected.get(PoHubContract, {});
    try {
      expect(rebound.sessions.value.one).toMatchObject({ backgroundWorkActive: false });
    } finally {
      rebound.release();
      reconnected.dispose();
      await hub.close();
    }
  });

  it('carries a workspace sandbox in the protocol workspace rows', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.registerWorkspace({ id: 'boxed', root: '/boxed', available: false, sandbox: 'container' });
    hub.registerWorkspace({ id: 'local', root: '/local', available: false });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws`);
    const hubRef = await client.get(PoHubContract, {});
    try {
      expect(hubRef.workspaces.value).toEqual({
        boxed: { id: 'boxed', root: '/boxed', available: false, sandbox: 'container' },
        local: { id: 'local', root: '/local', available: false },
      });
    } finally {
      hubRef.release();
      client.dispose();
      await hub.close();
    }
  });

  it('blocks an already-attached browser after Desktop claims the session while allowing the owning native connection', async () => {
    const first = host();
    const owned = new Set<string>();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      computerUse: {
        available: true,
        enabled: true,
        request: vi.fn(),
        authorize: (headers) => headers.get('x-po-desktop') === 'native-proof',
        ownsSession: (id) => owned.has(id),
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
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const socketUrl = `${server.url.replace('http:', 'ws:')}/api/ws`;
    const browser = await connect(socketUrl);
    const native = await connect(socketUrl, { 'x-po-desktop': 'native-proof' });
    const bindings: SessionRef[] = [];
    try {
      const invoke = vi.spyOn(hub, 'invokePlugin').mockResolvedValue(null);
      for (const client of [browser, native]) {
        const ref = await client.get(PoHubContract, {});
        await ref.invoke({ mount: { scope: 'host' }, service: 'test', method: 'read', input: {} });
      }
      expect(invoke.mock.calls.map((args) => args[2]?.interactiveChannel)).toEqual([undefined, 'web']);
      for (const client of [browser, native]) bindings.push(await client.get(PoSessionContract, { sessionId: 'one' }));
      await bindings[0]!.prompt({ text: 'before-grant', waitFor: 'accepted' });
      owned.add('one');
      await expect(bindings[0]!.prompt({ text: 'browser-after-grant', waitFor: 'accepted' })).rejects.toThrow();
      await bindings[1]!.prompt({ text: 'native-after-grant', waitFor: 'accepted' });
      expect(vi.mocked(first.runtime.submitPrompt).mock.calls.map(([text]) => text)).not.toContain(
        'browser-after-grant',
      );
      expect(first.runtime.submitPrompt).toHaveBeenCalledWith('native-after-grant', undefined, 'steer', undefined, {
        kind: 'host',
      });
      const sessionUrl = `${server.url}/api/workspaces/test-workspace/sessions/one`;
      expect((await fetch(sessionUrl)).status).toBe(404);
      expect((await fetch(sessionUrl, { headers: { 'x-po-desktop': 'forged' } })).status).toBe(404);
      expect((await fetch(sessionUrl, { headers: { 'x-po-desktop': 'native-proof' } })).status).toBe(200);
      expect((await fetch(`${sessionUrl}/mcp/config`)).status).toBe(404);
      const workspaceRemoval = await fetch(`${server.url}/api/workspaces/test-workspace?removeSessions=true`, {
        method: 'DELETE',
      });
      expect(workspaceRemoval.status).toBe(409);
      expect(await workspaceRemoval.json()).toEqual({
        error: 'Workspace contains a session managed by another Desktop instance.',
      });
      expect(hub.session('one')).toBeDefined();
      bindings[0]!.release();
      await expect(browser.get(PoSessionContract, { sessionId: 'one' })).rejects.toThrow();
    } finally {
      for (const binding of bindings) binding.release();
      browser.dispose();
      native.dispose();
      await hub.close();
    }
  });

  it('lets the host owner stop an approval-origin session without a pin, and withholds the flag elsewhere', async () => {
    const first = host();
    const second = host();
    const receive = vi.fn();
    const channel: PoHubChannel = {
      frameType: 'computer_use',
      receive: (scope, payload, connection) => receive(scope.sessionId, payload, connection),
      start: () => ({ payloadFor: () => ({ ready: true }), close: () => undefined }),
    };
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      computerUse: {
        available: true,
        request: vi.fn(),
        ownsSession: () => false,
        approvalOf: (id) => (id === 'one' ? 'approval-1' : undefined),
      },
    });
    for (const [id, session] of [
      ['one', first],
      ['two', second],
    ] as const)
      hub.register({ workspaceId: 'test-workspace', id, name: id, cwd: '/repo', createdAt: 'now', host: session.host });
    hub.registerChannel(channel);
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    const url = `${server.url.replace('http:', 'ws:')}/api/ws`;
    const owner = await connect(url, { authorization: 'Bearer secret' });
    const refs: Array<{ release(): void }> = [];
    try {
      // No Desktop pin: the ordinary session channel stays attached for the host owner.
      const one = await owner.get(PoChannelsContract, { sessionId: 'one' });
      const two = await owner.get(PoChannelsContract, { sessionId: 'two' });
      refs.push(one, two);
      await one.receive({ type: 'computer_use', payload: { action: 'stop' } });
      await two.receive({ type: 'computer_use', payload: { action: 'stop' } });
      expect(receive).toHaveBeenCalledTimes(2);
      expect(receive).toHaveBeenNthCalledWith(
        1,
        'one',
        { action: 'stop' },
        expect.objectContaining({ computerUseAuthorized: true }),
      );
      // A session with no approval claim never gets the flag.
      expect(receive.mock.calls[1]![0]).toBe('two');
      expect(receive.mock.calls[1]![2]).not.toHaveProperty('computerUseAuthorized');
    } finally {
      for (const ref of refs) ref.release();
      owner.dispose();
      await hub.close();
    }
  });

  it('keeps native-only activation routes closed on a pinned session and permits only independent recording reads', async () => {
    const first = host();
    const isOwner = (headers: Headers) => headers.get('x-po-api-caller-device-id') === 'paired-owner';
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      computerUse: {
        available: true,
        request: vi.fn(),
        ownsSession: (id) => id === 'one',
        authorizeSession: () => false,
        authorizePending: (_id, headers) => isOwner(headers),
        authorizeRecording: (_id, headers) => headers.get('x-po-api-caller-device-id') === 'reader',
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
    const dispatch = vi.spyOn(hub, 'requestApi').mockImplementation(async () => Response.json({ ok: true }));
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'hub-secret',
    });
    servers.push(server);
    const root = `${server.url}/api/workspaces/test-workspace/sessions/one`;
    const headers = { authorization: 'Bearer hub-secret', 'x-po-api-caller-device-id': 'paired-owner' };
    try {
      const activation = `${root}/plugins/computer-use/activate`;
      for (const method of ['GET', 'POST', 'DELETE']) {
        expect((await fetch(activation, { headers, method })).status).toBe(404);
      }
      expect((await fetch(root, { headers })).status).toBe(404);
      expect((await fetch(`${root}/plugins/computer-use/agent/observe`, { headers, method: 'POST' })).status).toBe(404);
      expect((await fetch(`${root}/mcp/config`, { headers })).status).toBe(404);
      expect((await fetch(activation, { headers: { ...headers, 'x-po-api-caller-device-id': 'other' } })).status).toBe(
        404,
      );
      expect((await fetch(activation, { headers: { 'x-po-api-caller-device-id': 'paired-owner' } })).status).toBe(404);
      const readerHeaders = { ...headers, 'x-po-api-caller-device-id': 'reader' };
      expect((await fetch(activation, { headers: readerHeaders })).status).toBe(404);
      expect((await fetch(`${root}/plugins/computer-use/artifact`, { headers: readerHeaders })).status).toBe(200);
      expect((await fetch(activation, { headers: readerHeaders, method: 'DELETE' })).status).toBe(404);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      dispatch.mockRestore();
      await hub.close();
    }
  });

  it('closes active Pi clients before waiting for the HTTP server', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws`);

    await server.close();
    client.dispose();
  });

  it('forwards session files to the session host, which serves them only from open folders', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-file-'));
    temporaryDirectories.push(root);
    const cwd = path.join(root, 'repo');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, 'README.md'), '# Local README');
    fs.writeFileSync(path.join(root, 'secret.md'), 'outside');
    fs.symlinkSync(path.join(root, 'secret.md'), path.join(cwd, 'linked.md'));
    fs.writeFileSync(path.join(cwd, 'large.bin'), '');
    fs.truncateSync(path.join(cwd, 'large.bin'), 25 * 1024 * 1024 + 1);
    // A temp folder an extension opened, beside the session folder.
    const opened = path.join(root, 'temp');
    fs.mkdirSync(opened);
    fs.writeFileSync(path.join(opened, 'sunset.png'), 'png');
    const hostPath = createNodePlatform().path!;
    const fileAccess = createFileAccess(hostPath);
    fileAccess.register(cwd);
    const closeTemp = fileAccess.register(opened);

    // The session host's side: its own reader over its own open folders.
    const requestSessionApi = vi.fn(async (scope: PoHubSessionScope, request: PoHubSessionApiRequest) => {
      expect(request.basePath).toBe(SESSION_FILES_API);
      const headers = new Headers(request.headers);
      return readAccessibleFile({
        hostPath,
        roots: fileAccess.roots(),
        cwd: scope.cwd,
        localFiles: nodeLocalFiles,
        path: new URL(`http://po.local${request.path}`).searchParams.get('path'),
        ...(headers.get('range') === null ? {} : { range: headers.get('range')! }),
        ...(headers.get('if-match') === null ? {} : { expectedVersion: headers.get('if-match')! }),
      });
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      requestSessionApi,
    });
    hub.register({ workspaceId: 'test-workspace', id: 'one', name: 'One', cwd, createdAt: 'now', host: host().host });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    const file = (relativePath: string, headers: Record<string, string> = {}) =>
      fetch(`${server.url}/api/workspaces/test-workspace/sessions/one/file?path=${encodeURIComponent(relativePath)}`, {
        headers: { 'x-po-token': 'secret', ...headers },
      });

    const partial = await file('README.md', { Range: 'bytes=2-6' });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 2-6/14');
    expect(await partial.text()).toBe('Local');
    const version = partial.headers.get('etag')!;
    expect((await file('README.md', { Range: 'bytes=0-0', 'If-Match': version })).status).toBe(206);
    expect((await file('README.md', { Range: 'bytes=0-0', 'If-Match': '"old"' })).status).toBe(412);
    for (const range of ['bytes=99-100', 'bytes=4-2', 'bytes=0-1,3-4', 'invalid', 'bytes=-0'])
      expect((await file('README.md', { Range: range })).status).toBe(416);
    fs.writeFileSync(path.join(cwd, 'empty.bin'), '');
    expect((await file('empty.bin', { Range: 'bytes=0-0' })).headers.get('content-range')).toBe('bytes */0');
    const exportBytes = Buffer.alloc(6 * 1024 * 1024 + 7, 93);
    fs.writeFileSync(path.join(cwd, 'export.bin'), exportBytes);
    let exportVersion: string | undefined;
    let written = 0;
    while (written < exportBytes.length) {
      const end = Math.min(written + 1024 * 1024, exportBytes.length) - 1;
      const chunk = await file('export.bin', {
        Range: `bytes=${written}-${end}`,
        ...(exportVersion ? { 'If-Match': exportVersion } : {}),
      });
      expect(chunk.status).toBe(206);
      expect(chunk.headers.get('content-range')).toBe(`bytes ${written}-${end}/${exportBytes.length}`);
      exportVersion ??= chunk.headers.get('etag')!;
      const bytes = Buffer.from(await chunk.arrayBuffer());
      expect(bytes.equals(exportBytes.subarray(written, end + 1))).toBe(true);
      written += bytes.length;
    }
    expect(written).toBe(exportBytes.length);
    expect((await file('README.md')).status).toBe(200);
    expect(await (await file('README.md')).text()).toBe('# Local README');
    expect(await (await file(path.join(cwd, 'README.md'))).text()).toBe('# Local README');
    expect((await file(path.join(fs.realpathSync(cwd), 'README.md'))).status).toBe(200);
    expect((await file(path.join(root, 'secret.md'))).status).toBe(403);
    expect((await file(path.join(cwd, 'linked.md'))).status).toBe(403);
    expect((await file('')).status).toBe(400);
    expect((await file('README.md\0')).status).toBe(400);
    expect((await file('../secret.md')).status).toBe(403);
    expect((await file('linked.md')).status).toBe(403);
    expect((await file('missing.md')).status).toBe(404);
    expect((await file('large.bin')).status).toBe(413);
    expect(await (await file(path.join(opened, 'sunset.png'))).text()).toBe('png');
    closeTemp();
    expect((await file(path.join(opened, 'sunset.png'))).status).toBe(403);
    expect((await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one/file?path=README.md`)).status).toBe(
      401,
    );
    await hub.close();
  });

  it('stores composer attachments privately for the session, up to the request body cap', async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-attachments-'));
    temporaryDirectories.push(agentDir);
    // The ambient environment points elsewhere: the route must store under the environment the host passed in.
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(agentDir, 'ambient'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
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
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      environment: { PI_CODING_AGENT_DIR: agentDir },
      attachmentFiles: nodeAttachmentFiles,
    });
    servers.push(server);
    const upload = (name: string, body: Uint8Array, token = 'secret') =>
      fetch(`${server.url}/api/workspaces/test-workspace/sessions/one/attachments?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'x-po-token': token, 'content-type': 'application/pdf' },
        body: new Uint8Array(body),
      });

    const created = await upload('../brief.pdf', Buffer.from('%PDF-1.7'));
    expect(created.status).toBe(201);
    const stored = (await created.json()) as { path: string; name: string; size: number; mimeType: string };
    expect(stored).toMatchObject({ name: 'brief.pdf', size: 8, mimeType: 'application/pdf' });
    expect(path.relative(path.join(agentDir, 'po-attachments', 'one'), stored.path).split(path.sep)).toHaveLength(2);
    expect(fs.readFileSync(stored.path, 'utf8')).toBe('%PDF-1.7');

    const tooLarge = await upload('big.bin', Buffer.alloc(8 * 1024 * 1024 + 1));
    expect(tooLarge.status).toBe(413);
    expect((await upload('brief.pdf', Buffer.from('x'), 'wrong')).status).toBe(401);
    expect(
      (
        await fetch(`${server.url}/api/workspaces/test-workspace/sessions/missing/attachments?name=a.pdf`, {
          method: 'POST',
          headers: { 'x-po-token': 'secret' },
          body: 'x',
        })
      ).status,
    ).toBe(404);
    expect(fs.readdirSync(path.join(agentDir, 'po-attachments', 'one'))).toHaveLength(1);
    const read = (requested: string, headers: Record<string, string> = {}) =>
      fetch(
        `${server.url}/api/workspaces/test-workspace/sessions/one/attachments?path=${encodeURIComponent(requested)}`,
        {
          headers: { 'x-po-token': 'secret', ...headers },
        },
      );
    const whole = await read(stored.path);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('application/pdf');
    expect(whole.headers.get('cache-control')).toBe('private, no-store');
    expect(whole.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await whole.text()).toBe('%PDF-1.7');
    const ranged = await read(stored.path, { range: 'bytes=0-3' });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe('bytes 0-3/8');
    expect(await ranged.text()).toBe('%PDF');
    expect((await read(stored.path, { range: 'bytes=99-' })).status).toBe(416);
    expect((await read(path.join(agentDir, 'po-attachments', 'one', 'gone', 'a.pdf'))).status).toBe(404);
    expect((await read(path.join(agentDir, 'outside.txt'))).status).toBe(404);
    await hub.close();
  });

  describe('dormant avatars', () => {
    const owner = { name: 'po', origin: 'plugin' as const, sourceId: 'one', bindingKey: null };
    const record = {
      sessionId: 'stopped',
      workspaceId: 'workspace',
      name: 'Po',
      cwd: '/repo',
      createdAt: 'now',
      appliedProfile: owner,
    };
    const icon = 'data:image/webp;base64,b25l';
    const resolved = (sourceId: string): SessionProfileIdentityOutcome => ({
      kind: 'resolved',
      identity: { ownerKey: profileOwnerKey({ ...owner, sourceId }), displayName: sourceId, icon },
    });
    function setup() {
      const resolve = vi.fn<() => SessionProfileIdentityOutcome | Promise<SessionProfileIdentityOutcome>>(() =>
        resolved('one'),
      );
      const dormantSessions = () => [record];
      const hub = createHeadlessHub({
        platform: createNodePlatform(),
        manager: { closeSession: vi.fn(async () => undefined) } as never,
        readGitStatus: async () => undefined,
        dormantProfileConfig: { configHomeDirectory: '/home', configEnvironment: { PO_HOME: '/custom' } },
        resolveSessionProfileIdentity: resolve,
        dormantSessions,
      });
      onTestFinished(() => hub.close());
      return { hub, resolve, dormantSessions };
    }

    it('requires proven applied ownership and matching resolver evidence', async () => {
      const { hub, resolve } = setup();
      for (const appliedProfile of [
        undefined,
        { name: 'po', origin: 'plugin' as const, sourceId: 'one' },
        { ...owner, origin: 'personal' as const },
      ]) {
        expect(await hub.resolveDormantSessionAvatar!({ ...record, appliedProfile })).toBeUndefined();
      }
      expect(resolve).not.toHaveBeenCalled();
      resolve.mockReturnValueOnce(resolved('two'));
      expect(await hub.resolveDormantSessionAvatar!(record)).toBeUndefined();
      resolve.mockReturnValueOnce({ kind: 'resolved', identity: { icon } });
      expect(await hub.resolveDormantSessionAvatar!(record)).toBeUndefined();
    });

    it('serves authenticated stopped portraits without waking and drops withdrawn versions', async () => {
      const { hub, resolve, dormantSessions } = setup();
      // Production resolves the saved owner asynchronously, even on the first directory read.
      resolve.mockResolvedValueOnce(resolved('one'));
      const reviveSession = vi.fn(async () => undefined);
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        token: 'secret',
        dormantSessions,
        reviveSession,
      });
      servers.push(server);
      const headers = { 'x-po-token': 'secret' };
      const url = server.url + '/api/workspaces/workspace/sessions/stopped/avatar';
      expect((await fetch(url)).status).toBe(401);
      const directory = (await (await fetch(server.url + '/api/directory', { headers })).json()) as {
        sessions: { profile: { iconVersion: string } }[];
      };
      expect(resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          session: {
            workspaceId: 'workspace',
            configHomeDirectory: '/home',
            configEnvironment: { PO_HOME: '/custom' },
          },
          passCache: expect.any(Map),
        }),
      );
      const version = directory.sessions[0]!.profile.iconVersion;
      expect(version).toBeTruthy();
      const current = await fetch(url + '?v=' + version, { headers });
      expect(current.status).toBe(200);
      expect(current.headers.get('content-type')).toBe('image/webp');
      expect(current.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
      expect(await current.text()).toBe('one');
      const stale = await fetch(url + '?v=old', { headers });
      expect(stale.status).toBe(404);
      expect(stale.headers.get('cache-control')).toBe('no-store');
      resolve.mockReturnValue({ kind: 'withdrawn' });
      await hub.refreshSessionProfiles!();
      expect(hub.dormantSessionProfile!(record)).toEqual({ name: 'po' });
      expect((await fetch(url + '?v=' + version, { headers })).status).toBe(404);
      expect(reviveSession).not.toHaveBeenCalled();
    });

    it('rechecks the owner before sending stopped avatar bytes', async () => {
      const { hub, resolve } = setup();
      let current = record;
      resolve.mockImplementationOnce(async () => {
        current = { ...record, appliedProfile: { ...owner, sourceId: 'two' } };
        return resolved('one');
      });
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        dormantSessions: () => [current],
      });
      servers.push(server);
      const response = await fetch(server.url + '/api/workspaces/workspace/sessions/stopped/avatar');
      expect(resolve).toHaveBeenCalledOnce();
      expect(response.status).toBe(404);
    });

    it('does not pass a stopped portrait to a live session with the same ID', async () => {
      const { hub } = setup();
      expect(await hub.resolveDormantSessionAvatar!(record)).toBeDefined();
      hub.register({ id: record.sessionId, name: 'Po', cwd: '/repo', createdAt: 'now', host: host().host });
      expect(hub.sessionAvatar(record.sessionId)).toBeUndefined();
    });

    it.each(['owner change', 'withdrawal'])('ignores a late lookup after %s', async (change) => {
      const { hub, resolve } = setup();
      let finish!: (value: SessionProfileIdentityOutcome) => void;
      resolve.mockReturnValueOnce(
        new Promise<SessionProfileIdentityOutcome>((done) => {
          finish = done;
        }),
      );
      const pending = hub.resolveDormantSessionAvatar!(record);
      const changed = { ...record, appliedProfile: { ...owner, sourceId: 'two' } };
      if (change === 'owner change') {
        resolve.mockReturnValueOnce(resolved('two'));
        expect(hub.dormantSessionProfile!(changed)?.displayName).toBe('two');
      } else {
        resolve.mockReturnValue({ kind: 'withdrawn' });
        await hub.refreshSessionProfiles!();
      }
      finish(resolved('one'));
      expect(await pending).toBeUndefined();
      if (change === 'owner change') expect(hub.dormantSessionProfile!(changed)?.displayName).toBe('two');
      else expect(hub.dormantSessionProfile!(record)).toEqual({ name: 'po' });
    });
  });

  it('serves a session profile avatar with cache headers keyed by its icon version', async () => {
    const icon = `data:image/webp;base64,${Buffer.from('webp-bytes').toString('base64')}`;
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus: async () => undefined,
      resolveProfileIdentity: (_root, profile) => (profile === 'ponytail' ? { displayName: 'Ponytail', icon } : {}),
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const withProfile = (profile: string) => ({
      ...host().host,
      onSelection: (listener: Parameters<NonNullable<HeadlessSessionHost['onSelection']>>[0]) => {
        listener({ profile } as Parameters<typeof listener>[0]);
        return () => undefined;
      },
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: withProfile('ponytail'),
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'two',
      name: 'Two',
      cwd: '/repo',
      createdAt: 'now',
      host: withProfile('plain'),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    const headers = { 'x-po-token': 'secret' };
    const sessionUrl = (id: string) => `${server.url}/api/workspaces/test-workspace/sessions/${id}`;

    const view = (await (await fetch(sessionUrl('one'), { headers })).json()) as {
      profile?: { name: string; displayName?: string; iconVersion?: string };
    };
    expect(view.profile).toMatchObject({ name: 'ponytail', displayName: 'Ponytail' });
    const version = view.profile?.iconVersion ?? '';

    const cached = await fetch(`${sessionUrl('one')}/avatar?v=${version}`, { headers });
    expect(cached.status).toBe(200);
    expect(cached.headers.get('content-type')).toBe('image/webp');
    expect(cached.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(cached.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await cached.arrayBuffer()).toString()).toBe('webp-bytes');

    const unversioned = await fetch(`${sessionUrl('one')}/avatar`, { headers });
    expect(unversioned.status).toBe(200);
    expect(unversioned.headers.get('cache-control')).toBe('no-store');
    expect(unversioned.headers.get('x-content-type-options')).toBe('nosniff');

    const stale = await fetch(`${sessionUrl('one')}/avatar?v=old`, { headers });
    expect(stale.status).toBe(404);
    expect(stale.headers.get('cache-control')).toBe('no-store');
    expect(stale.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await stale.json()).toEqual({ error: 'This avatar version is no longer current.' });
    expect((await fetch(`${sessionUrl('two')}/avatar`, { headers })).status).toBe(404);
    expect((await fetch(`${sessionUrl('one')}/avatar`)).status).toBe(401);
    await hub.close();
  });

  it('routes restart, history, and resume through the live session lifecycle', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'current',
      name: 'Current',
      cwd: '/repo',
      createdAt: '2025-01-01',
      host: host().host,
    });
    const sessionHistory = vi.fn(async () => [
      { id: 'current', firstMessage: 'hello', createdAt: '2025-01-01', updatedAt: '2025-01-03' },
      {
        id: 'saved',
        firstMessage: 'hello',
        createdAt: '2025-01-01',
        updatedAt: '2025-01-02',
      },
    ]);
    const restartSession = vi.fn(async () => undefined);
    const resumeSession = vi.fn(async () => 'saved');
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      sessionHistory,
      workspaceHistory: sessionHistory,
      restartSession,
      resumeSession,
    });
    servers.push(server);
    expect(await (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/current/history`)).json()).toEqual({
      sessions: await sessionHistory.mock.results[0]?.value,
    });
    for (const path of ['history', 'sessions/current/history']) {
      const page = await fetch(server.url + '/api/workspaces/test-workspace/' + path + '?limit=1&q=hello');
      expect(await page.json()).toEqual({ sessions: [expect.objectContaining({ id: 'saved' })] });
    }
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/current/restart`, { method: 'POST' })).status,
    ).toBe(200);
    expect(restartSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'current' }));
    const invalid = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/current/resume`, {
      method: 'POST',
      body: JSON.stringify({ targetSessionId: '../other' }),
    });
    expect(invalid.status).toBe(400);
    expect(resumeSession).not.toHaveBeenCalled();
    const resumed = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/current/resume`, {
      method: 'POST',
      body: JSON.stringify({ targetSessionId: 'saved' }),
    });
    expect(await resumed.json()).toEqual({ sessionId: 'saved' });
    expect(resumeSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'current' }), 'saved');
    await hub.close();
  });

  it('refuses a restart while the session runs a turn, because closing would abort it', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'busy',
      name: 'Busy',
      cwd: '/repo',
      createdAt: '2025-01-01',
      phase: 'turn',
      host: host().host,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const restartSession = vi.fn(async () => undefined);
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, restartSession });
    servers.push(server);
    const refused = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/busy/restart`, {
      method: 'POST',
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: RESTART_WHILE_RUNNING_ERROR });
    expect(restartSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it.each([
    ['live', 200],
    ['dormant', 200],
    ['dormant-wrong-source', 404],
    ['busy', 409],
    ['compaction', 409],
    ['retry', 409],
    ['wrong-source', 404],
    ['missing-session', 404],
    ['missing-source', 404],
    ['missing-destination', 404],
    ['unavailable-source', 404],
    ['unavailable-destination', 404],
    ['sandbox-source', 422],
    ['sandbox-destination', 422],
    ['desktop-denied', 404],
    ['desktop-authorized', 200],
    ['unsupported', 501],
    ['callback-failed', 422],
  ])('validates a workspace move: %s', async (scenario, status) => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      computerUse: {
        available: true,
        enabled: true,
        request: vi.fn(),
        authorize: (headers) => headers.get('x-po-desktop') === 'native-proof',
        ownsSession: () => scenario.startsWith('desktop-'),
      },
    });
    if (scenario !== 'missing-source')
      hub.registerWorkspace({
        id: 'source',
        root: '/source',
        available: scenario !== 'unavailable-source',
        sandbox: scenario === 'sandbox-source' ? 'container' : undefined,
      });
    if (scenario !== 'missing-destination')
      hub.registerWorkspace({
        id: 'destination',
        root: '/destination',
        available: scenario !== 'unavailable-destination',
        sandbox: scenario === 'sandbox-destination' ? 'container' : undefined,
      });
    if (!scenario.startsWith('dormant') && scenario !== 'missing-session')
      hub.register({
        workspaceId: 'source',
        id: 'moving',
        name: 'Moving',
        cwd: '/source',
        createdAt: '2025-01-01',
        phase:
          scenario === 'busy'
            ? 'turn'
            : scenario === 'compaction'
              ? 'compaction'
              : scenario === 'retry'
                ? 'retry'
                : 'idle',
        host: host().host,
      });
    const moveSession = vi.fn(async () => {
      if (scenario === 'callback-failed') throw new Error('Move refused.');
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      moveSession: scenario === 'unsupported' ? undefined : moveSession,
      dormantSessions: () =>
        scenario.startsWith('dormant')
          ? [
              {
                sessionId: 'moving',
                workspaceId: 'source',
                cwd: '/source',
                name: 'Moving',
                createdAt: '2025-01-01',
              },
            ]
          : [],
    });
    servers.push(server);
    const source = scenario.endsWith('wrong-source') ? 'destination' : 'source';
    const response = await fetch(`${server.url}/api/workspaces/${source}/sessions/moving/move`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(scenario === 'desktop-authorized' ? { 'x-po-desktop': 'native-proof' } : {}),
      },
      body: JSON.stringify({ workspaceId: 'destination' }),
    });
    expect(response.status).toBe(status);
    if (status === 200) expect(await response.json()).toEqual({ ok: true });
    if (status === 200 || scenario === 'callback-failed')
      expect(moveSession).toHaveBeenCalledWith('moving', 'destination');
    else expect(moveSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it.each([
    null,
    [],
    {},
    { workspaceId: '' },
    { workspaceId: '  ' },
    { workspaceId: 1 },
    { workspaceId: 'destination', cwd: '/other' },
  ])('rejects an inexact move body: %j', async (body) => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const moveSession = vi.fn(async () => undefined);
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, moveSession });
    servers.push(server);
    const response = await fetch(`${server.url}/api/workspaces/source/sessions/moving/move`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(moveSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it('fences concurrent lifecycle changes and waiters during a dormant move, then clears a failed fence', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'source', root: '/source' });
    hub.registerWorkspace({ id: 'destination', root: '/destination' });
    let rejectMove!: (error: Error) => void;
    const moveSession = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectMove = reject;
        }),
    );
    const reviveSession = vi.fn(async () => undefined);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      moveSession,
      reviveSession,
      dormantSessions: () => [
        { sessionId: 'moving', workspaceId: 'source', cwd: '/source', name: 'Moving', createdAt: '2025-01-01' },
      ],
    });
    servers.push(server);
    const base = `${server.url}/api/workspaces/source/sessions/moving`;
    const move = () => fetch(`${base}/move`, { method: 'POST', body: JSON.stringify({ workspaceId: 'destination' }) });
    const first = move();
    await vi.waitFor(() => expect(moveSession).toHaveBeenCalledTimes(1));
    expect((await move()).status).toBe(409);
    for (const suffix of ['revive', 'restart', 'role', 'resume']) {
      expect((await fetch(`${base}/${suffix}`, { method: 'POST' })).status).toBe(409);
    }
    expect((await fetch(base, { method: 'DELETE' })).status).toBe(409);
    expect(reviveSession).not.toHaveBeenCalled();
    let finished = false;
    const waiter = fetch(base).then((response) => {
      finished = true;
      return response;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(finished).toBe(false);
    rejectMove(new Error('Move failed.'));
    expect((await first).status).toBe(422);
    expect((await waiter).status).toBe(404);
    const retry = move();
    await vi.waitFor(() => expect(moveSession).toHaveBeenCalledTimes(2));
    rejectMove(new Error('Move failed again.'));
    expect((await retry).status).toBe(422);
    await hub.close();
  });

  it('fences both workspaces against removal and sandbox changes while moving', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'source', root: '/source' });
    hub.registerWorkspace({ id: 'destination', root: '/destination' });
    let finish!: () => void;
    const moveSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const cleanup = vi.fn(async () => undefined);
    const setWorkspaceSandbox = vi.fn(async () => ({ workspace: { id: 'source', root: '/source' } }));
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      moveSession,
      removeDormantSession: cleanup,
      setWorkspaceSandbox,
      dormantSessions: () => [
        { sessionId: 'moving', workspaceId: 'source', cwd: '/source', name: 'Moving', createdAt: '2025-01-01' },
      ],
    });
    servers.push(server);
    const move = fetch(`${server.url}/api/workspaces/source/sessions/moving/move`, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'destination' }),
    });
    await vi.waitFor(() => expect(moveSession).toHaveBeenCalledTimes(1));
    try {
      for (const id of ['source', 'destination']) {
        const url = `${server.url}/api/workspaces/${id}`;
        expect((await fetch(url, { method: 'PATCH', body: JSON.stringify({ sandbox: 'container' }) })).status).toBe(
          409,
        );
        expect((await fetch(`${url}?removeSessions=true`, { method: 'DELETE' })).status).toBe(409);
      }
      expect(cleanup).not.toHaveBeenCalled();
      expect(setWorkspaceSandbox).not.toHaveBeenCalled();
    } finally {
      finish();
      await move;
      await hub.close();
    }
  });

  it.each(['DELETE', 'PATCH'])(
    'refuses moves during workspace %s and releases a failed workspace change',
    async (method) => {
      const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
      hub.registerWorkspace({ id: 'source', root: '/source' });
      hub.registerWorkspace({ id: 'destination', root: '/destination' });
      let fail!: (error: Error) => void;
      const pending = new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
      const change = vi.fn(() => pending);
      vi.spyOn(hub, 'removeWorkspace').mockImplementation(change);
      const moveSession = vi.fn(async () => undefined);
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        moveSession,
        setWorkspaceSandbox: change,
        dormantSessions: () => [
          { sessionId: 'moving', workspaceId: 'source', cwd: '/source', name: 'Moving', createdAt: '2025-01-01' },
        ],
      });
      servers.push(server);
      const workspaceChange = fetch(`${server.url}/api/workspaces/destination`, {
        method,
        ...(method === 'PATCH' ? { body: JSON.stringify({ sandbox: 'container' }) } : {}),
      });
      await vi.waitFor(() => expect(change).toHaveBeenCalledTimes(1));
      const move = () =>
        fetch(`${server.url}/api/workspaces/source/sessions/moving/move`, {
          method: 'POST',
          body: JSON.stringify({ workspaceId: 'destination' }),
        });
      try {
        expect((await move()).status).toBe(409);
        expect(moveSession).not.toHaveBeenCalled();
      } finally {
        fail(new Error('Workspace change failed.'));
        await workspaceChange;
      }
      expect((await move()).status).toBe(200);
      await hub.close();
    },
  );
  it.each(['pending', 'during body', 'paused', 'authority', 'replacement', 'manual'])(
    'joins only the matching automatic wake on Send: %s',
    async (scenario) => {
      const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
      hub.registerWorkspace({ id: 'w', root: '/repo' });
      const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One', createdAt: 'now' };
      const first = host();
      first.runtime.lookupPromptReceipt = async () => undefined;
      const prompt = vi.mocked(first.runtime.submitPrompt).mockResolvedValue({
        settled: Promise.resolve(),
        ordinaryReceipt: { intent: 'ordinary_prompt', status: 'admitted', clientRequestId: 'id', receiptId: 'saved' },
      });
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let team = false;
      const reviveSession = vi.fn(async () => {
        await held;
        if (scenario === 'paused') return 'paused' as const;
        hub.register({ ...record, id: 'one', host: first.host });
        team = scenario === 'authority';
        return undefined;
      });
      const dormantSessions = vi.fn(() => [record]);
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        originHostId: 'host-1',
        teamMode: () => team,
        reviveSession,
        dormantSessions,
      });
      servers.push(server);
      const url = server.url + '/api/workspaces/w/sessions/one';
      const wake = () =>
        fetch(url + '/revive', {
          method: 'POST',
          body: scenario === 'manual' ? undefined : JSON.stringify({ automatic: true }),
        });
      const slow = scenario === 'during body' || scenario === 'replacement';
      let opening = slow ? undefined : wake();
      if (opening) await vi.waitFor(() => expect(reviveSession).toHaveBeenCalledOnce());
      dormantSessions.mockClear();
      const send = http.request(url + '/submit', { method: 'POST' });
      const status = new Promise<number | undefined>((resolve, reject) => {
        send.on('response', (response) => {
          response.resume();
          resolve(response.statusCode);
        });
        send.on('error', reject);
      });
      send.write('{');
      const complete = () => send.end('"message":"hello","clientRequestId":"id"}');
      try {
        if (scenario !== 'manual') await vi.waitFor(() => expect(dormantSessions).toHaveBeenCalled());
        opening ??= wake();
        if (!slow) complete();
        if (scenario === 'manual') expect(await status).toBe(409);
        finish();
        expect((await opening).status).toBe(scenario === 'paused' ? 409 : 200);
        if (scenario === 'replacement') {
          await hub.closeSession('one', { keepDormant: true });
          hub.register({ ...record, id: 'one', host: first.host });
        }
        if (slow) complete();
        const accepted = scenario === 'pending' || scenario === 'during body';
        expect(await status).toBe(accepted ? 200 : 409);
        expect(prompt).toHaveBeenCalledTimes(accepted ? 1 : 0);
        expect(reviveSession).toHaveBeenCalledOnce();
      } finally {
        finish();
        send.destroy();
        await hub.close();
      }
    },
  );
  it('opens only for ordinary saved prompts and returns durable admission before settlement', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'w', root: '/repo' });
    const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One', createdAt: 'now' };
    const first = host();
    const reviveSession = vi.fn(async () => {
      hub.register({ ...record, id: 'one', host: first.host });
    });
    const onNotice = vi.fn();
    const server = await serveHeadlessServer({
      onNotice,
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      originHostId: 'host-1',
      reviveSession,
      dormantSessions: () => [record],
    });
    servers.push(server);
    const submit = (body: unknown, workspace = 'w') =>
      fetch(`${server.url}/api/workspaces/${workspace}/sessions/one/submit`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    const payload = {
      message: 'hello',
      clientRequestId: 'client:1',
      images: [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }],
    };
    for (const invalid of [
      { message: ' /model' },
      { clientRequestId: ' ' },
      { room: 'one' },
      { images: [{}] },
      { actorKey: 'forged' },
    ])
      expect((await submit({ ...payload, ...invalid })).status).toBe(400);
    expect((await submit(payload, 'other')).status).toBe(404);
    expect(reviveSession).not.toHaveBeenCalled();
    const lookup = vi.fn(async () => undefined);
    first.runtime.lookupPromptReceipt = lookup;
    first.runtime.assistantParticipation = vi.fn(async () => {
      expect(hub.sessionHoldCount?.('one')).toBe(1);
      return 'on' as const;
    });
    const prompt = vi.mocked(first.runtime.submitPrompt);
    prompt.mockImplementationOnce(async (...args) => {
      expect(args[8]!.permitted!()).toBe(true);
      return {
        settled: new Promise<void>(() => {}),
        ordinaryReceipt: {
          intent: 'ordinary_prompt',
          status: 'admitted',
          clientRequestId: 'client:1',
          receiptId: 'receipt',
        },
      };
    });
    expect(await (await submit(payload)).json()).toEqual({ ok: true, receiptId: 'receipt' });
    expect(reviveSession).toHaveBeenCalledWith(record);
    expect(prompt).toHaveBeenCalledWith(
      'hello',
      payload.images,
      'steer',
      undefined,
      { kind: 'host' },
      undefined,
      undefined,
      undefined,
      expect.objectContaining({
        clientRequestId: 'client:1',
        actorKey: JSON.stringify({ kind: 'host_owner', hostId: 'host-1' }),
      }),
    );
    // A non-receipted response is not success and cannot trigger an automatic retry.
    expect((await submit(payload)).status).toBe(409);
    first.runtime.assistantParticipation = async () => {
      throw new Error('private prompt');
    };
    const refused = await submit(payload);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Prompt admission could not be confirmed.' });
    expect(onNotice.mock.calls).toEqual([['Prompt admission failed.']]);
    first.runtime.assistantParticipation = async () => 'off';
    expect((await submit(payload)).status).toBe(409);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(hub.sessionHoldCount?.('one')).toBe(0);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(reviveSession).toHaveBeenCalledTimes(1);
    await hub.close();
  });
  it('requires a current interactive member and refuses forwarded authority before opening', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'w', root: '/repo' });
    const startedBy = { issuer: 'issuer', subject: 'alice', org: 'team' };
    const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One', createdAt: 'now', startedBy };
    const first = host();
    first.runtime.lookupPromptReceipt = async () => undefined;
    const reviveSession = vi.fn(async () => {
      hub.register({ ...record, id: 'one', host: first.host });
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      teamMode: () => true,
      teamMember: () => true,
      teamIncarnation: () => 3,
      dormantSessions: () => [record],
      reviveSession,
    });
    servers.push(server);
    const submit = (subject: string, via?: object) =>
      fetch(`${server.url}/api/workspaces/w/sessions/one/submit`, {
        method: 'POST',
        body: JSON.stringify({ message: 'hello', clientRequestId: 'id' }),
        headers: {
          'x-po-token': 'secret',
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-access': 'member',
          'x-po-api-caller-device-id': 'phone',
          'x-po-api-caller-step-up': 'verified',
          'x-po-api-caller-federation': JSON.stringify({
            principal: { issuer: 'issuer', subject },
            org: 'team',
            device: { keyId: 'key' },
            via,
          }),
        },
      });
    expect((await submit('bob')).status).toBe(404);
    expect((await submit('alice', { callingHostId: 'other', grantId: 'grant' })).status).toBe(403);
    expect(reviveSession).not.toHaveBeenCalled();
    vi.mocked(first.runtime.submitPrompt).mockResolvedValueOnce({
      settled: Promise.resolve(),
      ordinaryReceipt: { status: 'admitted', intent: 'ordinary_prompt', clientRequestId: 'id', receiptId: 'saved' },
    });
    expect((await submit('alice')).status).toBe(200);
    const call = vi.mocked(first.runtime.submitPrompt).mock.calls[0]!;
    expect(call[4]).toEqual({ kind: 'member', ...startedBy, orgIncarnation: 3 });
    expect(JSON.parse(call[8]!.actorKey)).toEqual(call[4]);
    await hub.close();
  });
  it.each(['ready', 'disconnect', 'authority', 'resources', 'incarnation', 'generation'] as const)(
    'fences admission after held workspace restoration: %s',
    async (scenario) => {
      const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
      const workspace = { id: 'w', root: '/repo' };
      hub.registerWorkspace({ ...workspace, available: false });
      const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One', createdAt: 'now' };
      const first = host();
      const dispatch = vi.fn();
      let restore!: () => void;
      const held = new Promise<void>((resolve) => {
        restore = resolve;
      });
      let finish!: () => void;
      const checked = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const controller = new AbortController();
      let team = false;
      first.runtime.lookupPromptReceipt = async () => undefined;
      vi.mocked(first.runtime.submitPrompt).mockImplementation(async (...args) => {
        const permitted = args[8]!.permitted!;
        if (scenario === 'authority') team = true;
        if (scenario === 'resources')
          vi.spyOn<HeadlessSessionHost, 'canDispatch'>(first.host, 'canDispatch').mockReturnValue(false);
        if (scenario === 'generation') {
          await hub.closeSession('one', { keepDormant: true });
          hub.register({ ...record, id: 'one', host: first.host });
        }
        if (scenario === 'disconnect') {
          controller.abort();
          await vi.waitFor(() => expect(permitted()).toBe(false));
        }
        if (permitted()) dispatch(args[0]);
        finish();
        return {
          settled: Promise.resolve(),
          ordinaryReceipt: { status: 'admitted', intent: 'ordinary_prompt', clientRequestId: 'id', receiptId: 'saved' },
        };
      });
      const prepareSubmitWorkspace = vi.fn(async () => {
        await held;
        hub.registerWorkspace({ ...workspace, available: true });
      });
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        originHostId: 'host-1',
        teamMode: () => team,
        dormantSessions: () => [record],
        prepareSubmitWorkspace,
        reviveSession: async () => {
          hub.register({
            ...record,
            createdAt: scenario === 'incarnation' ? 'later' : record.createdAt,
            id: 'one',
            host: first.host,
          });
        },
      });
      servers.push(server);
      const result = fetch(server.url + '/api/workspaces/w/sessions/one/submit', {
        method: 'POST',
        signal: controller.signal,
        body: JSON.stringify({ message: 'hello', clientRequestId: 'id' }),
      }).then(
        (response) => response.status,
        (error: Error) => error.name,
      );
      await vi.waitFor(() => expect(prepareSubmitWorkspace).toHaveBeenCalledOnce());
      expect(first.runtime.submitPrompt).not.toHaveBeenCalled();
      restore();
      if (scenario === 'disconnect') await checked;
      expect(await result).toBe(scenario === 'disconnect' ? 'AbortError' : scenario === 'ready' ? 200 : 409);
      expect(dispatch.mock.calls).toEqual(scenario === 'ready' ? [['hello']] : []);
      await hub.close();
    },
  );
  it('rechecks authority after joining a restoring workspace on Send', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'w', root: '/repo', available: false });
    const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One', createdAt: 'now' };
    let team = false;
    const reviveSession = vi.fn(async () => {});
    const prepareSubmitWorkspace = vi.fn(async () => {
      hub.registerWorkspace({ id: 'w', root: '/repo', available: true });
      team = true;
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      originHostId: 'host-1',
      teamMode: () => team,
      dormantSessions: () => [record],
      prepareSubmitWorkspace,
      reviveSession,
    });
    servers.push(server);
    const result = await fetch(`${server.url}/api/workspaces/w/sessions/one/submit`, {
      method: 'POST',
      body: JSON.stringify({ message: 'hello', clientRequestId: 'client:2' }),
    });
    expect(prepareSubmitWorkspace).toHaveBeenCalledWith('w');
    expect(result.status).toBe(403);
    expect(reviveSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it('refuses submit if the host loses authority while opening', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'w', root: '/repo' });
    const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One', createdAt: 'now' };
    const first = host();
    let team = false;
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      originHostId: 'host-1',
      teamMode: () => team,
      dormantSessions: () => [record],
      reviveSession: async () => {
        hub.register({ ...record, id: 'one', host: first.host });
        team = true;
      },
    });
    servers.push(server);
    const result = await fetch(`${server.url}/api/workspaces/w/sessions/one/submit`, {
      method: 'POST',
      body: JSON.stringify({ message: 'hello', clientRequestId: 'client:2' }),
    });
    expect(result.status).toBe(409);
    expect(first.runtime.submitPrompt).not.toHaveBeenCalled();
    await hub.close();
  });
  it.each([false, true])('coalesces overlapping revival calls (failure: %s)', async (fails) => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'source', root: '/source' });
    let finish!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((resolve, fail) => {
      finish = resolve;
      reject = fail;
    });
    const reviveSession = vi.fn(() => pending);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      reviveSession,
      dormantSessions: () => [
        { sessionId: 'asleep', workspaceId: 'source', cwd: '/source', name: 'Asleep', createdAt: '2025-01-01' },
      ],
    });
    servers.push(server);
    const base = `${server.url}/api/workspaces/source/sessions/asleep`;
    const first = fetch(`${base}/revive`, { method: 'POST' });
    await vi.waitFor(() => expect(reviveSession).toHaveBeenCalledTimes(1));
    const second = fetch(`${base}/revive`, { method: 'POST' });
    // A competing lifecycle request remains fenced while both revival requests wait.
    expect((await fetch(`${base}/restart`, { method: 'POST' })).status).toBe(409);
    expect((await fetch(`${server.url}/api/workspaces/source`, { method: 'DELETE' })).status).toBe(409);
    if (fails) reject(new Error('Revival failed.'));
    else finish();
    const responses = await Promise.all([first, second]);
    expect(responses.map((response) => response.status)).toEqual(fails ? [500, 500] : [200, 200]);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual(
      fails ? [{ error: 'Internal server error.' }, { error: 'Internal server error.' }] : [{ ok: true }, { ok: true }],
    );
    expect(reviveSession).toHaveBeenCalledTimes(1);
    reviveSession.mockResolvedValueOnce(undefined);
    expect((await fetch(`${base}/revive`, { method: 'POST' })).status).toBe(200);
    await hub.close();
  });

  it.each([
    ['automatic', 'manual'],
    ['manual', 'automatic'],
    ['submit', 'manual'],
    ['submit', 'automatic'],
    ['automatic', 'revoked'],
  ])('shares a successful %s wake with a %s relay caller only while authorized', async (source, joining) => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'w', root: '/repo' });
    const record = { sessionId: 'one', workspaceId: 'w', cwd: '/repo', name: 'One', createdAt: 'now' };
    const first = host();
    first.runtime.lookupPromptReceipt = async () => undefined;
    vi.mocked(first.runtime.submitPrompt).mockResolvedValue({
      settled: Promise.resolve(),
      ordinaryReceipt: { intent: 'ordinary_prompt', status: 'admitted', clientRequestId: 'id', receiptId: 'saved' },
    });
    const gate = Promise.withResolvers<void>();
    const reviveSession = vi.fn(async () => {
      await gate.promise;
      hub.register({ ...record, id: 'one', host: first.host });
    });
    let send = true;
    const scope = vi.fn(() => ({
      view: true,
      send,
      start: false,
      reviewApprovals: false,
      workspaces: [{ workspaceId: 'w', sessionIds: ['one'] }],
    }));
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      originHostId: 'host-1',
      earlyPromptAdmission: true,
      openingAdmissions: createOpeningAdmissions(),
      dormantSessions: () => [record],
      reviveSession,
      accountRelay: { scope, includeCreated: async () => false },
    });
    servers.push(server);
    const base = server.url + '/api/workspaces/w/sessions/one';
    const headers = { authorization: 'Bearer secret' };
    const automatic = JSON.stringify({ automatic: true });
    const opening = fetch(base + (source === 'submit' ? '/submit' : '/revive'), {
      method: 'POST',
      headers,
      body:
        source === 'submit'
          ? JSON.stringify({ message: 'hello', clientRequestId: 'id' })
          : source === 'automatic'
            ? automatic
            : undefined,
    });
    try {
      await vi.waitFor(() => expect(reviveSession).toHaveBeenCalledOnce());
      const second = fetch(base + '/revive', {
        method: 'POST',
        body: joining === 'automatic' ? automatic : undefined,
        headers: {
          ...headers,
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-device-id': 'phone',
          'x-po-api-caller-step-up': 'unavailable',
          'x-po-api-caller-access': 'member',
          'x-po-api-caller-account-relay': JSON.stringify({
            issuer: 'https://team.example',
            subject: 'starter',
            org: 'team',
            protocolVersion: 1,
            hostId: 'mac',
            linkBinding: 'binding',
            deviceAdmissionId: 'phone',
            enrollmentGeneration: '1',
            grantEpoch: '1',
          }),
        },
      });
      await vi.waitFor(() => expect(scope).toHaveBeenCalled());
      scope.mockClear();
      send = joining !== 'revoked';
      gate.resolve();
      const [opened, joined] = await Promise.all([opening, second]);
      expect(opened.status).toBe(200);
      if (source !== 'submit') expect(await opened.json()).toEqual({ ok: true });
      expect(scope).toHaveBeenCalled();
      expect(joined.status).toBe(send ? 200 : 404);
      expect(await joined.json()).toEqual(send ? { ok: true } : { error: 'Session not found.' });
      expect((await fetch(base.replace('/one', '/missing') + '/revive', { method: 'POST', headers })).status).toBe(404);
      expect(reviveSession).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await hub.close();
    }
  });

  it.each([false, true])(
    'keeps automatic pause decisions separate from manual Wake (second automatic: %s)',
    async (secondAutomatic) => {
      const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const reviveSession = vi.fn(async (_record, options?: PoHubSessionReviveOptions) => {
        if (options?.automatic) {
          await pending;
          return 'paused' as const;
        }
        return undefined;
      });
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        reviveSession,
        dormantSessions: () => [
          { sessionId: 'asleep', workspaceId: 'source', cwd: '/source', name: 'Asleep', createdAt: '2025-01-01' },
        ],
      });
      servers.push(server);
      const url = `${server.url}/api/workspaces/source/sessions/asleep/revive`;
      const automatic = { method: 'POST', body: JSON.stringify({ automatic: true }) };
      const first = fetch(url, automatic);
      await vi.waitFor(() => expect(reviveSession).toHaveBeenCalledTimes(1));
      const second = fetch(url, secondAutomatic ? automatic : { method: 'POST' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      finish();
      expect((await first).status).toBe(409);
      expect((await second).status).toBe(secondAutomatic ? 409 : 200);
      expect(reviveSession).toHaveBeenCalledTimes(secondAutomatic ? 1 : 2);
      expect(reviveSession).toHaveBeenNthCalledWith(1, expect.objectContaining({ sessionId: 'asleep' }), {
        automatic: true,
      });
      expect((await fetch(url, { method: 'POST' })).status).toBe(200);
      expect(reviveSession).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'asleep' }));
      const before = reviveSession.mock.calls.length;
      for (const body of ['null', '{"automatic":false}', '{"automatic":true,"bypass":true}', 'bad JSON'])
        expect((await fetch(url, { method: 'POST', body })).status).toBe(400);
      expect(reviveSession).toHaveBeenCalledTimes(before);
      await hub.close();
    },
  );

  it('serves GET /recovery check and POST /recovery apply with opt-in flag and without joining in-flight retries', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const legacyRevive = vi.fn(async () => undefined);
    const legacyServer = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      reviveSession: legacyRevive,
      dormantSessions: () => [
        { sessionId: 'asleep', workspaceId: 'source', cwd: '/source', name: 'Asleep', createdAt: '2025-01-01' },
      ],
    });
    servers.push(legacyServer);
    // Without explicit dormantRecovery: true opt-in, GET/POST /recovery must never invoke a legacy revive callback.
    expect((await fetch(legacyServer.url + '/api/workspaces/source/sessions/asleep/recovery')).status).toBe(404);
    expect(
      (
        await fetch(legacyServer.url + '/api/workspaces/source/sessions/asleep/recovery', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'apply',
            changes: [{ kind: 'profile', missing: 'deleted', replacement: null }],
          }),
        })
      ).status,
    ).toBe(404);
    expect(legacyRevive).not.toHaveBeenCalled();

    let finishAutomatic!: () => void;
    const pendingAutomatic = new Promise<void>((resolve) => {
      finishAutomatic = resolve;
    });
    let failCatalog = false;
    const reviveSession = vi.fn(async (_record, options?: PoHubSessionReviveOptions) => {
      if (options?.automatic) {
        await pendingAutomatic;
        return 'paused' as const;
      }
      if (options?.recovery?.action === 'check') {
        if (failCatalog)
          throw new DormantRecoveryError({ status: 503, message: 'The profile catalog is not ready yet.' });
        return {
          blockers: [{ kind: 'profile' as const, missing: 'deleted', choices: ['alpha'], allowNone: true }],
        };
      }
      return undefined;
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantRecovery: true,
      reviveSession,
      dormantSessions: () => [
        { sessionId: 'asleep', workspaceId: 'source', cwd: '/source', name: 'Asleep', createdAt: '2025-01-01' },
      ],
    });
    servers.push(server);
    const base = server.url + '/api/workspaces/source/sessions/asleep';
    const reviveCall = fetch(base + '/revive', { method: 'POST', body: JSON.stringify({ automatic: true }) });
    await vi.waitFor(() => expect(reviveSession).toHaveBeenCalledTimes(1));

    // GET /recovery check must not block on or join an in-flight automatic retry.
    const checkDuringRetry = await fetch(base + '/recovery');
    expect(checkDuringRetry.status).toBe(200);
    expect(await checkDuringRetry.json()).toEqual({
      blockers: [{ kind: 'profile', missing: 'deleted', choices: ['alpha'], allowNone: true }],
    });

    // POST /recovery apply must not join an in-flight automatic retry.
    const applyDuringRetry = await fetch(base + '/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'apply',
        changes: [{ kind: 'profile', missing: 'deleted', replacement: null }],
      }),
    });
    expect(applyDuringRetry.status).toBe(409);

    finishAutomatic();
    expect((await reviveCall).status).toBe(409);

    // POST /recovery must reject action: 'check' (check is GET-only for WebAuthn method+path gating).
    const postCheck = await fetch(base + '/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'check' }),
    });
    expect(postCheck.status).toBe(400);

    // Catalog-not-ready error surfaces as 503.
    failCatalog = true;
    expect((await fetch(base + '/recovery')).status).toBe(503);
    failCatalog = false;

    // Valid POST /recovery apply succeeds.
    const applied = await fetch(base + '/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'apply',
        changes: [{ kind: 'profile', missing: 'deleted', replacement: null }],
      }),
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ ok: true });
    expect(reviveSession).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'asleep' }), {
      recovery: {
        action: 'apply',
        changes: [{ kind: 'profile', missing: 'deleted', replacement: null }],
      },
    });

    // Non-dormant session returns 404 for both GET and POST.
    expect((await fetch(server.url + '/api/workspaces/source/sessions/missing/recovery')).status).toBe(404);
    expect(
      (
        await fetch(server.url + '/api/workspaces/source/sessions/missing/recovery', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'apply',
            changes: [{ kind: 'profile', missing: 'deleted', replacement: null }],
          }),
        })
      ).status,
    ).toBe(404);
    await hub.close();
  });

  it('rejects a move while a dormant session is reopening', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    let reopened!: () => void;
    const reviveSession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          reopened = resolve;
        }),
    );
    const moveSession = vi.fn(async () => undefined);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      moveSession,
      reviveSession,
      dormantSessions: () => [
        { sessionId: 'moving', workspaceId: 'source', cwd: '/source', name: 'Moving', createdAt: '2025-01-01' },
      ],
    });
    servers.push(server);
    const base = `${server.url}/api/workspaces/source/sessions/moving`;
    const revive = fetch(`${base}/revive`, { method: 'POST' });
    await vi.waitFor(() => expect(reviveSession).toHaveBeenCalledTimes(1));
    expect(
      (await fetch(`${base}/move`, { method: 'POST', body: JSON.stringify({ workspaceId: 'destination' }) })).status,
    ).toBe(409);
    expect(moveSession).not.toHaveBeenCalled();
    reopened();
    expect((await revive).status).toBe(200);
    await hub.close();
  });

  it('waits for a live move to reopen in its destination without retaining source ownership', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.registerWorkspace({ id: 'source', root: '/source' });
    hub.registerWorkspace({ id: 'destination', root: '/destination' });
    const register = (workspaceId: string) =>
      hub.register({
        workspaceId,
        id: 'moving',
        name: 'Moving',
        cwd: `/${workspaceId}`,
        createdAt: '2025-01-01',
        host: host().host,
      });
    register('source');
    let reopen!: () => void;
    const moveSession = vi.fn(async () => {
      await hub.closeSession('moving');
      await new Promise<void>((resolve) => {
        reopen = resolve;
      });
      register('destination');
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, moveSession });
    servers.push(server);
    const base = `${server.url}/api/workspaces`;
    const moved = fetch(`${base}/source/sessions/moving/move`, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'destination' }),
    });
    await vi.waitFor(() => expect(reopen).toBeTypeOf('function'));
    expect((await fetch(`${base}/source/sessions/moving/move`, { method: 'POST' })).status).toBe(409);
    const source = fetch(`${base}/source/sessions/moving`);
    const destination = fetch(`${base}/destination/sessions/moving`);
    setTimeout(reopen, 50);
    expect((await moved).status).toBe(200);
    expect((await source).status).toBe(404);
    expect((await destination).status).toBe(200);
    expect(moveSession).toHaveBeenCalledTimes(1);
    await hub.close();
  });

  // A plugin polling a session during its restart used to get a 404 in the gap between the
  // old host closing and the new one registering.
  it('holds a session request that arrives while the session restarts', async () => {
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      requestSessionApi: vi.fn(async () => Response.json({ plugin: true })),
    });
    const register = () =>
      hub.register({
        workspaceId: 'test-workspace',
        id: 'current',
        name: 'Current',
        cwd: '/repo',
        createdAt: '2025-01-01',
        host: host().host,
      });
    register();
    let reopen!: () => void;
    const restartSession = vi.fn(async () => {
      await hub.closeSession('current');
      await new Promise<void>((resolve) => {
        reopen = resolve;
      });
      register();
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, restartSession });
    servers.push(server);

    const restart = fetch(`${server.url}/api/workspaces/test-workspace/sessions/current/restart`, { method: 'POST' });
    await vi.waitFor(() => expect(hub.session('current')).toBeUndefined());
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/current/move`, { method: 'POST' })).status,
    ).toBe(409);
    const during = fetch(`${server.url}/api/workspaces/test-workspace/sessions/current`);
    const plugin = fetch(`${server.url}/api/workspaces/test-workspace/sessions/current/plugins/poll/heartbeat`, {
      method: 'POST',
    });
    // Long enough for the request to reach the server while the session is still gone.
    setTimeout(reopen, 200);

    expect((await restart).status).toBe(200);
    expect((await during).status).toBe(200);
    // Reaches the reopened session's API instead of the 404 for a missing session.
    expect(await (await plugin).json()).toEqual({ plugin: true });
    await hub.close();
  });

  it('serves saved activity before an agent wake settles, even if the wake fails', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    await hub.serveScope({ scope: 'workspace', workspaceId: 'w', workspaceRoot: '/repo', onNotice: vi.fn() });
    const records = [{ sessionId: 's', workspaceId: 'w', cwd: '/repo', name: 'Saved', createdAt: '2025-01-02' }];
    const gate = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const reviveSession = vi.fn(async () => {
      const attempt = hub.lifecycle.begin('s', 'wake');
      await gate.promise;
      hub.lifecycle.fail('s', attempt.id, new Error('offline'), { recorded: true, cancelled: false });
      return 'paused' as const;
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
      readDormantSummary: async () => {
        reading.resolve();
        await finish.promise;
        return { updatedAt: '2025-01-02' };
      },
      readDormantApi: async () => Response.json({ tasks: [1] }),
      reviveSession,
    });
    servers.push(server);
    const base = server.url + '/api/workspaces/w/sessions/s';
    const summary = fetch(base + '/summary');
    await reading.promise;
    const wake = fetch(base + '/revive', { method: 'POST', body: JSON.stringify({ automatic: true }) });
    try {
      await vi.waitFor(() => expect(reviveSession).toHaveBeenCalledOnce());
      const read = (suffix: string) => fetch(base + suffix, { signal: AbortSignal.timeout(2000) });
      expect(await (await read('/plugins/task/tasks')).json()).toEqual({ tasks: [1] });
      finish.resolve();
      expect(await (await summary).json()).toEqual({ updatedAt: '2025-01-02' });
      expect(hub.session('s')).toBeUndefined();
    } finally {
      gate.resolve();
      await wake;
    }
    expect(await (await fetch(base + '/plugins/task/tasks')).json()).toEqual({ tasks: [1] });
    expect(reviveSession).toHaveBeenCalledOnce();
    await hub.close();
  });

  it('dispatches only saved GET loaders while the same stopped record remains authorized', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    await hub.serveScope({ scope: 'workspace', workspaceId: 'w', workspaceRoot: '/repo', onNotice: vi.fn() });
    const records = [{ sessionId: 's', workspaceId: 'w', cwd: '/repo', name: 'Saved', createdAt: '2025-01-02' }];
    const readDormantApi = vi.fn(async (_record: unknown, basePath: string, request: Request) => {
      if (basePath !== 'task') return undefined;
      if (new URL(request.url).searchParams.has('move')) records.splice(0);
      return Response.json({ tasks: [1] });
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
      readDormantApi,
    });
    servers.push(server);
    const base = server.url + '/api/workspaces/w/sessions/s/plugins/task/tasks';
    expect(await (await fetch(base)).json()).toEqual({ tasks: [1] });
    expect((await fetch(base, { method: 'POST', headers: { 'x-po-csrf': '1' } })).status).toBe(404);
    expect((await fetch(base.replace('/w/', '/other/'))).status).toBe(404);
    expect(readDormantApi).toHaveBeenCalledTimes(1);
    expect((await fetch(base + '?move')).status).toBe(404);
    expect(hub.session('s')).toBeUndefined();
    await hub.close();
  });

  it('serves a stopped session its saved context detail and nothing else', async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-context-detail-'));
    // The ambient environment points elsewhere: the route must read the environment the host passed in.
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(agentDir, 'ambient'));
    try {
      writeContextDetail(
        createNodePlatform({ homeDirectory: agentDir }),
        'asleep',
        3,
        [
          {
            itemKind: 'skill',
            name: 'po-use-prompt',
            owner: '@agimon-ai/po-prompt',
            source: 'extension',
            description: 'Use prompts.',
            body: '# Prompt',
          },
        ] as never,
        { PI_CODING_AGENT_DIR: agentDir },
      );
      const hub = createHeadlessHub({
        platform: createNodePlatform(),
        manager: { closeSession: vi.fn(async () => undefined) } as never,
      });
      await hub.serveScope({
        scope: 'workspace',
        workspaceId: 'test-workspace',
        workspaceRoot: '/repo',
        onNotice: vi.fn(),
      });
      const server = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        port: 0,
        environment: { PI_CODING_AGENT_DIR: agentDir },
        privateDocuments: nodePrivateDocuments,
        dormantSessions: () => [
          { sessionId: 'asleep', workspaceId: 'test-workspace', cwd: '/repo', name: 'Asleep', createdAt: '2025-01-02' },
        ],
      });
      servers.push(server);
      const base = `${server.url}/api/workspaces/test-workspace/sessions/asleep/plugins`;

      const detail = await fetch(`${base}/context/item?kind=skill&name=po-use-prompt`);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({ revision: 3, item: { name: 'po-use-prompt' } });
      expect((await fetch(`${base}/context/item?kind=skill&name=missing`)).status).toBe(404);
      fs.rmSync(path.join(agentDir, 'po-context'), { recursive: true, force: true });
      expect(await (await fetch(`${base}/context/item?kind=skill&name=po-use-prompt`)).json()).toEqual({
        error: 'This session is stopped. Wake it to read this item.',
      });
      // Every other package API still needs the session awake.
      expect(await (await fetch(`${base}/runner/runners`)).json()).toEqual({ error: 'Session not found.' });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it('lists dormant records beside live sessions and revives one on request', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'live',
      name: 'Live',
      cwd: '/repo',
      createdAt: '2025-01-01',
      host: host().host,
    });
    const records = [
      {
        sessionId: 'asleep',
        workspaceId: 'test-workspace',
        cwd: '/repo',
        name: 'Asleep',
        createdAt: '2025-01-02',
      },
      // Already live, so it must not be offered a second time as dormant.
      { sessionId: 'live', workspaceId: 'test-workspace', cwd: '/repo', name: 'Live', createdAt: '2025-01-01' },
      // Its workspace was removed, so no HTTP list returns it and the hub must not offer it either.
      { sessionId: 'orphan', workspaceId: 'removed-workspace', cwd: '/gone', name: 'Orphan', createdAt: '2025-01-03' },
    ];
    const reviveSession = vi.fn(async () => undefined);
    const removeDormantSession = vi.fn();
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
      removeDormantSession,
      reviveSession,
    });
    servers.push(server);

    const listed = (await (await fetch(`${server.url}/api/workspaces/test-workspace/sessions`)).json()) as {
      sessions: { id: string; dormant?: boolean }[];
    };
    expect(listed.sessions.map((session) => [session.id, session.dormant ?? false])).toEqual([
      ['live', false],
      ['asleep', true],
    ]);

    // The rail reads its rows over the protocol socket, so that path is what has to carry a dormant card.
    const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws`);
    const hubRef = await client.get(PoHubContract, {});
    expect(Object.values(hubRef.sessions.value).map((session) => [session.id, session.dormant ?? false])).toEqual([
      ['live', false],
      ['asleep', true],
    ]);
    hubRef.release();
    client.dispose();
    const revived = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/revive`, {
      method: 'POST',
    });
    expect(revived.status).toBe(200);
    expect(reviveSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'asleep' }));

    // A live session and a record in another workspace are both unaddressable here.
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/live/revive`, { method: 'POST' })).status,
    ).toBe(404);
    expect((await fetch(`${server.url}/api/workspaces/other/sessions/asleep/revive`, { method: 'POST' })).status).toBe(
      404,
    );
    expect(reviveSession).toHaveBeenCalledTimes(1);

    const removed = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect(removeDormantSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'asleep' }));
    expect(reviveSession).toHaveBeenCalledTimes(1);
    await hub.close();
  });
  it('shows a released session as dormant instead of removing it', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'parent',
      name: 'Parent',
      cwd: '/repo',
      createdAt: '2025-01-01',
      host: host().host,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'step',
      name: 'Step',
      cwd: '/repo',
      createdAt: '2025-01-02',
      parentSessionId: 'parent',
      host: host().host,
    });
    const records = [
      { sessionId: 'step', workspaceId: 'test-workspace', cwd: '/repo', name: 'Step', createdAt: '2025-01-02' },
    ];
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
    });
    servers.push(server);
    const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws`);
    const hubRef = await client.get(PoHubContract, {});
    let dropped = false;
    const stop = hubRef.sessions.subscribe((sessions) => {
      if (sessions?.step === undefined) dropped = true;
    });

    await hub.sessionService.release!('step', { parentSessionId: 'parent' });

    await vi.waitFor(() => expect(hubRef.sessions.value.step).toMatchObject({ id: 'step', dormant: true }));
    expect(dropped).toBe(false);
    stop();
    hubRef.release();
    client.dispose();
    await hub.close();
  });
  const savedRoutes = ['sidebar', 'sidebar?client=native', 'summary'];
  it.each(savedRoutes)('guards a stopped %s before reading and after placement changes', async (route) => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const startedBy = { issuer: 'issuer', subject: 'alice', org: 'team' };
    const viewers = ['bob'];
    const records = [
      {
        startedBy,
        sessionId: 'asleep',
        workspaceId: 'test-workspace',
        cwd: '/repo',
        name: 'Asleep',
        createdAt: '2025-01-02',
      },
    ];
    const webComposition = { scope: 'session', plugins: ['one'] };
    const summary = { git: { branch: 'main', dirty: true }, updatedAt: '2026-01-01T00:00:00.000Z' };
    const native = route === 'sidebar?client=native';
    const result = route === 'summary' ? summary : webComposition;
    const read = vi.fn(async () => result as never);
    const reviveSession = vi.fn(async () => undefined);
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      teamMode: () => true,
      teamMember: () => true,
      sessionShares: {
        get: () => ({ visibility: 'private', view: viewers, interact: [] }),
        set: vi.fn(),
      },
      dormantSessions: () => records,
      ...(native
        ? { readDormantNativeSidebar: read }
        : route === 'sidebar'
          ? { readDormantSidebar: read }
          : { readDormantSummary: read }),
      reviveSession,
    });
    servers.push(server);

    const request = (workspace = 'test-workspace', subject = 'bob') =>
      fetch(`${server.url}/api/workspaces/${workspace}/sessions/asleep/${route}`, {
        headers: {
          'x-po-token': 'secret',
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-access': 'member',
          'x-po-api-caller-device-id': 'phone',
          'x-po-api-caller-step-up': 'verified',
          'x-po-api-caller-federation': JSON.stringify({
            principal: { issuer: 'issuer', subject },
            org: 'team',
            device: { keyId: 'key' },
          }),
        },
      });
    expect((await request('test-workspace', 'eve')).status).toBe(404);
    expect((await request('wrong')).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    expect(await (await request()).json()).toEqual(
      native ? { nativeComposition: result } : route === 'sidebar' ? { webComposition } : summary,
    );
    read.mockImplementationOnce(async () => {
      viewers.length = 0;
      return result as never;
    });
    expect((await request()).status).toBe(404);
    viewers.push('bob');
    read.mockImplementationOnce(async () => {
      records.length = 0;
      return result as never;
    });
    expect((await request()).status).toBe(404);
    expect(reviveSession).not.toHaveBeenCalled();
  });

  it('reads a dormant transcript without reviving it or accepting another workspace', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const records = [
      { sessionId: 'asleep', workspaceId: 'test-workspace', cwd: '/repo', name: 'Asleep', createdAt: '2025-01-02' },
    ];
    const readDormantTranscript = vi.fn(async () => ({
      entries: [],
      startCursor: null,
      endCursor: null,
      olderCursor: null,
      newerCursor: null,
      generation: 0,
      revision: 0,
      context: [],
    }));
    const reviveSession = vi.fn(async () => undefined);
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
      readDormantTranscript,
      reviveSession,
    });
    servers.push(server);

    const page = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?limit=10`);
    expect(page.status).toBe(200);
    expect(await page.json()).toMatchObject({ entries: [], generation: 0 });
    expect(readDormantTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'asleep', workspaceId: 'test-workspace' }),
      { limit: 10 },
      expect.anything(),
    );
    expect(reviveSession).not.toHaveBeenCalled();
    expect((await fetch(`${server.url}/api/workspaces/other/sessions/asleep/transcript`)).status).toBe(404);
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?limit=101`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?format=grouped-v2`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?format=grouped-v1&entry=1`))
        .status,
    ).toBe(400);
    const grouped = await fetch(
      `${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?limit=10&format=grouped-v1`,
    );
    expect(grouped.status).toBe(200);
    expect(readDormantTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 'asleep', workspaceId: 'test-workspace' }),
      { limit: 10, format: 'grouped-v1' },
      expect.anything(),
    );
    const itemsPage = await fetch(
      `${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?format=items-v1&items=20`,
    );
    expect(itemsPage.status).toBe(200);
    expect(readDormantTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 'asleep', workspaceId: 'test-workspace' }),
      { format: 'items-v1', items: 20 },
      expect.anything(),
    );
    for (const query of ['format=items-v1&items=51', 'format=items-v1&items=0', 'items=5', 'format=items-v1&entry=1'])
      expect(
        (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?${query}`)).status,
      ).toBe(400);
    const runPage = await fetch(
      `${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?format=activity-run-v1&cursor=run&limit=3`,
    );
    expect(runPage.status).toBe(200);
    expect(readDormantTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 'asleep' }),
      { format: 'activity-run-v1', cursor: 'run', limit: 3 },
      expect.anything(),
    );
    expect(
      (await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript?format=activity-run-v1`))
        .status,
    ).toBe(400);
    readDormantTranscript.mockRejectedValueOnce(new Error('STALE_TRANSCRIPT_CURSOR'));
    const stale = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript`);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'STALE_TRANSCRIPT_CURSOR' });
    readDormantTranscript.mockRejectedValueOnce(new Error('private path /home/user/.pi'));
    const failed = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/asleep/transcript`);
    expect(failed.status).toBe(422);
    expect(await failed.json()).toEqual({ error: 'Saved transcript is unavailable.' });
    await hub.close();
  });
  it('flags a staged update to the owner and applies it on request', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    let available = false;
    const apply = vi.fn(async () => {
      available = false;
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      compositions: () => ({ workspaces: [] }),
      stagedUpdate: { available: () => available, apply },
    });
    servers.push(server);
    const headers = { authorization: 'Bearer secret' };
    const compositions = async () => (await fetch(`${server.url}/api/compositions`, { headers })).json();
    const route = `${server.url}/api/staged-update/apply`;
    expect(await compositions()).toEqual({ workspaces: [] });
    available = true;
    expect(await compositions()).toEqual({ workspaces: [], stagedUpdate: true });

    expect((await fetch(route, { method: 'POST' })).status).toBe(401);
    expect(apply).not.toHaveBeenCalled();
    expect((await fetch(route, { method: 'POST', headers })).status).toBe(200);
    expect(apply).toHaveBeenCalledOnce();
    expect(await compositions()).toEqual({ workspaces: [] });
    await hub.close();
  });
  it('serves compositions, assets, remote requests, and directory suggestions', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-directories-'));
    temporaryDirectories.push(directory);
    fs.mkdirSync(path.join(directory, 'Alpha'));
    fs.mkdirSync(path.join(directory, 'alpine'));
    fs.writeFileSync(path.join(directory, 'also-file'), 'not a directory');
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const requestApi = vi.spyOn(hub, 'requestApi').mockImplementation(async (_mount, _basePath, request) =>
      Response.json({
        path: new URL(request.url).pathname,
        body: await request.text(),
        header: request.headers.get('x-extra'),
      }),
    );
    const requestAsset = vi.fn(async (request: Request) =>
      new URL(request.url).pathname.endsWith('/found') ? new Response('asset') : undefined,
    );
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const env = createNodePlatform().env(directory);
    // The launch cwd moves mid-test, so the admitted filesystem reads it per request.
    const files = { cwd: directory, listDir: env.listDir.bind(env), exists: env.exists.bind(env) };
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      directories: { files, homeDirectory: directory },
      compositions: () => ({
        template: { id: 'advanced', mount: { scope: 'workspace', workspaceId: 'test-workspace' } },
        workspaces: [{ id: 'test-workspace', root: '/repo' }],
      }),
      requestAsset,
      remoteCompositions: (pluginIds) => (pluginIds.includes('none') ? undefined : { pluginIds }),
    });
    servers.push(server);
    const headers = { authorization: 'Bearer secret' };
    expect(await (await fetch(`${server.url}/api/compositions`, { headers })).json()).toEqual({
      template: { id: 'advanced', mount: { scope: 'workspace', workspaceId: 'test-workspace' } },
      workspaces: [{ id: 'test-workspace', root: '/repo' }],
    });
    expect(await (await fetch(`${server.url}/api/web-plugins/found`, { headers })).text()).toBe('asset');
    expect((await fetch(`${server.url}/api/web-plugins/missing`, { headers })).status).toBe(404);
    expect(requestAsset).toHaveBeenCalledTimes(2);
    // Another host's plugin ids select this host's own copies; malformed lists never reach the host.
    const remoteRoute = (plugins: string) =>
      fetch(`${server.url}/api/compositions/remote?plugins=${encodeURIComponent(plugins)}`, { headers });
    expect(await (await remoteRoute('approval,workflows')).json()).toEqual({ pluginIds: ['approval', 'workflows'] });
    expect((await remoteRoute('none')).status).toBe(404);
    for (const bad of ['', 'Approval', '../x', 'a,,b', Array.from({ length: 201 }, (_, i) => `p${i}`).join(',')])
      expect((await remoteRoute(bad)).status).toBe(400);
    const remote = await fetch(`${server.url}/api/remote/rpc?value=1`, {
      method: 'POST',
      headers: { ...headers, 'x-extra': 'present' },
      body: 'payload',
    });
    expect(await remote.json()).toEqual({ path: '/rpc', body: 'payload', header: 'present' });
    expect(requestApi).toHaveBeenCalledWith({ scope: 'host' }, 'remote', expect.any(Request));
    expect(await (await fetch(`${server.url}/api/directories?q=`, { headers })).json()).toEqual({ directories: [] });
    expect(
      await (
        await fetch(`${server.url}/api/directories?q=${encodeURIComponent(path.join(directory, 'al'))}`, { headers })
      ).json(),
    ).toEqual({ directories: [path.join(directory, 'Alpha'), path.join(directory, 'alpine')] });
    expect(
      await (await fetch(`${server.url}/api/directories?q=${encodeURIComponent(`${directory}/`)}`, { headers })).json(),
    ).toEqual({ directories: [path.join(directory, 'Alpha'), path.join(directory, 'alpine')] });
    // Always match the known cwd, rather than depending on the random temporary root's name.
    files.cwd = path.join(directory, 'also-current');
    const sibling = await fetch(`${server.url}/api/directories?q=al`, { headers });
    expect(await sibling.json()).toEqual({
      directories: [
        path.join(directory, 'also-current'),
        path.join(directory, 'Alpha'),
        path.join(directory, 'alpine'),
      ],
    });
    files.cwd = directory;
    expect(
      await (
        await fetch(`${server.url}/api/directories?q=${encodeURIComponent(path.join(directory, 'absent', 'x'))}`, {
          headers,
        })
      ).json(),
    ).toEqual({ directories: [] });
    fs.mkdirSync(path.join(directory, '.hidden'));
    expect(
      await (
        await fetch(`${server.url}/api/directories/children?path=${encodeURIComponent(directory)}`, { headers })
      ).json(),
    ).toEqual({
      path: directory,
      parent: path.dirname(directory),
      directories: [path.join(directory, 'Alpha'), path.join(directory, 'alpine')],
    });
    const listedHome = await (await fetch(`${server.url}/api/directories/children`, { headers })).json();
    expect(listedHome).toMatchObject({ path: directory });
    const tilde = await (
      await fetch(`${server.url}/api/directories/children?path=${encodeURIComponent('~/Alpha')}`, { headers })
    ).json();
    expect(tilde).toEqual({ path: path.join(directory, 'Alpha'), parent: directory, directories: [] });
    const suggested = (await (
      await fetch(`${server.url}/api/directories?q=${encodeURIComponent('~/al')}`, { headers })
    ).json()) as { directories: string[] };
    expect(suggested.directories).toContain(path.join(directory, 'alpine'));
    fs.mkdirSync(path.join(directory, '.po'));
    fs.mkdirSync(path.join(directory, 'Alpha', '.po'));
    fs.mkdirSync(path.join(directory, 'alpine', 'nested', '.po'), { recursive: true });
    fs.mkdirSync(path.join(directory, 'node_modules', 'pkg', '.po'), { recursive: true });
    const configured = (await (await fetch(`${server.url}/api/directories/po`, { headers })).json()) as {
      directories: string[];
    };
    expect(configured.directories.sort()).toEqual([
      path.join(directory, 'Alpha'),
      path.join(directory, 'alpine', 'nested'),
    ]);
    expect((await fetch(`${server.url}/api/directories/children?path=relative`, { headers })).status).toBe(404);
    expect(
      (
        await fetch(
          `${server.url}/api/directories/children?path=${encodeURIComponent(path.join(directory, 'absent'))}`,
          { headers },
        )
      ).status,
    ).toBe(404);
    await hub.close();
  });

  it('removes a workspace and its live and dormant sessions only after cleanup succeeds, leaving project files intact', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workspace-remove-'));
    temporaryDirectories.push(root);
    const projectFile = path.join(root, 'keep.txt');
    fs.writeFileSync(projectFile, 'keep');
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession } as never });
    onTestFinished(() => hub.close());
    await hub.serveScope({ scope: 'workspace', workspaceId: 'one', workspaceRoot: root, onNotice: vi.fn() });
    await hub.serveScope({ scope: 'workspace', workspaceId: 'other', workspaceRoot: '/other', onNotice: vi.fn() });
    for (const [id, workspaceId] of [
      ['live', 'one'],
      ['untouched', 'other'],
    ] as const) {
      hub.register({ id, workspaceId, name: id, cwd: root, createdAt: 'now', host: host().host });
    }
    let records = [
      { sessionId: 'live', workspaceId: 'one', cwd: root, name: 'Live', createdAt: 'now' },
      { sessionId: 'asleep', workspaceId: 'one', cwd: root, name: 'Asleep', createdAt: 'now' },
      { sessionId: 'other-asleep', workspaceId: 'other', cwd: '/other', name: 'Other', createdAt: 'now' },
    ];
    let failCleanup = true;
    const cleanup = vi.fn(async (id: string) => {
      expect(closeSession).toHaveBeenCalledWith('live', { keepDormant: true });
      if (failCleanup) throw new Error('Output is busy.');
      records = records.filter((record) => record.sessionId !== id);
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      dormantSessions: () => records,
      removeSessionFiles: cleanup,
      removeDormantSession: (record) => cleanup(record.sessionId),
    });
    servers.push(server);
    const url = `${server.url}/api/workspaces/one`;
    for (const query of ['', '?removeSessions=false', '?removeSessions=1'])
      expect((await fetch(`${url}${query}`, { method: 'DELETE' })).status).toBe(409);
    expect(closeSession).not.toHaveBeenCalled();
    expect((await fetch(`${url}?removeSessions=true`, { method: 'DELETE' })).status).toBe(500);
    expect(hub.workspaces().some((workspace) => workspace.id === 'one')).toBe(true);
    expect(records.map((record) => record.sessionId)).toEqual(['live', 'asleep', 'other-asleep']);
    failCleanup = false;
    expect((await fetch(`${url}?removeSessions=true`, { method: 'DELETE' })).status).toBe(200);
    expect(cleanup.mock.calls.map(([id]) => id)).toEqual(['live', 'live', 'asleep']);
    expect(hub.workspaces().map((workspace) => workspace.id)).toEqual(['other']);
    expect(hub.session('untouched')).toBeDefined();
    expect(records.map((record) => record.sessionId)).toEqual(['other-asleep']);
    expect(fs.readFileSync(projectFile, 'utf8')).toBe('keep');
  });

  it('validates workspace requests and reports deletion conflicts', async () => {
    const admitWorkspace = vi.fn(async (request: { root?: string; name?: string }) => {
      if (request.name === 'Broken') throw new Error('The folder is not a repository.');
      return {
        id: 'one',
        root: request.root ?? `/default/${request.name ?? ''}`,
        ...(request.name === undefined ? {} : { name: request.name }),
      };
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      admitWorkspace,
    });
    await hub.serveScope({ scope: 'workspace', workspaceId: 'one', workspaceRoot: '/one', onNotice: vi.fn() });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      directories: { files: createNodePlatform().env(os.tmpdir()), homeDirectory: '/home/tester' },
    });
    servers.push(server);
    const post = (body: string) => fetch(`${server.url}/api/workspaces`, { method: 'POST', body });
    expect(await (await fetch(`${server.url}/api/workspaces`)).json()).toEqual({
      workspaces: [
        { id: 'one', root: '/one', available: true },
        { id: 'test-workspace', root: '/repo', available: true },
      ],
    });
    for (const body of [
      '',
      'null',
      '{}',
      '{"root":1}',
      '{"name":2}',
      '{"root":"/repo","declaration":2}',
      '{"root":"/repo","declaration":" "}',
      '{"root":"/repo","declaration":"../escape"}',
      '{"root":"/repo","instructions":2}',
      JSON.stringify({ root: '/repo', instructions: 'x'.repeat(100_001) }),
      '{"root":"  ","name":""}',
      '{"name":"../escape"}',
      '{"name":"a/b"}',
      '{"name":".hidden"}',
      `{"name":"${'x'.repeat(81)}"}`,
    ]) {
      const result = await post(body);
      expect(result.status, body).toBe(400);
    }
    expect(admitWorkspace).not.toHaveBeenCalled();
    const created = await post('{"root":"/new"}');
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ workspace: { id: 'one', root: '/new' } });
    const named = await post('{"name":"  My project  "}');
    expect(named.status).toBe(201);
    expect(await named.json()).toEqual({
      workspace: { id: 'one', root: '/default/My project', name: 'My project' },
    });
    expect(admitWorkspace).toHaveBeenLastCalledWith({ name: 'My project' });
    await post('{"root":"~/code/app","name":"App"}');
    expect(admitWorkspace).toHaveBeenLastCalledWith({ root: path.join('/home/tester', 'code', 'app'), name: 'App' });
    expect(
      (await post(JSON.stringify({ root: '/repo', declaration: ' Review ', instructions: 'Keep this text.\n' })))
        .status,
    ).toBe(201);
    expect(admitWorkspace).toHaveBeenLastCalledWith({
      root: '/repo',
      declaration: 'Review',
      instructions: 'Keep this text.\n',
    });
    const failed = await post('{"name":"Broken"}');
    expect(failed.status).toBe(422);
    expect(await failed.json()).toEqual({ error: 'The folder is not a repository.' });
    expect((await fetch(`${server.url}/api/workspaces/missing`, { method: 'DELETE' })).status).toBe(404);
    hub.register({ id: 'session', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: host().host });
    expect((await fetch(`${server.url}/api/workspaces/one`, { method: 'DELETE' })).status).toBe(409);
    await hub.closeSession('session');
    expect((await fetch(`${server.url}/api/workspaces/one`, { method: 'DELETE' })).status).toBe(200);
    expect(hub.workspaces()).toEqual([{ id: 'test-workspace', root: '/repo', available: true }]);
    await hub.close();
  });

  it('discovers declared workspaces and reports config errors without a fallback', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const declarations = {
      root: '/repo',
      declarations: [{ name: 'Review', instructions: 'Review.', workspaceId: 'review' }, { name: 'Build' }],
    };
    const declaredWorkspaces = vi.fn(async () => declarations);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      declaredWorkspaces,
      directories: { files: createNodePlatform().env(os.tmpdir()), homeDirectory: '/home/tester' },
    });
    servers.push(server);
    const result = await fetch(`${server.url}/api/directories/workspaces?path=~/repo`);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(declarations);
    expect(declaredWorkspaces).toHaveBeenCalledWith(path.join('/home/tester', 'repo'));
    expect((await fetch(`${server.url}/api/directories/workspaces`)).status).toBe(400);
    declaredWorkspaces.mockRejectedValueOnce(new Error('Invalid workspaces config.'));
    const failed = await fetch(`${server.url}/api/directories/workspaces?path=/repo`);
    expect(failed.status).toBe(422);
    expect(await failed.json()).toEqual({ error: 'Invalid workspaces config.' });
    const legacy = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(legacy);
    expect((await fetch(`${legacy.url}/api/directories/workspaces?path=/repo`)).status).toBe(404);
    await hub.close();
  });

  it('validates coordination PATCH before invoking the owner mutation', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const workspace = { id: 'one', root: '/repo' };
    hub.registerWorkspace(workspace);
    const setWorkspaceCoordination = vi.fn(async (_id: string, value: unknown, reviewToken: string) => {
      if (reviewToken !== '"fresh"') return { error: 'Stale', stale: true as const };
      return value === null ? { error: 'Policy conflict' } : { workspace };
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'owner',
      setWorkspaceCoordination,
    });
    servers.push(server);
    const patch = (body: unknown, token = 'owner', headers: Record<string, string> = {}) =>
      fetch(`${server.url}/api/workspaces/one`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify(body),
      });
    expect((await patch({ coordination: null }, 'wrong')).status).toBe(401);
    for (const body of [
      { coordination: { members: [] } },
      { coordination: { members: ['docs', 'docs'] } },
      { coordination: { members: ['docs'], root: '/repo' } },
      { coordination: null, sandbox: null },
    ])
      expect((await patch(body)).status).toBe(400);
    expect(setWorkspaceCoordination).not.toHaveBeenCalled();
    const approve = { coordination: { members: ['docs'] } };
    const clear = { coordination: null };
    for (const body of [approve, clear]) {
      expect((await patch(body)).status).toBe(428);
      expect((await patch(body, 'owner', { 'if-match': '*' })).status).toBe(412);
    }
    const reviewed = { 'if-match': '"fresh"' };
    expect((await patch(approve, 'owner', { ...reviewed, 'x-po-api-caller-locality': 'remote' })).status).toBe(403);
    expect(setWorkspaceCoordination).not.toHaveBeenCalled();
    for (const body of [approve, clear])
      expect((await patch(body, 'owner', { 'if-match': '"stale"' })).status).toBe(412);
    expect((await patch(approve, 'owner', reviewed)).status).toBe(200);
    expect(setWorkspaceCoordination).toHaveBeenLastCalledWith('one', { members: ['docs'] }, '"fresh"');
    expect((await patch(clear, 'owner', reviewed)).status).toBe(409);
    await hub.close();
  });

  it('updates instructions without a sandbox callback, with disjoint PATCH inputs', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    hub.registerWorkspace({ id: 'one', root: '/repo' });
    const setWorkspaceInstructions = vi.fn(async (id: string, instructions: string) => ({
      workspace: { id, root: '/repo', instructions },
    }));
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      setWorkspaceInstructions,
    });
    servers.push(server);
    const patch = (id: string, body: unknown) =>
      fetch(`${server.url}/api/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
    for (const body of [
      {},
      { instructions: 'text', sandbox: null },
      { instructions: null },
      { instructions: 1 },
      { instructions: 'text', extra: true },
      { instructions: 'x'.repeat(100_001) },
    ]) {
      expect((await patch('one', body)).status).toBe(400);
    }
    expect((await patch('missing', { instructions: 'text' })).status).toBe(404);
    expect(setWorkspaceInstructions).not.toHaveBeenCalled();
    for (const instructions of ['Keep whitespace.\n', '']) {
      const result = await patch('one', { instructions });
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ workspace: { id: 'one', root: '/repo', instructions } });
      expect(setWorkspaceInstructions).toHaveBeenLastCalledWith('one', instructions);
    }
    await hub.close();
  });

  it('creates sessions on the selected sibling rather than resolving its shared root', async () => {
    const createSession = vi.fn(async (_request, placement) => ({
      sessionId: 'new',
      workspaceId: placement.workspaceId,
      cwd: '/repo',
    }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn() } as never,
      createSession,
    });
    hub.registerWorkspace({ id: 'one', root: '/repo' });
    hub.registerWorkspace({ id: 'two', root: '/repo' });
    hub.register({
      workspaceId: 'two',
      id: 'new',
      name: 'New',
      cwd: '/repo',
      createdAt: '2025-01-01T00:00:00.000Z',
      host: host().host,
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const result = await fetch(`${server.url}/api/workspaces/two/sessions`, { method: 'POST', body: '{}' });
    expect(result.status).toBe(201);
    expect(await result.json()).toMatchObject({ sessionId: 'new', session: { id: 'new', workspaceId: 'two' } });
    expect(createSession).toHaveBeenCalledWith({ cwd: '/repo', name: 'repo' }, { workspaceId: 'two' });
    await hub.close();
  });

  it('sets and clears a workspace sandbox through PATCH, refusing unknown providers, and allows it while sessions exist', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    await hub.serveScope({ scope: 'workspace', workspaceId: 'one', workspaceRoot: '/one', onNotice: vi.fn() });
    const setWorkspaceSandbox = vi.fn(async (workspaceId: string, sandbox: string | null) => {
      if (sandbox !== null && sandbox !== 'container')
        return { error: `Sandbox provider '${sandbox}' is not registered.` };
      const workspace = {
        id: workspaceId,
        root: '/one',
        available: sandbox === null,
        ...(sandbox === null ? {} : { sandbox }),
      };
      hub.registerWorkspace(workspace);
      return { workspace };
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      setWorkspaceSandbox,
    });
    servers.push(server);
    const patch = (id: string, body: string) => fetch(`${server.url}/api/workspaces/${id}`, { method: 'PATCH', body });

    for (const body of ['', 'null', '{}', '{"sandbox":1}', '{"sandbox":"  "}']) {
      expect((await patch('one', body)).status, body).toBe(400);
    }
    expect((await patch('missing', '{"sandbox":"container"}')).status).toBe(404);
    expect(setWorkspaceSandbox).not.toHaveBeenCalled();

    const unknown = await patch('one', '{"sandbox":"nowhere"}');
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toEqual({ error: "Sandbox provider 'nowhere' is not registered." });
    expect(hub.workspaces()).toEqual([{ id: 'one', root: '/one', available: true }]);

    const set = await patch('one', '{"sandbox":"container"}');
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({
      workspace: { id: 'one', root: '/one', available: false, sandbox: 'container' },
    });
    expect(hub.workspaces()).toEqual([{ id: 'one', root: '/one', available: false, sandbox: 'container' }]);
    const listed = await (await fetch(`${server.url}/api/workspaces`)).json();
    expect(listed).toEqual({ workspaces: [{ id: 'one', root: '/one', available: false, sandbox: 'container' }] });

    const cleared = await patch('one', '{"sandbox":null}');
    expect(cleared.status).toBe(200);
    expect(setWorkspaceSandbox).toHaveBeenLastCalledWith('one', null);

    hub.register({ id: 'session', workspaceId: 'one', name: 'One', cwd: '/one', createdAt: 'now', host: host().host });
    const busy = await patch('one', '{"sandbox":"container"}');
    expect(busy.status).toBe(200);
    expect(setWorkspaceSandbox).toHaveBeenCalledTimes(4);
    expect(setWorkspaceSandbox).toHaveBeenLastCalledWith('one', 'container');
    expect(hub.snapshot().map((session) => session.id)).toEqual(['session']);
    await hub.close();
  });

  it('lists and resumes saved history without requiring a live session', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const saved = {
      id: 'saved-one',
      name: 'Saved',
      firstMessage: 'hello',
      createdAt: '2025-01-01',
      updatedAt: '2025-01-02',
    };
    const workspaceHistory = vi.fn(async () => [saved]);
    const resumeWorkspaceSession = vi.fn(async () => saved.id);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      workspaceHistory,
      resumeWorkspaceSession,
    });
    servers.push(server);

    const history = await fetch(`${server.url}/api/workspaces/test-workspace/history`);
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual({ sessions: [saved] });
    const endpoint = server.url + '/api/workspaces/test-workspace/history';
    const tie = { ...saved, id: 'saved-two' };
    const older = { ...saved, id: 'older', updatedAt: '2024-12-01', firstMessage: 'Needle here' };
    workspaceHistory.mockResolvedValue([older, tie, saved]);
    const first = (await (await fetch(endpoint + '?limit=1')).json()) as { nextCursor: string };
    expect(first).toEqual({ sessions: [saved], nextCursor: expect.any(String) });
    workspaceHistory.mockResolvedValue([older, tie, { ...saved, id: 'new', updatedAt: '2025-02-01' }]);
    const next = await fetch(endpoint + '?limit=2&cursor=' + encodeURIComponent(first.nextCursor));
    expect(await next.json()).toEqual({ sessions: [tie, older] });
    expect(await (await fetch(endpoint + '?limit=1&q=NEEDLE')).json()).toEqual({ sessions: [older] });
    expect((await fetch(endpoint + '?limit=0')).status).toBe(400);
    expect((await fetch(endpoint + '?cursor=bad')).status).toBe(400);
    const resumed = await fetch(`${server.url}/api/workspaces/test-workspace/resume`, {
      method: 'POST',
      body: JSON.stringify({ targetSessionId: saved.id }),
    });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({ sessionId: saved.id });
    expect(resumeWorkspaceSession).toHaveBeenCalledWith('test-workspace', saved.id);
    expect(
      (
        await fetch(`${server.url}/api/workspaces/test-workspace/resume`, {
          method: 'POST',
          body: JSON.stringify({ targetSessionId: '../escape' }),
        })
      ).status,
    ).toBe(400);
    await hub.close();
  });

  it('lists and restores removed sessions only when the host provides them', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const bare = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(bare);
    expect((await fetch(`${bare.url}/api/workspaces/test-workspace/removed`)).status).toBe(404);
    expect(
      (await fetch(`${bare.url}/api/workspaces/test-workspace/removed/gone/restore`, { method: 'POST' })).status,
    ).toBe(404);

    const removed = {
      id: 'removed-one',
      firstMessage: 'hello',
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-02T00:00:00.000Z',
      removedAt: '2025-01-02T00:00:00.000Z',
      purgeAt: '2025-01-09T00:00:00.000Z',
    };
    const removedSessions = vi.fn(async () => [removed]);
    const restoreRemovedSession = vi.fn(async (_workspaceId: string, sessionId: string) => sessionId === removed.id);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      removedSessions,
      restoreRemovedSession,
    });
    servers.push(server);

    const listed = await fetch(`${server.url}/api/workspaces/test-workspace/removed`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ sessions: [removed] });
    expect((await fetch(`${server.url}/api/workspaces/unknown/removed`)).status).toBe(404);
    const restore = (workspaceId: string, sessionId: string) =>
      fetch(`${server.url}/api/workspaces/${workspaceId}/removed/${sessionId}/restore`, { method: 'POST' });
    const restored = await restore('test-workspace', removed.id);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ ok: true });
    expect(restoreRemovedSession).toHaveBeenCalledWith('test-workspace', removed.id);
    const conflict = await restore('test-workspace', 'claimed');
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'This session is being deleted or is already gone.' });
    expect((await restore('unknown', removed.id)).status).toBe(404);
    expect((await restore('test-workspace', 'bad.id')).status).toBe(400);
    expect(restoreRemovedSession).toHaveBeenCalledTimes(2);
    await hub.close();
  });

  it('accepts only bounded browser telemetry events and records scoped API responses', async () => {
    const recordDebug = vi.fn(async () => undefined);
    const recordEvent = vi.fn(async () => undefined);
    const recordWarning = vi.fn(async () => undefined);
    const recordError = vi.fn(async () => undefined);
    const child = '00-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-01';
    const runInSpan = vi.fn(
      async (_name, _attributes, dispatch: (context?: { traceparent: string }) => Promise<Response>) =>
        dispatch({ traceparent: child }),
    );
    const telemetry = {
      recordDebug,
      recordEvent,
      recordWarning,
      recordError,
      isLevelEnabled: () => true,
      runInSpan,
    } as never;
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: vi.fn() } as never });
    const requestApi = vi.spyOn(hub, 'requestApi').mockImplementation(async () => Response.json({ ok: true }));
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, telemetry });
    servers.push(server);
    const post = (value: unknown) =>
      fetch(`${server.url}/api/telemetry/browser`, { method: 'POST', body: JSON.stringify(value) });
    for (const invalid of [
      { v: 2, events: [] },
      { v: 1, events: null },
      { v: 1, events: Array(11).fill({}) },
    ])
      expect((await post(invalid)).status).toBe(400);
    expect(recordDebug).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
    expect(
      (
        await post({
          v: 1,
          events: [
            null,
            { name: 'bad' },
            { name: 'web.browser.open', duration_ms: 12, count: 2 },
            { name: 'web.browser.close', duration_ms: -1, count: Number.NaN },
          ],
        })
      ).status,
    ).toBe(200);
    expect(recordDebug).toHaveBeenCalledWith('web.browser.open', { duration_ms: 12, count: 2 });
    expect(recordDebug).toHaveBeenCalledWith('web.browser.close', {});
    // UI trace rollups keep named scalars only; a storm is a warning.
    await post({
      v: 1,
      events: [
        {
          name: 'web.browser.ui_renders',
          level: 'warn',
          attributes: { component_name: 'Timeline', renders: 400, 'Bad-Key': 'x', nested: { a: 1 } },
        },
        { name: 'web.browser.ui_store_updates', attributes: { store_name: 'session', huge: 'x'.repeat(257) } },
      ],
    });
    expect(recordWarning).toHaveBeenCalledWith('web.browser.ui_renders', undefined, {
      component_name: 'Timeline',
      renders: 400,
    });
    expect(recordDebug).toHaveBeenCalledWith('web.browser.ui_store_updates', { store_name: 'session' });
    // A browser error keeps its bounded source and class, and only a session id this hub holds.
    vi.spyOn(hub, 'session').mockImplementation((id) => (id === 'live-session' ? ({ id } as never) : undefined));
    await post({
      v: 1,
      events: [
        {
          name: 'web.browser.error',
          source: 'window_error',
          error_name: 'TypeError',
          message: 'secret prompt text',
          stack: 'TypeError: secret\n  at frame',
          session_id: 'live-session',
          attributes: { injected: 'x' },
        },
        { name: 'web.browser.error', source: 'forged', error_name: 'not a class name', session_id: 'forged-session' },
      ],
    });
    expect(recordError).toHaveBeenCalledWith('web.browser.error', undefined, {
      source: 'window_error',
      error_name: 'TypeError',
      session_id: 'live-session',
    });
    expect(recordError).toHaveBeenCalledWith('web.browser.error', undefined, { error_name: 'UnclassifiedError' });
    const plugin = await fetch(`${server.url}/api/plugins/test/path?query=yes`, {
      method: 'POST',
      headers: {
        'x-po-api-caller-locality': 'forged',
        'x-po-api-caller-federation': '{"forged":true}',
        'x-extra': 'allowed',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01',
        tracestate: 'vendor=secret',
        baggage: 'user=secret',
      },
      body: 'content',
    });
    expect(await plugin.json()).toEqual({ ok: true });
    expect(runInSpan).toHaveBeenCalledWith(
      'po_server.plugin.request',
      expect.objectContaining({ scope: 'host', 'plugin.name': 'test', 'http.operation': 'POST other' }),
      expect.any(Function),
      { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01' },
    );
    const originalPluginRequest = requestApi.mock.calls.at(-1)?.[2];
    await fetch(`${server.url}/api/plugins/test/status/SECRET_SENTINEL?secret=SECRET_SENTINEL`);
    expect(runInSpan).toHaveBeenLastCalledWith(
      'po_server.plugin.request',
      expect.objectContaining({ 'http.operation': 'GET status' }),
      expect.any(Function),
      undefined,
    );
    await fetch(`${server.url}/api/plugins/test/SECRET_SENTINEL`);
    expect(runInSpan).toHaveBeenLastCalledWith(
      'po_server.plugin.request',
      expect.objectContaining({ 'http.operation': 'GET other' }),
      expect.any(Function),
      undefined,
    );
    for (const route of ['launch-profiles', 'management']) {
      await fetch(`${server.url}/api/plugins/profile/${route}?query=SECRET_SENTINEL`);
      expect(recordDebug).toHaveBeenCalledWith(
        'po_server.plugin.response',
        expect.objectContaining({ 'plugin.name': 'profile', 'http.operation': `GET ${route}` }),
      );
    }
    expect(JSON.stringify(runInSpan.mock.calls.map((call) => call[1]))).not.toContain('SECRET_SENTINEL');
    expect(requestApi).toHaveBeenCalledWith({ scope: 'host' }, 'test', expect.any(Request));
    const forwarded = originalPluginRequest;
    expect(forwarded?.headers.get('x-po-api-caller-locality')).toBe('local');
    expect(forwarded?.headers.get('x-po-api-caller-step-up')).toBe('not-required');
    expect(forwarded?.headers.get('x-po-api-caller-device-id')).toBeNull();
    expect(forwarded?.headers.get('x-extra')).toBe('allowed');
    expect(forwarded?.headers.get('x-po-api-caller-federation')).toBeNull();
    // The package API is parented to the request span, and caller trace state never crosses the seam.
    expect(forwarded?.headers.get('traceparent')).toBe(child);
    expect(forwarded?.headers.get('tracestate')).toBeNull();
    expect(forwarded?.headers.get('baggage')).toBeNull();
    expect(recordDebug).toHaveBeenCalledWith(
      'po_server.plugin.response',
      expect.objectContaining({
        scope: 'host',
        status: 200,
        request_bytes: 'content'.length,
        response_bytes: JSON.stringify({ ok: true }).length,
        response_kind: 'json',
      }),
    );
    // An empty 204 is an idle poll answer and records no response event.
    requestApi.mockResolvedValueOnce(new Response(null, { status: 204 }));
    recordDebug.mockClear();
    expect((await fetch(`${server.url}/api/plugins/test/events`)).status).toBe(204);
    expect(recordDebug).not.toHaveBeenCalled();
    await hub.close();
  });

  it.each(['disconnect', 'shutdown'])('cancels a late response after %s while fetch is pending', async (closure) => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    await hub.serveScope({ scope: 'host', cwd: '/repo', onNotice: vi.fn() });
    let finish!: (response: Response) => void;
    let forwarded!: Request;
    vi.spyOn(hub, 'requestApi').mockImplementation(async (_mount, _basePath, request) => {
      forwarded = request;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    const onNotice = vi.fn();
    const cancel = vi.fn();
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, onNotice });
    servers.push(server);
    onTestFinished(() => hub.close());
    const request = http.get(`${server.url}/api/plugins/test/stream`);
    request.on('error', () => undefined); // The peer deliberately closes without receiving headers.
    onTestFinished(() => {
      request.destroy();
    });
    await vi.waitFor(() => expect(forwarded).toBeDefined());
    if (closure === 'shutdown') await server.close();
    else request.destroy();
    await vi.waitFor(() => expect(forwarded.signal.aborted).toBe(true));
    finish(new Response(new ReadableStream<Uint8Array>({ cancel })));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onNotice).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it('distinguishes a disconnected plugin caller from an upstream abort before headers', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    await hub.serveScope({ scope: 'host', cwd: '/repo', onNotice: vi.fn() });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    let markCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => (markCancelled = resolve));
    vi.spyOn(hub, 'requestApi')
      .mockImplementationOnce(async (_mount, _basePath, request) => {
        markStarted();
        await new Promise<void>((resolve) => request.signal.addEventListener('abort', () => resolve(), { once: true }));
        markCancelled();
        request.signal.throwIfAborted();
        throw new Error('Expected cancellation');
      })
      .mockRejectedValueOnce(new DOMException('Upstream aborted', 'AbortError'));
    const onNotice = vi.fn();
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, onNotice });
    servers.push(server);
    onTestFinished(() => hub.close());
    const url = `${server.url}/api/plugins/test/poll`;
    const controller = new AbortController();
    const pending = fetch(url, { signal: controller.signal });
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await cancelled;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onNotice).not.toHaveBeenCalled();

    const upstream = await fetch(url);
    expect(upstream.status).toBe(500);
    expect(onNotice).toHaveBeenCalledWith('Headless request failed: Upstream aborted');
  });

  it('ignores client stream disconnects but reports upstream premature closes', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    await hub.serveScope({ scope: 'host', cwd: '/repo', onNotice: vi.fn() });
    const cancel = vi.fn();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    vi.spyOn(hub, 'requestApi').mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller;
              controller.enqueue(new TextEncoder().encode('first chunk'));
            },
            cancel,
          }),
        ),
    );
    const onNotice = vi.fn();
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, onNotice });
    servers.push(server);
    onTestFinished(() => hub.close());

    await new Promise<void>((resolve, reject) => {
      const request = http.get(`${server.url}/api/plugins/test/stream`, (response) => {
        if (response.statusCode !== 200) {
          reject(new Error(`Unexpected status ${response.statusCode}`));
          response.resume();
          return;
        }
        response.once('data', () => {
          response.destroy();
          resolve();
        });
        response.on('error', reject);
      });
      request.on('error', reject);
    });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    // Wait for the request rejection handler, not just the stream's cancel callback.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onNotice).not.toHaveBeenCalled();

    const upstream = await fetch(`${server.url}/api/plugins/test/stream`);
    const consumed = upstream.text();
    body.error(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
    await expect(consumed).rejects.toThrow();
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith('Headless request failed: Premature close'));
  });

  it('preserves verified federation caller stamps through token-authenticated plugin dispatch', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const requestApi = vi.spyOn(hub, 'requestApi').mockImplementation(async (_mount, _basePath, request) =>
      Response.json({
        stamp: request.headers.get('x-po-api-caller-federation'),
        authorization: request.headers.get('authorization'),
        locality: request.headers.get('x-po-api-caller-locality'),
      }),
    );
    await hub.serveScope({ scope: 'host', cwd: '/repo', onNotice: vi.fn() });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    const stamp = JSON.stringify({
      principal: { issuer: 'https://issuer.example', subject: 'person' },
      org: 'org',
      device: { keyId: 'device' },
      via: { callingHostId: 'caller', grantId: 'grant' },
    });
    const response = await fetch(`${server.url}/api/plugins/test/path`, {
      headers: {
        authorization: 'Bearer secret',
        'x-po-api-caller-locality': 'remote',
        'x-po-api-caller-device-id': 'paired',
        'x-po-api-caller-step-up': 'verified',
        'x-po-api-caller-federation': stamp,
      },
    });
    expect(await response.json()).toEqual({ stamp, authorization: null, locality: 'remote' });
    expect(requestApi).toHaveBeenCalledWith({ scope: 'host' }, 'test', expect.any(Request));
    // The loopback po-web proxy strips caller stamps and sends only the token: that is the local owner.
    const legacy = await fetch(`${server.url}/api/plugins/test/path`, { headers: { authorization: 'Bearer secret' } });
    expect(await legacy.json()).toEqual({ stamp: null, authorization: null, locality: 'local' });
    await hub.close();
  });

  it('records who started a session only from caller stamps the token-holding proxy forwards', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const createGeneralSession = vi.fn(async () => ({ sessionId: 'general' }));
    const stamp = JSON.stringify({
      principal: { issuer: 'https://issuer.example', subject: 'person' },
      org: 'org',
      device: { keyId: 'device' },
      via: { callingHostId: 'caller', grantId: 'grant' },
    });
    const stamped = {
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'paired',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-federation': stamp,
    };
    const guarded = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      createGeneralSession,
    });
    const open = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      createGeneralSession,
    });
    servers.push(guarded, open);
    const create = (url: string, headers: Record<string, string>) =>
      fetch(`${url}/api/sessions`, { method: 'POST', headers, body: '{}' });

    await create(guarded.url, { authorization: 'Bearer secret', ...stamped });
    expect(createGeneralSession).toHaveBeenLastCalledWith({
      startedBy: { issuer: 'https://issuer.example', subject: 'person', org: 'org' },
    });
    // The local proxy sends the token without stamps: an unattributed, local start.
    await create(guarded.url, { authorization: 'Bearer secret' });
    expect(createGeneralSession).toHaveBeenLastCalledWith({});
    // A partial stamp is contradictory, so even the token holder names no one with it.
    await create(guarded.url, { authorization: 'Bearer secret', 'x-po-api-caller-federation': stamp });
    expect(createGeneralSession).toHaveBeenLastCalledWith({});
    // Without a host token nobody is trusted to stamp, so a forged stamp names no one.
    await create(open.url, stamped);
    expect(createGeneralSession).toHaveBeenLastCalledWith({});
    expect(createGeneralSession).toHaveBeenCalledTimes(4);
    await hub.close();
  });
  it('creates a workspace-free session only for authenticated validated requests and returns hydration data', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    const createGeneralSession = vi.fn(async () => {
      hub.registerWorkspace({ id: 'internal', root: '/internal', kind: 'session', available: true });
      hub.register({
        id: 'general',
        workspaceId: 'internal',
        cwd: '/internal/session-one',
        name: 'Notes',
        createdAt: 'now',
        host: host().host,
      });
      return { sessionId: 'general' };
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      createGeneralSession,
    });
    servers.push(server);
    const request = (body: unknown, authenticated = true) =>
      fetch(`${server.url}/api/sessions`, {
        method: 'POST',
        headers: authenticated ? { authorization: 'Bearer secret' } : {},
        body: JSON.stringify(body),
      });
    expect((await request({}, false)).status).toBe(401);
    for (const body of [
      null,
      [],
      { name: 1 },
      { cwd: '' },
      { cwd: null },
      { workspaceId: 'forged' },
      { kind: 'session' },
    ])
      expect((await request(body)).status).toBe(400);
    expect(createGeneralSession).not.toHaveBeenCalled();
    const response = await request({ name: 'Notes' });
    expect(response.status).toBe(201);
    expect(createGeneralSession).toHaveBeenCalledWith({ name: 'Notes' });
    expect(await response.json()).toEqual({
      sessionId: 'general',
      workspace: { id: 'internal', root: '/internal', kind: 'session', available: true },
      session: expect.objectContaining({ id: 'general', workspaceId: 'internal', cwd: '/internal/session-one' }),
    });
    const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws?token=secret`);
    const remote = await client.get(PoHubContract, {});
    expect(remote.workspaces.value.internal?.kind).toBe('session');
    remote.release();
    client.dispose();
    for (const method of ['PATCH', 'DELETE']) {
      const protectedResponse = await fetch(`${server.url}/api/workspaces/internal`, {
        method,
        headers: { authorization: 'Bearer secret' },
        body: method === 'PATCH' ? JSON.stringify({ instructions: 'forged' }) : undefined,
      });
      expect(protectedResponse.status).toBe(409);
    }
    expect(
      (
        await fetch(`${server.url}/api/workspaces/internal/sessions`, {
          method: 'POST',
          headers: { authorization: 'Bearer secret' },
          body: '{}',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await fetch(`${server.url}/api/workspaces`, {
          method: 'POST',
          headers: { authorization: 'Bearer secret' },
          body: JSON.stringify({ name: 'forged', kind: 'session' }),
        })
      ).status,
    ).toBe(400);
    await hub.close();
  });

  it('reports unsupported workspace-free creation rather than choosing a directory', async () => {
    const createSession = vi.fn();
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never, createSession });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    expect((await fetch(`${server.url}/api/sessions`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect(createSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it('keeps session creation working for a verified browser bundle from before workspace routes', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', cwd: '/repo' }));
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never, createSession });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    const request = (body: unknown) =>
      fetch(`${server.url}/api/sessions`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(body),
      });

    expect((await request({ cwd: '' })).status).toBe(400);
    const response = await request({ cwd: '/repo', name: 'test' });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ sessionId: 'created' });
    expect(createSession).toHaveBeenCalledWith({ cwd: '/repo', name: 'test' });
    await hub.close();
  });
  it('accepts request-local coordinator profiles and returns typed recovery without bypassing authorization', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const required = { profileRequired: true as const, error: 'Choose a profile.' };
    const addCoordinator = vi.fn().mockResolvedValueOnce(required).mockResolvedValue({ sessionId: 'c', created: true });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      addCoordinator,
    });
    servers.push(server);
    const post = (body: unknown, token = 'secret') =>
      fetch(`${server.url}/api/coordinators`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    expect((await post({}, 'wrong')).status).toBe(401);
    for (const profile of ['', ' ', null, 1]) expect((await post({ profile })).status).toBe(400);
    expect(addCoordinator).not.toHaveBeenCalled();
    const missing = await post({});
    expect(missing.status).toBe(422);
    expect(await missing.json()).toEqual(required);
    expect((await post({ workspaceId: 'w', profile: ' lin ' })).status).toBe(200);
    expect(addCoordinator).toHaveBeenLastCalledWith('w', 'lin');
    await hub.close();
  });

  it('marks an assistant only from the literal Create assistant intent on person-facing create routes', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', cwd: '/repo' }));
    const createGeneralSession = vi.fn(async () => ({ sessionId: 'general' }));
    const addCoordinator = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 'coordinator', created: true })
      .mockResolvedValue({ sessionId: 'existing', created: false });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never, createSession });
    const setAssistant = vi.fn(async () => ({ ok: true as const, revision: 1 }));
    const setName = vi.fn(async () => undefined);
    vi.spyOn(hub, 'runtime').mockReturnValue({ setAssistant, setName } as never);
    vi.spyOn(hub, 'session').mockImplementation((id) =>
      id === 'created'
        ? undefined
        : ({ id, name: 'Default title', profile: { name: 'ada', displayName: 'Ada-Chief of Staff' } } as never),
    );
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      createGeneralSession,
      addCoordinator,
    });
    servers.push(server);
    const post = (path: string, body: unknown) =>
      fetch(`${server.url}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(body),
      });

    for (const bot of [false, {}, { wakePeriodMs: 900000 }, 'true', 1, null]) {
      expect((await post('/api/sessions', { bot })).status).toBe(400);
      expect((await post('/api/sessions', { cwd: '/repo', bot })).status).toBe(400);
      expect((await post('/api/coordinators', { bot })).status).toBe(400);
    }
    expect(createGeneralSession).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(addCoordinator).not.toHaveBeenCalled();
    expect(setAssistant).not.toHaveBeenCalled();

    expect((await post('/api/sessions', {})).status).toBe(201);
    expect(setAssistant).not.toHaveBeenCalled();
    expect(setName).not.toHaveBeenCalled();
    // The marker is never forwarded to the session service.
    expect((await post('/api/sessions', { bot: true })).status).toBe(201);
    expect(createGeneralSession).toHaveBeenLastCalledWith({});
    expect(setAssistant).toHaveBeenLastCalledWith({ bot: {}, expectedRevision: 0 });
    expect(setName).toHaveBeenCalledExactlyOnceWith('Ada-Chief of Staff');
    expect((await post('/api/sessions', { cwd: '/repo', bot: true })).status).toBe(201);
    expect(setAssistant).toHaveBeenCalledTimes(2);
    expect(setName).toHaveBeenCalledTimes(1);
    expect((await post('/api/coordinators', { bot: true })).status).toBe(200);
    expect(setAssistant).toHaveBeenCalledTimes(3);
    expect(setName).toHaveBeenNthCalledWith(2, 'Ada-Chief of Staff');
    // An existing coordinator is not re-marked or renamed.
    expect((await post('/api/coordinators', { bot: true })).status).toBe(200);
    expect(setAssistant).toHaveBeenCalledTimes(3);
    expect(setName).toHaveBeenCalledTimes(2);
    await hub.close();
  });

  it('reads, sets and clears an assistant period override on a sleeping assistant without reviving it', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    let record: Record<string, unknown> = {
      sessionId: 'sleeper',
      workspaceId: 'w',
      cwd: '/repo',
      name: 'Sleeper',
      createdAt: '2026-01-01T00:00:00.000Z',
      bot: {},
      botRevision: 2,
    };
    const plain = { ...record, sessionId: 'plain', bot: undefined, botRevision: undefined };
    const setDormantAssistant = vi.fn(async (_record: unknown, bot: unknown, revision: number) => {
      record = { ...record, bot, botRevision: revision };
    });
    const reviveSession = vi.fn();
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      dormantSessions: () => [record, plain] as never,
      setDormantAssistant,
      reviveSession,
    });
    servers.push(server);
    const call = (id: string, method: string, body?: unknown, token = 'secret') =>
      fetch(`${server.url}/api/workspaces/w/sessions/${id}/bot`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    expect((await call('sleeper', 'GET', undefined, 'wrong')).status).toBe(401);
    expect(await (await call('sleeper', 'GET')).json()).toEqual({ bot: {}, revision: 2 });
    expect(await (await call('plain', 'GET')).json()).toEqual({ revision: 0 });
    expect((await call('missing', 'GET')).status).toBe(404);

    for (const wakePeriodMs of [899999, 604800001, 1.5, '3600000', undefined])
      expect((await call('sleeper', 'PUT', { wakePeriodMs, revision: 2 })).status).toBe(400);
    expect((await call('sleeper', 'PUT', { wakePeriodMs: 3600000 })).status).toBe(400);
    expect((await call('sleeper', 'PUT', { wakePeriodMs: 3600000, revision: 2, bot: {} })).status).toBe(400);
    expect((await call('plain', 'PUT', { wakePeriodMs: 3600000, revision: 0 })).status).toBe(409);
    expect(setDormantAssistant).not.toHaveBeenCalled();

    const stale = await call('sleeper', 'PUT', { wakePeriodMs: 3600000, revision: 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ bot: {}, revision: 2 });

    const set = await call('sleeper', 'PUT', { wakePeriodMs: 3600000, revision: 2 });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ bot: { wakePeriodMs: 3600000 }, revision: 3 });
    expect(await (await call('sleeper', 'GET')).json()).toEqual({ bot: { wakePeriodMs: 3600000 }, revision: 3 });
    const range = await call('sleeper', 'PUT', {
      wakeMinPeriodMs: 900_000,
      wakeMaxPeriodMs: 3_600_000,
      revision: 3,
    });
    expect(range.status).toBe(200);
    expect(await range.json()).toEqual({
      bot: { wakeMinPeriodMs: 900_000, wakeMaxPeriodMs: 3_600_000 },
      revision: 4,
    });
    const combined = await call('sleeper', 'PUT', {
      wakePeriodMs: 1_800_000,
      wakeMinPeriodMs: 900_000,
      wakeMaxPeriodMs: 7_200_000,
      revision: 4,
    });
    expect(combined.status).toBe(200);
    expect(await combined.json()).toEqual({
      bot: { wakePeriodMs: 1_800_000, wakeMinPeriodMs: 900_000, wakeMaxPeriodMs: 7_200_000 },
      revision: 5,
    });
    for (const invalid of [
      { wakeMinPeriodMs: 899_999, revision: 5 },
      { wakeMaxPeriodMs: 604_800_001, revision: 5 },
      { wakeMinPeriodMs: 3_600_000, wakeMaxPeriodMs: 1_800_000, revision: 5 },
      { wakeMinPeriodMs: 900_000.5, revision: 5 },
      { revision: 5 },
    ])
      expect((await call('sleeper', 'PUT', invalid)).status).toBe(400);
    const cleared = await call('sleeper', 'PUT', { wakePeriodMs: null, revision: 5 });
    expect(await cleared.json()).toEqual({ bot: {}, revision: 6 });
    expect(reviveSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it('ensures the home coordinator through a strict body and answers 501 without a host binding', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const bare = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(bare);
    const ensureHomeCoordinator = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 'home', created: true })
      .mockResolvedValue({ sessionId: 'home', created: false });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      ensureHomeCoordinator,
    });
    servers.push(server);
    const post = (url: string, body: unknown) =>
      fetch(`${url}/api/coordinators/home`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(body),
      });

    expect((await post(bare.url, { profile: 'ada', name: 'ada' })).status).toBe(501);
    for (const body of [
      {},
      { profile: 'ada' },
      { name: 'ada' },
      { profile: ' ', name: 'ada' },
      { profile: 'ada', name: 'ada', model: '' },
      { profile: 'ada', name: 'ada', sessionProvenance: 'coordinator' },
      [],
    ])
      expect((await post(server.url, body)).status).toBe(400);
    expect(ensureHomeCoordinator).not.toHaveBeenCalled();

    const first = await post(server.url, { profile: ' ada ', name: 'ada', model: 'openai/gpt-5' });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ sessionId: 'home', created: true });
    expect(ensureHomeCoordinator).toHaveBeenLastCalledWith({ profile: 'ada', name: 'ada', model: 'openai/gpt-5' });
    const again = await post(server.url, { profile: 'ada', name: 'ada' });
    expect(await again.json()).toEqual({ sessionId: 'home', created: false });
    expect(ensureHomeCoordinator).toHaveBeenLastCalledWith({ profile: 'ada', name: 'ada' });

    ensureHomeCoordinator.mockRejectedValueOnce(new Error('Unknown profile.'));
    const failed = await post(server.url, { profile: 'nope', name: 'ada' });
    expect(failed.status).toBe(422);
    expect(await failed.json()).toEqual({ error: 'Unknown profile.' });
    await hub.close();
  });

  it('forwards a launch profile choice on every create route and keeps omitted, named and none apart', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', cwd: '/repo' }));
    const createGeneralSession = vi.fn(async () => ({ sessionId: 'general' }));
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never, createSession });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      createGeneralSession,
    });
    servers.push(server);
    const post = (path: string, body: unknown) =>
      fetch(`${server.url}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(body),
      });
    const workspace = '/api/workspaces/test-workspace/sessions';

    expect((await post(workspace, { name: 'a', selection: { profile: 'work' } })).status).toBe(201);
    expect(createSession).toHaveBeenLastCalledWith(
      { cwd: '/repo', name: 'a', selection: { profile: 'work' } },
      { workspaceId: 'test-workspace' },
    );
    expect((await post(workspace, { name: 'b', selection: { profile: null } })).status).toBe(201);
    expect(createSession).toHaveBeenLastCalledWith(
      { cwd: '/repo', name: 'b', selection: { profile: null } },
      { workspaceId: 'test-workspace' },
    );
    // Omitted and an empty selection both leave defaults eligible: no selection reaches the host.
    for (const body of [{ name: 'c' }, { name: 'c', selection: {} }]) {
      expect((await post(workspace, body)).status).toBe(201);
      expect(createSession).toHaveBeenLastCalledWith({ cwd: '/repo', name: 'c' }, { workspaceId: 'test-workspace' });
    }

    expect((await post('/api/sessions', { name: 'g', selection: { profile: 'work' } })).status).toBe(201);
    expect(createGeneralSession).toHaveBeenLastCalledWith({ name: 'g', selection: { profile: 'work' } });
    expect((await post('/api/sessions', { selection: { profile: null } })).status).toBe(201);
    expect(createGeneralSession).toHaveBeenLastCalledWith({ selection: { profile: null } });
    expect((await post('/api/sessions', { name: 'g' })).status).toBe(201);
    expect(createGeneralSession).toHaveBeenLastCalledWith({ name: 'g' });

    expect((await post('/api/sessions', { cwd: '/repo', name: 'x', selection: { profile: 'work' } })).status).toBe(201);
    expect(createSession).toHaveBeenLastCalledWith({
      cwd: '/repo',
      name: 'x',
      selection: { profile: 'work' },
    });
    await hub.close();
  });

  it('rejects a malformed or over-reaching launch selection before any session is created', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', cwd: '/repo' }));
    const createGeneralSession = vi.fn(async () => ({ sessionId: 'general' }));
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never, createSession });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      createGeneralSession,
    });
    servers.push(server);
    const post = (path: string, body: unknown) =>
      fetch(`${server.url}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: JSON.stringify(body),
      });
    const selections = [
      null,
      [],
      'work',
      5,
      { profile: '' },
      { profile: '   ' },
      { profile: 5 },
      { profile: false },
      { profile: ['a'] },
      { profile: '--model' },
      { profile: 'x'.repeat(201) },
      { profile: 'a\nb' },
      { preset: 'minimal' },
      { profile: 'work', domains: [] },
      { profile: 'work', modes: ['voice'] },
    ];
    for (const selection of selections)
      for (const path of ['/api/sessions', '/api/workspaces/test-workspace/sessions'])
        expect((await post(path, { selection })).status, JSON.stringify({ path, selection })).toBe(400);
    for (const path of ['/api/sessions', '/api/workspaces/test-workspace/sessions'])
      for (const body of [{ sessionProvenance: 'coordinator' }, { cwd: '/repo', sessionProvenance: 'coordinator' }])
        expect((await post(path, body)).status, JSON.stringify({ path, body })).toBe(400);
    expect(createSession).not.toHaveBeenCalled();
    expect(createGeneralSession).not.toHaveBeenCalled();
    await hub.close();
  });

  it('creates a root session through the global service without inventing a parent', async () => {
    const createSession = vi.fn(async () => ({ sessionId: 'created', cwd: '/repo' }));
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never, createSession });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    const request = (body: unknown, authenticated = true) =>
      fetch(`${server.url}/api/workspaces/test-workspace/sessions`, {
        method: 'POST',
        headers: authenticated ? { authorization: 'Bearer secret' } : {},
        body: JSON.stringify(body),
      });
    expect((await request({ cwd: '/repo' }, false)).status).toBe(401);
    expect((await request({ name: 1 })).status).toBe(400);
    expect(createSession).not.toHaveBeenCalled();
    const response = await request({ cwd: '/repo', name: 'test', parentSessionId: 'forged' });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ sessionId: 'created' });
    expect(createSession).toHaveBeenCalledWith({ cwd: '/repo', name: 'test' }, { workspaceId: 'test-workspace' });
    await hub.close();
  });

  it('authenticates HTTP requests and keeps the retired frame route unavailable', async () => {
    const session = host();
    const requestSessionApi = vi.fn(async () => Response.json({ ok: true }));
    const closeSession = vi.fn(async () => undefined);
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      requestSessionApi,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: '2025-01-01T00:00:00.000Z',
      host: session.host,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      directories: { files: createNodePlatform().env('/'), homeDirectory: os.tmpdir() },
    });
    servers.push(server);

    const unauthorized = await fetch(`${server.url}/api/workspaces/test-workspace/sessions`);
    expect(unauthorized.status).toBe(401);
    // Digest comparison still rejects a wrong token of the same length, a prefix, and a longer one.
    for (const wrong of ['secreT', 'secre', 'secret-longer', '']) {
      for (const headers of [{ authorization: `Bearer ${wrong}` }, { 'x-po-token': wrong }])
        expect((await fetch(`${server.url}/api/workspaces/test-workspace/sessions`, { headers })).status).toBe(401);
      expect(
        (await fetch(`${server.url}/api/workspaces/test-workspace/sessions?token=${encodeURIComponent(wrong)}`)).status,
      ).toBe(401);
    }
    for (const accepted of [
      fetch(`${server.url}/api/workspaces/test-workspace/sessions`, { headers: { 'x-po-token': 'secret' } }),
      fetch(`${server.url}/api/workspaces/test-workspace/sessions?token=secret`),
    ])
      expect((await accepted).status).toBe(200);
    const response = await fetch(`${server.url}/api/workspaces/test-workspace/sessions`, {
      headers: { authorization: 'Bearer secret' },
    });
    expect(await response.json()).toEqual({
      sessions: [
        {
          id: 'one',
          workspaceId: 'test-workspace',
          name: 'One',
          cwd: '/repo',
          createdAt: '2025-01-01T00:00:00.000Z',
          updatedAt: '2025-01-01T00:00:00.000Z',
          phase: 'idle',
          phaseSince: '2025-01-01T00:00:00.000Z',
          attach: 'attached',
          pendingMessageCount: 0,
          everPrompted: false,
          awaitingInput: false,
        },
      ],
    });
    const directories = await fetch(`${server.url}/api/directories?q=repo`, {
      headers: { authorization: 'Bearer secret' },
    });
    const directoryBody = (await directories.json()) as { directories: string[] };
    expect(directoryBody.directories).toContain('/repo');

    const retired = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one/frame`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'prompt', text: 'hello' }),
    });
    expect(retired.status).toBe(404);

    const apiResponse = await fetch(
      `${server.url}/api/workspaces/test-workspace/sessions/one/plugins/test-api/value?x=1`,
      {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: 'payload',
      },
    );
    expect(await apiResponse.json()).toEqual({ ok: true });
    expect(requestSessionApi).toHaveBeenCalledWith(
      { sessionId: 'one', workspaceId: 'test-workspace', cwd: '/repo', name: 'One' },
      expect.objectContaining({
        basePath: 'test-api',
        path: '/value?x=1',
        method: 'POST',
        body: new Uint8Array(Buffer.from('payload')),
      }),
    );

    const plugin = await fetch(`${server.url}/api/plugin/test-api/value?session=one&x=2`, {
      headers: { authorization: 'Bearer secret' },
    });
    expect(plugin.status).toBe(404);

    const stopped = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer secret' },
    });
    expect(await stopped.json()).toEqual({ ok: true });
    expect(closeSession).toHaveBeenCalledWith('one');
    expect(hub.session('one')).toBeUndefined();
    await hub.close();
  });

  it('hosts discovery, channels, and isolated session services over the Pi byte protocol', async () => {
    const first = host();
    const second = host();
    const third = host();
    const disconnected = vi.fn();
    const receive = vi.fn();
    let channelHost: Parameters<PoHubChannel['start']>[0] | undefined;
    const channel: PoHubChannel = {
      frameType: 'test_channel',
      receive: (scope, payload, connection) => receive(scope, payload, connection),
      disconnected,
      start: (hostApi) => {
        channelHost = hostApi;
        return {
          payloadFor: () => ({ ready: true }),
          homeFor: (scope) => ({
            coverage: 'ready',
            entities: [
              {
                id: scope.sessionId,
                sessionId: scope.sessionId,
                kind: 'decision',
                title: 'Choose',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          }),
          close: () => undefined,
        };
      },
    };
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.register({
      id: 'one',
      workspaceId: 'workspace-one',
      webComposition: {
        id: 'composition-one',
        scope: 'session',
        revision: 1,
        manifestUrl: '/manifest',
        rawAssetBaseUrl: '/raw',
        verifiedAssetBaseUrl: '/verified',
        pluginEntries: [['alpha', '/entry.js']],
        assetPaths: ['/entry.js'],
        stylePaths: [],
        channels: [],
        plugins: [],
      },
      name: 'One',
      cwd: '/one',
      createdAt: '2025-01-01T00:00:00.000Z',
      host: first.host,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'two',
      name: 'Two',
      cwd: '/two',
      createdAt: 'invalid',
      host: second.host,
    });
    hub.registerChannel(channel);
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws?token=secret`);
    const hubRef = await client.get(PoHubContract, {});
    const home = await hubRef.readHome({ limit: 1 });
    expect(home.total).toBe(2);
    expect(home.items).toHaveLength(1);
    expect(home.nextOffset).toBe(1);
    expect(home.counts.decision).toBe(2);

    expect(hubRef.sessions.value).toEqual({
      one: {
        id: 'one',
        workspaceId: 'workspace-one',
        webComposition: {
          id: 'composition-one',
          scope: 'session',
          revision: 1,
          manifestUrl: '/manifest',
          rawAssetBaseUrl: '/raw',
          verifiedAssetBaseUrl: '/verified',
          pluginEntries: [['alpha', '/entry.js']],
          assetPaths: ['/entry.js'],
          stylePaths: [],
          channels: [],
          plugins: [],
        },
        name: 'One',
        cwd: '/one',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
        phase: 'idle',
        phaseSince: '2025-01-01T00:00:00.000Z',
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: false,
        awaitingInput: false,
      },
      two: {
        id: 'two',
        workspaceId: 'test-workspace',
        name: 'Two',
        cwd: '/two',
        createdAt: 'invalid',
        updatedAt: 'invalid',
        phase: 'idle',
        phaseSince: 'invalid',
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: false,
        awaitingInput: false,
      },
    });

    first.emitFrame({ type: 'agent_start' });
    await vi.waitFor(() => expect(hubRef.sessions.value.one).toMatchObject({ phase: 'turn', everPrompted: true }));
    await expect(client.get(PoChannelsContract, { sessionId: 'missing' })).rejects.toThrow();
    let channels = await client.get(PoChannelsContract, { sessionId: 'one' });
    await vi.waitFor(() => expect(channels.latest.value.test_channel).toEqual({ ready: true }));
    await channels.receive({ type: 'test_channel', payload: { action: 'run' } });
    expect(receive).toHaveBeenCalledWith(
      { sessionId: 'one', workspaceId: 'workspace-one', cwd: '/one', name: 'One' },
      { action: 'run' },
      expect.objectContaining({ connectionId: expect.any(String) }),
    );
    const connectionId = (receive.mock.calls[0]![2] as { connectionId: string }).connectionId;
    channelHost?.publishToConnection?.(connectionId, 'one', { targeted: true });
    await vi.waitFor(() => expect(channels.latest.value.test_channel).toEqual({ targeted: true }));
    channelHost?.publishToConnection?.('another-client', 'one', { hidden: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(channels.latest.value.test_channel).toEqual({ targeted: true });

    hub.register({
      workspaceId: 'test-workspace',
      id: 'three',
      name: 'Three',
      cwd: '/three',
      createdAt: 'now',
      host: third.host,
    });
    await vi.waitFor(() => expect(hubRef.sessions.value.three).toMatchObject({ id: 'three' }));
    await hub.closeSession('three');
    await vi.waitFor(() => expect(hubRef.sessions.value.three).toBeUndefined());
    channels.release();
    channels = await client.get(PoChannelsContract, { sessionId: 'one' });

    await expect(client.get(PoSessionContract, { sessionId: 'missing' })).rejects.toThrow();
    const sessionRef = await client.get(PoSessionContract, { sessionId: 'one' });
    await sessionRef.prompt({ text: 'hello', waitFor: 'accepted' });
    expect(first.runtime.submitPrompt).toHaveBeenCalledWith('hello', undefined, 'steer', undefined, { kind: 'host' });
    expect(second.runtime.submitPrompt).not.toHaveBeenCalled();

    sessionRef.release();
    channels.release();
    hubRef.release();
    client.dispose();
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledTimes(1));
    await hub.close();
  });

  it('keeps a sibling Pi attachment and HTTP health alive when stalled prompt admission exits', async () => {
    const first = host();
    const second = host();
    vi.mocked(first.runtime.submitPrompt).mockImplementation(() => new Promise(() => undefined));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    for (const [id, session] of [
      ['one', first],
      ['two', second],
    ] as const)
      hub.register({ workspaceId: 'test-workspace', id, name: id, cwd: '/repo', createdAt: 'now', host: session.host });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const clients: ProtocolClient[] = [];
    const bindings: SessionRef[] = [];
    try {
      for (const id of ['one', 'two']) {
        const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws`);
        clients.push(client);
        bindings.push(await client.get(PoSessionContract, { sessionId: id }));
      }
      const pending = expect(bindings[0]!.prompt('stalled')).rejects.toThrow();
      await vi.waitFor(() =>
        expect(first.runtime.submitPrompt).toHaveBeenCalledWith('stalled', undefined, 'steer', undefined, {
          kind: 'host',
        }),
      );
      first.exit();
      await pending;
      const prompt = bindings[1]!.prompt('survives');
      await vi.waitFor(() =>
        expect(second.runtime.submitPrompt).toHaveBeenCalledWith('survives', undefined, 'steer', undefined, {
          kind: 'host',
        }),
      );
      second.emitFrame({ type: 'agent_settled' });
      await prompt;
      expect(clients[1]!.connected).toBe(true);
      expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    } finally {
      for (const binding of bindings) binding.release();
      for (const client of clients) client.dispose();
      await hub.close();
    }
  });

  it('reattaches a Pi client to a replacement runtime with the same session id', async () => {
    const first = host();
    const second = host();
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: {
        closeSession: vi.fn(async (sessionId: string) => {
          if (sessionId === 'one') first.exit();
        }),
      } as never,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'First',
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
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const client = await connect(`${server.url.replace('http:', 'ws:')}/api/ws`);
    const firstBinding = await client.get(PoSessionContract, { sessionId: 'one' });
    const lost = vi.fn();
    // The runtime behind the object exits: `alive` turns false.
    firstBinding.alive.subscribe((alive) => {
      if (alive === false) lost();
    });
    await firstBinding.prompt({ text: 'before', waitFor: 'accepted' });
    expect(first.runtime.submitPrompt).toHaveBeenCalledWith('before', undefined, 'steer', undefined, { kind: 'host' });

    await hub.closeSession('one');
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
    firstBinding.release();
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'Second',
      cwd: '/repo',
      createdAt: 'later',
      host: second.host,
    });
    const secondBinding = await client.get(PoSessionContract, { sessionId: 'one' });
    await secondBinding.prompt({ text: 'after', waitFor: 'accepted' });
    expect(second.runtime.submitPrompt).toHaveBeenCalledWith('after', undefined, 'steer', undefined, { kind: 'host' });
    expect(vi.mocked(first.runtime.submitPrompt).mock.calls.map(([text]) => text)).not.toContain('after');

    secondBinding.release();
    client.dispose();
    await hub.close();
  });

  it('serves health and package APIs, and no SSE or HTTP channel routes', async () => {
    const session = host();
    const requestSessionApi = vi.fn(async (_scope, request) =>
      request.method === 'HEAD' ? new Response(null, { status: 204 }) : Response.json({ path: request.path }),
    );
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      requestSessionApi,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: session.host,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);
    expect(await (await fetch(`${server.url}/api/health`)).json()).toMatchObject({
      ok: true,
      role: 'hub',
      sessions: 1,
    });
    expect((await fetch(`${server.url}/missing`, { headers: { 'x-po-token': 'secret' } })).status).toBe(404);
    expect(
      (
        await fetch(`${server.url}/api/workspaces/test-workspace/sessions/missing`, {
          headers: { 'x-po-token': 'secret' },
        })
      ).status,
    ).toBe(404);
    expect(
      await (
        await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one`, {
          headers: { 'x-po-token': 'secret' },
        })
      ).json(),
    ).toMatchObject({
      id: 'one',
    });
    // Channels and hub events travel only over the Po WebSocket protocol.
    for (const [route, method] of [
      ['/api/events', 'GET'],
      ['/api/workspaces/test-workspace/sessions/one/channels', 'GET'],
      ['/api/workspaces/test-workspace/sessions/one/channel/updates', 'POST'],
    ] as const)
      expect((await fetch(`${server.url}${route}`, { method, headers: { 'x-po-token': 'secret' } })).status).toBe(404);
    expect(
      (
        await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one/plugins/INVALID/value`, {
          headers: { 'x-po-token': 'secret' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one/plugins/test/value`, {
          method: 'HEAD',
          headers: { 'x-po-token': 'secret' },
        })
      ).status,
    ).toBe(204);
    await hub.close();
  });

  it.each([
    new PoSessionSetupError({ message: 'No model is configured, so the session cannot start.' }),
    new PoConfigScopeError({ message: 'Repository Po config ios is global-only; configure it in ~/.po/config.yaml' }),
  ])('returns a setup error to the user instead of an opaque internal error: $message', async (problem) => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      createSession: async () => {
        throw problem;
      },
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      onNotice: vi.fn(),
    });
    servers.push(server);

    const created = await fetch(`${server.url}/api/sessions`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: '/repo', name: 'nice' }),
    });

    expect(created.status).toBe(422);
    expect(await created.json()).toEqual({ error: problem.message });
    await server.close();
    await hub.close();
  });

  it('returns opaque JSON failures for backend API errors', async () => {
    const session = host();
    const requestSessionApi = vi.fn(async () => {
      throw new AggregateError(
        [new Error('package API unavailable', { cause: new Error('database locked') })],
        'shutdown failed',
      );
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      requestSessionApi,
    });
    hub.register({
      workspaceId: 'test-workspace',
      id: 'one',
      name: 'One',
      cwd: '/repo',
      createdAt: 'now',
      host: session.host,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const onNotice = vi.fn();
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      onNotice,
    });
    servers.push(server);

    const backendFailure = await fetch(`${server.url}/api/workspaces/test-workspace/sessions/one/plugins/test/value`, {
      headers: { authorization: 'Bearer secret' },
    });
    expect(backendFailure.status).toBe(500);
    expect(await backendFailure.json()).toEqual({ error: 'Internal server error.' });
    expect(onNotice).toHaveBeenCalledWith(
      expect.stringContaining('shutdown failed: package API unavailable: database locked'),
    );

    await server.close();
    await server.close();
    await hub.close();
  });

  it('rejects unauthorized Pi connections and retires the JSON socket route', async () => {
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    await hub.serveScope({
      scope: 'workspace',
      workspaceId: 'test-workspace',
      workspaceRoot: '/repo',
      onNotice: vi.fn(),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
    servers.push(server);

    const connect = (path: string) =>
      new Promise<number>((resolve) => {
        const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}${path}`);
        socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
        socket.once('error', () => resolve(0));
      });
    await expect(connect('/api/ws')).resolves.toBe(401);
    await expect(connect('/api/session?token=secret')).resolves.toBe(404);
    await hub.close();
  });
});

describe('canonical scoped routes', () => {
  it('rejects retired routes and cross-workspace REST and WebSocket access', async () => {
    const requestSessionApi = vi.fn(async () => Response.json({ ok: true }));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      requestSessionApi,
    });
    for (const id of ['alpha', 'beta']) {
      await hub.serveScope({ scope: 'workspace', workspaceId: id, workspaceRoot: `/${id}`, onNotice: vi.fn() });
      hub.register({
        id: `${id}-session`,
        workspaceId: id,
        name: id,
        cwd: `/${id}`,
        createdAt: 'now',
        host: host().host,
      });
    }
    const homeFor = vi.fn((scope: { sessionId: string }) => ({
      coverage: 'ready' as const,
      entities: [
        {
          id: 'visible',
          sessionId: scope.sessionId,
          kind: 'decision' as const,
          title: 'Visible',
          updatedAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'cross',
          sessionId: scope.sessionId,
          relatedSessionIds: ['beta-session'],
          kind: 'failure' as const,
          title: 'Private',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    }));
    hub.registerChannel({
      frameType: 'home_test',
      start: () => ({ homeFor, payloadFor: () => undefined, close: () => undefined }),
    });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    const root = '/api/workspaces/alpha/sessions/alpha-session';
    expect((await fetch(`${server.url}${root}`)).status).toBe(200);
    expect(await (await fetch(`${server.url}/api/workspaces/alpha/sessions`)).json()).toEqual({
      sessions: [expect.objectContaining({ id: 'alpha-session', workspaceId: 'alpha' })],
    });
    expect((await fetch(`${server.url}${root}/plugins/test/value`)).status).toBe(200);
    for (const route of [
      '/api/sessions',
      '/api/sessions/alpha-session',
      '/api/global/plugin/test',
      '/api/workspaces/beta/sessions/alpha-session',
      '/api/workspaces/beta/sessions/alpha-session/plugins/test/value',
    ]) {
      expect((await fetch(`${server.url}${route}`)).status).toBe(404);
    }
    expect(requestSessionApi).toHaveBeenCalledTimes(1);
    const rejected = (route: string) =>
      new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}${route}`);
        socket.on('unexpected-response', (_request, response) => {
          response.resume();
          resolve(response.statusCode!);
          socket.terminate();
        });
        socket.on('open', () => {
          socket.close();
          reject(new Error('Unexpected upgrade'));
        });
        socket.on('error', reject);
      });
    expect(await rejected('/api/pi')).toBe(404);
    expect(await rejected('/api/workspaces/beta/sessions/alpha-session/ws')).toBe(404);
    const chatLink = () => ({ send: vi.fn(), onMessage: vi.fn(), close: vi.fn(), onClose: vi.fn() });
    for (const route of ['/api/ws', '/api/workspaces/alpha/ws', '/api/workspaces/beta/sessions/alpha-session/ws']) {
      const link = chatLink();
      expect(server.acceptProtocol(route, link, {}, undefined, 'cloud-chat')).toBe(false);
      expect(link.close).toHaveBeenCalledOnce();
    }
    const admittedChat = chatLink();
    expect(server.acceptProtocol(`${root}/ws`, admittedChat, {}, undefined, 'cloud-chat')).toBe(true);
    expect(admittedChat.onMessage).toHaveBeenCalledOnce();
    for (const route of ['/api/workspaces/alpha/ws', `${root}/ws`]) {
      const client = await connect(`${server.url.replace('http:', 'ws:')}${route}`);
      const scopedHub = await client.get(PoHubContract, {});
      expect(Object.keys(scopedHub.sessions.value)).toEqual(['alpha-session']);
      homeFor.mockClear(); // Lifecycle indexing is internal, this assertion covers scoped reads only.
      const home = await scopedHub.readHome({});
      expect(home.total).toBe(1);
      expect(home.counts.failure).toBe(0);
      expect(home.items[0].sessionId).toBe('alpha-session');
      expect(home.sources[0].coverage).toBe('partial');
      expect(homeFor.mock.calls.every(([scope]) => scope.sessionId === 'alpha-session')).toBe(true);
      await expect(client.get(PoSessionContract, { sessionId: 'beta-session' })).rejects.toThrow();
      (await client.get(PoSessionContract, { sessionId: 'alpha-session' })).release();
      scopedHub.release();
      client.dispose();
    }
    await hub.close();
  });

  it('mounts settings directly in the selected global or workspace composition', async () => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const plugin = apiPlugin('settings', {
      basePath: 'settings',
      start: () => ({
        fetch: (request: Request) => Response.json({ path: new URL(request.url).pathname }),
        close() {},
      }),
    });
    await hub.serveScope();
    await hub.installPackages({ scope: 'host' }, [plugin]);
    await hub.serveScope({ scope: 'workspace', workspaceId: 'alpha', workspaceRoot: '/alpha', onNotice: vi.fn() });
    await hub.installPackages({ scope: 'workspace', workspaceId: 'alpha' }, [plugin]);
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    for (const route of ['/api/settings', '/api/workspaces/alpha/settings']) {
      expect(await (await fetch(`${server.url}${route}`)).json()).toEqual({ path: '/' });
    }
    expect((await fetch(`${server.url}/api/plugins/settings`)).status).toBe(404);
    for (const prefix of ['/api', '/api/workspaces/alpha', '/api/workspaces/alpha/sessions/session']) {
      for (const [base, method, route] of [
        ['%73ettings', 'PUT', 'presets/add-layer'],
        ['m%61rketplace', 'POST', 'installs'],
      ]) {
        expect((await fetch(`${server.url}${prefix}/plugins/${base}/${route}`, { method })).status).toBe(400);
      }
    }
    expect((await fetch(`${server.url}/api/workspaces/missing/settings`)).status).toBe(404);
    await hub.close();
  });
});

describe('package public routes', () => {
  const LAUNCH = 'launch-token';

  async function publicServer(
    scope: 'host' | 'workspace' = 'host',
    serverOptions: Pick<HeadlessServerOptions, 'publicRoutes' | 'publicOAuthRedirect' | 'webSocketMaxPayload'> = {},
  ) {
    const onNotice = vi.fn();
    const authenticate = vi.fn((request: Request) => request.headers.get('x-launch-token') === LAUNCH);
    const fetchApi = vi.fn(async (request: Request) =>
      Response.json({
        url: request.url,
        body: await request.text(),
        host: request.headers.get('host'),
        authorization: request.headers.get('authorization'),
        locality: request.headers.get('x-po-api-caller-locality'),
      }),
    );
    const sockets: PoApiSocket[] = [];
    const received: (string | Uint8Array)[] = [];
    const closes: number[] = [];
    const upgrade = vi.fn((_request: Request, socket: PoApiSocket) => {
      sockets.push(socket);
      socket.onMessage((data) => {
        received.push(data);
        socket.send(typeof data === 'string' ? `echo:${data}` : data);
      });
      socket.onClose((code) => closes.push(code));
      socket.send('hello');
    });
    const plugin = apiPlugin('browse', {
      basePath: 'browse',
      publicRoutes: { paths: ['/extension', '/ws/extension'], authenticate },
      start: () => ({ fetch: fetchApi, upgrade, close() {} }),
    });
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never, onNotice });
    onTestFinished(() => hub.close());
    await hub.serveScope();
    if (scope === 'workspace') {
      await hub.serveScope({ scope: 'workspace', workspaceId: 'alpha', workspaceRoot: '/alpha', onNotice });
      await hub.installPackages({ scope: 'workspace', workspaceId: 'alpha' }, [plugin]);
    } else await hub.installPackages({ scope: 'host' }, [plugin]);
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      onNotice,
      ...serverOptions,
    });
    servers.push(server);
    return { server, onNotice, authenticate, fetchApi, upgrade, sockets, received, closes };
  }

  function rawStatus(url: string, pathname: string, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const request = http.request(`${url}${pathname}`, { headers }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.once('error', reject);
      request.end();
    });
  }

  function upgradeStatus(url: string, pathname: string, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve) => {
      const socket = new WebSocket(`${url.replace('http:', 'ws:')}${pathname}`, { headers });
      socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      socket.once('open', () => {
        socket.close();
        resolve(101);
      });
      socket.once('error', () => resolve(0));
    });
  }

  it('selects the live public origin per sign-in and keeps callback reservations separate', async () => {
    let origin: string | undefined;
    const tunnel = createPublicOAuthRedirects({ publicOrigin: () => origin });
    const { server } = await publicServer('host', { publicOAuthRedirect: () => tunnel.current() });
    const local = server.oauthRedirect()!;
    origin = 'https://po.example';
    const remote = server.oauthRedirect()!;
    expect(remote.redirectUri).toBe(`${origin}/oauth/callback`);
    const state = 'remote-authorization-state';
    await remote.reserve(state);
    const query = `?code=fixture&state=${state}`;
    expect((await fetch(local.redirectUri + query)).status).toBe(400);
    const waiting = remote.wait(state);
    expect(tunnel.serve(new Request(remote.redirectUri + query)).status).toBe(200);
    await expect(waiting).resolves.toEqual({ code: 'fixture', state });
    origin = undefined;
    expect(server.oauthRedirect()?.redirectUri).toBe(local.redirectUri);
    tunnel.close();
  });

  it('accepts one local OAuth callback on the exact loopback GET without host authority', async () => {
    const { server, fetchApi } = await publicServer();
    const redirect = server.oauthRedirect()!;
    expect(redirect.redirectUri).toBe(`${server.url}/oauth/callback`);
    const state = 'local-authorization-state';
    await redirect.reserve(state);
    const path = `/oauth/callback?code=fixture&state=${state}`;
    expect(await rawStatus(server.url, path, { host: 'evil.example' })).toBe(403);
    expect(await rawStatus(server.url, path, { 'x-po-token': 'secret' })).toBe(404);
    expect((await fetch(server.url + path, { method: 'POST' })).status).toBe(404);
    expect((await fetch(server.url + path.replace(state, 'unknown'))).status).toBe(400);
    const waiting = redirect.wait(state);
    const response = await fetch(server.url + path);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(waiting).resolves.toEqual({ code: 'fixture', state });
    expect((await fetch(server.url + path)).status).toBe(400);
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it('authenticates declared routes itself and checks locality before the handler runs', async () => {
    const { server, onNotice, authenticate, fetchApi } = await publicServer();
    const route = `${server.url}/api/plugins/browse/extension/hello`;

    // An undeclared route of the same API still needs the host token.
    expect((await fetch(`${server.url}/api/plugins/browse/other`)).status).toBe(401);
    expect((await fetch(`${server.url}/api/plugins/browse/extensionless`)).status).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();

    expect((await fetch(route)).status).toBe(401);
    expect((await fetch(route, { headers: { 'x-launch-token': 'wrong' } })).status).toBe(401);
    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(fetchApi).not.toHaveBeenCalled();

    const accepted = await fetch(`${route}?token=secret&keep=1`, {
      method: 'POST',
      headers: { 'x-launch-token': LAUNCH, authorization: 'Bearer secret', origin: 'chrome-extension://abc' },
      body: 'payload',
    });
    expect(accepted.status).toBe(200);
    // The host token is stripped and no trusted caller stamp is added.
    expect(await accepted.json()).toEqual({
      url: 'http://po.local/extension/hello?keep=1',
      body: 'payload',
      host: null,
      authorization: null,
      locality: null,
    });

    expect((await fetch(route, { headers: { 'x-launch-token': LAUNCH, origin: 'https://evil.example' } })).status).toBe(
      403,
    );
    expect(
      await rawStatus(server.url, '/api/plugins/browse/extension', { 'x-launch-token': LAUNCH, host: 'evil.example' }),
    ).toBe(403);
    expect(
      await rawStatus(server.url, '/api/plugins/browse/extension', { 'x-launch-token': LAUNCH, host: 'localhost:9' }),
    ).toBe(200);
    // What the remote runtime forwards from the tunnel: the host token, or sealed caller stamps.
    for (const headers of [
      { 'x-po-token': 'secret' },
      {
        'x-po-api-caller-locality': 'remote',
        'x-po-api-caller-device-id': 'device',
        'x-po-api-caller-step-up': 'verified',
      },
      { 'cf-connecting-ip': '203.0.113.9' },
    ])
      expect((await fetch(route, { headers: { 'x-launch-token': LAUNCH, ...headers } })).status).toBe(404);

    const oversized = await fetch(route, {
      method: 'POST',
      headers: { 'x-launch-token': LAUNCH },
      body: Buffer.alloc(1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);
    expect(fetchApi).toHaveBeenCalledTimes(2);
    for (const [message] of onNotice.mock.calls) {
      expect(String(message)).not.toContain('secret');
      expect(String(message)).not.toContain(LAUNCH);
    }
  });

  it('hands an authenticated upgrade to the handler and carries frames both ways', async () => {
    const { server, authenticate, upgrade, sockets, received, closes } = await publicServer();
    const pathname = '/api/plugins/browse/ws/extension?token=secret';

    expect(await upgradeStatus(server.url, pathname)).toBe(401);
    expect(
      await upgradeStatus(server.url, pathname, { 'x-launch-token': LAUNCH, origin: 'https://evil.example' }),
    ).toBe(403);
    expect(await upgradeStatus(server.url, pathname, { 'x-launch-token': LAUNCH, 'x-po-token': 'secret' })).toBe(404);
    expect(await upgradeStatus(server.url, '/api/plugins/browse/other', { 'x-launch-token': LAUNCH })).toBe(404);
    expect(upgrade).not.toHaveBeenCalled();

    const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}${pathname}`, {
      headers: { 'x-launch-token': LAUNCH, origin: 'chrome-extension://abc' },
    });
    const frames: string[] = [];
    const next = () =>
      new Promise<string>((resolve) => {
        if (frames.length > 0) resolve(frames.shift()!);
        else socket.once('message', () => resolve(frames.shift()!));
      });
    socket.on('message', (data, isBinary) => {
      const bytes = data as Buffer;
      frames.push(isBinary ? `bytes:${String(bytes.length)}` : bytes.toString('utf8'));
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    expect(await next()).toBe('hello');
    expect(sockets[0]!.isOpen).toBe(true);
    socket.send('ping');
    expect(await next()).toBe('echo:ping');
    socket.send(Buffer.from([1, 2, 3]));
    expect(await next()).toBe('bytes:3');
    expect(received[0]).toBe('ping');
    expect(received[1]).toBeInstanceOf(Uint8Array);
    const [request] = upgrade.mock.calls[0]!;
    expect(request.url).toBe('http://po.local/ws/extension');
    expect(authenticate).toHaveBeenCalledTimes(2);

    // A frame over the cap closes the socket instead of reaching the handler.
    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
    socket.send('x'.repeat(1024 * 1024 + 1));
    expect(await closed).toBe(1009);
    expect(received).toHaveLength(2);
    // The server side sees the abnormal close it initiated, and the handler hears about it.
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    expect(sockets[0]!.isOpen).toBe(false);
  });

  it('serves no public route when publicRoutes is false, so every request but health needs the token', async () => {
    const { server, authenticate, fetchApi, upgrade } = await publicServer('host', { publicRoutes: false });
    expect(server.oauthRedirect()).toBeUndefined();
    const launch = { 'x-launch-token': LAUNCH, origin: 'chrome-extension://abc' };

    expect((await fetch(`${server.url}/api/plugins/browse/extension/hello`, { headers: launch })).status).toBe(401);
    // Only the protocol socket upgrades on a host-token path, so the former public socket is not found.
    expect(await upgradeStatus(server.url, '/api/plugins/browse/ws/extension', launch)).toBe(404);
    // The public session MCP and OAuth endpoints are refused the same way.
    for (const [method, pathname] of [
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/.well-known/oauth-protected-resource/api/workspaces/alpha/sessions/one/mcp'],
      ['GET', '/oauth/authorize'],
      ['POST', '/oauth/token'],
      ['POST', '/api/workspaces/alpha/sessions/one/mcp'],
    ] as const)
      expect((await fetch(`${server.url}${pathname}`, { method })).status, `${method} ${pathname}`).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
    expect(fetchApi).not.toHaveBeenCalled();
    expect(upgrade).not.toHaveBeenCalled();
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);

    // With the token the API is served as any other host-token plugin path, never as a public route.
    const authorized = await fetch(`${server.url}/api/plugins/browse/extension/hello`, {
      headers: { authorization: 'Bearer secret' },
    });
    expect(authorized.status).toBe(200);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('serves package public routes by default', async () => {
    const { server } = await publicServer();
    const launch = { 'x-launch-token': LAUNCH, origin: 'chrome-extension://abc' };

    expect((await fetch(`${server.url}/api/plugins/browse/extension/hello`, { headers: launch })).status).toBe(200);
  });

  it('closes a protocol socket whose message exceeds webSocketMaxPayload', async () => {
    const { server } = await publicServer('host', { webSocketMaxPayload: 1024 });
    const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}/api/ws?token=secret`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
    socket.send('x'.repeat(1025));

    expect(await closed).toBe(1009);
  });

  it('closes a protocol socket that sends an invalid frame without crashing the default server', async () => {
    const { server } = await publicServer();
    const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}/api/ws?token=secret`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
    // A text frame that is not UTF-8 makes ws emit 'error' on the server side.
    socket.send(Buffer.from([0xff, 0xfe, 0xfd]), { binary: false });

    expect(await closed).toBe(1007);
    const launch = { 'x-launch-token': LAUNCH, origin: 'chrome-extension://abc' };
    expect((await fetch(`${server.url}/api/plugins/browse/extension/hello`, { headers: launch })).status).toBe(200);
  });

  it('refuses public routes from a workspace-scoped package', async () => {
    const { server, onNotice, authenticate } = await publicServer('workspace');
    expect(onNotice).toHaveBeenCalledWith(
      expect.stringContaining("package API 'browse' is skipped: public routes are accepted at host scope only."),
    );
    expect(
      (
        await fetch(`${server.url}/api/workspaces/alpha/plugins/browse/extension`, {
          headers: { 'x-launch-token': LAUNCH },
        })
      ).status,
    ).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('normalizes session groups with NFC, rejects invalid renames and malformed URIs, and reports partial bulk failures', async () => {
    const first = host();
    const second = host();
    const firstGroups: string[][] = [];
    let failSecond = false;
    (first.runtime as unknown as Record<string, unknown>).setGroups = vi.fn(async (groups: string[]) => {
      firstGroups.push([...groups]);
      first.emitFrame({ type: 'session_groups_changed', groups });
    });
    (second.runtime as unknown as Record<string, unknown>).setGroups = vi.fn(async (groups: string[]) => {
      if (failSecond) throw new Error('disk full');
      second.emitFrame({ type: 'session_groups_changed', groups });
    });
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
    });
    hub.registerWorkspace({ id: 'ws', root: '/repo' });
    hub.register({ workspaceId: 'ws', id: 'one', name: 'One', cwd: '/repo', createdAt: 'now', host: first.host });
    hub.register({ workspaceId: 'ws', id: 'two', name: 'Two', cwd: '/repo', createdAt: 'now', host: second.host });
    const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0 });
    servers.push(server);
    try {
      const nfd = 'Cafe\u0301';
      const nfc = 'Caf\u00e9';
      const putOne = await fetch(`${server.url}/api/workspaces/ws/sessions/one/groups`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groups: [nfd, nfc, 'ops', 'Ops'] }),
      });
      expect(putOne.status).toBe(200);
      expect(await putOne.json()).toEqual({ groups: [nfc, 'ops', 'Ops'] });

      const putTwo = await fetch(`${server.url}/api/workspaces/ws/sessions/two/groups`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groups: [nfc] }),
      });
      expect(putTwo.status).toBe(200);

      // Malformed percent-encoding returns 400.
      const malformed = await fetch(`${server.url}/api/session-groups/%E0%A4%A`, { method: 'DELETE' });
      expect(malformed.status).toBe(400);

      // Invalid rename target returns 400 even when zero sessions match.
      const tooLong = await fetch(`${server.url}/api/session-groups/no-such-group`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x'.repeat(33) }),
      });
      expect(tooLong.status).toBe(400);

      // NFD path matches NFC-stored group; partial failure reports accurate count and failed ids.
      failSecond = true;
      const partial = await fetch(`${server.url}/api/session-groups/${encodeURIComponent(nfd)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(partial.status).toBe(500);
      expect(await partial.json()).toEqual(expect.objectContaining({ sessions: 1, failed: ['two'] }));
      expect(hub.session('one')?.groups).toEqual(['Renamed', 'ops', 'Ops']);
      expect(hub.session('two')?.groups).toEqual([nfc]);
    } finally {
      await hub.close();
    }
  });

  it('omits uiEntry from HTTP session nativeComposition while keeping it on /api/compositions?client=native', async () => {
    const nativeComposition = {
      id: 'pub-1',
      revision: 3,
      scope: { scope: 'session', workspaceId: 'w1', sessionId: 's1' } as const,
      plugins: ['tasks'],
      manifestUrl: '/api/native-plugins/pub-1/3/manifest.json',
      rawAssetBaseUrl: '/api/native-plugins/pub-1/3/assets',
      pluginEntries: [['tasks', 'plugins/tasks.cjs']] as [string, string][],
      uiEntry: 'ui/host-ui.cjs',
    };
    const hub = {
      snapshot: () => [
        {
          id: 's1',
          workspaceId: 'w1',
          name: 'Session',
          cwd: '/repo',
          createdAt: 0,
          nativeComposition,
        },
      ],
      session: (id: string) =>
        id === 's1'
          ? {
              id: 's1',
              workspaceId: 'w1',
              name: 'Session',
              cwd: '/repo',
              createdAt: 0,
              nativeComposition,
            }
          : undefined,
      workspaces: () => [{ id: 'w1', root: '/repo' }],
      onEvent: () => () => undefined,
      channelFrames: () => [],
      disconnectChannels: vi.fn(),
    } as unknown as HeadlessServerOptions['headlessHub'];
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      token: 'secret',
      compositions: ({ nativeClient }) => ({
        nativeHost: nativeClient
          ? {
              ...nativeComposition,
              scope: { scope: 'host' },
            }
          : undefined,
        workspaces: [{ id: 'w1', root: '/repo' }],
      }),
    });
    servers.push(server);
    const headers = { authorization: 'Bearer secret' };
    const list = await fetch(`${server.url}/api/workspaces/w1/sessions`, { headers });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { sessions: { nativeComposition?: Record<string, unknown> }[] };
    expect(listBody.sessions[0]?.nativeComposition?.plugins).toEqual(['tasks']);
    expect(listBody.sessions[0]?.nativeComposition).not.toHaveProperty('uiEntry');
    const oneBody = (await (await fetch(`${server.url}/api/workspaces/w1/sessions/s1`, { headers })).json()) as {
      nativeComposition?: Record<string, unknown>;
    };
    expect(oneBody.nativeComposition).toBeDefined();
    expect(oneBody.nativeComposition).not.toHaveProperty('uiEntry');
    expect(oneBody.nativeComposition?.plugins).toEqual(['tasks']);

    const compBody = (await (await fetch(`${server.url}/api/compositions?client=native`, { headers })).json()) as {
      nativeHost?: Record<string, unknown>;
    };
    expect(compBody.nativeHost?.uiEntry).toBe('ui/host-ui.cjs');
  });
});
