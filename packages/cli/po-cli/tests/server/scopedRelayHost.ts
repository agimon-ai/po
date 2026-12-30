import { randomBytes } from 'node:crypto';

import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import { createNodePlatform, NodePlatformLive, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createRemoteRuntime, type RemoteRuntime } from '@agimon-ai/po-remote';
import { poProtocol, createPoProtocolClient } from '@agimon-ai/po-transport';
import { Effect } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';
import { createPrivateRelayOptions } from '../../src/builders/server/privateRelay';
import { connectPrivateRelayHost, type PrivateRelaySocket } from '../../src/builders/server/privateRelayCarrier';
import { createPrivateRelayGrant } from '../../src/builders/server/privateRelayGrant';
import { cloudChatAcceptor } from '../../src/builders/server/runtime';
import type {} from '../../src/builders/server/virtualHostEntry';
import { remoteStores } from './remoteStores';
export { createPoProtocolClient };
export const rows = Array.from({ length: 37 }, (_, i) => ({
  id: 'session-' + String(i).padStart(2, '0'),
  workspaceId: i < 8 ? 'launch' : i < 22 ? 'engineering' : i < 30 ? 'personal' : 'client-projects',
  name: i === 7 ? 'Partner pricing' : 'Conversation ' + String(i).padStart(2, '0'),
  createdAt: '2025-01-01',
}));
export async function scopedRelayHost(
  identity: { origin: string; org: string; subject: string; host: string },
  homeDirectory: string,
  publicKey: string,
  attest: (tag: string, fields: readonly string[]) => string,
  socket: PrivateRelaySocket,
) {
  const workspaces = ['launch', 'engineering'].map((workspaceId) => ({
    workspaceId,
    sessionIds: rows.filter((row) => row.workspaceId === workspaceId && row.id !== 'session-07').map((row) => row.id),
  }));
  const scope = { view: true, send: false, start: false, reviewApprovals: false, workspaces };
  const link = 'a'.repeat(64);
  let runtime: RemoteRuntime;
  let stored: object = {
    version: 1,
    link,
    enabled: true,
    scope,
    grantEpoch: '1',
    enrollmentGeneration: '1',
    disconnected: [],
  };
  const grant = await createPrivateRelayGrant(
    {
      loadGrant: async () => stored,
      saveGrant: async (record) => {
        stored = record;
      },
      onRevoke: (reason, id) => runtime.revokeCloudRelay(reason, id),
    },
    () => link,
    () => identity,
  );
  const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: async () => {} } as never });
  for (const row of rows) {
    hub.register({
      ...row,
      cwd: '/' + row.workspaceId,
      startedBy: { issuer: identity.origin, subject: identity.subject, org: identity.org },
      host: {
        runtime: {
          exited: Effect.runPromise(Effect.never),
          onPresentationFrame: () => () => {},
          readState: async () => ({
            sessionId: row.id,
            model: { provider: 'fixture', id: 'model' },
            thinkingLevel: 'off',
            isStreaming: false,
          }),
          readLifecycle: async () => ({ revision: 0, operation: null, paused: false, queue: [] }),
          readEntries: async () => ({ entries: [], leafId: null }),
          listCommands: () => [],
          availableModels: async () => [],
          availableThinkingLevels: async () => [],
          getSessionStats: async () => ({}),
          agentLocked: () => true,
        },
        onPresentationFrame: () => () => {},
        canDispatch: () => true,
        dispose: async () => {},
      } as unknown as HeadlessSessionHost,
    });
  }
  for (const workspaceId of new Set(rows.map((row) => row.workspaceId)))
    await hub.serveScope({ scope: 'workspace', workspaceId, workspaceRoot: '/' + workspaceId, onNotice: () => {} });
  const token = randomBytes(32).toString('hex');
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token,
    teamMode: () => true,
    teamMember: () => true,
    accountRelay: { scope: grant.scope, includeCreated: grant.include },
    workspaceHistory: async (id) =>
      rows
        .filter((row) => row.workspaceId === id)
        .map((row) => ({ ...row, firstMessage: row.name, updatedAt: row.createdAt })),
  });
  const onNotice = () => {};
  runtime = createRemoteRuntime({
    path: createNodePlatform().path,
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    webSecurityCrypto: nodeWebSecurityCrypto,
    ...(await remoteStores(homeDirectory)),
    homeDirectory,
    registrationToken: token,
    bundleTrust: () => ({ publicKey, revision: 1 }),
    attestHost: (fields) => attest('po/host-channel-key/v1', fields),
    onNotice,
    acceptProtocol: () => false,
    accountRelayScope: grant.scope,
    acceptCloudChat: cloudChatAcceptor(() => server),
    forward: async (request) => {
      const headers = new Headers(request.headers);
      headers.set('x-po-token', token);
      const url = new URL(request.url);
      const fetchImpl = await Effect.runPromise(FetchHttpClient.Fetch);
      return fetchImpl(
        new URL(url.pathname + url.search, server.url),
        new Request(request, { headers, redirect: 'manual' }),
      );
    },
    privateRelay: createPrivateRelayOptions({
      configuration: { ...identity, capability: randomBytes(32).toString('base64url') },
      subject: identity.subject,
      grant,
      enrolled: async () => ({ networkId: identity.org, hostId: identity.host }),
      attest,
      fetch: (request) => runtime.fetchPrivateRelay(request),
      fetchCloud: (request, caller) => runtime.fetchCloudRelay(request, caller),
      onNotice,
      connect: (ports) => connectPrivateRelayHost({ ...ports, socket: () => socket }),
    }),
  });
  return {
    grant,
    enable: () => runtime.remote.enable(),
    localCount: async () => {
      const payload = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(
            HttpClientRequest.get(server.url + '/api/health').pipe(HttpClientRequest.setHeader('x-po-token', token)),
          );
          return (yield* response.json) as { sessions: number };
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
      );
      return payload.sessions;
    },
    close: async () => {
      await runtime.close();
      await server.close();
      await hub.close();
    },
  };
}
