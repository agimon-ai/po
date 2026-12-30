import { parseLaunchSelection } from '@agimon-ai/po-core/hubChannel';
import { parsePoResourcePath } from '@agimon-ai/po-core/packageApi';
import { harnessErrorMessage } from '@agimon-ai/po-core/server';
import { observe } from '@agimon-ai/po-core/serverTelemetry';
import { normalizeSessionGroupName, normalizeSessionGroups } from '@agimon-ai/po-core/sessionProtocol';
import { Data, Effect, Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import { cliHost, path } from '../../bin/hostBootstrap';
import { dormantView, json, parseJson, readBody, sessionStarter, sessionView } from './headlessServerHttp';
import { type HeadlessRequestScope, type HeadlessRequestState, NEXT_ROUTE } from './headlessServerState';

class ProfilePreparationFailure extends Data.TaggedError('ProfilePreparationFailure')<{ readonly cause: unknown }> {}

export async function handleSessionCreateRoutes(
  state: HeadlessRequestState,
  scope: HeadlessRequestScope,
): Promise<unknown> {
  const { options, sessionAccess, computerUseAuthorized, dormant, writeGroups, markAssistant } = state;
  const { request, response, url, actor, refuse, reaches } = scope;
  // HTTP lists have no follow-up event. Resolve authorized owners together, then
  // re-read visibility and records after the wait in case access or ownership changed.
  const prepareProfiles = async (workspaceId?: string) => {
    const pending: Promise<void>[] = [];
    const pass = { cache: new Map<string, unknown>(), pending };
    for (const record of dormant()) {
      if (workspaceId !== undefined && record.workspaceId !== workspaceId) continue;
      if (!reaches(record.sessionId)) continue;
      if (
        options.headlessHub.computerUse?.ownsSession?.(record.sessionId) &&
        !computerUseAuthorized(record.sessionId, request)
      )
        continue;
      options.headlessHub.dormantSessionProfile?.(record, pass);
    }
    if (!pending.length) return;
    // A stalled profile provider must not block directory access indefinitely.
    const outcome = await cliHost.run(
      Effect.tryPromise({
        try: () => Promise.all(pending),
        catch: (cause) => new ProfilePreparationFailure({ cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: 1000,
          orElse: () => Effect.void,
        }),
        Effect.result,
      ),
    );
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
  };
  if (
    url.pathname === '/api/directory' &&
    request.method === 'GET' &&
    options.environment?.PO_DISABLE_DIRECTORY_ENDPOINT !== '1'
  ) {
    if (!sessionAccess.current(actor)) return refuse(403, 'You are no longer on this team.');
    await prepareProfiles();
    if (!sessionAccess.current(actor)) return refuse(403, 'You are no longer on this team.');
    const workspaces = scope.relay?.workspaces() ?? options.headlessHub.workspaces();
    const sessions = [
      ...options.headlessHub
        .snapshot()
        .filter(
          (session) =>
            reaches(session.id) &&
            (!options.headlessHub.computerUse?.ownsSession?.(session.id) || computerUseAuthorized(session.id, request)),
        )
        .map(sessionView),
      ...dormant()
        .filter(
          (record) =>
            reaches(record.sessionId) &&
            (!options.headlessHub.computerUse?.ownsSession?.(record.sessionId) ||
              computerUseAuthorized(record.sessionId, request)),
        )
        .map((record) =>
          dormantView(
            record,
            options.headlessHub.sessionPendingApprovalCount?.(record.sessionId),
            options.headlessHub.dormantSessionProfile?.(record),
            options.headlessHub.sessionIdentity?.(record.sessionId),
            options.headlessHub.sessionPendingAsks?.(record.sessionId),
          ),
        ),
    ];
    const body = JSON.stringify({
      version: 1,
      workspaces,
      sessions: scope.relay ? sessions.map(scope.relay.sessionView) : sessions,
    });
    const etagDigest = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(body));
    if (!etagDigest) throw new Error('SHA-256 is unavailable.');
    const etag = `"${Base64Url.encode(etagDigest)}"`;
    response.setHeader('cache-control', 'private, no-store');
    response.setHeader('etag', etag);
    const ifNoneMatch = request.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some((tag) => tag.trim() === etag)) {
      response.writeHead(304);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(body);
    return;
  }
  // Explicit cwd keeps cached clients working. Only omission requests a new host-owned folder.
  if (url.pathname === '/api/sessions' && request.method === 'POST') {
    const body = parseJson(await readBody(request));
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      ('name' in body && typeof body.name !== 'string') ||
      ('cwd' in body && (typeof body.cwd !== 'string' || !body.cwd.trim())) ||
      ('bot' in body && body.bot !== true) || // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      Object.keys(body).some((key) => key !== 'name' && key !== 'cwd' && key !== 'selection' && key !== 'bot')
    ) {
      json(response, 400, { error: 'A session accepts an optional name, working directory and profile selection.' });
      return;
    }
    const launch = 'selection' in body ? parseLaunchSelection(body.selection) : {};
    if ('error' in launch) {
      json(response, 400, launch);
      return;
    }
    if ('cwd' in body) {
      if (actor.kind !== 'host') {
        json(response, 403, { error: 'Only the owner of this computer can choose a folder.' });
        return;
      }
      const startedBy = sessionStarter(request, options.token);
      const created = await options.headlessHub.sessionService.create({
        cwd: body.cwd as string,
        name: 'name' in body ? String(body.name) : path.basename(body.cwd as string),
        ...(launch.selection === undefined ? {} : { selection: launch.selection }),
        ...(startedBy === undefined ? {} : { startedBy }),
      });
      // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      if ('bot' in body) await markAssistant(created.sessionId);
      json(response, 201, { sessionId: created.sessionId });
      return;
    }
    if (options.createGeneralSession === undefined) {
      json(response, 404, { error: 'Workspace-free session creation is unavailable on this host.' });
      return;
    }
    const startedBy = sessionStarter(request, options.token);
    const created = await options.createGeneralSession({
      ...('name' in body ? { name: String(body.name) } : {}),
      ...(launch.selection === undefined ? {} : { selection: launch.selection }),
      ...(startedBy === undefined ? {} : { startedBy }),
    });
    // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
    if ('bot' in body) await markAssistant(created.sessionId);
    const session = options.headlessHub.session(created.sessionId);
    const workspace =
      session === undefined
        ? undefined
        : options.headlessHub.workspaces().find((entry) => entry.id === session.workspaceId);
    json(response, 201, {
      sessionId: created.sessionId,
      ...(workspace === undefined ? {} : { workspace }),
      ...(session === undefined ? {} : { session: sessionView(session) }),
    });
    return;
  }
  if (url.pathname === '/api/coordinators/home' && request.method === 'POST') {
    if (options.ensureHomeCoordinator === undefined) {
      json(response, 501, { error: 'Coordinators are unavailable on this host.' });
      return;
    }
    const body = parseJson(await readBody(request));
    const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !('profile' in body) ||
      !text(body.profile) ||
      !('name' in body) ||
      !text(body.name) ||
      ('model' in body && !text(body.model)) ||
      Object.keys(body).some((key) => key !== 'profile' && key !== 'model' && key !== 'name')
    ) {
      json(response, 400, { error: 'A home coordinator needs a profile and a name, and accepts a model.' });
      return;
    }
    try {
      json(
        response,
        200,
        await options.ensureHomeCoordinator({
          profile: body.profile.trim(),
          name: body.name.trim(),
          ...('model' in body && text(body.model) ? { model: body.model.trim() } : {}),
        }),
      );
    } catch (error) {
      json(response, 422, { error: harnessErrorMessage(error) });
    }
    return;
  }
  if (url.pathname === '/api/coordinators' && request.method === 'POST') {
    if (options.addCoordinator === undefined) {
      json(response, 501, { error: 'Coordinators are unavailable on this host.' });
      return;
    }
    const body = parseJson(await readBody(request));
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      ('workspaceId' in body && (typeof body.workspaceId !== 'string' || body.workspaceId === '')) ||
      ('profile' in body && (typeof body.profile !== 'string' || body.profile.trim() === '')) ||
      ('bot' in body && body.bot !== true) || // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      Object.keys(body).some((key) => key !== 'workspaceId' && key !== 'profile' && key !== 'bot')
    ) {
      json(response, 400, { error: 'A coordinator accepts an optional workspace id and profile.' });
      return;
    }
    const workspaceId = 'workspaceId' in body && typeof body.workspaceId === 'string' ? body.workspaceId : undefined;
    try {
      const profile = 'profile' in body && typeof body.profile === 'string' ? body.profile.trim() : undefined;
      const result = await options.addCoordinator(workspaceId, profile);
      // Only a coordinator this request created becomes an assistant; an existing one is never re-marked.
      // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      if ('bot' in body && !('profileRequired' in result) && result.created) await markAssistant(result.sessionId);
      json(response, 'profileRequired' in result ? 422 : 200, result);
    } catch (error) {
      json(response, 422, { error: harnessErrorMessage(error) });
    }
    return;
  }
  const resourcePath = parsePoResourcePath(url.pathname);
  if (
    resourcePath.status === 'ok' &&
    resourcePath.resource.kind === 'workspace' &&
    resourcePath.resource.rest === '/sessions'
  ) {
    const { workspaceId } = resourcePath.resource;
    const workspace = options.headlessHub.workspaces().find((entry) => entry.id === workspaceId);
    if (!workspace) {
      json(response, 404, { error: 'Workspace not found.' });
      return;
    }
    if (request.method === 'GET') {
      await prepareProfiles(workspaceId);
      if (!sessionAccess.current(actor)) return refuse(403, 'You are no longer on this team.');
      const sessions = [
        ...options.headlessHub
          .snapshot()
          .filter(
            (session) =>
              session.workspaceId === workspaceId &&
              reaches(session.id) &&
              (!options.headlessHub.computerUse?.ownsSession?.(session.id) ||
                computerUseAuthorized(session.id, request)),
          )
          .map(sessionView),
        ...dormant()
          .filter(
            (record) =>
              record.workspaceId === workspaceId &&
              reaches(record.sessionId) &&
              (!options.headlessHub.computerUse?.ownsSession?.(record.sessionId) ||
                computerUseAuthorized(record.sessionId, request)),
          )
          .map((record) =>
            dormantView(
              record,
              options.headlessHub.sessionPendingApprovalCount?.(record.sessionId),
              options.headlessHub.dormantSessionProfile?.(record),
              options.headlessHub.sessionIdentity?.(record.sessionId),
              options.headlessHub.sessionPendingAsks?.(record.sessionId),
            ),
          ),
      ];
      json(response, 200, { sessions: scope.relay ? sessions.map(scope.relay.sessionView) : sessions });
      return;
    }
    if (request.method === 'POST') {
      if (workspace.kind === 'session') {
        json(response, 409, { error: 'Create a workspace-free session to allocate its working folder.' });
        return;
      }
      if (workspace.available === false) {
        json(response, 409, { error: 'Workspace is unavailable.' });
        return;
      }
      const body = parseJson(await readBody(request));
      if (
        !body ||
        typeof body !== 'object' ||
        ('name' in body && typeof body.name !== 'string') ||
        'sessionProvenance' in body ||
        // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
        ('bot' in body && body.bot !== true)
      ) {
        json(response, 400, { error: 'A session accepts an optional name.' });
        return;
      }
      const launch = 'selection' in body ? parseLaunchSelection(body.selection) : {};
      if ('error' in launch) {
        json(response, 400, launch);
        return;
      }
      const startedBy = sessionStarter(request, options.token);
      if (
        scope.relay &&
        (!startedBy || !scope.relay.start(workspaceId) || Object.keys(body).some((key) => key !== 'name'))
      )
        return refuse(403, 'Access denied.');
      const created = await options.headlessHub.sessionService.create({
        workspaceId,
        cwd: workspace.root,
        name: 'name' in body ? String(body.name) : path.basename(workspace.root),
        ...(launch.selection === undefined ? {} : { selection: launch.selection }),
        ...(startedBy === undefined ? {} : { startedBy }),
      });
      // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      if ('bot' in body) await markAssistant(created.sessionId);
      if (
        scope.relay &&
        (!scope.relay.start(workspaceId) ||
          state.sessionRecord(created.sessionId)?.workspaceId !== workspaceId ||
          !sessionAccess.permits(actor, created.sessionId, 'own') ||
          !(await options.accountRelay?.includeCreated(scope.relay.principal, workspaceId, created.sessionId)) ||
          !scope.relay.allows(created.sessionId, 'view', workspaceId))
      )
        return refuse(403, 'Access denied.');
      const session = options.headlessHub.session(created.sessionId);
      const visible =
        session?.workspaceId === workspaceId &&
        reaches(session.id) &&
        (!options.headlessHub.computerUse?.ownsSession?.(session.id) || computerUseAuthorized(session.id, request));
      json(response, 201, {
        sessionId: created.sessionId,
        ...(visible ? { session: scope.relay?.sessionView(sessionView(session)) ?? sessionView(session) } : {}),
      });
      return;
    }
  }
  // Renames a group (PATCH { name }) or removes it (DELETE) on every session this caller can see.
  const groupMatch = /^\/api\/session-groups\/([^/]+)$/u.exec(url.pathname);
  if (groupMatch && (request.method === 'PATCH' || request.method === 'DELETE')) {
    let rawFrom: string;
    try {
      rawFrom = decodeURIComponent(groupMatch[1]);
    } catch {
      json(response, 400, { error: 'Invalid session group name.' });
      return;
    }
    const from = normalizeSessionGroupName(rawFrom);
    if (from === '') {
      json(response, 400, { error: 'Invalid session group name.' });
      return;
    }
    let to: string[] = [];
    if (request.method === 'PATCH') {
      const body = parseJson(await readBody(request));
      const name = body && typeof body === 'object' && 'name' in body ? body.name : undefined;
      if (typeof name !== 'string' || normalizeSessionGroupName(name) === '') {
        json(response, 400, { error: 'A group needs a new name.' });
        return;
      }
      try {
        to = normalizeSessionGroups([name]);
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
    }
    if (!sessionAccess.current(actor)) return refuse(403, 'You are no longer on this team.');
    const canWriteMember = (id: string): boolean =>
      sessionAccess.current(actor) &&
      reaches(id, 'interact') &&
      (!options.headlessHub.computerUse?.ownsSession?.(id) || computerUseAuthorized(id, request));
    const currentGroupsFor = (id: string): readonly string[] | undefined => {
      const live = options.headlessHub.session(id);
      if (live !== undefined) return live.groups ?? [];
      const record = dormant().find((candidate) => candidate.sessionId === id);
      return record === undefined ? undefined : (record.groups ?? []);
    };
    const members = [
      ...options.headlessHub.snapshot().map((session) => ({ id: session.id, groups: session.groups ?? [] })),
      ...dormant().map((record) => ({ id: record.sessionId, groups: record.groups ?? [] })),
    ].filter((member) => member.groups.includes(from) && canWriteMember(member.id));
    // Every session's new list is validated before any is written, so a bad name changes nothing.
    let updates: { id: string; groups: string[] }[];
    try {
      updates = members.map((member) => ({
        id: member.id,
        groups: normalizeSessionGroups(member.groups.flatMap((group) => (group === from ? to : [group]))),
      }));
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let written = 0;
    const failed: string[] = [];
    let hadWriteError = false;
    for (const update of updates) {
      const latestGroups = currentGroupsFor(update.id);
      if (latestGroups === undefined || !latestGroups.includes(from) || !canWriteMember(update.id)) {
        failed.push(update.id);
        continue;
      }
      let nextGroups: string[];
      try {
        nextGroups = normalizeSessionGroups(latestGroups.flatMap((group) => (group === from ? to : [group])));
      } catch (error) {
        if (options.telemetry) observe(options.telemetry.recordWarning('session.groups.normalize.failed', error));
        failed.push(update.id);
        continue;
      }
      try {
        if (await writeGroups(update.id, nextGroups)) written += 1;
        else failed.push(update.id);
      } catch (error) {
        if (options.telemetry) observe(options.telemetry.recordWarning('session.groups.write.failed', error));
        hadWriteError = true;
        failed.push(update.id);
      }
    }
    if (failed.length > 0) {
      json(response, hadWriteError ? 500 : 409, {
        error: `Updated ${String(written)} of ${String(updates.length)} sessions; ${String(failed.length)} failed.`,
        sessions: written,
        failed,
      });
      return;
    }
    json(response, 200, { sessions: written });
    return;
  }
  return NEXT_ROUTE;
}
