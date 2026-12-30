import { API_BASE_PATH as CONTEXT_API_BASE_PATH } from '@agimon-ai/po-core/contextApi';
import { sessionPresentActors } from '@agimon-ai/po-core/headlessProtocol';
import {
  parsePoResourcePath,
  PO_API_CALLER_HEADERS,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  type PoApiMount,
} from '@agimon-ai/po-core/packageApi';
import { contentClass } from '@agimon-ai/po-core/packageApiServer';
import { readContextDetailAsync } from '@agimon-ai/po-core/server';
import { createContextApi } from '@agimon-ai/po-core/server';
import { harnessErrorMessage } from '@agimon-ai/po-core/server';
import { observe, validatedTraceContext } from '@agimon-ai/po-core/serverTelemetry';

import { cliHost } from '../../bin/hostBootstrap';
import {
  authorized,
  callerSignal,
  directoryChildren,
  directorySuggestions,
  expandHome,
  json,
  poFolders,
  readBody,
  writeResponse,
} from './headlessServerHttp';
import { MAX_REMOTE_PLUGINS, PLUGIN_ID } from './headlessServerOptions';
import { type HeadlessRequestScope, type HeadlessRequestState, NEXT_ROUTE } from './headlessServerState';

const BROWSER_ERROR_SOURCES = new Set(['window_error', 'unhandled_rejection', 'session_socket', 'session_avatar']);
/** An Error class name such as `TypeError`; anything else is reported as unclassified, never as free text. */
const BROWSER_ERROR_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/u;
const EXPECTED_ATTENTION_READ_CODES = new Set(['access_revoked', 'forbidden', 'not_found']);
function isExpectedAttentionJournalError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { readonly _tag?: unknown; readonly code?: unknown; readonly message?: unknown };
  if (candidate._tag === 'CollaborationStoreError' && typeof candidate.code === 'string') {
    return EXPECTED_ATTENTION_READ_CODES.has(candidate.code);
  }
  if (candidate.code === 'ENOENT') return true;
  return typeof candidate.message === 'string' && /^(?:SQLite|Postgres) session not found: /u.test(candidate.message);
}
export async function handleHostRoutes(state: HeadlessRequestState, scope: HeadlessRequestScope): Promise<unknown> {
  const { options } = state;
  const { request, response, url } = scope;
  if (url.pathname === '/api/session-summaries' && request.method === 'GET') {
    response.setHeader('cache-control', 'no-store');
    const { actor } = scope;
    const read = options.readSessionAttention;
    if (!read || options.humanInputAttribution === false || actor.kind === 'refused')
      return json(response, 404, { error: 'Not found.' });
    const ids = url.searchParams.getAll('sessionId');
    if (!ids.length || ids.length > 50 || ids.some((id) => !id.trim() || id.length > 256))
      return json(response, 400, { error: 'Expected 1 to 50 session ids.' });
    const actorId = scope.relay
      ? JSON.stringify([scope.relay.principal.issuer, scope.relay.principal.subject])
      : actor.kind === 'host'
        ? 'host:owner'
        : JSON.stringify([actor.issuer, actor.subject]);
    const hub = options.headlessHub;
    const readable = (id: string) => {
      if (!state.sessionAccess.current(actor) || state.removing.has(id) || !scope.reaches(id)) return false;
      if (hub.computerUse?.ownsSession?.(id) && !state.computerUseAuthorized(id, request)) return false;
      const record = state.sessionRecord(id);
      return (
        record &&
        !hub.session(id)?.host.agentSession &&
        hub
          .workspaces()
          .some(
            (workspace) => workspace.id === record.workspaceId && workspace.available !== false && !workspace.sandbox,
          )
      );
    };
    // Open at most one read-only journal at a time. Recheck every row after the last await.
    const rows = [];
    for (const sessionId of new Set(ids)) {
      if (!readable(sessionId)) continue;
      try {
        const attention = await read(sessionId, actorId, () => !!readable(sessionId));
        if (attention) rows.push({ sessionId, attention });
      } catch (error) {
        // A missing or revoked journal does not disclose the session or suppress other rows.
        if (!isExpectedAttentionJournalError(error)) {
          options.onNotice?.('Session attention journal read failed; skipping summary.');
        }
      }
    }
    const summaries = rows
      .filter(({ sessionId }) => readable(sessionId))
      .map(({ sessionId, attention }) => {
        const runtime = hub.runtime(sessionId);
        const presentActorIds = runtime ? sessionPresentActors(runtime) : [];
        return {
          sessionId,
          ...state.collaborationAudience(
            sessionId,
            !scope.relay && state.sessionAccess.permits(actor, sessionId, 'own'),
          ),
          presentActorIds,
          activeActorIds: presentActorIds,
          attention: attention.map(({ kind, mentionId, messageId, createdAt }) => ({
            kind,
            mentionId,
            messageId,
            createdAt,
          })),
        };
      });
    return json(response, 200, { summaries });
  }
  if (url.pathname === '/api/remote' || url.pathname.startsWith('/api/remote/')) {
    await handleRemoteControl(state, scope);
    return;
  }
  if (url.pathname === '/api/telemetry/browser' && request.method === 'POST') {
    const body = JSON.parse(new TextDecoder().decode(await readBody(request))) as { v?: unknown; events?: unknown };
    if (body.v !== 1 || !Array.isArray(body.events) || body.events.length > 10) {
      json(response, 400, { error: 'Invalid browser telemetry batch.' });
      return;
    }
    for (const event of body.events) {
      if (
        !event ||
        typeof event !== 'object' ||
        typeof event.name !== 'string' ||
        !/^web\.browser\.[a-z_]{1,40}$/u.test(event.name)
      )
        continue;
      if (!options.telemetry) continue;
      const attributes: Record<string, unknown> = {
        ...(typeof event.duration_ms === 'number' && Number.isFinite(event.duration_ms) && event.duration_ms >= 0
          ? { duration_ms: event.duration_ms }
          : {}),
        ...(typeof event.count === 'number' && Number.isFinite(event.count) && event.count >= 0
          ? { count: event.count }
          : {}),
      };
      if (event.name === 'web.browser.error') {
        // Only facts the server can vouch for: never the page's message, stack, nested attributes, or a session id
        // this hub does not hold. The telemetry sanitizer hashes the admitted session id.
        if (BROWSER_ERROR_SOURCES.has(event.source)) attributes.source = event.source;
        attributes.error_name =
          typeof event.error_name === 'string' && BROWSER_ERROR_NAME.test(event.error_name)
            ? event.error_name
            : 'UnclassifiedError';
        if (typeof event.session_id === 'string' && options.headlessHub.session(event.session_id) !== undefined)
          attributes.session_id = event.session_id;
      }
      // UI trace rollups carry a few named scalars; the telemetry sanitizer still filters every key.
      else if (event.attributes && typeof event.attributes === 'object' && !Array.isArray(event.attributes))
        for (const [key, value] of Object.entries(event.attributes as Record<string, unknown>).slice(0, 12))
          if (
            /^[a-z_]{1,32}$/u.test(key) &&
            ((typeof value === 'number' && Number.isFinite(value)) ||
              (typeof value === 'string' && value.length <= 256))
          )
            attributes[key] = value;
      observe(
        event.name === 'web.browser.error' || event.level === 'error'
          ? options.telemetry.recordError(event.name, undefined, attributes)
          : event.level === 'warn'
            ? options.telemetry.recordWarning(event.name, undefined, attributes)
            : options.telemetry.recordDebug(event.name, attributes),
      );
    }
    json(response, 200, { ok: true });
    return;
  }
  if (url.pathname === '/api/compositions' && request.method === 'GET') {
    const nativeClient = url.searchParams.get('client') === 'native';
    const compositions = (await options.compositions?.({ nativeClient })) ?? { workspaces: [] };
    const owner = !scope.relay && scope.actor.kind === 'host';
    const staged = owner && options.stagedUpdate?.available() === true;
    json(response, 200, staged ? { ...(compositions as object), stagedUpdate: true } : compositions);
    return;
  }
  if (url.pathname === '/api/staged-update/apply' && request.method === 'POST') {
    if (scope.relay || scope.actor.kind !== 'host')
      return json(response, 403, { error: 'Only the owner of this computer can do that.' });
    if (!options.stagedUpdate) return json(response, 404, { error: 'Not found.' });
    await options.stagedUpdate.apply();
    json(response, 200, { ok: true });
    return;
  }
  if (url.pathname === '/api/compositions/remote' && request.method === 'GET') {
    const pluginIds = (url.searchParams.get('plugins') ?? '').split(',');
    if (pluginIds.length > MAX_REMOTE_PLUGINS || !pluginIds.every((id) => PLUGIN_ID.test(id))) {
      json(response, 400, { error: 'plugins must list up to 200 plugin ids.' });
      return;
    }
    const remote = await options.remoteCompositions?.(pluginIds);
    if (remote === undefined) json(response, 404, { error: 'No web build is published yet.' });
    else json(response, 200, remote);
    return;
  }
  if (
    (url.pathname.startsWith('/api/web-plugins/') ||
      url.pathname === '/bundle-manifest.json' ||
      url.pathname.startsWith('/bundle-assets/')) &&
    options.requestAsset
  ) {
    const result = await options.requestAsset(
      new Request(url, { method: request.method, signal: callerSignal(response) }),
    );
    if (result) {
      await writeResponse(response, result);
      return;
    }
  }
  const { directories } = options;
  if (url.pathname === '/api/directories/workspaces' && request.method === 'GET' && options.declaredWorkspaces) {
    const requestedPath = url.searchParams.get('path');
    if (!requestedPath?.trim()) {
      json(response, 400, { error: 'A folder path is required.' });
      return;
    }
    try {
      const folder = requestedPath.trim();
      json(
        response,
        200,
        await options.declaredWorkspaces(
          directories === undefined ? folder : expandHome(folder, directories.homeDirectory),
        ),
      );
    } catch (error) {
      json(response, 422, { error: harnessErrorMessage(error) });
    }
    return;
  }
  if (directories === undefined) return NEXT_ROUTE;
  if (url.pathname === '/api/directories/children' && request.method === 'GET') {
    const listing = await directoryChildren(url.searchParams.get('path'), directories);
    if (listing === undefined) json(response, 404, { error: 'That folder cannot be read.' });
    else json(response, 200, listing);
    return;
  }
  if (url.pathname === '/api/directories/po' && request.method === 'GET') {
    json(response, 200, { directories: await poFolders(directories) });
    return;
  }
  if (url.pathname === '/api/directories' && request.method === 'GET') {
    json(response, 200, {
      directories: await directorySuggestions(
        url.searchParams.get('q') ?? '',
        options.headlessHub.snapshot(),
        directories,
      ),
    });
    return;
  }
  return NEXT_ROUTE;
}

