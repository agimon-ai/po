import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import {
  parsePoResourcePath,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '@agimon-ai/po-core/packageApi';

import { sendHistory } from './headlessHistory';
import { json, parseJson, parseWorkspaceAdmission, readBody } from './headlessServerHttp';
import { WORKSPACE_INSTRUCTIONS_MAX_LENGTH } from './headlessServerOptions';
import { type HeadlessRequestScope, type HeadlessRequestState, NEXT_ROUTE } from './headlessServerState';

export async function handleWorkspaceRoutes(
  state: HeadlessRequestState,
  scope: HeadlessRequestScope,
): Promise<unknown> {
  const { options, computerUseAuthorized, dormant, removeSession, movingWorkspaces, reviving, changingWorkspaces } =
    state;
  const { request, response, url, actor, refuse } = scope;
  if (url.pathname === '/api/sandboxes' && request.method === 'GET' && options.listSandboxes) {
    json(response, 200, options.listSandboxes());
    return;
  }
  if (url.pathname === '/api/workspaces') {
    if (request.method === 'GET') {
      json(response, 200, { workspaces: scope.relay?.workspaces() ?? options.headlessHub.workspaces() });
      return;
    }
    if (request.method === 'POST') {
      const admission = parseWorkspaceAdmission(parseJson(await readBody(request)), options.directories?.homeDirectory);
      if ('error' in admission) {
        json(response, 400, admission);
        return;
      }
      let workspace: Awaited<ReturnType<HeadlessHub['admitWorkspace']>>;
      try {
        workspace = await options.headlessHub.admitWorkspace(admission);
      } catch (error) {
        json(response, 422, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      json(response, 201, { workspace });
      return;
    }
  }
  const path = parsePoResourcePath(url.pathname);
  if (path.status !== 'ok' || path.resource.kind !== 'workspace') return NEXT_ROUTE;
  const { workspaceId, rest } = path.resource;
  if (rest === '/history' && request.method === 'GET' && options.workspaceHistory) {
    const workspace = options.headlessHub.workspaces().find((entry) => entry.id === workspaceId);
    if (!workspace) {
      json(response, 404, { error: 'Workspace not found.' });
      return;
    }
    if (workspace.available === false) {
      json(response, 409, { error: 'Workspace is unavailable.' });
      return;
    }
    const read = options.workspaceHistory;
    await sendHistory(scope, (window) => read(workspaceId, window), state);
    return;
  }
  if (rest === '/resume' && request.method === 'POST' && options.resumeWorkspaceSession) {
    const workspace = options.headlessHub.workspaces().find((entry) => entry.id === workspaceId);
    if (!workspace) {
      json(response, 404, { error: 'Workspace not found.' });
      return;
    }
    if (workspace.available === false) {
      json(response, 409, { error: 'Workspace is unavailable.' });
      return;
    }
    const body = parseJson(await readBody(request));
    const targetSessionId =
      body && typeof body === 'object' && 'targetSessionId' in body ? body.targetSessionId : undefined;
    if (typeof targetSessionId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(targetSessionId)) {
      json(response, 400, { error: 'Invalid target session id.' });
      return;
    }
    json(response, 200, { sessionId: await options.resumeWorkspaceSession(workspaceId, targetSessionId) });
    return;
  }
  if (rest === '/removed' && request.method === 'GET' && options.removedSessions) {
    if (!options.headlessHub.workspaces().some((entry) => entry.id === workspaceId)) {
      json(response, 404, { error: 'Workspace not found.' });
      return;
    }
    const read = options.removedSessions;
    await sendHistory(scope, async () => (scope.relay ? [] : read(workspaceId)));
    return;
  }
  const restoreMatch = /^\/removed\/([^/]+)\/restore$/u.exec(rest);
  if (restoreMatch && request.method === 'POST' && options.restoreRemovedSession) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(restoreMatch[1]!);
    } catch {
      json(response, 400, { error: 'Invalid session id.' });
      return;
    }
    if (!options.headlessHub.workspaces().some((entry) => entry.id === workspaceId)) {
      json(response, 404, { error: 'Workspace not found.' });
      return;
    }
    if (!/^[A-Za-z0-9_-]+$/u.test(sessionId)) {
      json(response, 400, { error: 'Invalid session id.' });
      return;
    }
    if (!(await options.restoreRemovedSession(workspaceId, sessionId))) {
      json(response, 409, { error: 'This session is being deleted or is already gone.' });
      return;
    }
    json(response, 200, { ok: true });
    return;
  }
  if (rest !== '') return NEXT_ROUTE;
  const id = workspaceId;
  if (request.method === 'PATCH' || request.method === 'DELETE') {
    if (
      changingWorkspaces.has(id) ||
      [...movingWorkspaces.values()].some((ids) => ids.includes(id)) ||
      [...reviving.values()].some((pending) => pending.workspaceId === id)
    ) {
      json(response, 409, { error: 'The workspace is already changing. Wait for it to finish.' });
      return;
    }
    const workspace = options.headlessHub.workspaces().find((entry) => entry.id === id);
    if (workspace?.kind === 'session') {
      json(response, 409, { error: 'The session backing workspace is managed by Po.' });
      return;
    }
  }
  if (request.method === 'GET') {
    const workspace = options.headlessHub.workspaces().find((entry) => entry.id === id);
    json(response, workspace ? 200 : 404, workspace ? { workspace } : { error: 'Workspace not found.' });
    return;
  }
  if (request.method === 'PATCH') {
    changingWorkspaces.add(id);
    try {
      const body = parseJson(await readBody(request));
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        (!('sandbox' in body) &&
          !('instructions' in body) &&
          !('coordination' in body) &&
          !('decisionBoundary' in body) &&
          !('delegationAuthorityWorkspaceId' in body))
      ) {
        json(response, 400, {
          error:
            'Provide exactly one of sandbox, instructions, coordination, decisionBoundary or delegationAuthorityWorkspaceId.',
        });
        return;
      }
      if ('decisionBoundary' in body) {
        if (actor.kind !== 'host') return refuse(403, 'Only the owner of this computer can do that.');
        if (
          options.token !== undefined &&
          request.headers[PO_API_CALLER_LOCALITY_HEADER] === 'remote' &&
          request.headers[PO_API_CALLER_STEP_UP_HEADER] !== 'verified'
        )
          return refuse(403, 'Verify your device before changing workspace settings.');
        const value = body.decisionBoundary;
        if (value !== null && (typeof value !== 'string' || value.trim().length > 2_000)) {
          json(response, 400, {
            error: 'decisionBoundary must be plain text of at most 2000 characters, or null to clear it.',
          });
          return;
        }
        if (!options.headlessHub.workspaces().some((workspace) => workspace.id === id)) {
          json(response, 404, { error: 'Workspace not found.' });
          return;
        }
        if (!options.setWorkspaceDecisionBoundary) {
          json(response, 404, { error: 'Workspace decision boundary settings are unavailable.' });
          return;
        }
        const reviewToken = request.headers['if-match'];
        if (reviewToken === undefined) {
          json(response, 428, { error: 'Refresh the Org Chart before changing a decision boundary.' });
          return;
        }
        if (!/^"[A-Za-z0-9_.-]+"$/u.test(reviewToken)) {
          json(response, 412, { error: 'The decision boundary changed. Refresh it before submitting.' });
          return;
        }
        const result = await options.setWorkspaceDecisionBoundary(id, value, reviewToken);
        json(response, 'error' in result ? (result.stale ? 412 : (result.status ?? 409)) : 200, result);
        return;
      }
      if ('delegationAuthorityWorkspaceId' in body) {
        if (actor.kind !== 'host') return refuse(403, 'Only the owner of this computer can do that.');
        if (
          options.token !== undefined &&
          request.headers[PO_API_CALLER_LOCALITY_HEADER] === 'remote' &&
          request.headers[PO_API_CALLER_STEP_UP_HEADER] !== 'verified'
        )
          return refuse(403, 'Verify your device before changing workspace settings.');
        const nominee = body.delegationAuthorityWorkspaceId;
        if (nominee !== null && (typeof nominee !== 'string' || nominee.trim() === '')) {
          json(response, 400, {
            error: 'delegationAuthorityWorkspaceId must be a workspace ID string or null.',
          });
          return;
        }
        if (!options.headlessHub.workspaces().some((workspace) => workspace.id === id)) {
          json(response, 404, { error: 'Workspace not found.' });
          return;
        }
        if (!options.setWorkspaceDelegationAuthority) {
          json(response, 404, { error: 'Workspace delegation authority settings are unavailable.' });
          return;
        }
        const reviewToken = request.headers['if-match'];
        if (reviewToken === undefined) {
          json(response, 428, { error: 'Refresh the Org Chart before changing delegation authority.' });
          return;
        }
        if (!/^"[A-Za-z0-9_.-]+"$/u.test(reviewToken)) {
          json(response, 412, { error: 'Delegation authority changed. Refresh it before submitting.' });
          return;
        }
        const result = await options.setWorkspaceDelegationAuthority(
          id,
          nominee === null ? null : nominee.trim(),
          reviewToken,
        );
        json(response, 'error' in result ? (result.stale ? 412 : (result.status ?? 409)) : 200, result);
        return;
      }
      if ('coordination' in body) {
        if (actor.kind !== 'host') return refuse(403, 'Only the owner of this computer can do that.');
        if (
          options.token !== undefined &&
          request.headers[PO_API_CALLER_LOCALITY_HEADER] === 'remote' &&
          request.headers[PO_API_CALLER_STEP_UP_HEADER] !== 'verified'
        )
          return refuse(403, 'Verify your device before changing workspace settings.');
        const coordination = body.coordination;
        const members =
          coordination !== null &&
          typeof coordination === 'object' &&
          !Array.isArray(coordination) &&
          Object.keys(coordination).length === 1 &&
          'members' in coordination
            ? coordination.members
            : undefined;
        const valid =
          Array.isArray(members) &&
          members.length > 0 &&
          members.every((member) => typeof member === 'string' && member !== '') &&
          new Set(members).size === members.length;
        if (coordination !== null && !valid) {
          json(response, 400, {
            error: 'Coordination must be { members: [workspace ids] } as declared, or null to clear it.',
          });
          return;
        }
        if (!options.headlessHub.workspaces().some((workspace) => workspace.id === id)) {
          json(response, 404, { error: 'Workspace not found.' });
          return;
        }
        if (!options.setWorkspaceCoordination) {
          json(response, 404, { error: 'Workspace settings are unavailable.' });
          return;
        }
        const reviewToken = request.headers['if-match'];
        if (reviewToken === undefined) {
          json(response, 428, { error: 'Review repository coordination before changing it.' });
          return;
        }
        if (!/^"[A-Za-z0-9_-]+"$/u.test(reviewToken)) {
          json(response, 412, { error: 'The review changed. Refresh it before submitting.' });
          return;
        }
        const result = await options.setWorkspaceCoordination(
          id,
          coordination === null ? null : { members: members as string[] },
          reviewToken,
        );
        json(response, 'error' in result ? (result.stale ? 412 : 409) : 200, result);
        return;
      }
      const instructions = 'instructions' in body ? body.instructions : undefined;
      const sandbox = 'sandbox' in body ? body.sandbox : undefined;
      if ('instructions' in body) {
        if (typeof instructions !== 'string' || instructions.length > WORKSPACE_INSTRUCTIONS_MAX_LENGTH) {
          json(response, 400, {
            error: `Workspace instructions must be text up to ${String(WORKSPACE_INSTRUCTIONS_MAX_LENGTH)} characters.`,
          });
          return;
        }
      } else if (sandbox !== null && (typeof sandbox !== 'string' || sandbox.trim() === '')) {
        json(response, 400, { error: 'The sandbox must be a provider id, or null to run locally.' });
        return;
      }
      if (!options.headlessHub.workspaces().some((workspace) => workspace.id === id)) {
        json(response, 404, { error: 'Workspace not found.' });
        return;
      }
      if (typeof instructions === 'string' ? !options.setWorkspaceInstructions : !options.setWorkspaceSandbox) {
        json(response, 404, { error: 'Workspace settings are unavailable.' });
        return;
      }
      const result =
        typeof instructions === 'string'
          ? await options.setWorkspaceInstructions!(id, instructions)
          : await options.setWorkspaceSandbox!(id, sandbox as string | null);
      json(response, 'error' in result ? 409 : 200, result);
      return;
    } finally {
      changingWorkspaces.delete(id);
    }
  }
  if (request.method === 'DELETE') {
    changingWorkspaces.add(id);
    try {
      if (!options.headlessHub.workspaces().some((workspace) => workspace.id === id)) {
        json(response, 404, { error: 'Workspace not found.' });
        return;
      }
      // Old clients confirmed unregistering only. Session removal requires an explicit opt-in.
      if (url.searchParams.get('removeSessions') === 'true') {
        const live = options.headlessHub.snapshot().filter((session) => session.workspaceId === id);
        const saved = dormant().filter((session) => session.workspaceId === id);
        const ids = [...live.map((session) => session.id), ...saved.map((record) => record.sessionId)];
        if (
          ids.some(
            (sessionId) =>
              options.headlessHub.computerUse?.ownsSession?.(sessionId) && !computerUseAuthorized(sessionId, request),
          )
        ) {
          json(response, 409, { error: 'Workspace contains a session managed by another Desktop instance.' });
          return;
        }
        if ((live.length > 0 && !options.removeSessionFiles) || (saved.length > 0 && !options.removeDormantSession)) {
          json(response, 409, { error: 'Session removal is unavailable.' });
          return;
        }
        for (const session of live) await removeSession(session.id, () => options.removeSessionFiles!(session.id));
        for (const record of saved) await removeSession(record.sessionId, () => options.removeDormantSession!(record));
      }
      if (
        options.headlessHub.snapshot().some((session) => session.workspaceId === id) ||
        dormant().some((session) => session.workspaceId === id)
      ) {
        json(response, 409, { error: 'Workspace still has sessions.' });
        return;
      }
      await options.headlessHub.removeWorkspace(id);
      options.headlessHub.notifyWorkspaceDeleted(id);
      json(response, 200, { ok: true });
      return;
    } finally {
      changingWorkspaces.delete(id);
    }
  }
  return NEXT_ROUTE;
}
