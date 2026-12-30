import { REGISTRY_API_PREFIX } from '@agimon-ai/po-contract/registry';
import {
  normalizeClientDeviceName,
  PO_CLIENT_METADATA_HEADER,
  poClientMetadataFrom,
} from '@agimon-ai/po-core/clientMetadata';
import { API_BASE_PATH as CONTEXT_API_BASE_PATH } from '@agimon-ai/po-core/contextApi';
import { parsePoSessionRecoveryRequest, type PoSessionRecoveryRequest } from '@agimon-ai/po-core/hubChannel';
import {
  parsePoResourcePath,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_PEER_ADDRESS_HEADER,
} from '@agimon-ai/po-core/packageApi';
import type { AccessAuditEntry } from '@agimon-ai/po-core/packageApi';
import { accountRelayHttpRoute } from '@agimon-ai/po-core/protocol';
import { memberRouteNeed, sessionOfRoute } from '@agimon-ai/po-session/access';

import type { CliIncomingRequest, CliServerResponse } from '../../bin/hostBootstrap';
import { handleCoordinationRoutes } from './headlessCoordinationRoutes';
import { handleRemoteControl, handleHostRoutes, handlePluginRoutes } from './headlessHostRoutes';
import { handleRegistryRoute } from './headlessRegistryRoutes';
import {
  hostControlAuthorized,
  authorized,
  json,
  parseJson,
  readBody,
  requestPath,
  callerSignal,
  webRequest,
  writeResponse,
} from './headlessServerHttp';
import { HEALTH_ROLE, PROTOCOL_VERSION } from './headlessServerOptions';
import { type HeadlessRequestScope, type HeadlessRequestState, NEXT_ROUTE } from './headlessServerState';
import { handleSessionCreateRoutes } from './headlessSessionCreateRoutes';
import { handleRemoteChat, handleSessionRoutes } from './headlessSessionRoutes';
import { handleWorkspaceRoutes } from './headlessWorkspaceRoutes';

