import {
  type ProfileOrganizationView,
  WORKSPACE_COORDINATION_REVISION,
  type WorkspaceCoordination,
  type WorkspaceDecisionBoundaryAuthorApi,
  type WorkspaceDelegationAuthorityApi,
} from '@agimon-ai/po-core/apiContracts';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import type { PoAppliedProfileIdentity, PoPosition } from '@agimon-ai/po-core/hubChannel';

import { readAssistantProgress } from './assistantProgress';
import { json } from './headlessServerHttp';
import { type HeadlessRequestScope, type HeadlessRequestState, NEXT_ROUTE } from './headlessServerState';
import { resolveVisibleWorkspaceIds } from './workspaceAdmission';

export async function handleCoordinationRoutes(
  state: HeadlessRequestState,
  scope: HeadlessRequestScope,
): Promise<unknown> {
  const { options, sessionAccess, computerUseAuthorized, dormant } = state;
  const { request, response, url, actor, refuse, reaches } = scope;
  if (url.pathname === '/api/workspace-coordination' && request.method === 'GET') {
    response.setHeader('Cache-Control', 'no-store');
    if (!options.workspaceCoordination) {
      json(response, 501, { error: 'Repository reporting is not available on this host.' });
      return;
    }
    const hub = options.headlessHub;
    const owner = !scope.relay && actor.kind === 'host';
    // Same workspace read authority as GET /api/workspaces. A workspace reader is not necessarily a seat reader.
    const visibleIds = resolveVisibleWorkspaceIds(
      hub.workspaces(),
      scope.relay ? (id) => scope.relay!.workspace(id) : undefined,
    );
    const { reviews, declarationErrors, decisionBoundaries, delegationAuthority, nomineeWorkspaceIds } =
      await options.workspaceCoordination([...visibleIds], owner);
    const { results, progress } = await readAssistantProgress(
      state,
      scope,
      scope.relay ? [] : (options.positions?.() ?? []),
      visibleIds,
    );
    if (!sessionAccess.current(actor)) return refuse(403, 'You are no longer on this team.');
    const visible = hub
      .workspaces()
      .filter(({ id }) => visibleIds.has(id) && (!scope.relay || scope.relay.workspace(id)));
    const workspaceIds = new Set(visible.map(({ id }) => id));
    const seatOf = (workspaceId: string): WorkspaceCoordination['homeSeat'] => {
      const live = hub
        .snapshot()
        .find(
          (session) =>
            session.workspaceId === workspaceId && session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
        );
      const saved =
        live === undefined
          ? dormant().find(
              (session) =>
                session.workspaceId === workspaceId && session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
            )
          : undefined;
      const sessionId = live?.id ?? saved?.sessionId;
      if (sessionId === undefined) return { status: owner ? 'unassigned' : 'not-visible' };
      if (
        !reaches(sessionId) ||
        (hub.computerUse?.ownsSession?.(sessionId) && !computerUseAuthorized(sessionId, request))
      )
        return { status: 'not-visible' };
      return { status: live ? 'live' : 'dormant', sessionId, name: live?.name ?? saved?.name ?? 'Coordinator' };
    };
    const visibleSession = (sessionId: string): boolean =>
      reaches(sessionId) && !(hub.computerUse?.ownsSession?.(sessionId) && !computerUseAuthorized(sessionId, request));
    const positions = scope.relay ? [] : (options.positions?.() ?? []);
    const visiblePositionIds = new Set(
      positions.filter((position) => workspaceIds.has(position.workspaceId)).map(({ id }) => id),
    );
    const positionsIn = (workspaceId: string) =>
      positions
        .filter((position) => position.workspaceId === workspaceId)
        .map(({ id, title, role, reportsTo, lineSuspended, tenureOpen, holderSessionId }) => ({
          id,
          title,
          filled: tenureOpen,
          ...(tenureOpen && holderSessionId !== undefined && visibleSession(holderSessionId)
            ? { holderSessionId }
            : {}),
          role,
          ...(reportsTo === undefined
            ? {}
            : visiblePositionIds.has(reportsTo)
              ? { reportsTo }
              : { supervisorHidden: true }),
          ...(lineSuspended === true ? { lineSuspended } : {}),
          team: positions.filter((report) => report.reportsTo === id).length,
          progress: progress.get(id),
          ...(results.has(id) ? { result: results.get(id)! } : {}),
        }));
    const home = visible.find(({ kind }) => kind === 'session');
    const result: WorkspaceCoordination = {
      revision: hub.revisions?.()[WORKSPACE_COORDINATION_REVISION] ?? 0,
      homeSeat: home === undefined ? { status: owner ? 'unassigned' : 'not-visible' } : seatOf(home.id),
      reviews: owner ? reviews : [],
      workspaces: visible.map((workspace) => {
        const edge = workspace.reportsTo;
        const reporting: WorkspaceCoordination['workspaces'][number]['reporting'] =
          workspace.sandbox !== undefined
            ? { status: 'sandboxed' }
            : edge === undefined
              ? { status: 'implicit-home' }
              : !workspaceIds.has(edge.workspaceId)
                ? { status: 'unavailable' }
                : { status: edge.suspended ? 'suspended' : 'approved', coordinatorWorkspaceId: edge.workspaceId };
        const seat = seatOf(workspace.id);
        const boundarySummary = decisionBoundaries?.get(workspace.id);
        const rawAuthor = boundarySummary?.decisionBoundaryAuthor;
        const redactedAuthor: WorkspaceDecisionBoundaryAuthorApi | undefined =
          rawAuthor === undefined
            ? undefined
            : rawAuthor.kind === 'owner'
              ? { kind: 'owner' }
              : rawAuthor.sessionId !== undefined &&
                  (owner ||
                    (reaches(rawAuthor.sessionId) &&
                      !(
                        hub.computerUse?.ownsSession?.(rawAuthor.sessionId) &&
                        !computerUseAuthorized(rawAuthor.sessionId, request)
                      )))
                ? { kind: 'member', sessionId: rawAuthor.sessionId }
                : { kind: 'member' };
        const rawDelegation = delegationAuthority?.get(workspace.id);
        const redactedDelegation: WorkspaceDelegationAuthorityApi | undefined =
          rawDelegation === undefined
            ? undefined
            : owner
              ? rawDelegation
              : {
                  workspaceId:
                    rawDelegation.workspaceId !== null && workspaceIds.has(rawDelegation.workspaceId)
                      ? rawDelegation.workspaceId
                      : null,
                  status:
                    rawDelegation.workspaceId !== null && !workspaceIds.has(rawDelegation.workspaceId)
                      ? 'unavailable'
                      : rawDelegation.status,
                  epoch: rawDelegation.epoch,
                  coordinationRevision: rawDelegation.coordinationRevision,
                  eligibleWorkspaceIds: rawDelegation.eligibleWorkspaceIds.filter((candidate) =>
                    workspaceIds.has(candidate),
                  ),
                };
        const isNominee = nomineeWorkspaceIds?.has(workspace.id) === true;
        const chartPositions = positionsIn(workspace.id);
        return {
          id: workspace.id,
          name: workspace.name,
          kind: workspace.kind,
          available: workspace.available !== false,
          seat,
          ...(chartPositions.length === 0 ? {} : { positions: chartPositions }),
          reporting,
          declarationError: owner ? declarationErrors.get(workspace.id) : undefined,
          ...(boundarySummary === undefined
            ? {}
            : {
                ...(boundarySummary.decisionBoundary === undefined
                  ? {}
                  : { decisionBoundary: boundarySummary.decisionBoundary }),
                decisionBoundaryRevision: boundarySummary.decisionBoundaryRevision,
                ...(redactedAuthor === undefined ? {} : { decisionBoundaryAuthor: redactedAuthor }),
                ...(owner && boundarySummary.reviewToken !== undefined
                  ? { decisionBoundaryToken: boundarySummary.reviewToken }
                  : {}),
              }),
          ...(redactedDelegation === undefined ? {} : { delegationAuthority: redactedDelegation }),
          ...(isNominee ? { isDelegationAuthorityNominee: true } : {}),
        };
      }),
    };
    json(response, 200, result);
    return;
  }
  if (url.pathname === '/api/profile-organization' && request.method === 'GET') {
    response.setHeader('Cache-Control', 'no-store');
    if (!options.workspaceCoordination) {
      json(response, 501, { error: 'Organization projection is not available on this host.' });
      return;
    }
    const profileName = url.searchParams.get('name')?.trim() ?? '';
    const profileOrigin = url.searchParams.get('origin');
    const profileSourceId = url.searchParams.get('sourceId')?.trim() ?? '';
    const scopedWorkspaceId = url.searchParams.get('workspace')?.trim() || undefined;
    if (
      !profileName ||
      !profileSourceId ||
      (profileOrigin !== 'personal' && profileOrigin !== 'repository' && profileOrigin !== 'plugin')
    ) {
      json(response, 400, { error: 'Profile name, origin, and sourceId are required.' });
      return;
    }
    const hub = options.headlessHub;
    const owner = !scope.relay && actor.kind === 'host';
    const visibleIds = new Set(
      hub
        .workspaces()
        .filter(({ id }) => !scope.relay || scope.relay.workspace(id))
        .map(({ id }) => id),
    );
    await options.workspaceCoordination([...visibleIds], owner);
    if (!sessionAccess.current(actor)) return refuse(403, 'You are no longer on this team.');
    const visible = hub
      .workspaces()
      .filter(({ id }) => visibleIds.has(id) && (!scope.relay || scope.relay.workspace(id)));
    const workspaceById = new Map(visible.map((ws) => [ws.id, ws]));
    if (scopedWorkspaceId !== undefined && !workspaceById.has(scopedWorkspaceId)) {
      json(response, 404, { error: 'Workspace not found.' });
      return;
    }
    let expectedSourceRoot: string | undefined;
    if (profileOrigin === 'repository') {
      const repoWorkspace = scopedWorkspaceId === undefined ? undefined : workspaceById.get(scopedWorkspaceId);
      if (!repoWorkspace?.root) {
        json(response, 400, { error: 'Repository profile requires a visible workspace scope.' });
        return;
      }
      expectedSourceRoot = repoWorkspace.root;
    }
    const expectedIdentity: PoAppliedProfileIdentity = {
      name: profileName,
      origin: profileOrigin,
      sourceId: profileSourceId,
      ...(expectedSourceRoot === undefined ? {} : { sourceRoot: expectedSourceRoot }),
    };
    const matchesIdentity = (candidate: PoAppliedProfileIdentity | undefined): boolean =>
      candidate !== undefined &&
      candidate.name === expectedIdentity.name &&
      candidate.origin === expectedIdentity.origin &&
      candidate.sourceId === expectedIdentity.sourceId &&
      (candidate.sourceRoot ?? undefined) === (expectedIdentity.sourceRoot ?? undefined);
    const isVisibleSession = (sessionId: string): boolean =>
      reaches(sessionId) && !(hub.computerUse?.ownsSession?.(sessionId) && !computerUseAuthorized(sessionId, request));
    const { progress } = await readAssistantProgress(
      state,
      scope,
      scope.relay ? [] : (options.positions?.() ?? []),
      scopedWorkspaceId === undefined ? visibleIds : new Set([scopedWorkspaceId]),
    );
    if (!sessionAccess.current(actor)) return refuse(403, 'You are no longer on this team.');
    const liveSnapshot = hub.snapshot();
    const liveById = new Map(liveSnapshot.map((s) => [s.id, s]));
    const dormantList = dormant().filter((record) => !liveById.has(record.sessionId));
    const seatInfo = (workspaceId: string): { sessionId: string; name: string; bot: boolean } | undefined => {
      const live = liveSnapshot.find(
        (session) =>
          session.workspaceId === workspaceId && session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
      );
      const saved =
        live === undefined
          ? dormantList.find(
              (record) =>
                record.workspaceId === workspaceId && record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
            )
          : undefined;
      const sessionId = live?.id ?? saved?.sessionId;
      if (sessionId === undefined || !isVisibleSession(sessionId)) return undefined;
      return {
        sessionId,
        name: live?.name ?? saved?.name ?? 'Coordinator',
        bot: true,
      };
    };
    const positions = scope.relay ? [] : (options.positions?.() ?? []);
    const holderInfo = (position: PoPosition): { sessionId?: string; name: string; bot?: boolean } => {
      const id = position.tenureOpen ? position.holderSessionId : undefined;
      if (id === undefined || !isVisibleSession(id)) return { name: position.title };
      const name = liveById.get(id)?.name ?? dormantList.find((record) => record.sessionId === id)?.name;
      return name === undefined ? { name: position.title } : { sessionId: id, name, bot: true };
    };
    /** Who speaks for a workspace: its lead position, or its coordinator when it has none. */
    const leadInfo = (workspaceId: string) => {
      const lead = positions.find((position) => position.workspaceId === workspaceId && position.role === 'lead');
      return lead === undefined ? seatInfo(workspaceId) : holderInfo(lead);
    };
    const positionOf = (sessionId: string): PoPosition | undefined =>
      positions.find((position) => position.tenureOpen && position.holderSessionId === sessionId);
    const homeWorkspace = visible.find(({ kind }) => kind === 'session');
    const homeSeat = homeWorkspace ? leadInfo(homeWorkspace.id) : undefined;
    const targetWorkspaces =
      scopedWorkspaceId === undefined ? visible : visible.filter(({ id }) => id === scopedWorkspaceId);
    const targetWorkspaceIds = new Set(targetWorkspaces.map(({ id }) => id));

    type CandidateAssistant = {
      sessionId: string;
      workspaceId: string;
      name: string;
      state: 'live' | 'dormant';
      coordinator: boolean;
      appliedProfile: PoAppliedProfileIdentity | undefined;
    };
    const candidates: CandidateAssistant[] = [];
    for (const session of liveSnapshot) {
      const coordinator = session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
      if (!coordinator && session.bot === undefined) continue;
      if (!session.workspaceId || !targetWorkspaceIds.has(session.workspaceId)) continue;
      if (!isVisibleSession(session.id)) continue;
      candidates.push({
        sessionId: session.id,
        workspaceId: session.workspaceId,
        name: session.name,
        state: 'live',
        coordinator,
        appliedProfile: hub.appliedProfile?.(session.id),
      });
    }
    for (const record of dormantList) {
      const coordinator = record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
      if (!coordinator && record.bot === undefined) continue;
      if (!targetWorkspaceIds.has(record.workspaceId)) continue;
      if (!isVisibleSession(record.sessionId)) continue;
      candidates.push({
        sessionId: record.sessionId,
        workspaceId: record.workspaceId,
        name: record.name,
        state: 'dormant',
        coordinator,
        appliedProfile: record.appliedProfile,
      });
    }

    let unattributedBots = 0;
    const matchedByWorkspace = new Map<string, CandidateAssistant[]>();
    for (const candidate of candidates) {
      if (candidate.appliedProfile === undefined) {
        unattributedBots += 1;
        continue;
      }
      if (!matchesIdentity(candidate.appliedProfile)) continue;
      const list = matchedByWorkspace.get(candidate.workspaceId) ?? [];
      list.push(candidate);
      matchedByWorkspace.set(candidate.workspaceId, list);
    }

    const upstreamFor = (
      workspace: (typeof visible)[number],
      assistant: CandidateAssistant,
      // po-assistant-terminology: ignore - `bots` is the fenced profile-organization wire field
    ): ProfileOrganizationView['workspaces'][number]['bots'][number]['reporting'] => {
      const position = positionOf(assistant.sessionId);
      const supervisor =
        position?.reportsTo === undefined ? undefined : positions.find(({ id }) => id === position.reportsTo);
      if (position?.reportsTo !== undefined) {
        const upstream = supervisor === undefined ? undefined : workspaceById.get(supervisor.workspaceId);
        if (supervisor === undefined || upstream === undefined) return { status: 'unavailable' };
        const { name, ...holder } = holderInfo(supervisor);
        return {
          status: position.lineSuspended ? 'suspended' : 'approved',
          workspaceId: upstream.id,
          workspaceName: upstream.name,
          ...holder,
          sessionName: name,
        };
      }
      if (position?.lineSuspended) return { status: 'suspended' };
      if (workspace.sandbox !== undefined) return { status: 'sandboxed' };
      if (position === undefined ? !assistant.coordinator : position.role === 'member') {
        const localSeat = leadInfo(workspace.id);
        if (localSeat !== undefined && localSeat.sessionId !== assistant.sessionId) {
          return {
            status: 'workspace-coordinator',
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            sessionId: localSeat.sessionId,
            sessionName: localSeat.name,
            bot: localSeat.bot,
          };
        }
      }
      if (workspace.kind === 'session') return { status: 'none' };
      const edge = workspace.reportsTo;
      if (edge === undefined) {
        return {
          status: 'implicit-home',
          ...(homeWorkspace ? { workspaceId: homeWorkspace.id, workspaceName: homeWorkspace.name } : {}),
          ...(homeSeat ? { sessionId: homeSeat.sessionId, sessionName: homeSeat.name, bot: homeSeat.bot } : {}),
        };
      }
      const upstreamWs = workspaceById.get(edge.workspaceId);
      if (!upstreamWs) return { status: 'unavailable' };
      const upstreamSeat = leadInfo(upstreamWs.id);
      return {
        status: edge.suspended ? 'suspended' : 'approved',
        workspaceId: upstreamWs.id,
        workspaceName: upstreamWs.name,
        ...(upstreamSeat
          ? { sessionId: upstreamSeat.sessionId, sessionName: upstreamSeat.name, bot: upstreamSeat.bot }
          : {}),
      };
    };

    // po-assistant-terminology: ignore - preserve the profile organization wire field
    type AssistantCoordinates = ProfileOrganizationView['workspaces'][number]['bots'][number]['coordinates'];
    const coordinatesFor = (
      workspace: (typeof visible)[number],
      assistant: CandidateAssistant,
    ): AssistantCoordinates => {
      const position = positionOf(assistant.sessionId);
      const items: AssistantCoordinates = [];
      for (const report of positions) {
        if (position === undefined || report.reportsTo !== position.id || report.lineSuspended) continue;
        const reportWorkspace = workspaceById.get(report.workspaceId);
        if (reportWorkspace === undefined) continue;
        const { name, ...holder } = holderInfo(report);
        items.push({
          workspaceId: reportWorkspace.id,
          workspaceName: reportWorkspace.name,
          ...holder,
          sessionName: name,
        });
      }
      if (position === undefined ? !assistant.coordinator : position.role === 'member') return items;
      for (const other of candidates) {
        // An explicit line decides who this assistant reports to, so the workspace structure no longer does.
        const own = positionOf(other.sessionId);
        if (own?.reportsTo !== undefined || own?.lineSuspended) continue;
        if (other.workspaceId === workspace.id && other.sessionId !== assistant.sessionId) {
          items.push({
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            sessionId: other.sessionId,
            sessionName: other.name,
            bot: true,
          });
        }
      }
      for (const childWs of visible) {
        if (childWs.id === workspace.id || childWs.sandbox !== undefined) continue;
        const reportsHere =
          childWs.reportsTo !== undefined
            ? !childWs.reportsTo.suspended && childWs.reportsTo.workspaceId === workspace.id
            : workspace.kind === 'session' && childWs.kind !== 'session';
        if (!reportsHere) continue;
        const childLead = positions.find(({ workspaceId, role }) => workspaceId === childWs.id && role === 'lead');
        if (childLead?.reportsTo !== undefined || childLead?.lineSuspended) continue;
        const childSeat = leadInfo(childWs.id);
        items.push({
          workspaceId: childWs.id,
          workspaceName: childWs.name,
          ...(childSeat ? { sessionId: childSeat.sessionId, sessionName: childSeat.name, bot: childSeat.bot } : {}),
        });
      }
      return items;
    };

    const workspaces: ProfileOrganizationView['workspaces'] = [];
    for (const workspace of targetWorkspaces) {
      const assistants = matchedByWorkspace.get(workspace.id);
      if (!assistants || assistants.length === 0) continue;
      workspaces.push({
        workspaceId: workspace.id,
        ...(workspace.name === undefined ? {} : { workspaceName: workspace.name }),
        ...(workspace.kind === undefined ? {} : { kind: workspace.kind }),
        available: workspace.available !== false,
        bots: assistants.map((assistant) => ({
          sessionId: assistant.sessionId,
          name: assistant.name,
          state: assistant.state,
          coordinator: assistant.coordinator,
          progress: progress.get(positionOf(assistant.sessionId)?.id ?? ''),
          reporting: upstreamFor(workspace, assistant),
          coordinates: coordinatesFor(workspace, assistant),
        })),
      });
    }

    const result: ProfileOrganizationView = {
      revision: hub.revisions?.()[WORKSPACE_COORDINATION_REVISION] ?? 0,
      profile: { name: profileName, origin: profileOrigin, sourceId: profileSourceId },
      scope: scopedWorkspaceId === undefined ? 'host' : 'workspace',
      ...(scopedWorkspaceId === undefined ? {} : { workspaceId: scopedWorkspaceId }),
      coverage: unattributedBots > 0 ? 'partial' : 'complete',
      unattributedBots,
      workspaces,
    };
    json(response, 200, result);
    return;
  }
  return NEXT_ROUTE;
}
