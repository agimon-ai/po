import { Effect, Exit } from 'effect';

import { SessionStartupFailure } from '../dataTypes/headlessHubApiScopeErrors';
import type { PoHubChannelConnection } from '../exports/hubChannel';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import { PO_SESSION_LIFECYCLE_CONTRACT } from '../schemas/sessionLifecycle';
import { normalizeSessionGroupName } from '../schemas/sessionProtocol';
import { singleFailure } from '../services/effectBoundary';
import { withValidatedTraceHeaders } from '../services/traceContext';
import type { HeadlessSessionHost } from '../systems/main/types/headlessSessionHost';
import { profileConfigOf, refreshDormantProfiles } from './headlessHubDormantProfile';
import { scopeOf, storedAssistant, storedGroups, storedHistory, storedMentions } from './headlessHubHelpers';
import { createHubPermits } from './headlessHubPermits';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHub, HeadlessHubSession } from './headlessHubTypes';
export function createHubApiScopes(
  hub: HeadlessHubState,
): Pick<
  HeadlessHub,
  | 'serveScope'
  | 'installPackages'
  | 'uninstallPackages'
  | 'sessionParentScope'
  | 'workspaces'
  | 'compositionRevisions'
  | 'revisions'
  | 'bumpRevision'
  | 'touchCompositions'
  | 'refreshSessionCompositions'
  | 'refreshSessionProfiles'
  | 'appliedProfileState'
  | 'markAppliedProfilePersisted'
  | 'registerWorkspaces'
  | 'registerWorkspace'
  | 'admitWorkspace'
  | 'removeWorkspace'
  | 'unloadWorkspaceScope'
  | 'requestApi'
  | 'apiOperation'
  | 'publicApi'
  | 'pluginRegistry'
  | 'invokePlugin'
  | 'promoteCreation'
  | 'withCreationPermit'
  | 'withWatcherPermit'
  | 'create'
  | 'closeSession'
  | 'requestSessionApi'
  | 'registerChannel'
  | 'channelTypes'
  | 'channelFrames'
  | 'channelFrameFor'
  | 'acquireChannelInterest'
  | 'childThread'
  | 'watchChildThread'
  | 'appliedProfile'
  | 'receiveChannel'
  | 'close'
