import type { PoProtocolServerOptions } from '@agimon-ai/po-contract';
import { poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import { createHeadlessProtocol } from '@agimon-ai/po-core/headlessProtocol';
import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import { poHubMediaIdentity, type PoSessionRecoveryRequest } from '@agimon-ai/po-core/hubChannel';
import { PO_API_CALLER_HEADERS, poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import { type AccessAuditEntry, type SessionActor, type SessionShare } from '@agimon-ai/po-core/packageApi';
import { accountRelayAllows } from '@agimon-ai/po-core/protocol';
import { createSessionAccess } from '@agimon-ai/po-session/access';

import type { CliIncomingRequest, CliServerResponse } from '../../bin/hostBootstrap';
import { authorized } from './headlessServerHttp';
import type { Client, HeadlessServerOptions, PublicRoute } from './headlessServerOptions';

export async function createHeadlessServerState(
  options: HeadlessServerOptions,
  heartbeat?: PoProtocolServerOptions['heartbeat'],
) {
  const clients = new Set<Client>();
  const sessionRecord = (sessionId: string) =>
    options.headlessHub.session(sessionId) ??
    options.dormantSessions?.().find((record) => record.sessionId === sessionId);
  /** Children always inherit their parent's owner and share. Cycles and missing ancestry grant nothing. */
  const sharingSession = (sessionId: string): string | undefined => {
    for (let depth = 0; depth <= 8; depth++) {
      const record = sessionRecord(sessionId);
      if (!record) return undefined;
      if (record.parentSessionId === undefined) return sessionId;
      sessionId = record.parentSessionId;
    }
    return undefined;
  };
  const starterOf = (sessionId: string) => {
    const source = sharingSession(sessionId);
    return source === undefined ? null : sessionRecord(source)?.startedBy;
  };
  const shareOf = (sessionId: string): SessionShare | undefined => {
    const source = sharingSession(sessionId);
    return source === undefined ? undefined : options.sessionShares?.get(source);
  };
  const collaborationAudience = (id: string, owner: boolean) => {
    if (!options.teamMode?.()) return { hostMode: 'personal' as const };
    if (!owner) return { hostMode: 'team' as const };
    const starter = starterOf(id);
    const share = shareOf(id);
    const subjects = new Set([...(share?.view ?? []), ...(share?.interact ?? [])]);
    const org = starter?.org;
    const grantActorIds = org
      ? [...subjects]
          .filter((subject) => options.teamMember?.({ issuer: starter.issuer, org, subject }) === true)
          .map((subject) => JSON.stringify([starter.issuer, subject]))
      : [];
    return { hostMode: 'team' as const, grantActorIds };
  };
  const sessionAccess = createSessionAccess({
    teamMode: () => options.teamMode?.() === true,
    member: (person) => options.teamMember?.(person) !== false,
    starter: starterOf,
    share: shareOf,
  });
  /** Who the request acts as. Only a token holder can stamp a caller, so anyone else is the computer itself. */
  const callerHeaders = (request: CliIncomingRequest) => {
    const headers = new Headers();
    if (options.token !== undefined && authorized(request, options.token))
      for (const name of PO_API_CALLER_HEADERS) {
        const value = request.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
    return headers;
  };
  const actorOf = (request: CliIncomingRequest): SessionActor => sessionAccess.actorFrom(callerHeaders(request));
  // A malformed or untrusted relay stamp must never fall through to personal host authority.
  const accountRelayOf = (request: CliIncomingRequest) => {
    if (request.headers['x-po-api-caller-account-relay'] === undefined) return undefined;
    return relayFromHeaders(callerHeaders(request));
  };
  const relayFromHeaders = (headers: Headers) => {
    const principal = poApiCallerFrom(headers)?.accountRelay;
    const actor = sessionAccess.actorFrom(headers);
    if (!principal || actor.kind === 'refused' || (actor.kind === 'host' && (!actor.person || options.teamMode?.())))
      return null;
    const scope = () =>
      sessionAccess.current(actor) && !(actor.kind === 'host' && options.teamMode?.())
        ? options.accountRelay?.scope(principal)
        : undefined;
    if (!scope()) return null;
    const workspace = (id: string) => scope()?.workspaces.some((row) => row.workspaceId === id) === true;
    const allows = (id: string, action: 'view' | 'send' | 'reviewApprovals', expectedWorkspace?: string) => {
      const workspaceId = sessionRecord(id)?.workspaceId;
      return (
        !!workspaceId &&
        (expectedWorkspace === undefined || workspaceId === expectedWorkspace) &&
        !removing.has(id) &&
        !movingWorkspaces.has(id) &&
        !changingWorkspaces.has(workspaceId) &&
        !options.headlessHub.computerUse?.ownsSession?.(id) &&
        accountRelayAllows(scope(), action, workspaceId, id) &&
        sessionAccess.permits(actor, id, action === 'send' ? 'interact' : 'view')
      );
    };
    const { hostId, linkBinding, enrollmentGeneration, deviceAdmissionId, grantEpoch } = principal;
    return {
      // The parser requires all five fields. Never deduplicate against the local host or another admission.
      receiptOwnerHostId:
        'account-relay:' + JSON.stringify([hostId, linkBinding, enrollmentGeneration, deviceAdmissionId, grantEpoch]),
      principal,
      scope,
      workspace,
      allows,
      workspaces: () =>
        options.headlessHub
          .workspaces()
          .filter((row) => workspace(row.id))
          .map(({ id, name, root, kind, available }) => ({ id, name, root, kind, available })),
      sessionView: (row: Record<string, unknown>) => {
        const { parentSessionId, pendingApprovalCount, pendingSetups: _setups, ...rest } = row;
        return {
          ...rest,
          ...(typeof parentSessionId === 'string' && allows(parentSessionId, 'view') ? { parentSessionId } : {}),
          ...(typeof row.id === 'string' && allows(row.id, 'reviewApprovals') ? { pendingApprovalCount } : {}),
        };
      },
      start: (id: string) => accountRelayAllows(scope(), 'start', id),
    };
  };
  const actorBinding = (actor: SessionActor, relay?: ReturnType<typeof relayFromHeaders>) => {
    if (actor.kind === 'refused' || options.humanInputAttribution === false) return undefined;
    const humanActor = actor.kind === 'member' ? { ...actor, orgIncarnation: options.teamIncarnation?.(actor) } : actor;
    const personal = humanActor.kind === 'host' && !options.teamMode?.() && (!humanActor.person || !!relay);
    const current = () =>
      sessionAccess.current(actor) &&
      (humanActor.kind === 'member'
        ? humanActor.orgIncarnation !== undefined && options.teamIncarnation?.(humanActor) === humanActor.orgIncarnation
        : !personal || !options.teamMode?.());
    return {
      humanActor,
      current,
      mediaIdentity: poHubMediaIdentity(humanActor, options.originHostId ?? ''),
      receiptOwnerHostId: personal ? (relay ? relay.receiptOwnerHostId : options.originHostId) : undefined,
    };
  };
  const desktopAuthorized = (request: CliIncomingRequest): boolean => {
    const proof = request.headers['x-po-desktop'];
    return (
      typeof proof === 'string' &&
      options.headlessHub.computerUse?.authorize?.(new Headers({ 'x-po-desktop': proof })) === true
    );
  };
  const computerUseAuthorized = (sessionId: string, request: CliIncomingRequest): boolean => {
    if (desktopAuthorized(request)) return true;
    if (!authorized(request, options.token)) return false;
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    return options.headlessHub.computerUse?.authorizeSession?.(sessionId, headers) === true;
  };
  const recordingAuthorized = (sessionId: string, request: CliIncomingRequest): boolean => {
    if (!authorized(request, options.token)) return false;
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    return options.headlessHub.computerUse?.authorizeRecording?.(sessionId, headers) === true;
  };
  /** Sessions a Remove is tearing down: never listed as dormant, so nothing can revive them mid-removal. */
  const removing = new Set<string>();
  /**
   * A recorded session is dormant exactly while the hub has no session for its
   * id, so reviving one needs no bookkeeping beyond the hub itself.
   */
  const dormant = (): readonly OpenSessionRecord[] =>
    (options.dormantSessions?.() ?? []).filter(
      (record) => options.headlessHub.session(record.sessionId) === undefined && !removing.has(record.sessionId),
    );
  const protocol = createHeadlessProtocol({
    hub: options.headlessHub,
    protocol: {
      createServer: (serverOptions) => options.protocol.createServer({ ...serverOptions, heartbeat, resume: true }),
    },
    telemetry: options.telemetry,
    onNotice: options.onNotice,
    onChannelSize:
      options.environment?.PO_TRACE_CHANNEL_BYTES === '1' && options.onNotice
        ? (sample) => options.onNotice?.(`channel projection ${JSON.stringify(sample)}`)
        : undefined,
    dormantSessions: dormant,
  });
  const sessionMcpServer = options.sessionMcp;
  const sessionMcp = await sessionMcpServer?.start({
    headlessHub: options.headlessHub,
    onNotice: options.onNotice,
    isSessionPersisted: options.isSessionPersisted,
  });
  // Workspace and individual removal share the same stop-before-cleanup safety and retry path.
  const removeSession = async (sessionId: string, cleanup?: () => void | Promise<void>): Promise<void> => {
    // Closing keeps the record until cleanup drops it; hide it first so the close event never lists it as dormant.
    if (cleanup) removing.add(sessionId);
    let removed = false;
    try {
      await sessionMcp?.closeSessionBinding(sessionId);
      await options.headlessHub.closeSession(sessionId, cleanup ? { keepDormant: true } : undefined);
      if (cleanup) {
        await cleanup();
        removed = true;
        options.headlessHub.notifySessionRemoved(sessionId);
        options.headlessHub.notifySessionDeleted(sessionId);
      }
    } finally {
      // A failed removal keeps its record: list it again so the person can retry.
      if (cleanup && removing.delete(sessionId) && !removed) options.headlessHub.notifyDormantChanged(sessionId);
    }
  };
  /** Lifecycle changes keyed by session id, settled once the change succeeds or fails. */
  const restarting = new Map<string, Promise<void>>();
  const movingWorkspaces = new Map<string, readonly string[]>();
  const reviving = new Map<string, PendingRevive>();
  // Opening an unchanged saved record is not a write. Moves, recovery edits and restarts
  // still exclude readers, even when the same id is about to become live again.
  const permitsSavedRead = (sessionId: string, attempt: number | undefined) => {
    const change = restarting.get(sessionId);
    const wake = reviving.get(sessionId);
    if (change && (wake?.settled !== change || wake.changesSelection)) return false;
    const lifecycle = options.headlessHub.lifecycle;
    const snapshot = lifecycle.snapshot(sessionId);
    if (!lifecycle.opening(sessionId)) return snapshot?.attemptId === attempt;
    return snapshot?.trigger === 'wake' || snapshot?.trigger === 'boot' || snapshot?.trigger === 'retry';
  };
  const readingSubmits = new Set<HeadlessRequestScope>();
  const changingWorkspaces = new Set<string>();
  /**
   * Stores already-normalized groups where a session keeps them: the journal of a live
   * session, which announces the change itself, or the record of a dormant one.
   */
  const writeGroups = async (sessionId: string, groups: string[]): Promise<boolean> => {
    const runtime = options.headlessHub.runtime(sessionId);
    if (runtime !== undefined) {
      await runtime.setGroups(groups);
      return true;
    }
    const record = dormant().find((candidate) => candidate.sessionId === sessionId);
    if (record === undefined || options.setDormantGroups === undefined) return false;
    await options.setDormantGroups(record, groups);
    options.headlessHub.notifyDormantChanged(sessionId);
    return true;
  };
  /**
   * The person's Create assistant request: `bot` is accepted only as the literal `true`, from the authenticated create
   * routes. The marker is written here, never forwarded to a session service, so tool, spawn and fork paths cannot set it.
   */
  const markAssistant = async (sessionId: string): Promise<void> => {
    const runtime = options.headlessHub.runtime(sessionId);
    const session = options.headlessHub.session(sessionId);
    const name = session?.profile?.displayName ?? session?.profile?.name;
    if (name && name !== session?.name) await runtime?.setName(name);
    const result = await runtime?.setAssistant({ bot: {}, expectedRevision: 0 });
    if (result?.ok !== true) throw new Error('The new session could not be marked as an assistant.');
  };
  return {
    options,
    clients,
    sessionRecord,
    sharingSession,
    starterOf,
    shareOf,
    collaborationAudience,
    sessionAccess,
    actorOf,
    accountRelayOf,
    relayFromHeaders,
    actorBinding,
    desktopAuthorized,
    computerUseAuthorized,
    recordingAuthorized,
    removing,
    dormant,
    protocol,
    sessionMcpServer,
    sessionMcp,
    removeSession,
    restarting,
    movingWorkspaces,
    reviving,
    permitsSavedRead,
    readingSubmits,
    changingWorkspaces,
    writeGroups,
    markAssistant,
  };
}

export type HeadlessServerState = Awaited<ReturnType<typeof createHeadlessServerState>>;

/** The public route helpers the request handler needs from the server. */
export interface HeadlessPublicRouting {
  publicRoutes: boolean;
  publicRouteFor: (url: URL) => PublicRoute | undefined;
  servePublicRoute: (
    request: CliIncomingRequest,
    response: CliServerResponse,
    url: URL,
    route: PublicRoute,
  ) => Promise<void>;
}

export type HeadlessRequestState = HeadlessServerState & HeadlessPublicRouting;

/** Marks a route group that did not answer, so the next group runs. */
export const NEXT_ROUTE: unique symbol = Symbol('next-route');

interface PendingRevive {
  workspaceId: string;
  automatic: boolean;
  changesSelection: boolean;
  promise: Promise<void | 'paused'>;
  settled: Promise<void>;
  generation: number | undefined;
}

/** Request-local values every route group reads. */
export interface HeadlessRequestScope {
  request: CliIncomingRequest;
  response: CliServerResponse;
  url: URL;
  scopedSession: string | undefined;
  relay: NonNullable<ReturnType<HeadlessServerState['accountRelayOf']>> | undefined;
  actor: SessionActor;
  person: Extract<SessionActor, { kind: 'member' }> | Extract<SessionActor, { kind: 'host' }>['person'];
  deviceId: string | string[] | undefined;
  audit: (outcome: AccessAuditEntry['outcome']) => void;
  refuse: (status: number, error: string) => void;
  reaches: (sessionId: string, level?: 'view' | 'interact') => boolean;
  clientMetadata: ReturnType<typeof poClientMetadataFrom>;
  automaticRevive: boolean;
  recoveryRequest: PoSessionRecoveryRequest | undefined;
  pendingRevive: PendingRevive | undefined;
  reopening: Promise<void> | undefined;
}
