import type { HeadlessHubSession } from '@agimon-ai/po-core/headlessHub';
import { isProvenOwnerIdentity, profileOwnerKey } from '@agimon-ai/po-core/profileIdentity';
import { SESSION_FILES_API } from '@agimon-ai/po-core/sessionFilesApi';
import { readSessionAttachment, writeSessionAttachment } from '@agimon-ai/po-session/attachments';

import { cliHost } from '../../bin/hostBootstrap';
import { RequestBodyTooLargeError } from '../../dataTypes/headlessServerErrors';
import { sendHistory } from './headlessHistory';
import { json, parseJson, readBody, sessionView, writeResponse } from './headlessServerHttp';
import { RESTART_WHILE_RUNNING_ERROR } from './headlessServerOptions';
import type { HeadlessRequestScope, HeadlessRequestState } from './headlessServerState';

/** The session route this request names, parsed once by the session routes. */
export interface HeadlessSessionMatch {
  sessionId: string;
  workspaceId: string;
  session: HeadlessHubSession | undefined;
  suffix: string;
}

export async function handleLiveSessionRoutes(
  state: HeadlessRequestState,
  scope: HeadlessRequestScope,
  match: HeadlessSessionMatch,
): Promise<unknown> {
  const { options, computerUseAuthorized, dormant, removeSession, restarting } = state;
  const { request, response, url } = scope;
  const { sessionId, workspaceId, session, suffix } = match;
  if (session === undefined || session.workspaceId !== workspaceId) {
    const record = dormant().find(
      (candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId,
    );
    if (
      suffix === '' &&
      request.method === 'DELETE' &&
      record !== undefined &&
      options.removeDormantSession !== undefined
    ) {
      await removeSession(record.sessionId, () => options.removeDormantSession!(record));
      json(response, 200, { ok: true });
      return;
    }
    if (suffix === '/avatar' && request.method === 'GET' && record !== undefined) {
      const ownerKey = isProvenOwnerIdentity(record.appliedProfile)
        ? profileOwnerKey(record.appliedProfile)
        : undefined;
      const avatar = await options.headlessHub.resolveDormantSessionAvatar?.(record);
      if (scope.relay && !scope.reaches(sessionId)) return scope.refuse(404, 'Session not found.');
      // The session can resume, move or change owners during the lookup.
      const applied = dormant().find(
        (candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId,
      )?.appliedProfile;
      if (avatar === undefined || !isProvenOwnerIdentity(applied) || profileOwnerKey(applied) !== ownerKey) {
        json(response, 404, { error: 'This session has no avatar.' });
        return;
      }
      const requestedVersion = url.searchParams.get('v');
      if (requestedVersion !== null && requestedVersion !== avatar.iconVersion) {
        response.writeHead(404, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        response.end(JSON.stringify({ error: 'This avatar version is no longer current.' }));
        return;
      }
      const current = requestedVersion !== null && requestedVersion === avatar.iconVersion;
      response.writeHead(200, {
        'content-type': avatar.mimeType,
        'content-length': String(avatar.bytes.byteLength),
        'cache-control': !scope.relay && current ? 'private, max-age=31536000, immutable' : 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(avatar.bytes);
      return;
    }
    json(response, 404, { error: 'Session not found.' });
    return;
  }
  if (suffix === '' && request.method === 'GET') {
    json(response, 200, scope.relay?.sessionView(sessionView(session)) ?? sessionView(session));
    return;
  }
  if (suffix === '' && request.method === 'DELETE') {
    await removeSession(
      sessionId,
      options.removeSessionFiles ? () => options.removeSessionFiles!(sessionId) : undefined,
    );
    json(response, 200, { ok: true });
    return;
  }
  if (suffix === '/history' && request.method === 'GET' && options.sessionHistory) {
    const read = options.sessionHistory;
    await sendHistory(scope, (window) => read(session, window), state);
    return;
  }
  if (suffix === '/avatar' && request.method === 'GET') {
    const avatar = options.headlessHub.sessionAvatar(sessionId);
    if (avatar === undefined) {
      json(response, 404, { error: 'This session has no avatar.' });
      return;
    }
    const requestedVersion = url.searchParams.get('v');
    if (requestedVersion !== null && requestedVersion !== session.profile?.iconVersion) {
      response.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(JSON.stringify({ error: 'This avatar version is no longer current.' }));
      return;
    }
    const current = requestedVersion !== null && requestedVersion === session.profile?.iconVersion;
    response.writeHead(200, {
      'content-type': avatar.mimeType,
      'content-length': String(avatar.bytes.byteLength),
      'cache-control': !scope.relay && current ? 'private, max-age=31536000, immutable' : 'no-store',
      'x-content-type-options': 'nosniff',
    });
    response.end(avatar.bytes);
    return;
  }
  if (suffix === '/file' && request.method === 'GET') {
    // The session host owns the folders a session may open, so it reads the file.
    const forwarded = new Headers();
    for (const name of ['range', 'if-match'] as const) {
      const value = request.headers[name];
      if (typeof value === 'string') forwarded.set(name, value);
    }
    const target = new URL('http://po.local/');
    const requested = url.searchParams.get('path');
    if (requested !== null) target.searchParams.set('path', requested);
    const file = await options.headlessHub.requestApi(
      { scope: 'session', sessionId },
      SESSION_FILES_API,
      new Request(target, { headers: forwarded }),
    );
    if (scope.relay && !scope.reaches(sessionId)) {
      await file.body?.cancel();
      return scope.refuse(404, 'Session not found.');
    }
    await writeResponse(response, file);
    return;
  }
  if (suffix === '/attachments' && request.method === 'GET') {
    if (options.attachmentFiles?.read === undefined) {
      json(response, 501, { error: 'Reading session attachments is unsupported on this host.' });
      return;
    }
    const requested = url.searchParams.get('path');
    if (requested === null || requested === '') {
      json(response, 400, { error: 'Name the attachment with ?path=.' });
      return;
    }
    const range = request.headers.range;
    const content = await readSessionAttachment(
      sessionId,
      requested,
      {
        environment: options.environment ?? {},
        homeDirectory: options.directories?.homeDirectory ?? cliHost.homeDirectory,
        path: cliHost.path,
      },
      options.attachmentFiles,
      typeof range === 'string' ? range : undefined,
    );
    if (scope.relay && !scope.reaches(sessionId)) return scope.refuse(404, 'Session not found.');
    // Uploads are swept after seven days, so a missing one is usually just expired.
    if (content === undefined) {
      json(response, 404, { error: 'This attachment is no longer available.' });
      return;
    }
    const headers: Record<string, string> = {
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'accept-ranges': 'bytes',
    };
    if (content.status === 416) {
      response.writeHead(416, { ...headers, 'content-range': `bytes */${content.size}` });
      response.end();
      return;
    }
    headers['content-type'] = content.mimeType;
    headers['content-length'] = String(content.bytes.byteLength);
    if (content.status === 206 && content.range !== undefined)
      headers['content-range'] = `bytes ${content.range.start}-${content.range.end}/${content.size}`;
    response.writeHead(content.status, headers);
    response.end(content.bytes);
    return;
  }
  if (suffix === '/attachments' && request.method === 'POST') {
    let bytes: Uint8Array;
    try {
      bytes = await readBody(request);
    } catch (error) {
      if (!(error instanceof RequestBodyTooLargeError))
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      json(response, 413, { error: 'The attachment exceeds the 8 MB upload limit.' });
      return;
    }
    if (scope.relay && !scope.reaches(sessionId, 'interact')) return scope.refuse(404, 'Session not found.');
    json(
      response,
      201,
      await writeSessionAttachment(
        sessionId,
        url.searchParams.get('name') ?? 'file',
        bytes,
        {
          environment: options.environment ?? {},
          homeDirectory: options.directories?.homeDirectory ?? cliHost.homeDirectory,
          path: cliHost.path,
        },
        options.attachmentFiles,
      ),
    );
    return;
  }
  if (suffix === '/restart' && request.method === 'POST' && options.restartSession) {
    // A restart closes the host, and closing aborts the running turn.
    if ((session.phase ?? 'idle') !== 'idle') {
      json(response, 409, { error: RESTART_WHILE_RUNNING_ERROR });
      return;
    }
    const restart = options.restartSession(session);
    // Settled either way: a failed restart leaves the session dormant, and waiters then see that.
    const settled = restart.then(
      () => undefined,
      () => undefined,
    );
    restarting.set(sessionId, settled);
    try {
      await restart;
    } finally {
      if (restarting.get(sessionId) === settled) restarting.delete(sessionId);
    }
    json(response, 200, { ok: true });
    return;
  }
  if (suffix === '/resume' && request.method === 'POST' && options.resumeSession) {
    const body = parseJson(await readBody(request));
    const targetSessionId =
      body && typeof body === 'object' && 'targetSessionId' in body ? body.targetSessionId : undefined;
    if (typeof targetSessionId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(targetSessionId)) {
      json(response, 400, { error: 'Invalid target session id.' });
      return;
    }
    if (
      options.headlessHub.computerUse?.ownsSession?.(targetSessionId) &&
      !computerUseAuthorized(targetSessionId, request)
    ) {
      json(response, 404, { error: 'This session belongs to its Desktop instance.' });
      return;
    }
    json(response, 200, { sessionId: await options.resumeSession(session, targetSessionId) });
    return;
  }
  json(response, 404, { error: 'Not found.' });
  return undefined;
}
