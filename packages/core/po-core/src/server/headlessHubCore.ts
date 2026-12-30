import { Cache, Duration, Effect, Exit } from 'effect';

import { PoBoundaryFailure, PoRefusal } from '../dataTypes/effectBoundaryErrors';
import type { PoHubSessionScope, PoSessionMemberStatus } from '../exports/hubChannel';
import { PO_BROWSER_CAPACITY_CONTRACT, PoServerScope } from '../exports/serverPlugin';
import { poBoundaryFailure } from '../schemas/effectBoundary';
import { parseHomeProjection } from '../schemas/home';
import { PO_EDIT_PRESENCE_CONTRACT } from '../schemas/packageApi';
import type { PoPlatform } from '../schemas/platform';
import { createEditPresence } from '../services/editPresence';
import { createHostBrowserCapacity } from '../services/hostServices';
import { generationContext } from './generationGate';
import { scopeOf } from './headlessHubHelpers';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHubEvent, HeadlessHubSession, SessionGitStatus } from './headlessHubTypes';
import { bindWorkspaceCache } from './workspaceCacheBinding';

export function createHubCore(
  hub: HeadlessHubState,
): Pick<
  HeadlessHubState,
  | 'deliver'
  | 'readGitStatus'
  | 'effectiveStatus'
  | 'sessionPair'
  | 'present'
  | 'setSessionPendingApprovals'
  | 'openGlobalScope'
  | 'openWorkspaceScope'
  | 'bumpRevision'
  | 'removeHomeProjection'
  | 'readHomeProjection'
  | 'readHomeProjectionSync'
  | 'indexHomeProjection'
  | 'queueHomeBump'
  | 'receiptCacheKey'
  | 'pruneNotificationReceipts'
  | 'emit'
  | 'sessionScopes'
  | 'publish'