> {
  const {
    bumpRevision,
    channels,
    closeSession,
    communicationEndpoints,
    compositionRefreshers,
    compositionRevisions,
    emit,
    installPackages,
    lifecycle,
    mentions,
    mountKey,
    openGlobalScope,
    openWorkspaceScope,
    options,
    pendingCreates,
    pluginRegistry,
    profileRefreshers,
    queueHomeBump,
    register,
    releaseChannel,
    reportChannelCleanupFailure,
    revisions,
    scopeHosts,
    selectedChannels,
    serveScope,
    sessionShutdowns,
    sessions,
    shutdownHub,
    startChannel,
    uninstallPackages,
    unregisterSession,
    workspaceScopes,
    workspaces,
  } = hub;
  const { disposal, promote, withCreationPermit, withWatcherPermit } = createHubPermits(lifecycle);
  const detachWorkspaceScope = (id: string) => {
    const key = mountKey({ scope: 'workspace', workspaceId: id });
    const [served, scope] = [scopeHosts.get(key), workspaceScopes.get(id)];
    scopeHosts.delete(key);
    workspaceScopes.delete(id);
    return { key, served, scope };
  };
  const disposeDetached = async ({ scope, served }: ReturnType<typeof detachWorkspaceScope>) => {
    try {
      await (await scope)?.dispose();
    } finally {
      served?.host.dispose();
    }
  };
  return {
    promoteCreation: promote,
    withCreationPermit,
    withWatcherPermit,
    serveScope,
    installPackages,
    uninstallPackages,
    sessionParentScope: (workspaceId) => {
      if (hub.closed) return Promise.reject(new Error('The headless hub is closed.'));
      return workspaceId === undefined ? openGlobalScope() : openWorkspaceScope(workspaceId);
    },
    workspaces: () => [...workspaces.values()],
    compositionRevisions: () => Object.fromEntries(compositionRevisions),
    revisions: () => Object.fromEntries(revisions),
    bumpRevision,
    touchCompositions(mounts) {
      if (mounts.length === 0) return;
      for (const key of mounts.map(mountKey)) compositionRevisions.set(key, (compositionRevisions.get(key) ?? 0) + 1);
      emit({ kind: 'compositions' });
    },
    refreshSessionCompositions() {
      for (const refresh of compositionRefreshers.values()) refresh();
    },
    refreshSessionProfiles() {
      hub.refreshEpoch += 1;
      if (hub.closed) return Promise.resolve();
      if (hub.activeProfileRefresh !== undefined) {
        hub.profileRefreshPending = true;
        return hub.activeProfileRefresh;
      }
      // Publish the shared promise before any resolver can re-enter. Clear it in the
      // same turn as the final dirty check so no trailing revision can be stranded.
      hub.activeProfileRefresh = Promise.resolve().then(async () => {
        try {
          do {
            hub.profileRefreshPending = false;
            const passEpoch = hub.refreshEpoch;
            const passCache = new Map<string, unknown>();
            const remaining = [...profileRefreshers.values()].values();
            const worker = async () => {
              for (const run of remaining) {
                if (hub.closed) return;
                try {
                  await withWatcherPermit(() => run(passEpoch, passCache));
                } catch (error) {
                  if (!hub.closed) reportChannelCleanupFailure(`session profile refresh failed (${String(error)})`);
                }
              }
            };
            await Promise.all([
              ...Array.from({ length: 4 }, worker),
              ...refreshDormantProfiles(hub, passEpoch, passCache),
            ]);
          } while (hub.profileRefreshPending && !hub.closed);
        } finally {
          hub.activeProfileRefresh = undefined;
        }
      });
      return hub.activeProfileRefresh;
    },
    appliedProfileState(sessionId) {
      const record = communicationEndpoints.get(sessionId);
      const appliedProfile = record?.profile?.identity;
      return {
        ...(appliedProfile === undefined ? {} : { appliedProfile: { ...appliedProfile } }),
        explicitClear: appliedProfile === undefined && record?.pendingExplicitClear === true,
      };
    },
    markAppliedProfilePersisted(sessionId, identity) {
      const record = communicationEndpoints.get(sessionId);
      if (record === undefined) return;
      record.hasPersistedIdentity = true;
      record.lastPersistedIdentity = identity === undefined ? undefined : { ...identity };
      if (identity === undefined) record.pendingExplicitClear = false;
    },
    registerWorkspaces(entries) {
      for (const workspace of entries) workspaces.set(workspace.id, workspace);
      for (const workspace of entries) {
        queueHomeBump({ workspaceId: workspace.id });
        emit({ kind: 'workspace_upsert', workspace });
      }
    },
    registerWorkspace(workspace) {
      workspaces.set(workspace.id, workspace);
      queueHomeBump({ workspaceId: workspace.id });
      emit({ kind: 'workspace_upsert', workspace });
    },
    admitWorkspace: async (request) => {
      if (!options.admitWorkspace) throw new Error('Workspace admission is unavailable.');
      return options.admitWorkspace(request);
    },
    async removeWorkspace(id) {
      if ([...sessions.values()].some((session) => session.workspaceId === id))
        throw new Error('Workspace still has live sessions.');
      const detached = detachWorkspaceScope(id);
      if (workspaces.has(id)) {
        await options.onWorkspaceRemoved?.(id);
        workspaces.delete(id);
        compositionRevisions.delete(detached.key);
        for (const topic of revisions.keys()) if (topic.startsWith(`workspace:${id}:`)) revisions.delete(topic);
        queueHomeBump({ workspaceId: id });
        emit({ kind: 'workspace_removed', workspaceId: id });
      }
      await disposeDetached(detached);
    },
    async unloadWorkspaceScope(id) {
      await disposeDetached(detachWorkspaceScope(id));
    },
    async requestApi(mount, basePath, request, transport) {
      if (hub.closed) return Response.json({ error: 'Server is closed.' }, { status: 503 });
      if (mount.scope === 'session') {
        const session = sessions.get(mount.sessionId);
        if (!session || !options.requestSessionApi)
          return Response.json({ error: 'Session not found.' }, { status: 404 });
        const url = new URL(request.url);
        return options.requestSessionApi(scopeOf(session), {
          basePath,
          resolveMediaRegistration: transport?.resolveMediaRegistration,
          path: `${url.pathname}${url.search}`,
          method: request.method,
          headers: withValidatedTraceHeaders(request.headers),
          signal: request.signal,
          body: request.body === null ? undefined : new Uint8Array(await request.arrayBuffer()),
        });
      }
      // The served level's own API, else the nearest level above it that serves one.
      const handler =
        scopeHosts.get(mountKey(mount))?.scope.apiHandler(basePath) ??
        (mount.scope === 'workspace' && !scopeHosts.has(mountKey(mount))
          ? options.unservedWorkspaceApi?.(mount.workspaceId, basePath)
          : undefined);
      if (!handler)
        return Response.json({ error: `API '${basePath}' is not mounted in ${mountKey(mount)}.` }, { status: 404 });
      // A caller's own trace state and baggage never cross into another package's handler.
      const incoming = new Request(request, {
        headers: withValidatedTraceHeaders(request.headers),
        duplex: 'half',
      } as RequestInit);
      // Direct scope APIs preserve the handler's rejection, including non-Error values.
      return handler.fetch(incoming, undefined, transport);
    },
    apiOperation(mount, basePath, method, path) {
      return scopeHosts.get(mountKey(mount))?.scope.apiOperation(basePath, method, path);
    },
    publicApi(basePath) {
      const served = hub.closed ? undefined : scopeHosts.get(mountKey({ scope: 'host' }));
      const routes = served?.host.publicRoutesFor(basePath);
      const handler = served?.host.handlerFor(basePath);
      return routes === undefined || handler === undefined ? undefined : { routes, handler };
    },
    pluginRegistry,
    invokePlugin: (call, direction, caller) => pluginRegistry.invoke(call, direction, caller),
    async create(sessionOptions, joinedAttempt, assertCommit) {
      const { reconcileGroups, reconcileAssistant, restoredCreatedAt, ...hostOptions } = sessionOptions;
      const id = hostOptions.sessionId;
      if (hub.closed) throw new Error('The headless hub is closed.');
      if (sessions.has(id)) throw new Error(`Session '${id}' is already registered.`);
      if (sessionShutdowns.get(id)?.pending) throw new Error(`Session '${id}' is still shutting down.`);
      if (pendingCreates.has(id)) throw new Error(`Session '${id}' is already opening.`);
      const preserveDormantOnFailure =
        sessionOptions.resume === true ||
        options.dormantSessions?.().some((session) => session.sessionId === id) === true;
      const attempt = lifecycle.begin(
        id,
        joinedAttempt === undefined && sessionOptions.resume ? 'wake' : 'create',
        joinedAttempt,
      );
      const startupSignal =
        sessionOptions.startupSignal === undefined
          ? attempt.signal
          : AbortSignal.any([attempt.signal, sessionOptions.startupSignal]);
      const creation = Promise.resolve().then(async () => {
        let host: HeadlessSessionHost | undefined;
        const start = async (): Promise<HeadlessHubSession> => {
          startupSignal.throwIfAborted();
          host = await options.manager.create({
            ...hostOptions,
            startupSignal,
            assertStartupCurrent: () => {
              startupSignal.throwIfAborted();
              if (hub.closed || lifecycle.opening(id)?.id !== attempt.id)
                throw new Error('Session startup superseded.');
              hostOptions.assertStartupCurrent?.();
              assertCommit?.();
            },
            admitStartup: async () => {
              await lifecycle.runGates(attempt, startupSignal);
              startupSignal.throwIfAborted();
              // Gates admit startup only. Registration publishes ready after activation and reconciliation.
            },
            bindSessionLifecycle: async (scope) => {
              const view = lifecycle.sessionView(attempt, (dispose) => scope.own(dispose));
              await scope.bind(PO_SESSION_LIFECYCLE_CONTRACT, view);
            },
          });
          const history = await storedHistory(host, options.onNotice);
          let groups = await storedGroups(host, options.onNotice);
          if (reconcileGroups !== undefined) {
            const desired = [
              ...new Set(reconcileGroups.map(normalizeSessionGroupName).filter((group) => group !== '')),
            ];
            if (desired.length !== groups.length || desired.some((group, index) => groups[index] !== group)) {
              await host.runtime.setGroups(desired);
              groups = desired;
            }
          }
          const assistantState = await storedAssistant(host, options.onNotice, reconcileAssistant, startupSignal);
          const savedMentions = await storedMentions(host, options.onNotice);
          const { parentSessionId, sessionProvenance, workflowStep } = sessionOptions;
          const session: HeadlessHubSession = {
            id: sessionOptions.sessionId,
            workspaceId: sessionOptions.workspaceId,
            webComposition: sessionOptions.webComposition,
            nativeComposition: sessionOptions.nativeComposition,
            name: sessionOptions.sessionName,
            cwd: sessionOptions.cwd,
            createdAt: restoredCreatedAt ?? new Date().toISOString(),
            ...(parentSessionId === undefined ? {} : { parentSessionId }),
            ...(sessionProvenance === undefined ? {} : { sessionProvenance }),
            ...(workflowStep === undefined ? {} : { workflowStep }),
            ...(sessionOptions.interaction === undefined ? {} : { interaction: sessionOptions.interaction }),
            ...(sessionOptions.startedBy === undefined ? {} : { startedBy: sessionOptions.startedBy }),
            ...profileConfigOf(sessionOptions),
            environment: sessionOptions.environment,
            ...history,
            groups,
            ...assistantState,
            host,
          };
          if (hub.closed) throw new Error('The headless hub is closed.');
          startupSignal.throwIfAborted();
          assertCommit?.();
          // A session kept dormant in this server still holds its mentions here, which a failed save may not have.
          if (!mentions.has(id))
            mentions.set(id, {
              active: new Set(savedMentions.active),
              expired: new Set(savedMentions.expired.filter((target) => !savedMentions.active.includes(target))),
            });
          register(session, attempt);
          // A synchronous publication callback can itself request close.
          startupSignal.throwIfAborted();
          return session;
        };
        // Join startup before rolling back: a non-cooperative manager may still hand us a host.
        const result = await runPoBoundaryPromise(
          Effect.tryPromise({
            try: () =>
              withCreationPermit(
                attempt,
                hostOptions.workspaceId ?? hostOptions.cwd,
                hostOptions.parentSessionId,
                startupSignal,
                start,
              ),
            catch: (cause) => new SessionStartupFailure({ cause }),
          }).pipe(Effect.exit),
        );
        if (Exit.isFailure(result)) {
          const failure = singleFailure(result.cause)?.error;
          const cause =
            failure instanceof SessionStartupFailure
              ? failure.cause
              : new Error('Session startup failed.', { cause: result.cause });
          const timedOut = lifecycle.classify(startupSignal.reason).reason === 'recovery_timeout';
          const error = timedOut ? startupSignal.reason : cause;
          const failures = [error];
          if (host !== undefined && sessions.get(id)?.host === host) {
            try {
              unregisterSession(id);
            } catch (cleanupError) {
              failures.push(cleanupError);
            }
          }
          if (host !== undefined) {
            try {
              const stopping = sessionShutdowns.get(id);
              if (stopping !== undefined) await stopping.join();
              else {
                const cleanup = preserveDormantOnFailure
                  ? options.manager.closeSession(id, { keepDormant: true })
                  : options.manager.closeSession(id);
                await (options.waitForSessionShutdown?.(id, cleanup) ?? cleanup);
              }
            } catch (closeError) {
              lifecycle.transition(id, attempt.id, 'failed', 'startup_cleanup_failed');
              throw new AggregateError([...failures, closeError], `Session '${id}' startup and cleanup failed.`);
            }
          }
          lifecycle.fail(id, attempt.id, error, {
            cancelled: failure instanceof SessionStartupFailure && startupSignal.aborted && !timedOut,
            recorded: preserveDormantOnFailure,
          });
          if (failures.length > 1) {
            throw new AggregateError(failures, `Session '${id}' startup and cleanup failed.`);
          }
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
        return result.value;
      });
      pendingCreates.set(id, creation);
      try {
        return await creation;
      } finally {
        pendingCreates.delete(id);
      }
    },
    closeSession,
    async requestSessionApi(scope, request) {
      if (hub.closed || !sessions.has(scope.sessionId))
        return Response.json({ error: 'Session not found.' }, { status: 404 });
      if (options.requestSessionApi === undefined)
        return Response.json({ error: 'Session API unavailable.' }, { status: 404 });
      // Only channel-owned calls through hubAuthenticated may carry a voice decision capability.
      return options.requestSessionApi(scope, { ...request, voiceAuthority: undefined });
    },
    registerChannel(channel, mount = { scope: 'host' }) {
      const started = startChannel(channel, mount);
      if (started === undefined) return () => undefined;
      return () => releaseChannel(channel, started);
    },
    channelTypes: () => [...new Set([...channels.values()].map(({ channel }) => channel.frameType))],
    channelFrames(sessionId, connection, frameTypes) {
      const session = sessions.get(sessionId);
      if (session === undefined) return [];
      const scope = scopeOf(session);
      const frames: Array<{
        type: string;
        sessionId: string;
        payload: unknown;
      }> = [];
      for (const { channel, source } of selectedChannels(session)) {
        if (channel.deliveryMode === 'targeted_ephemeral') continue;
        const type = channel.frameType;
        if (frameTypes !== undefined && !frameTypes.has(type)) continue;
        const payload = source.payloadFor(scope, connection);
        if (payload !== undefined) frames.push({ type, sessionId, payload });
      }
      return frames;
    },
    acquireChannelInterest: hub.acquireChannelInterest,
    channelFrameFor(sessionId, frameType, connection) {
      const session = sessions.get(sessionId);
      if (session === undefined) return undefined;
      const started = selectedChannels(session).find(({ channel }) => channel.frameType === frameType);
      if (started === undefined) return undefined;
      return {
        ...(started.channel.deliveryMode ? { deliveryMode: started.channel.deliveryMode } : {}),
        perConnection: started.channel.perConnection === true,
        payload: started.source.payloadFor(scopeOf(session), connection),
      };
    },
    childThread: (sessionId, threadId) => sessions.get(sessionId)?.host.childThread?.(threadId),
    watchChildThread: (sessionId, threadId, ready) => sessions.get(sessionId)?.host.watchChildThread?.(threadId, ready),
    appliedProfile: (sessionId) => communicationEndpoints.get(sessionId)?.profile?.identity,
    receiveChannel(
      sessionId,
      frameType,
      payload,
      connectionId,
      desktopAuthorized = false,
      computerUseAuthorized = false,
      client,
      hostOwnerVerified = false,
      interactiveChannel,
      mediaRegistration,
    ) {
      if (connectionId === '') return;
      const session = sessions.get(sessionId);
      const started = session && selectedChannels(session).find(({ channel }) => channel.frameType === frameType);
      if (session === undefined || started === undefined) return;
      started.channel.receive?.(scopeOf(session), payload, {
        connectionId,
        ...(desktopAuthorized ? { desktopAuthorized: true } : {}),
        ...(computerUseAuthorized ? { computerUseAuthorized: true } : {}),
        client,
        hostOwnerVerified,
        interactiveChannel,
        ...(started.channel.deliveryMode === 'targeted_ephemeral' && mediaRegistration?.hubConnectionId === connectionId
          ? { mediaRegistration }
          : {}),
      } satisfies PoHubChannelConnection);
    },
    close() {
      disposal.abort();
      hub.closing ??= shutdownHub();
      return hub.closing;
    },
  };
}
