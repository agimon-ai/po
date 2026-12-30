import { createPublicKey, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createFederationHomeAccess } from '@agimon-ai/po-federation';
import {
  createNodePlatform,
  NodePlatformLive,
  NodeWebSecurityCryptoLive,
  openNodeSqliteDatabase,
} from '@agimon-ai/po-host-node';
import {
  createDevProxyStoreAsync,
  createRemoteAccessStoreAsync,
  createRemoteRuntime,
  defaultRemoteStateDir,
} from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { Effect } from 'effect';
import { onTestFinished } from 'vitest';
import type { TestHarness } from 'wrangler';

interface NodeChat {
  hub: unknown;
  team: { issuer: string; org: string; size: number; role(subject: string): 'owner' | 'member' | undefined };
  forward: (request: Request) => Promise<Response>;
  share(view: string[], interact: string[]): Promise<Response>;
  close(): Promise<void>;
  promptCount: () => number;
}

/** The relay process forwards its decrypted application request to the local Node runtime. */
export async function listenNode(deliver: (request: Request) => Promise<Response>, origin = 'https://node.example') {
  const listener = createServer(async (req, res) => {
    try {
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
      const result = await deliver(
        new Request(origin + req.url, {
          method: req.method,
          headers,
          body: req.method === 'GET' ? undefined : await text(req),
        }),
      );
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  onTestFinished(() => new Promise<void>((done) => listener.close(() => done())));
  return 'http://127.0.0.1:' + (listener.address() as AddressInfo).port;
}

export async function meshChat(options: {
  home: string;
  issuer: string;
  hostId: string;
  hostKey: KeyObject;
  server: TestHarness;
  owner: string;
  guest: string;
  guestKey: KeyObject;
  org: string;
  workspaceId: string;
}) {
  const { home, issuer, hostId, hostKey, server, owner, guest, guestKey, org, workspaceId } = options;
  // Keep the CLI headless server's Node-only ambient types out of the Worker program.
  const { nodeChat } = await import(new URL('../../../po-cli/tests/server/federationChat.ts', import.meta.url).href);
  const { cliFederationPlatform } = await import(
    new URL('../../../po-cli/src/builders/server/federation.ts', import.meta.url).href
  );
  const chat: NodeChat = await nodeChat(home, issuer, { workspaceId, org, owner, guest });
  onTestFinished(() => chat.close());
  const directory = join(home, '.po', 'web');
  mkdirSync(directory, { recursive: true });
  const spki = (key: KeyObject) => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url');
  const publicKey = spki(hostKey);
  const person = { issuer, subject: guest };
  const jwks = await (await server.fetch('/api/auth/jwks')).json();
  writeFileSync(
    join(directory, 'hub-trust.json'),
    JSON.stringify({
      hostId,
      publicKey,
      owner: { issuer, subject: owner },
      ownerNetworkId: org,
      issuers: [{ issuer, jwks }],
      pins: [{ person, deviceKeyId: 'phone-' + guest, publicKey: spki(guestKey), revocationEpoch: 0, source: 'qr' }],
      usedProofs: [],
    }),
  );
  const db = await openNodeSqliteDatabase(join(directory, 'federation.sqlite'));
  try {
    await (await createFederationHomeAccess(db)).share(workspaceId, person, ['view', 'edit']);
  } finally {
    await db.close();
  }
  const platform = createNodePlatform();
  const { path } = platform;
  const hostFiles = platform.env(home);
  const stateDir = defaultRemoteStateDir(path, home, {});
  const runtime = createRemoteRuntime({
    path,
    devProxyStore: await createDevProxyStoreAsync(hostFiles, { path, stateDir }, BACKGROUND_CONTEXT),
    remoteAccessStore: await createRemoteAccessStoreAsync(
      hostFiles,
      { path, stateDir, hostProcess: platform.hostProcess },
      BACKGROUND_CONTEXT,
    ),
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    homeDirectory: home,
    registrationToken: 'token',
    bundleTrust: () => ({ publicKey, revision: 1 }),
    onNotice: () => {},
    forward: chat.forward,
    federationPlatform: {
      team: () => chat.team,
      ...cliFederationPlatform({
        crossPersonChat: true,
        sqlite: platform.sqlite,
        hub: chat.hub,
        publicKey: () => publicKey,
        attest: (...[tag, fields]: Parameters<typeof attestationBytes>) =>
          sign('sha256', attestationBytes(tag, fields), { key: hostKey, dsaEncoding: 'ieee-p1363' }).toString(
            'base64url',
          ),
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.origin !== issuer) throw new Error('Unexpected issuer');
          const r = await server.fetch(url.href, {
            method: init?.method,
            headers: Object.fromEntries(new Headers(init?.headers)),
            body: init?.body as string,
          });
          return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch,
      }),
    },
    acceptProtocol: () => false,
    launchTunnel: async () => {
      throw new Error('No tunnel in mesh tests');
    },
  });
  onTestFinished(() => runtime.close());
  const postStatuses: number[] = [];
  const origin = await listenNode(async (request) => {
    const result = await runtime.fetchLocal(request);
    if (request.url.endsWith('/chat/post')) postStatuses.push(result.status);
    return result;
  });
  return { ...chat, origin, postStatuses };
}