export function createRequestHandler(state: HeadlessRequestState) {
  const {
    options,
    sessionAccess,
    actorOf,
    computerUseAuthorized,
    recordingAuthorized,
    sessionMcpServer,
    sessionMcp,
    restarting,
    reviving,
    publicRoutes,
    publicRouteFor,
    servePublicRoute,
  } = state;
  return async function handleRequest(request: CliIncomingRequest, response: CliServerResponse): Promise<void> {
    const url = requestPath(request);
    if (url.pathname.startsWith(REGISTRY_API_PREFIX) || request.url?.startsWith(REGISTRY_API_PREFIX))
      return handleRegistryRoute(state, request, response, url);
    // A malformed id names nothing, so it is refused once the caller has proved the token and who they are.
    const path = parsePoResourcePath(url.pathname);
    const malformed = path.status === 'malformed';
    const resource = path.status === 'ok' ? path.resource : undefined;
    const relay = state.accountRelayOf(request);
    if (relay === null) return json(response, 403, { error: 'Access denied.' });
    const route = relay && accountRelayHttpRoute(request.method ?? '', url.pathname);
    if (relay) {
      if (!route || request.headers['x-po-host-control'] !== undefined)
        return json(response, 404, { error: 'Not found.' });
      if (route.sessionId !== undefined && !relay.allows(route.sessionId, 'view', route.workspaceId))
        return json(response, 404, { error: 'Session not found.' });
      if (route.workspaceId !== undefined && !relay.workspace(route.workspaceId))
        return json(response, 404, { error: 'Workspace not found.' });
      if (
        (route.action === 'start' && !relay.start(route.workspaceId!)) ||
        (route.action === 'send' && !relay.allows(route.sessionId!, 'send', route.workspaceId)) ||
        (route.action === 'view' && !relay.scope()?.view)
      )
        return json(response, 403, { error: 'Access denied.' });
    }
    if (request.headers['x-po-host-control'] !== undefined) {
      if (
        (options.host ?? '127.0.0.1') !== '127.0.0.1' ||
        !(url.pathname === '/api/remote' || url.pathname.startsWith('/api/remote/')) ||
        !hostControlAuthorized(request, options.hostControlToken)
      )
        return json(response, 401, { error: 'Unauthorized.' });
      return handleRemoteControl(state, { request, response, url });
    }
    if (url.pathname === '/api/health' && request.method === 'GET') {
      json(response, 200, {
        ok: true,
        role: HEALTH_ROLE,
        protocol: PROTOCOL_VERSION,
        sessions: options.headlessHub
          .snapshot()
          .filter((row) => !relay || relay.allows(row.id, 'view', row.workspaceId)).length,
      });
      return;
    }
    if (
      (url.pathname.startsWith('/api/network/') ||
        (resource?.kind === 'network' && resource.rest.startsWith('/network/'))) &&
      options.requestNetwork
    ) {
      const result = await options.requestNetwork(
        webRequest(request, url, callerSignal(response), options.headlessHttp),
      );
      if (result) {
        await writeResponse(response, result, undefined, options.headlessHttp);
        return;
      }
    }
    const publicRoute = relay ? undefined : publicRouteFor(url);
    if (publicRoute !== undefined) {
      await servePublicRoute(request, response, url, publicRoute);
      return;
    }
    const session = resource?.kind === 'session' ? resource : undefined;
    const scopedSession = session?.sessionId;
    if (
      scopedSession !== undefined &&
      options.headlessHub.computerUse?.ownsSession?.(scopedSession) &&
      !computerUseAuthorized(scopedSession, request) &&
      !(
        request.method === 'GET' &&
        url.pathname.endsWith('/plugins/computer-use/artifact') &&
        recordingAuthorized(scopedSession, request)
      )
    ) {
      json(response, 404, { error: 'This session belongs to its Desktop instance.' });
      return;
    }
    if (
      !relay &&
      !malformed &&
      sessionMcpServer &&
      sessionMcp &&
      publicRoutes &&
      sessionMcpServer.isPublicRoute(request.method ?? 'GET', url.pathname)
    ) {
      const publicSessionMcp = await sessionMcp.handlePublic(
        webRequest(request, url, callerSignal(response), options.headlessHttp),
      );
      if (publicSessionMcp !== undefined) {
        await writeResponse(response, publicSessionMcp, undefined, options.headlessHttp);
        return;
      }
    }
    // The optional identity package authenticates its own routes, not with the host attach token. Its network
    // routes link a computer to an account and its account routes keep a member's own settings; the host's own
    // `/network/` and `/relay` paths stay behind the token.
    const identityApi = url.pathname.startsWith('/api/auth/')
      ? 'auth'
      : url.pathname.startsWith('/api/account/')
        ? 'account'
        : /^\/api\/networks\/(?![^/]+\/(?:network\/|relay$))/u.test(url.pathname)
          ? 'networks'
          : undefined;
    const identity = publicRoutes && identityApi ? options.headlessHub.publicApi(identityApi) : undefined;
    if (identity) {
      const forwarded = webRequest(request, url, callerSignal(response), options.headlessHttp);
      // The identity home keys its sign-in limits on the socket peer, never on a header the client chose.
      forwarded.headers.set(PO_API_PEER_ADDRESS_HEADER, request.socket.remoteAddress ?? '');
      await writeResponse(response, await identity.handler.fetch(forwarded), undefined, options.headlessHttp);
      return;
    }
    if (!authorized(request, options.token)) {
      json(response, 401, { error: 'Unauthorized.' });
      return;
    }
    // Never let a federation-only stamp fall through to the local or paired-device actor rules for chat.
    // This reads the path as sent, so a malformed chat path is refused there too.
    if (/^\/api\/workspaces\/[^/]+\/sessions\/[^/]+\/chat(?:\/|$)/u.test(url.pathname))
      return handleRemoteChat(state, request, response, url);
    // A teammate reaches only the routes listed for them, and only sessions they own or were given.
    const actor = actorOf(request);
    const person = actor.kind === 'member' ? actor : actor.kind === 'host' ? actor.person : undefined;
    const deviceId = options.token === undefined ? undefined : request.headers[PO_API_CALLER_DEVICE_ID_HEADER];
    const audit = (outcome: AccessAuditEntry['outcome']): void =>
      options.audit?.({
        ...(person === undefined ? {} : { actor: { issuer: person.issuer, subject: person.subject, org: person.org } }),
        ...(typeof deviceId === 'string' ? { device: deviceId } : {}),
        action: request.method ?? 'GET',
        resource: url.pathname,
        outcome,
      });
    const refuse = (status: number, error: string): void => {
      audit('denied');
      json(response, status, { error });
    };
    if (actor.kind === 'refused') return refuse(401, 'Sign in to this team on this device first.');
    if (actor.kind === 'member' && !sessionAccess.current(actor)) return refuse(401, 'You are no longer on this team.');
    if (malformed) return refuse(400, 'Invalid resource path.');
    if (person !== undefined) {
      const need = memberRouteNeed(request.method ?? 'GET', url.pathname);
      // The owner keeps the whole host, and reaches a teammate's session only as far as it was shared.
      const addressed = sessionOfRoute(url.pathname);
      const needed =
        need.kind === 'session'
          ? need
          : actor.kind === 'host' && addressed !== undefined
            ? ({ sessionId: addressed, level: 'own' } as const)
            : undefined;
      if (!relay && actor.kind === 'member' && need.kind === 'deny')
        return refuse(403, 'Only the owner of this computer can do that.');
      if (needed !== undefined) {
        // A session the caller cannot see answers as one that does not exist.
        if (!sessionAccess.permits(actor, needed.sessionId, 'view')) return refuse(404, 'Session not found.');
        if (
          request.method === 'GET' &&
          addressed &&
          url.pathname.includes('/receipts/') &&
          !sessionAccess.permits(actor, needed.sessionId, 'interact')
        )
          return refuse(404, 'Session not found.');
        if (!sessionAccess.permits(actor, needed.sessionId, needed.level))
          return refuse(
            403,
            needed.level === 'own'
              ? 'Only the person who started this session can do that.'
              : 'You can view this session, but not act in it.',
          );
      }
      // What a named person changed is kept, with how it ended.
      if (request.method !== 'GET' && request.method !== 'HEAD')
        response.once('finish', () => audit(response.statusCode < 400 ? 'allowed' : 'failed'));
    }
    const reaches = (sessionId: string, level: 'view' | 'interact' = 'view'): boolean =>
      relay
        ? relay.allows(sessionId, level === 'view' ? 'view' : 'send', route?.workspaceId)
        : sessionAccess.permits(actor, sessionId, level);
    if (url.pathname === '/api/web-plugin-inventory' && options.requestNetwork) {
      const result = await options.requestNetwork(
        webRequest(request, url, callerSignal(response), options.headlessHttp),
      );
      if (result) {
        await writeResponse(response, result, undefined, options.headlessHttp);
        return;
      }
    }
    const clientMetadata = poClientMetadataFrom({
      header:
        typeof request.headers[PO_CLIENT_METADATA_HEADER] === 'string'
          ? (request.headers[PO_CLIENT_METADATA_HEADER] as string)
          : undefined,
    });
    if (!relay && clientMetadata.status === 'ok') await options.clientDevices?.observe(clientMetadata.metadata);
    if (url.pathname === '/api/client-devices' && request.method === 'GET' && options.clientDevices) {
      json(response, 200, { devices: await options.clientDevices.list() });
      return;
    }
    const deviceMatch = /^\/api\/client-devices\/([^/]+)$/u.exec(url.pathname);
    if (deviceMatch && request.method === 'PATCH' && options.clientDevices) {
      const origin = request.headers.origin;
      if (
        request.headers['x-po-csrf'] !== '1' ||
        (origin !== undefined &&
          origin !== `http://${request.headers.host}` &&
          origin !== `https://${request.headers.host}`)
      ) {
        json(response, 403, { error: 'Invalid origin.' });
        return;
      }
      const body = parseJson(await readBody(request, 4096)) as { deviceName?: unknown } | null;
      if (!normalizeClientDeviceName(body?.deviceName)) {
        json(response, 400, { error: 'Invalid client device name.' });
        return;
      }
      let id: string;
      try {
        id = decodeURIComponent(deviceMatch[1]!);
      } catch {
        json(response, 400, { error: 'Invalid client device id.' });
        return;
      }
      const device = await options.clientDevices.rename(id, body?.deviceName);
      json(response, device ? 200 : 404, device ? { device } : { error: 'Device not found.' });
      return;
    }
    // A lifecycle change can close the session before reopening it under the same id. Reads
    // and plugin polls wait through that gap; competing lifecycle requests must not queue.
    let automaticRevive = false;
    let recoveryRequest: PoSessionRecoveryRequest | undefined;
    if (request.method === 'POST' && session?.rest === '/revive') {
      const bytes = await readBody(request, 4096);
      if (bytes.length > 0) {
        let body: unknown;
        try {
          body = parseJson(bytes);
        } catch {
          json(response, 400, { error: 'Invalid revival JSON.' });
          return;
        }
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => key !== 'automatic') ||
          ('automatic' in body && body.automatic !== true)
        ) {
          json(response, 400, { error: 'Revival accepts only automatic: true.' });
          return;
        }
        automaticRevive = 'automatic' in body;
      }
    }
    if (session?.rest === '/recovery') {
      if (request.method === 'GET') {
        recoveryRequest = { action: 'check' };
      } else if (request.method === 'POST') {
        const bytes = await readBody(request, 65536);
        let body: unknown;
        try {
          body = bytes.length > 0 ? parseJson(bytes) : undefined;
        } catch {
          json(response, 400, { error: 'Invalid recovery JSON.' });
          return;
        }
        const parsed = parsePoSessionRecoveryRequest(body);
        if (parsed === undefined || parsed.action !== 'apply') {
          json(response, 400, { error: 'Recovery POST accepts only action: apply with changes.' });
          return;
        }
        recoveryRequest = parsed;
      }
    }
    const pendingRevive = scopedSession === undefined ? undefined : reviving.get(scopedSession);
    if (
      pendingRevive !== undefined &&
      recoveryRequest === undefined &&
      request.method === 'POST' &&
      session?.workspaceId === pendingRevive.workspaceId &&
      session.rest === '/revive'
    ) {
      const result = await pendingRevive.promise;
      if (relay && !reaches(session.sessionId, 'interact')) return refuse(404, 'Session not found.');
      // A manual Wake must not inherit an automatic caller's pause decision (or vice versa).
      if (result !== 'paused' || pendingRevive.automatic === automaticRevive) {
        json(
          response,
          result === 'paused' ? 409 : 200,
          result === 'paused' ? { error: 'Automatic revival is paused. Use Wake to retry.' } : { ok: true },
        );
        return;
      }
    }
    const reopening = scopedSession === undefined ? undefined : restarting.get(scopedSession);
    const joiningSubmit =
      pendingRevive &&
      (pendingRevive.automatic || (options.earlyPromptAdmission && !pendingRevive.changesSelection)) &&
      pendingRevive.settled === reopening &&
      request.method === 'POST' &&
      session?.workspaceId === pendingRevive.workspaceId &&
      session.rest === '/submit';
    if (
      reopening !== undefined &&
      !joiningSubmit &&
      recoveryRequest?.action !== 'check' &&
      ((request.method === 'POST' &&
        /^\/(?:move|restart|role|revive|recovery|resume|submit)$/u.test(session?.rest ?? '')) ||
        (request.method === 'DELETE' && session?.rest === ''))
    ) {
      json(response, 409, { error: 'The session is already changing. Wait for it to finish.' });
      return;
    }
    if (
      !joiningSubmit &&
      recoveryRequest?.action !== 'check' &&
      reopening !== undefined &&
      // Persisted reads have their own authority and placement checks. Never join agent startup.
      !(
        request.method === 'GET' &&
        session &&
        pendingRevive?.settled === reopening &&
        (session.rest === '/transcript' ||
          (!pendingRevive.changesSelection &&
            (session.rest.startsWith('/receipts/') ||
              session.rest === '/sidebar' ||
              session.rest === '/summary' ||
              (session.rest.startsWith('/plugins/') && session.rest.split('/')[2] !== CONTEXT_API_BASE_PATH))))
      ) &&
      options.headlessHub.session(scopedSession!) === undefined
    )
      await reopening;
    if (!relay && sessionMcpServer && sessionMcp && sessionMcpServer.isHostRoute(url.pathname)) {
      const hostSessionMcp = await sessionMcp.handleHost(
        webRequest(request, url, callerSignal(response), options.headlessHttp),
      );
      if (hostSessionMcp !== undefined) {
        await writeResponse(response, hostSessionMcp, undefined, options.headlessHttp);
        return;
      }
    }
    const scope: HeadlessRequestScope = {
      request,
      response,
      url,
      scopedSession,
      relay,
      actor,
      person,
      deviceId,
      audit,
      refuse,
      reaches,
      clientMetadata,
      automaticRevive,
      recoveryRequest,
      pendingRevive,
      reopening,
    };
    if ((await handleHostRoutes(state, scope)) !== NEXT_ROUTE) return;
    if ((await handleSessionCreateRoutes(state, scope)) !== NEXT_ROUTE) return;
    if ((await handleCoordinationRoutes(state, scope)) !== NEXT_ROUTE) return;
    if ((await handleWorkspaceRoutes(state, scope)) !== NEXT_ROUTE) return;
    if (!relay && (await handlePluginRoutes(state, scope)) !== NEXT_ROUTE) return;
    if (
      relay &&
      route?.sessionId !== undefined &&
      !reaches(route.sessionId, route.action === 'send' ? 'interact' : 'view')
    )
      return refuse(404, 'Session not found.');
    await handleSessionRoutes(state, scope);
  };
}
