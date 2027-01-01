import type {
  PoHubChannel,
  PoHubChannelHost,
  PoHubSessionReviveOptions,
  PoHubSessionScope,
} from '../exports/hubChannel';
import { COORDINATOR_SESSION_PROVENANCE } from '../exports/hubChannel';
import type { PoApiMount } from '../exports/packageApi';
import { labelledDormant, relayHubRevive, scopeOf } from './headlessHubHelpers';
import { createHubSession } from './headlessHubLifecycle';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHubSession, StartedChannel } from './headlessHubTypes';

export function createHubChannels(
  hub: HeadlessHubState,
): Pick<
  HeadlessHubState,
  | 'channelHost'
  | 'invalidateHomeSource'
  | 'startChannel'
  | 'releaseChannel'
  | 'acquireChannelInterest'
  | 'syncSessionChannelInterest'
  | 'clearSessionChannelInterest'
  | 'receiveMountedChannel'
> {
  const {
    belongs,
    canClose,
    channels,
    createInWorkspace,
    directEvents,
    hubAuthenticated,
    indexHomeProjection,
    launchLinks,
    mentionService,
    mountKey,
    options,
    ownedBy,
    publish,
    queueHomeBump,
    registerReservedWorktreeProvisioner,
    removeHomeProjection,
    reportChannelCleanupFailure,
    reservationsFor,
    resolveCreator,
    selectedChannel,
    selectedChannels,
    serves,
    sessionPair,
    sessionScopes,
    sessionShutdowns,
    sessions,
    workspaces,
  } = hub;
  const legacyInterest = new Map<string, number>();
  const typedInterest = new Map<string, Map<string, number>>();
  const activeViewers = new Map<string, StartedChannel>();
  const viewerKey = (sessionId: string, frameType: string): string => `${sessionId}\u0000${frameType}`;

  const notifyViewer = (started: StartedChannel, scope: PoHubSessionScope, active: boolean): void => {
    try {
      started.source.viewerChanged?.(scope, active);
    } catch (error) {
      reportChannelCleanupFailure(
        `Channel '${started.channel.frameType}' viewerChanged(${String(active)}) failed for '${scope.sessionId}': ${String(error)}`,
      );
    }
  };
  const syncChannelInterestFor = (session: HeadlessHubSession, frameType: string): void => {
    const key = viewerKey(session.id, frameType);
    const wanted =
      (legacyInterest.get(session.id) ?? 0) > 0 || (typedInterest.get(session.id)?.get(frameType) ?? 0) > 0;
    const current = wanted ? selectedChannel(session, frameType) : undefined;
    const previous = activeViewers.get(key);
    if (previous === current) return;
    const scope = scopeOf(session);
    if (previous !== undefined) {
      activeViewers.delete(key);
      notifyViewer(previous, scope, false);
    }
    if (current !== undefined) {
      activeViewers.set(key, current);
      notifyViewer(current, scope, true);
    }
  };

  const syncSessionChannelInterest = (session: HeadlessHubSession): void => {
    const types = new Set<string>(selectedChannels(session).map(({ channel }) => channel.frameType));
    const typed = typedInterest.get(session.id);
    if (typed) for (const type of typed.keys()) types.add(type);
    for (const frameType of types) syncChannelInterestFor(session, frameType);
  };

  const clearSessionChannelInterest = (session: HeadlessHubSession): void => {
    const prefix = `${session.id}\u0000`;
    const scope = scopeOf(session);
    for (const [key, started] of Array.from(activeViewers.entries())) {
      if (!key.startsWith(prefix)) continue;
      activeViewers.delete(key);
      notifyViewer(started, scope, false);
    }
  };

  const acquireChannelInterest = (sessionId: string, frameTypes?: readonly string[]): (() => void) => {
    const uniqueTypes = frameTypes === undefined ? undefined : [...new Set(frameTypes)];
    if (uniqueTypes === undefined) {
      legacyInterest.set(sessionId, (legacyInterest.get(sessionId) ?? 0) + 1);
    } else {
      let counts = typedInterest.get(sessionId);
      if (counts === undefined) {
        counts = new Map();
        typedInterest.set(sessionId, counts);
      }
      for (const frameType of uniqueTypes) counts.set(frameType, (counts.get(frameType) ?? 0) + 1);
    }
    const session = sessions.get(sessionId);
    if (session !== undefined) {
      if (uniqueTypes === undefined) syncSessionChannelInterest(session);
      else for (const frameType of uniqueTypes) syncChannelInterestFor(session, frameType);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (uniqueTypes === undefined) {
        const next = (legacyInterest.get(sessionId) ?? 1) - 1;
        if (next <= 0) legacyInterest.delete(sessionId);
        else legacyInterest.set(sessionId, next);
      } else {
        const counts = typedInterest.get(sessionId);
        if (counts !== undefined) {
          for (const frameType of uniqueTypes) {
            const next = (counts.get(frameType) ?? 1) - 1;
            if (next <= 0) counts.delete(frameType);
            else counts.set(frameType, next);
          }
          if (counts.size === 0) typedInterest.delete(sessionId);
        }
      }
      const liveSession = sessions.get(sessionId);
      if (liveSession !== undefined) {
        if (uniqueTypes === undefined) syncSessionChannelInterest(liveSession);
        else for (const frameType of uniqueTypes) syncChannelInterestFor(liveSession, frameType);
      }
    };
  };
  const mediaConnection: NonNullable<PoHubChannelHost['mediaConnection']> = (registration) => {
    const connection = hub.channelConnections
      .get(registration.hubConnectionId)
      ?.connection(registration.registrationId);
    const current = connection?.mediaRegistration;
    if (
      !current ||
      current.registrationId !== registration.registrationId ||
      current.registrationGeneration !== registration.registrationGeneration ||
      current.mediaConnectionId !== registration.mediaConnectionId ||
      current.verifiedPrincipal !== registration.verifiedPrincipal ||
      current.originHostId !== registration.originHostId ||
      current.logicalDeviceId !== registration.logicalDeviceId ||
      current.instanceId !== registration.instanceId
    )
      return undefined;
    return connection;
  };
  const channelHost = (frameType: string, mount: PoApiMount, owner?: string): PoHubChannelHost => ({
    homeDirectory: options.platform.homeDirectory,
    sessions: () =>
      sessionScopes().filter((scope) => {
        const session = sessions.get(scope.sessionId);
        return session !== undefined && serves(mount, frameType, session);
      }),
    sessionService: {
      reservations: reservationsFor(mount),
      // A package never names who started a session: the host records it from the caller or the parent, or
      // copies the recorded starter of a same-workspace session the package names as the owner.
      create: async ({ startedBy: _startedBy, startedByOf, ...request }) => {
        // Only the host opens a coordinator, through its own create path.
        if (request.sessionProvenance === COORDINATOR_SESSION_PROVENANCE)
          throw new Error('The coordinator provenance is reserved for the host.');
        if (request.requiredParentWorkspaceId !== undefined && mount.scope !== 'host')
          throw new Error('Only a host mount can require parent workspace placement.');
        if (startedByOf !== undefined && (mount.scope !== 'host' || request.workspaceId === undefined))
          throw new Error('Inheriting a session starter requires explicit workspace placement on a host mount.');
        if (request.workspaceId !== undefined) {
          if (mount.scope !== 'host') throw new Error('Explicit workspace placement requires a host mount.');
          const owner =
            startedByOf === undefined
              ? undefined
              : (sessions.get(startedByOf) ??
                options.dormantSessions?.().find((entry) => entry.sessionId === startedByOf));
          // An owner that is gone or in another workspace leaves the session unattributed, as before.
          const startedBy = owner?.workspaceId === request.workspaceId ? owner.startedBy : undefined;
          const created = await createInWorkspace({
            ...request,
            workspaceId: request.workspaceId,
            ...(startedBy === undefined ? {} : { startedBy }),
          });
          // The owner may message the session placed for it. A launch link grants no lifecycle authority.
          if (startedByOf !== undefined && owner?.workspaceId === request.workspaceId)
            launchLinks.add(sessionPair(startedByOf, created.sessionId));
          return created;
        }
        // A workspace package may start a top-level session, placed in its own workspace.
        if (mount.scope === 'workspace' && request.parentSessionId === undefined) {
          if (request.reservationId !== undefined) throw new Error('A reserved session requires its owning parent.');
          return createHubSession(options, request, {
            workspaceId: mount.workspaceId,
          });
        }
        if (mount.scope !== 'host') {
          const parent = request.parentSessionId === undefined ? undefined : sessions.get(request.parentSessionId);
          if (!parent || !belongs(mount, parent)) throw new Error('Parent session is outside this mount.');
        }
        return hub.sessionService.create(request);
      },
      close: async (id) => {
        const session = sessions.get(id);
        if (session === undefined) {
          hub.assertSessionCleanup(id, mount);
          const shutdown = sessionShutdowns.get(id);
          if (shutdown !== undefined) {
            if (!canClose(mount, shutdown.session)) throw new Error('Session is outside this mount.');
            await shutdown.join();
          }
          return;
        }
        if (!canClose(mount, session)) throw new Error('Session is outside this mount.');
        await hub.sessionService.close(id);
      },
      isLive: (id) => hub.sessionService.isLive(id),
      ...(mount.scope === 'host'
        ? {
            scopes: sessionScopes,
            resolveCreator,
            homeWorkspaceId: hub.sessionService.homeWorkspaceId?.bind(hub.sessionService),
            prompt: hub.sessionService.prompt?.bind(hub.sessionService),
            steer: hub.sessionService.steer?.bind(hub.sessionService),
            submitScoped: hub.sessionService.submitScoped?.bind(hub.sessionService),
            readExecutionState: hub.sessionService.readExecutionState?.bind(hub.sessionService),
            release: hub.sessionService.release?.bind(hub.sessionService),
          }
        : {}),
      ...(mount.scope === 'host' && options.dormantSessions && options.reviveSession
        ? {
            dormant: () => labelledDormant(options.dormantSessions!(), hub.identities),
            onSessionsReady: options.onSessionsReady,
            onSessionAvailable: options.onSessionAvailable,
            revive: (id: string, reviveOptions?: PoHubSessionReviveOptions) =>
              relayHubRevive(id, reviveOptions, options.reviveSession!, async () => {
                await sessionShutdowns.get(id)?.join();
                hub.assertSessionCleanup(id);
              }),
          }
        : {}),
      ...(mount.scope === 'host' && options.directoryReady ? { directoryReady: options.directoryReady } : {}),
      ...(mount.scope === 'host' && options.removedSessions ? { removed: options.removedSessions } : {}),
      registerReservedWorktreeProvisioner: (provisioner) => registerReservedWorktreeProvisioner(mount, provisioner),
      canCommunicate: (sourceId, targetId) => {
        const source = sessions.get(sourceId);
        return (
          source !== undefined &&
          belongs(mount, source) &&
          hub.sessionService.canCommunicate?.(sourceId, targetId) === true
        );
      },
      mentions: {
        list: (owner) => (ownedBy(mount, owner) ? mentionService.list(owner) : { active: [], expired: [] }),
        expire: (owner) => {
          if (ownedBy(mount, owner)) mentionService.expire(owner);
        },
        restore: (owner, target) => ownedBy(mount, owner) && mentionService.restore(owner, target),
      },
    },
    ...(mount.scope === 'host' && options.admitWorkspace ? { admitWorkspace: options.admitWorkspace } : {}),
    ...(mount.scope === 'host' ? { workspaces: () => [...workspaces.values()] } : {}),
    directEvents: {
      publish: (type, id, payload, publishOptions) => {
        const session = sessions.get(id);
        if (session && serves(mount, frameType, session)) directEvents.publish(type, id, payload, publishOptions);
      },
      subscribe: (type, id, listener, subscriptionOptions) => {
        const session = sessions.get(id);
        return session && serves(mount, frameType, session)
          ? directEvents.subscribe(type, id, listener, subscriptionOptions)
          : () => undefined;
      },
      close: () => undefined,
    },
    publish: (sessionId, payload, clientFilter) => {
      const session = sessions.get(sessionId);
      if (session && serves(mount, frameType, session))
        publish(frameType, sessionId, payload, undefined, clientFilter?.deviceId);
    },
    mediaConnection,
    publishToConnection: (connectionId, sessionId, payload, registration) => {
      if (
        hub.closed ||
        !hub.channelConnections.get(connectionId)?.subscribed(sessionId, frameType, registration?.registrationId)
      )
        return false;
      if (
        registration &&
        (registration.hubConnectionId !== connectionId || !mediaConnection(registration)?.canInteract?.(sessionId))
      )
        return false;
      const session = sessions.get(sessionId);
      if (connectionId === '' || !session || !serves(mount, frameType, session)) return false;
      publish(frameType, sessionId, payload, connectionId, undefined, registration?.registrationId);
      return true;
    },
    requestSessionApi: async (scope, request) => {
      const session = sessions.get(scope.sessionId);
      if (!session || !belongs(mount, session)) return Response.json({ error: 'Session not found.' }, { status: 404 });
      if (options.requestSessionApi === undefined)
        return Response.json({ error: 'Session API unavailable.' }, { status: 404 });
      return options.requestSessionApi(scope, hubAuthenticated(request));
    },
    ...(options.computerUse === undefined
      ? {}
      : {
          computerUse: {
            ...(frameType === 'computer_use_state' &&
            owner === '@agimon-ai/po-computer-use' &&
            options.computerUse.stopGrant
              ? {
                  get revocationFailure() {
                    return options.computerUse!.revocationFailure;
                  },
                  pendingRevocation(sessionId: string) {
                    const session = sessions.get(sessionId);
                    if (session && serves(mount, frameType, session))
                      return options.computerUse!.pendingRevocation?.(sessionId);
                    return undefined;
                  },
                  async stopGrant(target) {
                    const session = sessions.get(target.sessionId);
                    if (!session || !belongs(mount, session)) return false;
                    return (await options.computerUse!.stopGrant?.({ ...target })) === true;
                  },
                  async verifyRevoked(target) {
                    const session = sessions.get(target.sessionId);
                    if (!session || !belongs(mount, session)) return false;
                    return (await options.computerUse!.verifyRevoked?.({ ...target })) === true;
                  },
                }
              : {}),
            get available() {
              return options.computerUse!.available;
            },
            get policy() {
              return options.computerUse!.policy;
            },
            request(scope, request) {
              const session = sessions.get(scope.sessionId);
              if (!session || !belongs(mount, session)) throw new Error('Computer-use session is outside this mount.');
              return options.computerUse!.request(scopeOf(session), request);
            },
          },
        }),
    onNotice: (message) => options.onNotice?.(message),
  });

  const invalidateHomeSource = (session: HeadlessHubSession, frameType: string): void => {
    const key = JSON.stringify([session.id, frameType]);
    removeHomeProjection(key);
    const source = selectedChannel(session, frameType)?.source;
    if (source?.homeFor) {
      try {
        const projection = hub.readHomeProjectionSync(session, frameType, source);
        if (projection) indexHomeProjection(key, frameType, session, projection);
      } catch (error) {
        reportChannelCleanupFailure(`Home projector '${frameType}' failed for '${session.id}': ${String(error)}`);
      }
    }
    queueHomeBump(session);
  };

  // A same-package replacement keeps the generation it displaced, so releasing the newer one first restores it.
  const superseded = new Map<StartedChannel, StartedChannel>();
  // Started channels not yet released, so a second release of one registration never closes its source twice.
  const live = new WeakSet<StartedChannel>();

  const startChannel = (channel: PoHubChannel, mount: PoApiMount, owner?: string): StartedChannel | undefined => {
    const key = `${mountKey(mount)}:${channel.frameType}`;
    const existing = channels.get(key);
    if (existing !== undefined && (owner === undefined || existing.owner !== owner)) {
      options.onNotice?.(`hub channel '${channel.frameType}' is already registered`);
      return undefined;
    }
    try {
      const displaced = new Map<string, StartedChannel>();
      for (const session of sessions.values()) {
        if (!belongs(mount, session)) continue;
        const previous = selectedChannel(session, channel.frameType);
        if (previous !== undefined) displaced.set(session.id, previous);
      }
      const source = channel.start(channelHost(channel.frameType, mount, owner));
      const started: StartedChannel = { channel, source, mount, ...(owner === undefined ? {} : { owner }) };
      // The next generation of the same package takes over in place: sessions and viewers move to it below.
      if (existing !== undefined) superseded.set(started, existing);
      live.add(started);
      channels.set(key, started);
      for (const session of sessions.values()) {
        if (selectedChannel(session, channel.frameType) !== started) continue;
        invalidateHomeSource(session, channel.frameType);
        try {
          const previous = displaced.get(session.id);
          if (previous !== undefined) {
            const key = viewerKey(session.id, channel.frameType);
            if (activeViewers.get(key) === previous) {
              activeViewers.delete(key);
              notifyViewer(previous, scopeOf(session), false);
            }
            previous.source.sessionRemoved?.(session.id);
          }
          source.sessionAdded?.(scopeOf(session));
          syncChannelInterestFor(session, channel.frameType);
        } finally {
          invalidateHomeSource(session, channel.frameType);
        }
      }
      return started;
    } catch (error) {
      options.onNotice?.(`hub channel '${channel.frameType}' failed (${String(error)})`);
      return undefined;
    }
  };

  const releaseChannel = (channel: PoHubChannel, started: StartedChannel): void => {
    const key = `${mountKey(started.mount)}:${channel.frameType}`;
    if (!live.delete(started)) return;
    const older = superseded.get(started);
    superseded.delete(started);
    if (channels.get(key) !== started) {
      // Not current and never replaced: the hub already closed it with its table.
      if (![...superseded.values()].includes(started)) return;
      // A generation a newer one replaced serves no session any more; relink the chain and close it quietly.
      for (const [newer, displaced] of superseded)
        if (displaced === started) {
          if (older === undefined) superseded.delete(newer);
          else superseded.set(newer, older);
        }
      try {
        started.source.close();
      } catch (error) {
        reportChannelCleanupFailure(`Superseded channel '${channel.frameType}' did not close: ${String(error)}`);
      }
      return;
    }
    const served = [...sessions.values()].filter((session) => selectedChannel(session, channel.frameType) === started);
    // The newest generation ended before the one it replaced: that one serves again.
    if (older !== undefined) channels.set(key, older);
    else channels.delete(key);
    for (const session of served) {
      const key = viewerKey(session.id, channel.frameType);
      if (activeViewers.get(key) === started) {
        activeViewers.delete(key);
        notifyViewer(started, scopeOf(session), false);
      }
      invalidateHomeSource(session, channel.frameType);
    }
    started.source.close();
    for (const session of served) {
      try {
        selectedChannel(session, channel.frameType)?.source.sessionAdded?.(scopeOf(session));
        syncChannelInterestFor(session, channel.frameType);
      } finally {
        invalidateHomeSource(session, channel.frameType);
      }
    }
  };

  const receiveMountedChannel = (
    mount: PoApiMount,
    sessionId: string,
    frameType: string,
    payload: unknown,
    connectionId: string,
  ): boolean => {
    if (!connectionId) return false;
    const session = sessions.get(sessionId);
    if (!session || !belongs(mount, session)) return false;
    // The narrowest channel serving the session is the only one allowed to publish its replies.
    const started = selectedChannel(session, frameType);
    if (!started?.channel.receive) return false;
    started.channel.receive(scopeOf(session), payload, { connectionId });
    return true;
  };
  return {
    channelHost,
    invalidateHomeSource,
    startChannel,
    releaseChannel,
    acquireChannelInterest,
    syncSessionChannelInterest,
    clearSessionChannelInterest,
    receiveMountedChannel,
  };
}
