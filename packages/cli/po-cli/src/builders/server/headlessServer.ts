import { isPoConfigScopeError } from '@agimon-ai/po-config/config';
import { type WebSocketLike, webSocketLink } from '@agimon-ai/po-contract';
import { poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import { isPoSessionSetupError } from '@agimon-ai/po-core/headless';
import { collaborationSubject, type ConnectionAccess } from '@agimon-ai/po-core/headlessProtocol';
import { parsePoSocketPath } from '@agimon-ai/po-core/packageApi';
import { runCleanups } from '@agimon-ai/po-core/server';
import { harnessErrorMessage } from '@agimon-ai/po-core/server';
import { createPublicOAuthRedirects, PUBLIC_OAUTH_CALLBACK_PATH } from '@agimon-ai/po-remote';
import { Data, Effect, Result } from 'effect';

class ServerSocketFailure extends Data.TaggedError('ServerSocketFailure')<{ readonly cause: unknown }> {}

import {
  cliHost,
  type CliIncomingRequest,
  type CliServerResponse,
  type CliUpgradeSocket,
} from '../../bin/hostBootstrap';
import { RequestBodyTooLargeError } from '../../dataTypes/headlessServerErrors';
import { createRequestHandler } from './headlessRequestHandler';
import {
  apiSocket,
  authorized,
  isCallerDisconnect,
  json,
  publicHeaders,
  publicRefusal,
  readBody,
  requestPath,
  writeResponse,
} from './headlessServerHttp';
import {
  type Client,
  type HeadlessServer,
  type HeadlessServerOptions,
  LOOPBACK_HOST,
  PUBLIC_MAX_BYTES,
  PUBLIC_PLUGIN_PATH,
  type PublicRoute,
} from './headlessServerOptions';
import { createHeadlessServerState } from './headlessServerState';
import { createNodeConsultProvider } from './nodeConsultProvider';

export type { AccessAuditEntry, CallerAccess, HostTeam, SessionShare } from '@agimon-ai/po-core/packageApi';
export type {
  PoSessionMcpHostRoutes,
  PoSessionMcpRouteChecks,
  PoSessionMcpServer,
  PoSessionMcpStartOptions,
} from '@agimon-ai/po-core/sessionMcpContract';
export {
  PO_PACKAGE_API_PATH_PATTERN,
  RESTART_WHILE_RUNNING_ERROR,
  type HeadlessServer,
  type HeadlessServerOptions,
} from './headlessServerOptions';

/** A peer that vanished without closing its socket gives up its holds within the timeout. */
const PROTOCOL_HEARTBEAT = { intervalMs: 15_000, timeoutMs: 45_000 };

export async function serveHeadlessServer(options: HeadlessServerOptions): Promise<HeadlessServer> {
  const state = await createHeadlessServerState(options, PROTOCOL_HEARTBEAT);
  const nodeConsult = options.nodeConsultHost && createNodeConsultProvider(options.nodeConsultHost);
  const { clients, sessionAccess, actorOf, desktopAuthorized, computerUseAuthorized, protocol, sessionMcp } = state;
  let closed = false;
  let closing: Promise<void> | undefined;
  const headlessHttp = options.headlessHttp ?? cliHost.headlessHttp;
  const webSockets = headlessHttp.createWebSocketServer(options.webSocketMaxPayload);
  const publicRoutes = options.publicRoutes !== false;
  // Separate reservations from the tunnel: neither listener can redeem the other's state.
  let localOrigin: string | undefined;
  const redirects = createPublicOAuthRedirects({ publicOrigin: () => localOrigin });
  const publicSockets = headlessHttp.createWebSocketServer(PUBLIC_MAX_BYTES);
  /** A declared public route of a global API; every other plugin path keeps the host token. */
  const publicRouteFor = (url: URL): PublicRoute | undefined => {
    if (!publicRoutes) return undefined;
    const match = PUBLIC_PLUGIN_PATH.exec(url.pathname);
    if (match === null) return undefined;
    let basePath: string;
    try {
      basePath = decodeURIComponent(match[1]);
    } catch {
      return undefined;
    }
    const api = options.headlessHub.publicApi(basePath);
    const routePath = match[2] ?? '/';
    const declared = api?.routes.paths.some(
      (prefix) => routePath === prefix || routePath.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`),
    );
    return api === undefined || declared !== true ? undefined : { path: routePath, ...api };
  };
  /** The request a public route sees, without the host's own `token` query parameter. */
  const publicRequest = (request: CliIncomingRequest, url: URL, route: PublicRoute, body?: Uint8Array): Request => {
    const target = new URL(`http://po.local${route.path}${url.search}`);
    target.searchParams.delete('token');
    return new Request(target, {
      method: request.method,
      headers: publicHeaders(request, options.token),
      ...(body === undefined ? {} : { body: new Uint8Array(body) }),
    });
  };
  const servePublicRoute = async (
    request: CliIncomingRequest,
    response: CliServerResponse,
    url: URL,
    route: PublicRoute,
  ): Promise<void> => {
    const refusal = publicRefusal(request);
    if (refusal !== undefined) {
      json(response, refusal, { error: refusal === 404 ? 'Not found.' : 'Forbidden.' });
      return;
    }
    let body: Uint8Array | undefined;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      try {
        body = await readBody(request, PUBLIC_MAX_BYTES);
      } catch (error) {
        if (!(error instanceof RequestBodyTooLargeError))
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        json(response, 413, { error: error.message });
        return;
      }
    }
    const forwarded = publicRequest(request, url, route, body);
    if (!(await route.routes.authenticate(forwarded.clone()))) {
      json(response, 401, { error: 'Unauthorized.' });
      return;
    }
    await writeResponse(response, await route.handler.fetch(forwarded), undefined, headlessHttp);
  };
  const upgradePublicRoute = async (
    request: CliIncomingRequest,
    socket: CliUpgradeSocket,
    head: Uint8Array,
    route: PublicRoute,
  ): Promise<void> => {
    const refuse = (status: string): void => {
      socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
      socket.destroy();
    };
    const refusal = publicRefusal(request);
    const upgrade = route.handler.upgrade?.bind(route.handler);
    if (refusal === 404 || upgrade === undefined) return refuse('404 Not Found');
    if (refusal === 403) return refuse('403 Forbidden');
    const forwarded = publicRequest(request, requestPath(request), route);
    if (!(await route.routes.authenticate(forwarded.clone()))) return refuse('401 Unauthorized');
    if (closed || socket.destroyed) {
      socket.destroy();
      return;
    }
    headlessHttp.handleUpgrade(publicSockets, request, socket, head, (client) => {
      const entry: Client = { socket: client };
      clients.add(entry);
      client.on('close', () => clients.delete(entry));
      // An oversized frame lands here; ws then closes the socket with 1009.
      client.on('error', (error) => options.onNotice?.(`Public socket failed: ${error.message}`));
      try {
        upgrade(forwarded, apiSocket(client));
      } catch (error) {
        options.onNotice?.(`Public socket handler failed: ${harnessErrorMessage(error)}`);
        client.close(1011);
      }
    });
  };
  const handleRequest = createRequestHandler({ ...state, publicRoutes, publicRouteFor, servePublicRoute });
  const server = headlessHttp.createServer(async (request, response) => {
    delete request.headers['x-po-voice-actor'];
    try {
      if (
        request.headers['x-po-api-caller-account-relay'] === undefined &&
        localOrigin &&
        request.url?.split('?', 1)[0] === PUBLIC_OAUTH_CALLBACK_PATH
      ) {
        const refusal = publicRefusal(request);
        if (refusal || request.method !== 'GET' || `http://${request.headers.host}` !== localOrigin) {
          json(response, refusal ?? 404, { error: 'Not found.' });
          return;
        }
        await writeResponse(response, redirects.serve(new Request(localOrigin + request.url)), undefined, headlessHttp);
        return;
      }
      // A failed upgrade hides the HTTP status from browsers. Probe the same binding without opening a link.
      if (request.method === 'GET' && parsePoSocketPath(requestPath(request).pathname)) {
        const access = accessFor(request);
        response.writeHead(typeof access === 'number' ? access : 204, { 'cache-control': 'no-store' });
        response.end();
        return;
      }
      await handleRequest(request, response);
    } catch (error) {
      if (isCallerDisconnect(response, error)) return;
      options.onNotice?.(`Headless request failed: ${harnessErrorMessage(error)}`);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      // A setup problem the user must fix carries its own instructions; anything else stays generic.
      if (isPoSessionSetupError(error) || isPoConfigScopeError(error)) json(response, 422, { error: error.message });
      else json(response, 500, { error: 'Internal server error.' });
    }
  });

  /** Checks one connection request against its mount; the result says why it may not connect. */
  const accessFor = (request: CliIncomingRequest, cloudChat = false): ConnectionAccess | 401 | 403 | 404 => {
    const mount = parsePoSocketPath(requestPath(request).pathname);
    if (!mount) return 404;
    if (!authorized(request, options.token)) return 401;
    const relay = state.accountRelayOf(request);
    if (relay === null || (relay && (cloudChat || !relay.scope()?.view))) return 403;
    if (relay && mount.scope !== 'host' && !relay.workspace(mount.workspaceId)) return 404;
    const actor = actorOf(request);
    if (actor.kind === 'refused') return 401;
    const expectedWorkspace = mount.scope === 'host' ? undefined : mount.workspaceId;
    // Protocol dispatch intersects this participation ACL with send or reviewApprovals independently.
    const authorizeInteract = (id: string) => sessionAccess.permits(actor, id, 'interact');
    const authorizeSession = (id: string) =>
      relay
        ? relay.allows(id, 'view', expectedWorkspace)
        : sessionAccess.permits(actor, id, 'view') &&
          (!options.headlessHub.computerUse?.ownsSession?.(id) || (!cloudChat && computerUseAuthorized(id, request)));
    if (relay && mount.scope === 'session' && !authorizeSession(mount.sessionId)) return 404;
    if (!sessionAccess.current(actor) || (mount.scope === 'session' && !authorizeSession(mount.sessionId))) return 403;
    if (
      mount.scope !== 'host' &&
      (!options.headlessHub.workspaces().some((entry) => entry.id === mount.workspaceId && entry.available !== false) ||
        (mount.scope === 'session' && options.headlessHub.session(mount.sessionId)?.workspaceId !== mount.workspaceId))
    )
      return 404;
    const authorizeSessionOwner = (id: string) =>
      (!relay || (actor.kind === 'member' && relay.allows(id, 'reviewApprovals', expectedWorkspace))) &&
      sessionAccess.current(actor) &&
      authorizeSession(id) &&
      sessionAccess.permits(actor, id, 'own');
    const binding = state.actorBinding(actor, relay);
    const metadata = poClientMetadataFrom({ query: requestPath(request).searchParams });
    const current = () =>
      (!relay ||
        (relay.scope()?.view === true &&
          (mount.scope === 'host' || relay.workspace(mount.workspaceId)) &&
          (mount.scope !== 'session' || authorizeSession(mount.sessionId)))) &&
      (binding?.mediaIdentity ? binding.current() : sessionAccess.current(actor));
    return {
      mount,
      ...(relay ? { accountRelay: relay.principal, accountRelayScope: relay.scope, authorizeConnection: current } : {}),
      ...(options.humanInputAttribution === false
        ? {}
        : {
            humanActor: binding?.humanActor,
            mediaIdentity: binding?.mediaIdentity,
            receiptOwnerHostId: binding?.receiptOwnerHostId,
            isActorCurrent: (candidate, id) => {
              const bound = binding?.humanActor;
              return (
                bound?.kind === 'member' &&
                candidate.kind === 'member' &&
                candidate.issuer === bound.issuer &&
                candidate.subject === bound.subject &&
                candidate.org === bound.org &&
                candidate.orgIncarnation === bound.orgIncarnation &&
                binding?.current() === true &&
                authorizeSession(id) &&
                (relay ? relay.allows(id, 'send', expectedWorkspace) : authorizeInteract(id))
              );
            },
            notifyAttention: options.notifyAttention,
            collaboration: options.collaboration ?? {
              durable: true as const,
              nodeConsult: cloudChat || relay ? undefined : nodeConsult,
            },
          }),
      client: metadata.status === 'ok' ? metadata.metadata : undefined,
      authorizeSession,
      authorizeInteract,
      authorizeSessionOwner,
      collaborationAudience: async (id) => state.collaborationAudience(id, authorizeSessionOwner(id)),
      validateRecipients: async (id, ids) => {
        if (!sessionAccess.current(actor) || !authorizeSession(id)) return false;
        const starter = state.starterOf(id);
        return ids.every((actorId) => {
          if (actorId === 'host:owner') return true;
          if (!starter?.org || !options.teamMode?.() || !options.teamMember) return false;
          const subject = collaborationSubject(actorId, starter.issuer);
          if (!subject) return false;
          return sessionAccess.permits(
            { kind: 'member', issuer: starter.issuer, org: starter.org, subject },
            id,
            'view',
          );
        });
      },
      authorizeHost: () => !relay && actor.kind === 'host',
      authorizeHostOwner: () => !relay && actor.kind === 'host',
      current,
      authorizeComputerUse: (id) =>
        (!relay && computerUseAuthorized(id, request)) ||
        (!relay && actor.kind === 'host' && options.headlessHub.computerUse?.approvalOf?.(id) !== undefined),
      authorizeDesktop: () => !relay && desktopAuthorized(request),
    };
  };

  server.on('upgrade', (request, socket, head) => {
    const networkUrl = requestPath(request);
    const relayStamp = request.headers['x-po-api-caller-account-relay'] !== undefined;
    if (!relayStamp && /^\/api\/networks\/[^/]+\/relay$/.test(networkUrl.pathname) && options.acceptNetworkRelay) {
      if (closed) {
        socket.destroy();
        return;
      }
      headlessHttp.handleUpgrade(publicSockets, request, socket, head, (client) => {
        client.on('error', (error) => {
          options.onNotice?.(`Network relay socket failed: ${harnessErrorMessage(error)}`);
          client.close();
        });
        void options.acceptNetworkRelay!(apiSocket(client), networkUrl).catch((error: unknown) => {
          options.onNotice?.(`Network relay failed: ${harnessErrorMessage(error)}`);
          client.close();
        });
      });
      return;
    }
    const publicRoute = relayStamp ? undefined : publicRouteFor(networkUrl);
    if (publicRoute !== undefined) {
      void upgradePublicRoute(request, socket, head, publicRoute).catch((error: unknown) => {
        options.onNotice?.(`Public socket upgrade failed: ${harnessErrorMessage(error)}`);
        socket.destroy();
      });
      return;
    }
    const access = accessFor(request);
    if (typeof access === 'number' || closed) {
      if (access === 401) socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      else if (access === 403) socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      else if (access === 404) socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    headlessHttp.handleUpgrade(webSockets, request, socket, head, (client) => {
      const entry: Client = { socket: client };
      clients.add(entry);
      client.on('close', () => clients.delete(entry));
      // An invalid or oversized frame lands here; ws then closes the socket (1002 or 1009) instead of an
      // unhandled 'error' event crashing the server.
      client.on('error', (error) => options.onNotice?.(`Protocol socket failed: ${error.message}`));
      // Browser clients send text frames only; refusing packed ones keeps a deflate bomb out.
      if (!relayStamp && access.client)
        void options.clientDevices
          ?.observe(access.client)
          .catch((error: unknown) => options.onNotice?.(`Client observation failed: ${harnessErrorMessage(error)}`));
      const socketWriter = apiSocket(client);
      const rawSocket = client as unknown as WebSocketLike;
      const guardedClient: WebSocketLike = {
        get readyState() {
          return client.readyState;
        },
        send: (data) => socketWriter.send(data),
        close(code?: number, reason?: string) {
          client.close(code, reason);
        },
        addEventListener: rawSocket.addEventListener.bind(rawSocket),
      };
      protocol.accept(webSocketLink(guardedClient, { waitForPeer: true }), {
        ...access,
        interactiveChannel: !relayStamp && desktopAuthorized(request) ? 'web' : undefined,
      });
    });
  });

  const closeServer = async (): Promise<void> => {
    const outcome = await cliHost.run(
      Effect.callback<void, ServerSocketFailure>((resume) => {
        server.close((error) => {
          if (error) resume(Effect.fail(new ServerSocketFailure({ cause: error })));
          else resume(Effect.void);
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
  };
  const listenOutcome = await cliHost.run(
    Effect.callback<void, ServerSocketFailure>((resume) => {
      let settled = false;
      const onError = (error: Error) => {
        if (settled) return;
        settled = true;
        resume(Effect.fail(new ServerSocketFailure({ cause: error })));
      };
      server.once('error', onError);
      server.listen(options.port, options.host ?? '127.0.0.1', () => {
        if (settled) return;
        settled = true;
        resume(Effect.void);
      });
      return Effect.sync(() => {
        settled = true;
      });
    }).pipe(Effect.result),
  );
  if (Result.isFailure(listenOutcome)) throw listenOutcome.failure.cause;
  const address = server.address();
  if (address === null || typeof address === 'string') {
    const missingAddress = new Error('The headless server did not expose a TCP address.');
    try {
      await closeServer();
    } catch (error) {
      throw new AggregateError([missingAddress, error], missingAddress.message);
    }
    throw missingAddress;
  }
  const host = options.host ?? '127.0.0.1';
  const authority = `${host === '::1' ? '[::1]' : host}:${address.port}`;
  const url = `http://${authority}`;
  if (publicRoutes && LOOPBACK_HOST.test(authority)) localOrigin = url;
  return {
    url,
    oauthRedirect: () =>
      closed || !publicRoutes ? undefined : (options.publicOAuthRedirect?.() ?? redirects.current()),
    ...(sessionMcp ? { sessionReservations: sessionMcp.reservations } : {}),
    acceptProtocol(pathname, link, headers, client, policy) {
      // In process, so it carries the token the listener would have checked.
      const access = accessFor(
        {
          url: pathname,
          headers: { ...headers, ...(options.token === undefined ? {} : { 'x-po-token': options.token }) },
        } as CliIncomingRequest,
        policy === 'cloud-chat',
      );
      if (typeof access === 'number' || closed || (policy === 'cloud-chat' && access.mount.scope !== 'session')) {
        if (access === 403) link.close(4403, 'access_revoked');
        else link.close();
        return false;
      }
      const base = client ? { ...access, client } : access;
      const admitted =
        policy === 'cloud-chat'
          ? {
              ...base,
              cloudChat: true as const,
              authorizeHost: () => false,
              authorizeDesktop: () => false,
              authorizeComputerUse: () => false,
            }
          : base;
      if (headers['x-po-api-caller-account-relay'] === undefined && admitted.client)
        void options.clientDevices
          ?.observe(admitted.client)
          .catch((error: unknown) => options.onNotice?.(`Client observation failed: ${harnessErrorMessage(error)}`));
      protocol.accept(link, {
        ...admitted,
        interactiveChannel: policy === 'paired-mobile' ? 'phone' : undefined,
      });
      return true;
    },
    reauthorize: () => protocol.reauthorize(),
    reaches: (stamps, sessionId) => {
      const headers = new Headers(stamps);
      if (headers.has('x-po-api-caller-account-relay')) {
        return state.relayFromHeaders(headers)?.allows(sessionId, 'view') === true;
      }
      return sessionAccess.permits(sessionAccess.actorFrom(headers), sessionId, 'view');
    },
    close() {
      closed = true;
      // Every step runs even when one fails, so close never leaves the port open; a lone failure is rethrown as is.
      return (closing ??= runCleanups(
        [
          () => clients.forEach((client) => client.socket.terminate()),
          () => redirects.close(),
          () => clients.clear(),
          () => sessionMcp?.close(),
          () => options.clientDevices?.flush(),
          () => protocol.close(),
          () => webSockets.close(),
          () => publicSockets.clients.forEach((socket) => socket.terminate()),
          () => publicSockets.close(),
          () => server.closeAllConnections(),
          () => closeServer(),
        ],
        'The headless server did not close cleanly',
      ).catch((error: AggregateError) => {
        throw error.errors.length === 1 && error.errors[0] instanceof Error ? error.errors[0] : error;
      }));
    },
  };
}