export async function handlePluginRoutes(state: HeadlessRequestState, scope: HeadlessRequestScope): Promise<unknown> {
  const { options, dormant } = state;
  const { request, response, url } = scope;
  const path = parsePoResourcePath(url.pathname);
  if (path.status !== 'ok' || path.resource.kind === 'network') return NEXT_ROUTE;
  const { resource } = path;
  // The package segment is matched as sent, so an escaped spelling of a package name is refused.
  const pluginMatch = /^\/(?:plugins\/([^/]+)|settings)(?:\/(.*))?$/u.exec(resource.rest);
  if (pluginMatch !== null && request.method !== 'CONNECT') {
    const plugin = pluginMatch[1];
    const operation = pluginMatch[2] ?? '';
    const basePath = plugin ?? 'settings';
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(basePath)) {
      json(response, 400, { error: 'Invalid package API base path.' });
      return;
    }
    const workspaceId = resource.kind === 'host' ? undefined : resource.workspaceId;
    const sessionId = resource.kind === 'session' ? resource.sessionId : undefined;
    if (workspaceId !== undefined && !options.headlessHub.workspaces().some((entry) => entry.id === workspaceId)) {
      json(response, 404, { error: 'Workspace not found.' });
      return;
    }
    const stopped =
      sessionId !== undefined && !options.headlessHub.session(sessionId)
        ? dormant().find((record) => record.sessionId === sessionId && record.workspaceId === workspaceId)
        : undefined;
    if (sessionId !== undefined && options.headlessHub.session(sessionId)?.workspaceId !== workspaceId) {
      if (stopped && plugin === CONTEXT_API_BASE_PATH && request.method === 'GET') {
        const environment = options.environment ?? {};
        const platform = {
          privateDocuments: options.privateDocuments,
          path: cliHost.path,
          homeDirectory: options.directories?.homeDirectory ?? cliHost.homeDirectory,
        };
        const detail = await createContextApi({
          sessionId,
          environment,
          platform,
        }).fetch(new Request(`http://po.local/${operation}${url.search}`, { signal: callerSignal(response) }));
        const body = (await detail.json()) as { error?: string };
        // The detail file is only kept while the session runs, so a stopped session usually has none.
        if (detail.status === 404 && (await readContextDetailAsync(platform, sessionId, environment)) === undefined)
          json(response, 404, { error: 'This session is stopped. Wake it to read this item.' });
        else json(response, detail.status, body);
        return;
      }
      if (!stopped || request.method !== 'GET' || !options.readDormantApi || scope.actor.kind !== 'host') {
        json(response, 404, { error: 'Session not found.' });
        return;
      }
    }
    const mount: PoApiMount =
      sessionId !== undefined
        ? { scope: 'session', sessionId }
        : workspaceId !== undefined
          ? { scope: 'workspace', workspaceId }
          : { scope: 'host' };
    if (basePath === 'settings' && (plugin !== undefined || sessionId !== undefined)) {
      json(response, 404, { error: 'Not found.' });
      return;
    }
    const headers = new Headers();
    // Only the authenticated loopback proxy knows the server token and may
    // forward caller stamps. Browser-supplied stamps remain untrusted.
    const trustedCaller = options.token !== undefined && authorized(request, options.token);
    for (const [name, value] of Object.entries(request.headers)) {
      if (
        value !== undefined &&
        !['host', 'authorization', 'x-po-token', 'traceparent', 'tracestate', 'baggage'].includes(name) &&
        (trustedCaller || !PO_API_CALLER_HEADERS.includes(name as (typeof PO_API_CALLER_HEADERS)[number]))
      )
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    // A token holder that stamps no caller is this machine's own proxy (po-web on loopback), so the
    // owner is local. Remote callers always arrive stamped by the sealed runtime.
    if (!trustedCaller || !headers.has(PO_API_CALLER_LOCALITY_HEADER)) {
      headers.set(PO_API_CALLER_LOCALITY_HEADER, 'local');
      headers.set(PO_API_CALLER_STEP_UP_HEADER, 'not-required');
    }
    const signal = callerSignal(response);
    const releaseHttpHold =
      mount.scope === 'session' ? options.headlessHub.acquireSessionHold?.(mount.sessionId) : undefined;
    try {
      const started = performance.now();
      const attributes = {
        scope: mount.scope,
        'plugin.name': basePath,
        'http.operation': `${['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method ?? '') ? request.method : 'other'} ${
          [
            'status',
            'current',
            'runs',
            'artifacts',
            'settings',
            'refresh',
            'events',
            'history',
            'sessions',
            'files',
            'launch-profiles',
            'management',
          ].includes(operation.split('/')[0])
            ? operation.split('/')[0]
            : 'other'
        }`,
        ...(mount.scope === 'workspace' ? { 'workspace.id': mount.workspaceId } : {}),
        ...(mount.scope === 'session' ? { 'session.id': mount.sessionId } : {}),
      };
      // Only a valid W3C traceparent parents this span; the package API sees this span's own context.
      const parent = validatedTraceContext(request.headers.traceparent);
      let requestBytes = 0;
      const dispatch = async (context?: { traceparent: string }) => {
        if (context !== undefined) headers.set('traceparent', context.traceparent);
        const body =
          request.method === 'GET' || request.method === 'HEAD' ? undefined : new Uint8Array(await readBody(request));
        requestBytes = body?.byteLength ?? 0;
        const incoming = new Request(`http://po.local/${operation}${url.search}`, {
          method: request.method,
          headers,
          signal,
          ...(body === undefined ? {} : { body }),
        });
        const modeAction =
          sessionId !== undefined &&
          basePath === 'modes' &&
          request.method === 'POST' &&
          (operation === 'action' || operation === 'pick');
        if (stopped) {
          const hub = options.headlessHub;
          const lifecycle = hub.lifecycle.snapshot(stopped.sessionId);
          const attempt = lifecycle?.attemptId;
          const current = () =>
            !incoming.signal.aborted &&
            state.permitsSavedRead(stopped.sessionId, attempt) &&
            !state.changingWorkspaces.has(stopped.workspaceId) &&
            !hub.computerUse?.ownsSession?.(stopped.sessionId) &&
            hub.workspaces().some((w) => w.id === stopped.workspaceId && !w.sandbox && w.available !== false) &&
            state.sessionAccess.permits(scope.actor, stopped.sessionId, 'own') &&
            state.sessionAccess.current(scope.actor) &&
            dormant().includes(stopped);
          const started = performance.now();
          let succeeded = false;
          try {
            const result = current() ? await options.readDormantApi?.(stopped, basePath, incoming, current) : undefined;
            if (result && current()) {
              succeeded = result.ok;
              return result;
            }
            await result?.body?.cancel();
            return Response.json({ error: 'Session not found.' }, { status: 404 });
          } finally {
            const durationMs = performance.now() - started;
            observe(
              Promise.resolve().then(() =>
                options.telemetry?.recordEvent('po_server.session_wake', {
                  host_run_id: options.hostRunId,
                  session_id: stopped.sessionId,
                  attempt_id: attempt,
                  trigger: lifecycle?.trigger ?? 'saved_read',
                  phase: 'saved_get',
                  outcome: succeeded ? 'success' : 'failure',
                  duration_ms: durationMs,
                }),
              ),
            );
          }
        }
        if (basePath !== 'voice' && basePath !== 'voice-media' && !modeAction)
          return options.headlessHub.requestApi(mount, basePath, incoming);
        const binding = state.actorBinding(scope.actor);
        return options.headlessHub.requestApi(mount, basePath, incoming, {
          resolveMediaRegistration: (client, rotate) => {
            if (
              !binding?.mediaIdentity ||
              !binding.current() ||
              (sessionId && !state.sessionAccess.permits(scope.actor, sessionId, 'interact'))
            )
              return undefined;
            return state.protocol.resolveMediaRegistration(
              binding.mediaIdentity,
              client,
              sessionId,
              !modeAction && rotate,
            );
          },
        });
      };
      const result = options.telemetry
        ? await options.telemetry.runInSpan('po_server.plugin.request', attributes, dispatch, parent)
        : await dispatch(parent);
      const durationMs = performance.now() - started;
      let responseBytes = 0;
      try {
        await writeResponse(response, result, (bytes) => {
          responseBytes += bytes;
        });
      } finally {
        // Recorded after the body is written, so its size explains heap growth from large replies.
        // An empty 204 is an idle poll answer: the request span already says everything.
        if (
          options.telemetry &&
          (options.telemetry.isLevelEnabled?.('debug') ?? true) &&
          !(result.status === 204 && responseBytes === 0)
        )
          observe(
            options.telemetry.recordDebug('po_server.plugin.response', {
              ...attributes,
              status: result.status,
              durationMs,
              request_bytes: requestBytes,
              response_bytes: responseBytes,
              response_kind: contentClass(result.headers.get('content-type')),
              flush_ms: performance.now() - started - durationMs,
            }),
            options.onNotice,
          );
      }
    } finally {
      releaseHttpHold?.();
    }
    return;
  }
  return NEXT_ROUTE;
}

export async function handleRemoteControl(
  { options }: HeadlessRequestState,
  { request, response, url }: Pick<HeadlessRequestScope, 'request' | 'response' | 'url'>,
) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      value !== undefined &&
      !['x-po-host-control', 'authorization', 'x-po-token', 'traceparent', 'tracestate', 'baggage'].includes(name)
    )
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const parent = validatedTraceContext(request.headers.traceparent);
  if (parent !== undefined) headers.set('traceparent', parent.traceparent);
  const result = await options.headlessHub.requestApi(
    { scope: 'host' },
    'remote',
    new Request(`http://po.local${url.pathname.slice('/api/remote'.length)}${url.search}`, {
      signal: callerSignal(response),
      method: request.method,
      headers,
      ...(request.method === 'GET' || request.method === 'HEAD'
        ? {}
        : { body: new Uint8Array(await readBody(request)) }),
    }),
  );
  await writeResponse(response, result);
}
