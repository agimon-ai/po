import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { SessionRoleBodySchema } from '@agimon-ai/po-core/apiContracts';
import {
  isAssistantWakePeriodMs,
  parsePoSessionRecoveryCheckResult,
  type PoSessionAssistant,
  type PoSessionRecoveryRequest,
} from '@agimon-ai/po-core/hubChannel';
import {
  parsePoResourcePath,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_HEADERS,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  poApiCallerFrom,
} from '@agimon-ai/po-core/packageApi';
import { boundDeliveryActorKey, harnessErrorMessage } from '@agimon-ai/po-core/server';
import { observe } from '@agimon-ai/po-core/serverTelemetry';
import type { TranscriptPageRequest } from '@agimon-ai/po-core/sessionProtocol';
import {
  normalizeSessionGroups,
  PoSessionCollaborationContract,
  PoSessionCollaborationDataContract,
  PoSessionCollaborationDeliveryContract,
} from '@agimon-ai/po-core/sessionProtocol';
import { parseSessionShare, remoteChatRoute } from '@agimon-ai/po-session/access';
import { Type } from 'typebox';
import { Check } from 'typebox/value';

import { DormantRecoveryError } from '../../dataTypes/dormantRecoveryErrors';
import { handleLiveSessionRoutes } from './headlessLiveSessionRoutes';
import {
  callerSignal,
  isCallerDisconnect,
  json,
  parseJson,
  parseTranscriptRequest,
  readBody,
} from './headlessServerHttp';
import type { HeadlessRequestScope, HeadlessRequestState } from './headlessServerState';