> {
  const {
    MAX_NOTIFICATION_RECEIPTS,
    NOTIFICATION_RECEIPT_TTL_MS,
    activities,
    workflows: sessionWorkflows,
    gitReads,
    homeCandidates,
    homeProjectionCandidates,
    homeProjections,
    homeSourceGenerations,
    homeSourceRevisions,
    listeners,
    notificationReceipts,
    options,
    pendingApprovals,
    pendingApprovalCounts,
    durableApprovalSessions,
    pendingAsks,
    pendingHomeTopics,
    pendingSetups,
    queuedEvents,
    reportChannelCleanupFailure,
    revisionBase,
    revisions,
    sessions,
    statuses,
    summaries,
    voicePresences,
    identities,
    workspacePresence,
    workspaceScopes,
  } = hub;
  /** Delivers to a snapshot of `targets`; one that throws is reported and never stops the rest. */
  const deliver = <T extends unknown[]>(targets: Iterable<(...args: T) => void>, ...args: T): void => {
    for (const target of Array.from(targets))
      try {
        // A listener can schedule a refresh that outlives the publisher's request.
        generationContext.run(undefined, () => target(...args));
      } catch (error) {
        reportChannelCleanupFailure(`hub listener failed (${String(error)})`);
      }
  };
  const readGitStatus = (
    cwd: string,
    shell: ReturnType<PoPlatform['env']>,
    environment: HeadlessHubSession['environment'],
  ): Promise<SessionGitStatus | undefined> => {
    for (const read of gitReads)
      if (read.cwd === cwd && read.shell === shell && read.environment === environment) return read.promise;
    const promise = Promise.resolve().then(() => options.readGitStatus?.(cwd, shell));
    const read = { cwd, shell, environment, promise };
    gitReads.add(read);
    const release = () => gitReads.delete(read);
    void promise.then(release, release);
    return promise;
  };
  // ponytail: expiry is checked on read with no timer and 4h is a constant; add a push or a setting only when a consumer needs it.
  const effectiveStatus = (id: string): PoSessionMemberStatus | undefined => {
    const stored = statuses.get(id);
    if (stored === undefined) return undefined;
    const expiry = Date.parse(stored.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) {
      statuses.delete(id);
      return undefined;
    }
    return { ...stored };
  };
  const sessionPair = (one: string, two: string): string => JSON.stringify(one < two ? [one, two] : [two, one]);
  const present = (session: HeadlessHubSession): HeadlessHubSession => {
    const pending = pendingSetups.get(session.id);
    const activity = activities.get(session.id);
    const workflows = sessionWorkflows.get(session.id);
    const voicePresence = voicePresences.get(session.id);
    const identity = identities.get(session.id);
    const summary = summaries.get(session.id);
    const approvals = pendingApprovals.get(session.id);
    const asksBySource = pendingAsks.get(session.id);
    let asks: Readonly<Record<string, number>> | undefined;
    if (asksBySource !== undefined && asksBySource.size > 0) {
      const record: Record<string, number> = {};
      for (const [source, count] of asksBySource) record[source] = count;
      asks = Object.freeze(record);
    }
    if (
      pending === undefined &&
      activity === undefined &&
      workflows === undefined &&
      voicePresence === undefined &&
      identity === undefined &&
      summary === undefined &&
      approvals === undefined &&
      asks === undefined
    )
      return session;
    return {
      ...session,
      ...(pending === undefined ? {} : { pendingSetups: pending }),
      ...(activity === undefined ? {} : { activity }),
      ...(workflows === undefined ? {} : { workflows }),
      ...(voicePresence === undefined ? {} : { voicePresence }),
      ...(identity === undefined ? {} : { identity }),
      ...(summary === undefined ? {} : { summary }),
      ...(approvals === undefined ? {} : { pendingApprovalCount: approvals }),
      ...(asks === undefined ? {} : { pendingAsks: asks }),
    };
  };
  const setSessionPendingApprovals = (
    sessionId: string,
    count: number,
    approvalOptions?: { readonly durableDormancy?: boolean },
  ): void => {
    const session = sessions.get(sessionId);
    if (Number.isSafeInteger(count) && count >= 0) pendingApprovalCounts.set(sessionId, count);
    else pendingApprovalCounts.delete(sessionId);
    // Root services can publish before the persisted-session catalogue has been restored.
    const next = Number.isSafeInteger(count) && count > 0 ? count : undefined;
    if (next !== undefined && approvalOptions?.durableDormancy === true) durableApprovalSessions.add(sessionId);
    else durableApprovalSessions.delete(sessionId);
    if (pendingApprovals.get(sessionId) === next) return;
    if (next === undefined) pendingApprovals.delete(sessionId);
    else pendingApprovals.set(sessionId, next);
    if (session !== undefined) emit({ kind: 'upsert', session: present(session) });
    else if (options.dormantSessions?.().some((entry) => entry.sessionId === sessionId))
      emit({ kind: 'dormant_changed', sessionId });
  };
  // A rejected open is evicted by identity, so the next caller retries while a newer open is never dropped.
  const openGlobalScope = (): Promise<PoServerScope> => {
    if (hub.globalScope !== undefined) return hub.globalScope;
    const opening = PoServerScope.open('host').then(async (scope) => {
      try {
        await scope.bind(PO_BROWSER_CAPACITY_CONTRACT, createHostBrowserCapacity());
        return scope;
      } catch (error) {
        await scope.dispose();
        throw error;
      }
    });
    hub.globalScope = opening;
    opening.catch(() => {
      if (hub.globalScope === opening) hub.globalScope = undefined;
    });
    return opening;
  };
  const openWorkspaceScope = (workspaceId: string): Promise<PoServerScope> => {
    const cached = workspaceScopes.get(workspaceId);
    if (cached !== undefined) return cached;
    const opening = openGlobalScope().then(async (global) => {
      const workspace = await PoServerScope.open('workspace', global);
      const presence = createEditPresence();
      workspacePresence.set(workspaceId, presence);
      workspace.own(() => {
        presence.clear();
        if (workspacePresence.get(workspaceId) === presence) workspacePresence.delete(workspaceId);
      });
      try {
        await workspace.bind(PO_EDIT_PRESENCE_CONTRACT, presence);
        const platform = options?.platform;
        const admittedWorkspaceId = workspaceId.trim();
        if (platform?.openWorkspaceCache !== undefined && admittedWorkspaceId.length > 0) {
          await bindWorkspaceCache(workspace, platform.openWorkspaceCache.bind(platform), admittedWorkspaceId);
        }
        return workspace;
      } catch (error) {
        await workspace.dispose();
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    });
    workspaceScopes.set(workspaceId, opening);
    opening.catch(() => {
      if (workspaceScopes.get(workspaceId) === opening) workspaceScopes.delete(workspaceId);
    });
    return opening;
  };
  const bumpRevision = (topic: string): void => {
    revisions.set(topic, (revisions.get(topic) ?? revisionBase) + 1);
    emit({ kind: 'revisions' });
  };
  let nextHomeSourceGeneration = 1;
  const sourceGenerationOf = (source: object): number => {
    const existing = homeSourceGenerations.get(source);
    if (existing !== undefined) return existing;
    const allocated = nextHomeSourceGeneration++;
    homeSourceGenerations.set(source, allocated);
    return allocated;
  };
  type ParsedHomeProjection = NonNullable<ReturnType<typeof parseHomeProjection>>;
  const homeProjectionCache = Effect.runSync(
    Cache.makeWith<string, ParsedHomeProjection, PoBoundaryFailure>(
      (cacheKey) =>
        Effect.try({
          try: () => {
            const [sourceGen, sessionId, frameType, workspaceId, revision] = JSON.parse(cacheKey) as [
              number,
              string,
              string,
              string | null,
              number,
            ];
            const current = homeSourceRevisions.get(JSON.stringify([sessionId, frameType]))?.revision;
            const session = sessions.get(sessionId);
            if (current !== revision || !session || (session.workspaceId ?? null) !== workspaceId) {
              throw new PoRefusal({ message: 'Home projection session changed.' });
            }
            const source = hub.selectedChannel(session, frameType)?.source;
            if (!source?.homeFor || sourceGenerationOf(source) !== sourceGen) {
              throw new PoRefusal({ message: 'Home projection source changed.' });
            }
            const parsed = parseHomeProjection(source.homeFor(scopeOf(session)));
            if (!parsed) throw new PoRefusal({ message: 'Invalid Home projection.' });
            return parsed;
          },
          catch: poBoundaryFailure,
        }),
      {
        capacity: 1024,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    ),
  );
  const homeCacheKeyOf = (session: HeadlessHubSession, frameType: string, source: object, revision: number): string =>
    JSON.stringify([sourceGenerationOf(source), session.id, frameType, session.workspaceId ?? null, revision]);
  const readHomeProjection: HeadlessHubState['readHomeProjection'] = async (session, frameType, source) => {
    if (!source.homeFor) return null;
    // Failed projectors have no indexed owner. Retry without caching until the next publish.
    const revision = homeSourceRevisions.get(JSON.stringify([session.id, frameType]))?.revision;
    if (revision === undefined || options.disableHomeProjectionCache === true) {
      return parseHomeProjection(source.homeFor(scopeOf(session)));
    }
    const exit = await Effect.runPromiseExit(
      Cache.get(homeProjectionCache, homeCacheKeyOf(session, frameType, source, revision)),
    );
    return Exit.isSuccess(exit) ? exit.value : null;
  };
  const readHomeProjectionSync: HeadlessHubState['readHomeProjectionSync'] = (session, frameType, source) => {
    if (!source.homeFor) return null;
    const parsed = parseHomeProjection(source.homeFor(scopeOf(session)));
    if (parsed && options.disableHomeProjectionCache !== true) {
      const revision = nextHomeSourceGeneration++;
      const key = JSON.stringify([session.id, frameType]);
      const cacheKey = homeCacheKeyOf(session, frameType, source, revision);
      forgetHomeSource(key);
      homeSourceRevisions.set(key, { revision, cacheKey });
      Effect.runSync(Cache.set(homeProjectionCache, cacheKey, parsed));
    }
    return parsed;
  };
  const forgetHomeSource = (key: string): void => {
    const previous = homeSourceRevisions.get(key);
    if (!previous) return;
    homeSourceRevisions.delete(key);
    Effect.runSync(Cache.invalidate(homeProjectionCache, previous.cacheKey));
  };
  const removeHomeProjection = (key: string): void => {
    forgetHomeSource(key);
    homeProjections.delete(key);
    for (const identity of homeProjectionCandidates.get(key) ?? []) {
      const candidates = homeCandidates.get(identity)!;
      candidates.delete(key);
      if (candidates.size === 0) homeCandidates.delete(identity);
    }
    homeProjectionCandidates.delete(key);
  };
  const indexHomeProjection = (
    key: string,
    frameType: string,
    session: HeadlessHubSession,
    projection: NonNullable<ReturnType<typeof parseHomeProjection>>,
  ): void => {
    // Preserve other signatures: a unique/competing shape transition must notify on the next publish.
    for (const identity of homeProjectionCandidates.get(key) ?? []) {
      const candidates = homeCandidates.get(identity)!;
      candidates.delete(key);
      if (candidates.size === 0) homeCandidates.delete(identity);
    }
    const identities = new Set(
      projection.entities.map((entity) => JSON.stringify([frameType, session.workspaceId, entity.id])),
    );
    homeProjectionCandidates.set(key, identities);
    for (const identity of identities) {
      const candidates = homeCandidates.get(identity) ?? new Set<string>();
      candidates.add(key);
      homeCandidates.set(identity, candidates);
    }
  };
  const queueHomeBump = (session: Pick<HeadlessHubSession, 'workspaceId'>): void => {
    pendingHomeTopics.add('host:home');
    if (session.workspaceId !== undefined) pendingHomeTopics.add(`workspace:${session.workspaceId}:home`);
    if (hub.homeBumpQueued) return;
    hub.homeBumpQueued = true;
    queueMicrotask(() => {
      hub.homeBumpQueued = false;
      const topics = [...pendingHomeTopics];
      pendingHomeTopics.clear();
      if (!hub.closed) for (const topic of topics) bumpRevision(topic);
    });
  };
  const receiptCacheKey = (recipientId: string, sessionId: string, eventKey: string) =>
    `${recipientId}\0${sessionId}\0${eventKey}`;
  const pruneNotificationReceipts = (now: number) => {
    for (const [key, receivedAt] of notificationReceipts) {
      if (now - receivedAt > NOTIFICATION_RECEIPT_TTL_MS) notificationReceipts.delete(key);
    }
    while (notificationReceipts.size > MAX_NOTIFICATION_RECEIPTS) {
      const oldest = notificationReceipts.keys().next().value;
      if (oldest === undefined) break;
      notificationReceipts.delete(oldest);
    }
  };

  const emit = (event: HeadlessHubEvent): void => {
    if (hub.closed) return;
    queuedEvents.push(event.kind === 'upsert' ? { ...event, session: present(event.session) } : event);
    if (hub.publishing) return;
    hub.publishing = true;
    try {
      for (let index = 0; index < queuedEvents.length; index += 1) deliver(listeners, queuedEvents[index]);
    } finally {
      queuedEvents.length = 0;
      hub.publishing = false;
    }
  };
  const sessionScopes = (): readonly PoHubSessionScope[] =>
    [...sessions.values()].map((session) => scopeOf(present(session)));
  const publish = (
    frameType: string,
    sessionId: string,
    payload: unknown,
    connectionId?: string,
    deviceId?: string,
    mediaRegistrationId?: string,
  ): void => {
    const session = sessions.get(sessionId);
    if (!session) return;
    const source = hub.selectedChannel(session, frameType)?.source;
    if (source?.homeFor) {
      const key = JSON.stringify([sessionId, frameType]);
      let projection: string;
      try {
        const home = readHomeProjectionSync(session, frameType, source);
        if (!home) throw new Error('Invalid Home projection.');
        indexHomeProjection(key, frameType, session, home);
        projection = JSON.stringify({
          coverage: home.coverage,
          entities: home.entities.map((entity) => {
            if (entity.kind !== 'running' && entity.kind !== 'queued' && entity.kind !== 'completed') return entity;
            const competing =
              (homeCandidates.get(JSON.stringify([frameType, session.workspaceId, entity.id]))?.size ?? 0) > 1;
            return {
              id: entity.id,
              kind: entity.kind,
              sessionId: entity.sessionId,
              relatedSessionIds: entity.relatedSessionIds,
              ...(competing ? { updatedAt: entity.updatedAt } : {}),
            };
          }),
        });
      } catch {
        // Home reads report a failing projector as partial; still let clients re-read it.
        projection = '';
        removeHomeProjection(key);
      }
      if (projection === '' || homeProjections.get(key) !== projection) {
        if (projection !== '') homeProjections.set(key, projection);
        queueHomeBump(session);
      }
    }
    emit({
      kind: 'channel',
      frameType,
      sessionId,
      payload,
      ...(connectionId === undefined ? {} : { connectionId }),
      ...(deviceId === undefined ? {} : { deviceId }),
      ...(mediaRegistrationId === undefined ? {} : { mediaRegistrationId }),
    });
  };
  return {
    deliver,
    readGitStatus,
    effectiveStatus,
    sessionPair,
    present,
    setSessionPendingApprovals,
    openGlobalScope,
    openWorkspaceScope,
    bumpRevision,
    removeHomeProjection,
    readHomeProjection,
    readHomeProjectionSync,
    indexHomeProjection,
    queueHomeBump,
    receiptCacheKey,
    pruneNotificationReceipts,
    emit,
    sessionScopes,
    publish,
  };
}