const SubmitBody = Type.Object(
  {
    message: Type.String(),
    clientRequestId: Type.String({ maxLength: 256 }),
    images: Type.Optional(
      Type.Array(
        Type.Object(
          {
            type: Type.Literal('image'),
            data: Type.String({ minLength: 1 }),
            mimeType: Type.String({ pattern: '^image/[^\\s]+$' }),
          },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);

/** Relay dispatch has already verified the proof and workspace grant. Recheck the live destination without waking it. */
export async function handleRemoteChat(
  state: HeadlessRequestState,
  request: HeadlessRequestScope['request'],
  response: HeadlessRequestScope['response'],
  url: URL,
): Promise<void> {
  const { options, sessionAccess } = state;
  const route = remoteChatRoute(request.method ?? '', url);
  if (!route) return json(response, 404, { error: 'Not found.' });
  const { workspaceId, sessionId, operation, need } = route;
  const raw = request.headers[PO_API_CALLER_FEDERATION_HEADER];
  // Only the authenticated internal forwarder sends a bare verified principal. Paired and Cloud links include
  // device/locality stamps and have not necessarily passed a workspace-specific proof check.
  if (
    !options.token ||
    request.headers['x-po-token'] !== options.token ||
    typeof raw !== 'string' ||
    PO_API_CALLER_HEADERS.some((key) => key !== PO_API_CALLER_FEDERATION_HEADER && request.headers[key] !== undefined)
  )
    return json(response, 401, { error: 'Federation proof required.' });
  let caller;
  try {
    caller = JSON.parse(raw);
  } catch {
    return json(response, 401, { error: 'Invalid caller.' });
  }
  const actor = sessionAccess.remoteActor(caller, 'verified-chat');
  const session = options.headlessHub.session(sessionId);
  const current = (write: boolean) =>
    actor.kind === 'member' &&
    !!options.teamMember &&
    options.humanInputAttribution !== false &&
    !!session &&
    !session.host.agentSession &&
    session.workspaceId === workspaceId &&
    options.headlessHub.session(sessionId)?.host === session.host &&
    options.headlessHub.session(sessionId)?.workspaceId === workspaceId &&
    options.headlessHub.workspaces().some((entry) => entry.id === workspaceId && entry.available !== false) &&
    !options.headlessHub.computerUse?.ownsSession?.(sessionId) &&
    sessionAccess.permits(actor, sessionId, write ? 'interact' : 'view');
  response.setHeader('cache-control', 'no-store');
  if (actor.kind !== 'member' || !current(false)) return json(response, 404, { error: 'Session not found.' });
  const write = need === 'interact';
  if (write && !current(true)) return json(response, 403, { error: 'Interaction denied.' });
  if (operation === 'join')
    return json(response, 200, { workspaceId, sessionId, level: sessionAccess.level(actor, sessionId) });
  let args: unknown;
  try {
    args = parseJson(await readBody(request, 65536));
  } catch {
    return json(response, 400, { error: 'Invalid chat request.' });
  }
  if (!current(write)) return json(response, 403, { error: 'Session access changed.' });
  const signal = callerSignal(response);
  try {
    const chat = state.protocol.remoteChat(sessionId, actor, current, signal);
    if (!chat) return json(response, 503, { error: 'Session journal unavailable.' });
    let result: unknown;
    if (
      operation === 'post' &&
      Check(PoSessionCollaborationDeliveryContract.spec.methods.postHumanMessage.args, args)
    ) {
      result = await chat.postHumanMessage(args);
    } else if (
      operation === 'attachment' &&
      Check(PoSessionCollaborationDataContract.spec.methods.readHumanAttachment.args, args)
    ) {
      result = await chat.readHumanAttachment(args);
    } else if (
      (operation === 'read' || operation === 'observe') &&
      Check(PoSessionCollaborationContract.spec.methods.readPeopleJournalPage.args, args)
    ) {
      // A fresh, bounded page on every poll. Event ids and sequence numbers survive reconnects.
      const room = await chat.readRoom();
      const page = await chat.readPeopleJournalPage(args);
      result = { ...page, audienceRevision: room.audienceRevision, participationRevision: room.participationRevision };
    } else return json(response, 400, { error: 'Invalid chat request.' });
    if (!current(write)) return json(response, 403, { error: 'Session access changed.' });
    json(response, 200, result);
  } catch (error) {
    if (isCallerDisconnect(response, error)) return;
    options.onNotice?.('Remote chat request failed.');
    json(response, current(write) ? 409 : 403, { error: 'Chat request refused.' });
  }
}

export async function handleSessionRoutes(state: HeadlessRequestState, scope: HeadlessRequestScope): Promise<unknown> {
  const {
    options,
    sessionRecord,
    sharingSession,
    starterOf,
    shareOf,
    sessionAccess,
    computerUseAuthorized,
    dormant,
    protocol,
    restarting,
    movingWorkspaces,
    reviving,
    readingSubmits,
    changingWorkspaces,
    writeGroups,
  } = state;
  const { request, response, url, actor, refuse, reaches, automaticRevive, recoveryRequest } = scope;
  const path = parsePoResourcePath(url.pathname);
  if (path.status !== 'ok' || path.resource.kind !== 'session') return json(response, 404, { error: 'Not found.' });
  const { sessionId, workspaceId, rest: suffix } = path.resource;
  const session = options.headlessHub.session(sessionId);
  if (suffix === '/move' && request.method === 'POST') {
    if (!options.moveSession) {
      json(response, 501, { error: 'Session moves are not supported by this host.' });
      return;
    }
    const body = parseJson(await readBody(request));
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !('workspaceId' in body) ||
      typeof body.workspaceId !== 'string' ||
      body.workspaceId.trim() === '' ||
      Object.keys(body).length !== 1
    ) {
      json(response, 400, { error: 'A move needs only a destination workspaceId.' });
      return;
    }
    // Reading the body yields: recheck ownership and the fence before calling the host.
    if (restarting.has(sessionId)) {
      json(response, 409, { error: 'The session is already changing. Wait for it to finish.' });
      return;
    }
    const current = options.headlessHub.session(sessionId);
    const known =
      current !== undefined
        ? current.workspaceId === workspaceId
        : dormant().some((record) => record.sessionId === sessionId && record.workspaceId === workspaceId);
    if (!known) {
      json(response, 404, { error: 'Session not found.' });
      return;
    }
    const destinationId = body.workspaceId;
    if (changingWorkspaces.has(workspaceId) || changingWorkspaces.has(destinationId)) {
      json(response, 409, { error: 'The workspace is already changing. Wait for it to finish.' });
      return;
    }
    const workspaces = options.headlessHub.workspaces();
    const source = workspaces.find((workspace) => workspace.id === workspaceId);
    const destination = workspaces.find((workspace) => workspace.id === destinationId);
    if (!source || !destination || source.available === false || destination.available === false) {
      json(response, 404, { error: 'Workspace not found or unavailable.' });
      return;
    }
    // Sandboxed workspaces have separate containers, even with the same provider id.
    if (source.sandbox || destination.sandbox) {
      json(response, 422, { error: 'Sessions cannot move across containers.' });
      return;
    }
    if (current !== undefined && (current.phase ?? 'idle') !== 'idle') {
      json(response, 409, { error: 'Stop the session or wait for it to finish before moving it.' });
      return;
    }
    // Install the fence before invoking the host, including for dormant sessions.
    const change = Promise.resolve().then(() => options.moveSession!(sessionId, destinationId));
    const settled = change.then(
      () => undefined,
      () => undefined,
    );
    restarting.set(sessionId, settled);
    movingWorkspaces.set(sessionId, [workspaceId, destinationId]);
    try {
      await change;
    } catch (error) {
      json(response, 422, { error: harnessErrorMessage(error) });
      return;
    } finally {
      if (restarting.get(sessionId) === settled) restarting.delete(sessionId);
      movingWorkspaces.delete(sessionId);
    }
    json(response, 200, { ok: true });
    return;
  }
  if ((suffix === '/sidebar' || suffix === '/summary') && request.method === 'GET') {
    const hub = options.headlessHub;
    const record = dormant().find((candidate) => candidate.sessionId === sessionId);
    const attempt = hub.lifecycle.snapshot(sessionId)?.attemptId;
    const current = () =>
      record?.workspaceId === workspaceId &&
      dormant().includes(record) &&
      state.permitsSavedRead(sessionId, attempt) &&
      !changingWorkspaces.has(workspaceId) &&
      !hub.computerUse?.ownsSession?.(sessionId) &&
      hub.workspaces().some((w) => w.id === workspaceId && !w.sandbox && w.available !== false) &&
      sessionAccess.current(actor) &&
      reaches(sessionId, 'view');
    if (suffix === '/summary') {
      if (record && options.readDormantSummary && current()) {
        const summary = await options.readDormantSummary(record, current).catch(() => undefined);
        if (summary && current()) return json(response, 200, { git: summary.git, updatedAt: summary.updatedAt });
      }
      return json(response, 404, { error: 'Session summary unavailable.' });
    }
    if (url.searchParams.get('client') === 'native') {
      if (record && options.readDormantNativeSidebar && current()) {
        const nativeComposition = await options.readDormantNativeSidebar(record, current).catch(() => undefined);
        if (nativeComposition && current()) return json(response, 200, { nativeComposition });
      }
    } else if (record && options.readDormantSidebar && current()) {
      const webComposition = await options.readDormantSidebar(record, current).catch(() => undefined);
      if (webComposition && current()) return json(response, 200, { webComposition });
    }
    return json(response, 404, { error: 'Session sidebar unavailable.' });
  }
  if (suffix === '/transcript' && request.method === 'GET') {
    const hub = options.headlessHub;
    const workspace = hub.workspaces().find((w) => w.id === workspaceId);
    const lookup = (): ReturnType<typeof dormant>[number] | undefined => {
      const live = hub.session(sessionId);
      if (live && live.workspaceId !== workspaceId) return undefined;
      // Only the container has a live mirror's persisted record. It validates its own journal.
      if (live && workspace?.sandbox)
        return { sessionId, workspaceId, cwd: live.cwd, name: live.name, createdAt: live.createdAt };
      const saved = options.dormantSessions?.().find((candidate) => candidate.sessionId === sessionId);
      if (saved?.workspaceId !== workspaceId || (live && live.cwd !== saved.cwd)) return undefined;
      return saved;
    };
    const record = lookup();
    const owner = starterOf(sessionId);
    const current = () => {
      const saved = lookup();
      const starter = starterOf(sessionId);
      return (
        record &&
        saved &&
        (workspace?.sandbox !== undefined || options.isSessionPersisted?.(sessionId, saved.cwd) !== false) &&
        owner?.issuer === starter?.issuer &&
        owner?.subject === starter?.subject &&
        owner?.org === starter?.org &&
        owner?.incarnation === starter?.incarnation &&
        saved.cwd === record.cwd &&
        saved.repoRoot === record.repoRoot &&
        saved.groupingRoot === record.groupingRoot &&
        saved.createdAt === record.createdAt &&
        !state.removing.has(sessionId) &&
        !movingWorkspaces.has(sessionId) &&
        !changingWorkspaces.has(workspaceId) &&
        (!hub.computerUse?.ownsSession?.(sessionId) || computerUseAuthorized(sessionId, request)) &&
        hub.workspaces().some(
          (w) =>
            w.id === workspaceId &&
            // A restart serves saved history before it readmits the workspace. The reader proves the journal's
            // placement itself, so only a container's history needs the workspace connected.
            (w.available !== false || w.sandbox === undefined) &&
            w.root === workspace?.root &&
            w.sandbox === workspace.sandbox,
        ) &&
        sessionAccess.current(actor) &&
        reaches(sessionId, 'view')
      );
    };
    const unavailable = () => json(response, 404, { error: 'Session transcript unavailable.' });
    if (!options.readDormantTranscript || !record || !current()) return unavailable();
    let transcriptRequest: TranscriptPageRequest & {
      format?: 'grouped-v1' | 'items-v1' | 'activity-run-v1';
      items?: number;
    };
    try {
      transcriptRequest = parseTranscriptRequest(url);
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : 'Invalid transcript request.' });
      return;
    }
    try {
      const page = await options.readDormantTranscript(record, transcriptRequest, BACKGROUND_CONTEXT);
      if (!current()) return unavailable();
      json(response, 200, page);
    } catch (error) {
      if (!current()) return unavailable();
      const message = error instanceof Error ? error.message : String(error);
      const status = message === 'STALE_TRANSCRIPT_CURSOR' ? 409 : 422;
      json(response, status, {
        error: status === 409 ? 'STALE_TRANSCRIPT_CURSOR' : 'Saved transcript is unavailable.',
      });
    }
    return;
  }
  // What the session's starter shared: read by anyone who can see the session, changed only by its starter.
  if (suffix === '/access' && (request.method === 'GET' || request.method === 'PUT')) {
    const known =
      session?.workspaceId === workspaceId ||
      dormant().some((candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId);
    if (!known) {
      json(response, 404, { error: 'Session not found.' });
      return;
    }
    const source = sharingSession(sessionId);
    if (source === undefined) {
      json(response, 409, { error: 'The parent sharing permissions are unavailable.' });
      return;
    }
    if (request.method === 'PUT') {
      if (source !== sessionId) {
        json(response, 409, { error: 'Change sharing on the parent session.' });
        return;
      }
      const share = parseSessionShare(parseJson(await readBody(request, 8192)));
      if (share === undefined) {
        json(response, 400, {
          error: 'A share needs private or team visibility and valid named viewers and interactors.',
        });
        return;
      }
      // Reading the body yields. Recheck authority and recipients against the current host team before saving.
      if (!sessionAccess.current(actor) || !sessionAccess.permits(actor, sessionId, 'own')) {
        json(response, 403, { error: 'Only the session owner can change sharing.' });
        return;
      }
      const owner = starterOf(sessionId);
      if (
        [...(share.view ?? []), ...share.interact].some(
          (subject) => !owner?.org || options.teamMember?.({ issuer: owner.issuer, org: owner.org, subject }) !== true,
        )
      ) {
        json(response, 400, { error: 'Every named person must still belong to this session team.' });
        return;
      }
      if (options.sessionShares === undefined || !(await options.sessionShares.set(sessionId, share))) {
        json(response, 409, { error: 'This session cannot be shared right now.' });
        return;
      }
      // Whoever held the session and lost it is dropped now, not at their next request.
      protocol.reauthorize();
    }
    if (!sessionAccess.current(actor) || !sessionAccess.permits(actor, sessionId, 'view')) {
      json(response, 403, { error: 'Your session access changed while sharing was saved.' });
      return;
    }
    const share = shareOf(sessionId) ?? { visibility: 'private', interact: [] };
    const parent = source === sessionId ? undefined : sessionRecord(source);
    json(response, 200, {
      ...share,
      level: sessionAccess.level(actor, sessionId),
      owner: starterOf(sessionId),
      ...(parent === undefined
        ? {}
        : { inheritedFrom: { sessionId: source, workspaceId: parent.workspaceId, name: parent.name } }),
    });
    return;
  }
  // The assistant's wake period override: read and set on live and dormant sessions alike, never waking a sleeping one.
  // po-assistant-terminology: ignore - legacy /bot route, Option A keeps it
  if (suffix === '/bot' && (request.method === 'GET' || request.method === 'PUT')) {
    const record = dormant().find((candidate) => candidate.sessionId === sessionId);
    const known = session?.workspaceId === workspaceId || record?.workspaceId === workspaceId;
    if (!known) {
      json(response, 404, { error: 'Session not found.' });
      return;
    }
    const level = request.method === 'PUT' ? 'interact' : 'view';
    const allowed = () =>
      !restarting.has(sessionId) &&
      sessionAccess.current(actor) &&
      reaches(sessionId, level) &&
      (!options.headlessHub.computerUse?.ownsSession?.(sessionId) || computerUseAuthorized(sessionId, request));
    if (!allowed()) {
      json(response, 403, { error: 'You cannot change this session.' });
      return;
    }
    const current = (): { bot?: PoSessionAssistant; revision: number } => {
      const live = options.headlessHub.session(sessionId);
      const source = live ?? dormant().find((candidate) => candidate.sessionId === sessionId);
      return { ...(source?.bot === undefined ? {} : { bot: source.bot }), revision: source?.botRevision ?? 0 };
    };
    if (request.method === 'GET') {
      json(response, 200, current());
      return;
    }
    const body = parseJson(await readBody(request, 4096));
    const parseAssistantWakeUpdate = (
      raw: unknown,
    ): { next: PoSessionAssistant; expectedRevision: number } | undefined => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const record = raw as Record<string, unknown>;
      const keys = Object.keys(record);
      if (
        keys.some(
          (key) =>
            key !== 'wakePeriodMs' && key !== 'wakeMinPeriodMs' && key !== 'wakeMaxPeriodMs' && key !== 'revision',
        )
      )
        return undefined;
      const hasLegacy = Object.hasOwn(record, 'wakePeriodMs');
      const hasMin = Object.hasOwn(record, 'wakeMinPeriodMs');
      const hasMax = Object.hasOwn(record, 'wakeMaxPeriodMs');
      if ((!hasLegacy && !hasMin && !hasMax) || !Number.isInteger(record.revision)) return undefined;
      const legacy = record.wakePeriodMs;
      const min = record.wakeMinPeriodMs;
      const max = record.wakeMaxPeriodMs;
      if (hasLegacy && legacy !== null && !isAssistantWakePeriodMs(legacy)) return undefined;
      if (hasMin && min !== null && !isAssistantWakePeriodMs(min)) return undefined;
      if (hasMax && max !== null && !isAssistantWakePeriodMs(max)) return undefined;
      if (typeof min === 'number' && typeof max === 'number' && min > max) return undefined;
      const next: PoSessionAssistant = {
        ...(typeof legacy === 'number' ? { wakePeriodMs: legacy } : {}),
        ...(typeof min === 'number' ? { wakeMinPeriodMs: min } : {}),
        ...(typeof max === 'number' ? { wakeMaxPeriodMs: max } : {}),
      };
      return { next, expectedRevision: record.revision as number };
    };
    const parsed = parseAssistantWakeUpdate(body);
    if (parsed === undefined) {
      json(response, 400, {
        error:
          'An assistant period needs the settings revision and wakePeriodMs, wakeMinPeriodMs, or wakeMaxPeriodMs between 15 minutes and 7 days, or null (with wakeMinPeriodMs <= wakeMaxPeriodMs).',
      });
      return;
    }
    const { next, expectedRevision } = parsed;
    // Reading the body yields: recheck authorization against the session as it is now.
    if (!allowed()) {
      json(response, 403, { error: 'Your session access changed while the period was saved.' });
      return;
    }
    if (current().bot === undefined) {
      json(response, 409, { error: 'This session is not an assistant.' });
      return;
    }
    const runtime = options.headlessHub.runtime(sessionId);
    if (runtime !== undefined) {
      const result = await runtime.setAssistant({ bot: next, expectedRevision });
      if (!result.ok) {
        json(response, 409, { ...current(), error: 'The assistant settings changed. Reload and try again.' });
        return;
      }
      json(response, 200, { bot: next, revision: result.revision });
      return;
    }
    if (record === undefined || options.setDormantAssistant === undefined) {
      json(response, 409, { error: 'This assistant cannot be changed right now.' });
      return;
    }
    if (current().revision !== expectedRevision) {
      json(response, 409, { ...current(), error: 'The assistant settings changed. Reload and try again.' });
      return;
    }
    await options.setDormantAssistant(record, next, expectedRevision + 1);
    options.headlessHub.notifyDormantChanged(sessionId);
    json(response, 200, { bot: next, revision: expectedRevision + 1 });
    return;
  }
  // Groups are set on live and dormant sessions alike: a dormant one keeps them on its record.
  if (suffix === '/groups' && request.method === 'PUT') {
    const inWorkspace = (): boolean =>
      options.headlessHub.session(sessionId)?.workspaceId === workspaceId ||
      dormant().some((candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId);
    if (!inWorkspace()) {
      json(response, 404, { error: 'Session not found.' });
      return;
    }
    const body = parseJson(await readBody(request));
    let groups: string[];
    try {
      groups = normalizeSessionGroups(body && typeof body === 'object' && 'groups' in body ? body.groups : undefined);
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    // Reading the body yields: recheck membership, workspace ownership, and authorization now.
    if (!inWorkspace()) {
      json(response, 404, { error: 'Session not found.' });
      return;
    }
    if (
      !sessionAccess.current(actor) ||
      !reaches(sessionId, 'interact') ||
      (options.headlessHub.computerUse?.ownsSession?.(sessionId) && !computerUseAuthorized(sessionId, request))
    ) {
      json(response, 403, { error: 'Your session access changed while groups were saved.' });
      return;
    }
    if (!(await writeGroups(sessionId, groups))) {
      json(response, 404, { error: 'Session not found.' });
      return;
    }
    json(response, 200, { groups });
    return;
  }
  // Live and dormant sessions alike: a dormant one being demoted only has its record rewritten.
  if (suffix === '/role' && request.method === 'POST' && options.setSessionRole) {
    const known =
      session?.workspaceId === workspaceId ||
      dormant().some((candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId);
    if (!known) {
      json(response, 404, { error: 'Session not found.' });
      return;
    }
    const body = parseJson(await readBody(request));
    if (!Check(SessionRoleBodySchema, body)) {
      json(response, 400, {
        error: 'A role change needs a coordinator flag and may include the reviewed coordinator IDs.',
      });
      return;
    }
    if (body.coordinator && body.assistant === false) return refuse(400, 'A coordinator must be an assistant.');
    if (actor.kind !== 'host' || !sessionAccess.current(actor))
      return refuse(403, 'Only the owner of this computer can do that.');
    if (
      options.token !== undefined &&
      request.headers[PO_API_CALLER_LOCALITY_HEADER] === 'remote' &&
      request.headers[PO_API_CALLER_STEP_UP_HEADER] !== 'verified'
    )
      return refuse(403, 'Verify your device before changing the coordinator seat.');
    if (options.headlessHub.computerUse?.ownsSession?.(sessionId) && !computerUseAuthorized(sessionId, request))
      return refuse(403, 'You cannot change this session.');
    if (restarting.has(sessionId) || reviving.has(sessionId)) {
      json(response, 409, { error: 'The session is already changing. Wait for it to finish.' });
      return;
    }
    // A live session reopens under its new role, and closing aborts a running turn.
    if (session !== undefined && (session.phase ?? 'idle') !== 'idle') {
      json(response, 409, {
        error: 'The session is running a turn. Stop it or wait for it to finish before changing its role.',
      });
      return;
    }
    const change = options.setSessionRole(
      sessionId,
      body.coordinator,
      body.expectedCoordinatorSessionIds === undefined
        ? undefined
        : { workspaceId, coordinatorSessionIds: body.expectedCoordinatorSessionIds },
      ...(body.assistant === undefined ? [] : [body.assistant]),
    );
    const settled = change.then(
      () => undefined,
      () => undefined,
    );
    restarting.set(sessionId, settled);
    try {
      const result = await change;
      if ('conflict' in result) {
        json(response, 409, { error: result.conflict });
        return;
      }
    } catch (error) {
      json(response, 422, { error: harnessErrorMessage(error) });
      return;
    } finally {
      if (restarting.get(sessionId) === settled) restarting.delete(sessionId);
    }
    json(response, 200, { ok: true });
    return;
  }
  // Both manual open and first submit go through the same host lifecycle owner.
  const open = async (
    record: ReturnType<typeof dormant>[number],
    permitted?: () => boolean,
    recovery?: Extract<PoSessionRecoveryRequest, { action: 'apply' }>,
  ) => {
    const revive = Promise.resolve().then(async (): Promise<void | 'paused'> => {
      if (permitted && (restarting.get(sessionId) !== settled || !permitted()))
        throw new Error('Session access changed.');
      const result = recovery
        ? await options.reviveSession!(record, { recovery })
        : automaticRevive
          ? await options.reviveSession!(record, { automatic: true })
          : await options.reviveSession!(record);
      return result === 'paused' ? 'paused' : undefined;
    });
    const settled = revive.then(
      () => undefined,
      () => undefined,
    );
    restarting.set(sessionId, settled);
    const pending: NonNullable<HeadlessRequestScope['pendingRevive']> = {
      workspaceId,
      automatic: automaticRevive,
      changesSelection: recovery !== undefined,
      promise: revive,
      settled,
      generation: undefined,
    };
    reviving.set(sessionId, pending);
    // A wake can start and finish while Send is still streaming its body.
    for (const submit of readingSubmits) {
      if (submit.scopedSession === sessionId) submit.pendingRevive ??= pending;
    }
    try {
      return await revive;
    } finally {
      if (restarting.get(sessionId) === settled) restarting.delete(sessionId);
      pending.generation = options.headlessHub.lifecycle.snapshot(sessionId)?.attemptId;
      if (reviving.get(sessionId) === pending) reviving.delete(sessionId);
    }
  };
  const receiptPath = request.method === 'GET' && /^\/receipts\/([^/]+)$/u.exec(suffix);
  if (receiptPath || (suffix === '/submit' && request.method === 'POST')) {
    const started = performance.now();
    const hub = options.headlessHub;
    // Never treat a chat-only federation forward or incomplete proxy stamps as a local owner.
    const stamps = new Headers();
    for (const name of PO_API_CALLER_HEADERS) {
      const value = request.headers[name];
      if (typeof value === 'string') stamps.set(name, value);
    }
    if (PO_API_CALLER_HEADERS.some((name) => stamps.has(name))) {
      const caller = poApiCallerFrom(stamps);
      if (!options.token || !caller || caller.via || (!scope.relay && caller.stepUp === 'unavailable'))
        return receiptPath
          ? json(response, 404, { error: 'Session not found.' })
          : json(response, 403, { error: 'Prompt not permitted.' });
    }
    const binding = state.actorBinding(actor, scope.relay);
    const actorKey = binding && boundDeliveryActorKey(binding.humanActor, binding.receiptOwnerHostId);
    const allowed = (preparing = false) =>
      binding?.current() === true &&
      reaches(sessionId, 'interact') &&
      !hub.computerUse?.ownsSession?.(sessionId) &&
      !state.removing.has(sessionId) &&
      !changingWorkspaces.has(workspaceId) &&
      hub.workspaces().some((w) => w.id === workspaceId && !w.sandbox && (preparing || w.available !== false));
    const initial = sessionRecord(sessionId);
    if (receiptPath) {
      const missing = () => json(response, 404, { error: 'Session not found.' });
      response.setHeader('Cache-Control', 'private, no-store');
      try {
        const id = decodeURIComponent(receiptPath[1]!);
        if (!initial || !id.trim() || id.length > 256 || !actorKey || !binding) return missing();
        const attempt = hub.lifecycle.snapshot(sessionId)?.attemptId;
        const authorized = () => {
          const record = sessionRecord(sessionId);
          const change = restarting.get(sessionId);
          const pending = reviving.get(sessionId);
          return (
            allowed() &&
            !response.destroyed &&
            !request.aborted &&
            (!change || (pending?.settled === change && !pending.changesSelection)) &&
            hub.lifecycle.snapshot(sessionId)?.attemptId === attempt &&
            hub.session(sessionId)?.host === session?.host &&
            record?.workspaceId === workspaceId &&
            record.createdAt === initial.createdAt &&
            record.cwd === initial.cwd &&
            !record.parentSessionId &&
            record.interaction !== 'unattended' &&
            !session?.host.agentSession &&
            options.isSessionPersisted?.(sessionId, record.cwd) !== false
          );
        };
        if (!authorized()) return missing();
        const opening = options.openingAdmissions?.read(sessionId);
        const saved = dormant().find((record) => record.sessionId === sessionId && record.workspaceId === workspaceId);
        const receiptId = session
          ? (await session.host.runtime.lookupPromptReceipt?.(id, actorKey))?.receiptId
          : opening
            ? (await opening.capability.lookup(id, actorKey))?.receiptId
            : saved && (await options.readDormantReceipt?.(saved, id, actorKey, authorized));
        if (receiptId && authorized()) return json(response, 200, { ok: true, receiptId });
      } catch {
        // Storage errors and unknown identities reveal nothing about another person's input.
      }
      return missing();
    }
    let live = session;
    let generation = live && hub.lifecycle.snapshot(sessionId)?.attemptId;
    if (!initial || initial.workspaceId !== workspaceId) return json(response, 404, { error: 'Session not found.' });
    if (
      !binding ||
      !actorKey ||
      !allowed(!session && !!options.prepareSubmitWorkspace) ||
      session?.host.agentSession ||
      initial.interaction === 'unattended' ||
      initial.parentSessionId
    )
      return json(response, 403, { error: 'Prompt not permitted.' });
    scope.pendingRevive ??= reviving.get(sessionId);
    readingSubmits.add(scope);
    let body: unknown;
    try {
      body = parseJson(await readBody(request));
    } catch {
      return json(response, 400, { error: 'Invalid prompt.' });
    } finally {
      readingSubmits.delete(scope);
    }
    if (
      !Check(SubmitBody, body) ||
      !body.clientRequestId.trim() ||
      body.clientRequestId.length > 256 ||
      body.message.trimStart().startsWith('/') ||
      (!body.message.trim() && !body.images?.length)
    )
      return json(response, 400, { error: 'Invalid ordinary prompt.' });
    const executionPermitted = () => {
      const record = sessionRecord(sessionId);
      return (
        allowed() &&
        generation !== undefined &&
        hub.lifecycle.snapshot(sessionId)?.attemptId === generation &&
        record?.createdAt === initial.createdAt &&
        record.workspaceId === workspaceId &&
        record.cwd === initial.cwd &&
        record.interaction !== 'unattended' &&
        !record.parentSessionId &&
        options.isSessionPersisted?.(sessionId, record.cwd) !== false
      );
    };
    const current = (opening = false) => {
      const record = sessionRecord(sessionId);
      const lifecycle = hub.lifecycle.snapshot(sessionId);
      return (
        !request.aborted &&
        !response.destroyed &&
        (opening || !restarting.has(sessionId)) &&
        (live
          ? hub.session(sessionId)?.host === live.host &&
            !live.host.agentSession &&
            live.host.canDispatch() &&
            lifecycle?.state === 'ready' &&
            lifecycle.attemptId === generation
          : !hub.session(sessionId)) &&
        allowed() &&
        record?.createdAt === initial.createdAt &&
        record.workspaceId === workspaceId &&
        record.cwd === initial.cwd &&
        options.isSessionPersisted?.(sessionId, record.cwd) !== false &&
        record.interaction !== 'unattended' &&
        !record.parentSessionId
      );
    };
    if (!scope.pendingRevive && !session && options.prepareSubmitWorkspace && allowed(true) && !allowed()) {
      await options.prepareSubmitWorkspace(workspaceId);
      if (request.aborted || response.destroyed) return;
    }
    const conflict = () => json(response, 409, { error: 'Prompt admission could not be confirmed.' });
    const { message, images, clientRequestId } = body;
    const early =
      options.earlyPromptAdmission && !images?.length && !/(?:^|\s)@session:/u.test(message)
        ? options.openingAdmissions
        : undefined;
    const release = hub.acquireSessionHold?.(sessionId);
    try {
      let pending = scope.pendingRevive ?? reviving.get(sessionId);
      if (!live && !pending && early && options.reviveSession && current()) {
        const saved = dormant().find((r) => r.sessionId === sessionId && r.workspaceId === workspaceId);
        if (!saved || saved.createdAt !== initial.createdAt) return conflict();
        // Wake belongs to the host. An HTTP disconnect only cancels this caller's uncommitted admission.
        const opening = open(saved, () => current(true));
        void opening.catch(() => options.onNotice?.('Session preparation failed.'));
        pending = reviving.get(sessionId);
        if (!pending) return conflict();
      }
      if (pending) {
        const fence = restarting.get(sessionId);
        if (
          (!pending.automatic && !early) ||
          pending.changesSelection ||
          pending.workspaceId !== workspaceId ||
          (fence && fence !== pending.settled)
        )
          return conflict();
        if (!live && early && fence) {
          const entry = await early.join(sessionId, pending.promise, callerSignal(response));
          if (entry) {
            generation = entry.generation;
            const permitted = () =>
              entry.current() && restarting.get(sessionId) === fence && current(true) && executionPermitted();
            if (!permitted() || (await entry.capability.lookup(clientRequestId, actorKey)) || !permitted())
              return conflict();
            const admission = await entry.capability.submit(message, binding.humanActor, {
              clientRequestId,
              actorKey,
              permitted,
              executionPermitted,
            });
            return acknowledge(admission, () => !request.aborted && !response.destroyed && executionPermitted());
          }
        }
        try {
          if ((await pending.promise) === 'paused') return conflict();
        } catch {
          options.onNotice?.('Session revival failed during prompt admission.');
          return conflict();
        }
        live ??= hub.session(sessionId);
        generation ??= pending.generation;
        if (!live || generation === undefined || generation !== pending.generation || !current()) return conflict();
      }
      if (restarting.has(sessionId)) return conflict();
      if (!current()) return json(response, 403, { error: 'Session access changed.' });
      if (!live) {
        const record = dormant().find((r) => r.sessionId === sessionId && r.workspaceId === workspaceId);
        if (
          !record ||
          record.createdAt !== initial.createdAt ||
          !options.reviveSession ||
          (await open(record, () => current(true))) === 'paused'
        )
          return conflict();
        live = hub.session(sessionId);
        generation = hub.lifecycle.snapshot(sessionId)?.attemptId;
      }
      const host = live?.host;
      const permitted = () => !!host && current();
      if (!host?.runtime.lookupPromptReceipt || !permitted()) return conflict();
      if (host.runtime.assistantParticipation && (await host.runtime.assistantParticipation()) !== 'on')
        return conflict();
      // A previously admitted id must not grant new mentions or dispatch a different payload.
      if ((await host.runtime.lookupPromptReceipt(clientRequestId, actorKey)) || !permitted()) return conflict();
      const admission = await host.runtime.submitPrompt(
        message,
        images,
        'steer',
        undefined,
        binding.humanActor,
        undefined,
        undefined,
        undefined,
        { clientRequestId, actorKey, permitted, executionPermitted },
      );
      // Never grant a mention from a losing duplicate or a rolled-back admission.
      if (admission.ordinaryReceipt?.status === 'admitted' && executionPermitted())
        hub.grantMentionedSessions?.(
          sessionId,
          message,
          (target) =>
            !!sessionRecord(target) &&
            reaches(target) &&
            reaches(target, 'interact') &&
            !hub.computerUse?.ownsSession?.(target),
        );
      return acknowledge(admission, permitted);
    } catch {
      options.onNotice?.('Prompt admission failed.');
      return conflict();
    } finally {
      release?.();
    }
    function acknowledge(
      admission: Awaited<ReturnType<import('./openingAdmission').OpeningCapability['submit']>>,
      permitted: () => boolean,
    ) {
      // The harness owns execution after admission, even if the HTTP caller disconnects.
      void admission.settled.catch(() => {
        options.onNotice?.('Prompt execution failed after admission.');
      });
      const receipt = admission.ordinaryReceipt;
      const lifecycle = hub.lifecycle.snapshot(sessionId);
      const recordPhase = (phase: 'durable_input_committed' | 'submit_acknowledged') => {
        const durationMs = performance.now() - started;
        observe(
          Promise.resolve().then(() =>
            options.telemetry?.recordEvent('po_server.session_wake', {
              host_run_id: options.hostRunId,
              session_id: sessionId,
              attempt_id: generation,
              trigger: generation === lifecycle?.attemptId ? lifecycle?.trigger : undefined,
              phase,
              duration_ms: durationMs,
            }),
          ),
        );
      };
      if (receipt?.status === 'admitted') recordPhase('durable_input_committed');
      if (
        !permitted() ||
        receipt?.status !== 'admitted' ||
        receipt.intent !== 'ordinary_prompt' ||
        receipt.clientRequestId !== clientRequestId ||
        !receipt.receiptId
      )
        return conflict();
      response.once('finish', () => recordPhase('submit_acknowledged'));
      return json(response, 200, { ok: true, receiptId: receipt.receiptId });
    }
  }
  if (suffix === '/recovery' && request.method === 'GET' && recoveryRequest?.action === 'check') {
    if (options.dormantRecovery !== true || !options.reviveSession) {
      json(response, 404, { error: 'Session recovery is unavailable on this host.' });
      return;
    }
    const record = dormant().find(
      (candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId,
    );
    if (record === undefined) {
      json(response, 404, { error: 'Dormant session not found.' });
      return;
    }
    const permitted = () => state.sessionAccess.current(actor) && reaches(sessionId, 'interact');
    if (!permitted()) return refuse(404, 'Session not found.');
    try {
      const result = await options.reviveSession(record, { recovery: recoveryRequest });
      if (!permitted()) return refuse(404, 'Session not found.');
      const parsed = parsePoSessionRecoveryCheckResult(result);
      if (parsed === undefined) {
        json(response, 404, { error: 'Session recovery is unavailable on this host.' });
        return;
      }
      json(response, 200, parsed);
    } catch (error) {
      if (error instanceof DormantRecoveryError) {
        json(response, error.status, { error: error.message });
        return;
      }
      json(response, 422, { error: harnessErrorMessage(error) });
    }
    return;
  }
  if (suffix === '/recovery' && request.method === 'POST' && recoveryRequest?.action === 'apply') {
    if (options.dormantRecovery !== true || !options.reviveSession) {
      json(response, 404, { error: 'Session recovery is unavailable on this host.' });
      return;
    }
    const record = dormant().find(
      (candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId,
    );
    if (record === undefined) {
      json(response, 404, { error: 'Dormant session not found.' });
      return;
    }
    if (changingWorkspaces.has(workspaceId)) {
      json(response, 409, { error: 'The workspace is already changing. Wait for it to finish.' });
      return;
    }
    const permitted = () => state.sessionAccess.current(actor) && reaches(sessionId, 'interact');
    if (!permitted()) return refuse(404, 'Session not found.');
    try {
      const result = await open(record, permitted, recoveryRequest);
      if (permitted && !permitted()) return refuse(404, 'Session not found.');
      json(
        response,
        result === 'paused' ? 409 : 200,
        result === 'paused' ? { error: 'Automatic revival is paused. Use Wake to retry.' } : { ok: true },
      );
    } catch (error) {
      if (error instanceof DormantRecoveryError) {
        json(response, error.status, { error: error.message });
        return;
      }
      json(response, 422, { error: harnessErrorMessage(error) });
    }
    return;
  }
  if (suffix === '/revive' && request.method === 'POST' && options.reviveSession) {
    const record = dormant().find(
      (candidate) => candidate.sessionId === sessionId && candidate.workspaceId === workspaceId,
    );
    if (record === undefined) {
      json(response, 404, { error: 'Dormant session not found.' });
      return;
    }
    if (changingWorkspaces.has(workspaceId)) {
      json(response, 409, { error: 'The workspace is already changing. Wait for it to finish.' });
      return;
    }
    const permitted = scope.relay ? () => reaches(sessionId, 'interact') : undefined;
    const result = await open(record, permitted);
    if (permitted && !permitted()) return refuse(404, 'Session not found.');
    json(
      response,
      result === 'paused' ? 409 : 200,
      result === 'paused' ? { error: 'Automatic revival is paused. Use Wake to retry.' } : { ok: true },
    );
    return;
  }
  return handleLiveSessionRoutes(state, scope, { sessionId, workspaceId, session, suffix });
}
