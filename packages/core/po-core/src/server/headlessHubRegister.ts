import { profileOwnerKey } from '../schemas/profileIdentity';
import type { PoSessionLifecycleAttempt } from '../services/sessionLifecycle/type';
import { scopeOf } from './headlessHubHelpers';
import { createHubRegisterFrames } from './headlessHubRegisterFrames';
import { createHubRegisterProfile } from './headlessHubRegisterProfile';
import type { HeadlessHubRegisterState } from './headlessHubRegisterState';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHubSession } from './headlessHubTypes';

export function createHubRegister(hub: HeadlessHubState): Pick<HeadlessHubState, 'register'> {
  const {
    announceCommunicationReady,
    appliedOwnerKeys,
    closeSession,
    communicationEndpoints,
    compositionRefreshers,
    emit,
    invalidateHomeSource,
    lifecycle,
    options,
    peerProfileRebinders,
    presentationCleanups,
    profileRefreshers,
    queueHomeBump,
    reportChannelCleanupFailure,
    selectedChannels,
    sessionCleanups,
    sessionShutdowns,
    sessions,
    subscriptions,
    workspaces,
  } = hub;
  const register = (
    session: HeadlessHubSession,
    attempt: PoSessionLifecycleAttempt,
    publishCompositions?: () => Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>,
  ): void => {
    if (hub.closed) throw new Error('The headless hub is closed.');
    if (sessions.has(session.id)) throw new Error(`Session '${session.id}' is already registered.`);
    if (sessionShutdowns.get(session.id)?.pending) throw new Error(`Session '${session.id}' is still shutting down.`);
    const reg = { session, attempt, publishCompositions } as HeadlessHubRegisterState;
    reg.current = {
      ...session,
      updatedAt: session.updatedAt ?? session.createdAt,
      phase: session.phase ?? 'idle',
      phaseSince: session.phaseSince ?? session.createdAt,
      pendingMessageCount: session.pendingMessageCount ?? 0,
      everPrompted: session.everPrompted ?? false,
      awaitingInput: session.awaitingInput ?? false,
    };
    const persistMetadata = options.onSessionMetadataChanged;
    if (persistMetadata) {
      session.host.runtime.bindMetadataWriter(async (change) => {
        if (hub.closed || sessions.get(session.id)?.host !== session.host || sessionShutdowns.get(session.id)?.pending)
          throw new Error('Session is no longer active.');
        await persistMetadata(session.id, change);
      });
    }
    sessions.set(session.id, reg.current);
    announceCommunicationReady(session.id);
    // A sandboxed workspace's checkout belongs to its sandbox: the host runs no git there and reads no profile from it.
    const sandboxed = session.workspaceId !== undefined && workspaces.get(session.workspaceId)?.sandbox !== undefined;
    // Branch changes happen inside runs, so the status is read at start and after each settle.
    const gitShell = sandboxed ? undefined : options.platform.env(session.cwd);
    Object.assign(reg, { sandboxed, gitShell });
    Object.assign(reg, createHubRegisterFrames(hub, reg));
    Object.assign(reg, createHubRegisterProfile(hub, reg));
    peerProfileRebinders.set(session.id, (nextIdentity, persistClear) => {
      if (hub.closed || sessions.get(session.id)?.host !== session.host) return;
      if (nextIdentity === undefined) {
        if (!persistClear) return;
        reg.appliedOwnerKey = undefined;
        appliedOwnerKeys.set(session.id, undefined);
        return;
      }
      if (nextIdentity.name !== reg.selectedProfileName) return;
      reg.appliedOwnerKey = profileOwnerKey(nextIdentity);
      appliedOwnerKeys.set(session.id, reg.appliedOwnerKey);
      const result = reg.runProfileResolution(nextIdentity.name, 'authoritative-rebind', nextIdentity, {
        emitOnAsync: true,
      });
      if (result === true) {
        sessions.set(session.id, reg.current);
        if (reg.registered) emit({ kind: 'upsert', session: reg.current });
      }
    });

    profileRefreshers.set(session.id, async (passEpoch, passCache) => {
      if (hub.closed || sessions.get(session.id)?.host !== session.host || sandboxed) return;
      const profileName = reg.selectedProfileName;
      if (profileName === undefined) return;
      const peerIdentity = communicationEndpoints.get(session.id)?.profile?.identity;
      const applied = peerIdentity !== undefined && peerIdentity.name === profileName ? peerIdentity : undefined;
      const result = reg.runProfileResolution(profileName, 'refresh', applied, {
        passEpoch,
        passCache,
        emitOnAsync: true,
      });
      if (result instanceof Promise) {
        await result;
      } else if (result === true) {
        sessions.set(session.id, reg.current);
        if (reg.registered) emit({ kind: 'upsert', session: reg.current });
      }
    });
    attempt.signal.throwIfAborted();
    const stopSelection = session.host.onSelection?.(reg.applySelection);
    const stopBackgroundWork = session.host.onBackgroundWork?.((backgroundWorkActive) => {
      if (hub.closed || sessions.get(session.id)?.host !== session.host) return;
      const backgroundJobs = session.host.backgroundJobs;
      if (reg.current.backgroundWorkActive === backgroundWorkActive && reg.current.backgroundJobs === backgroundJobs)
        return;
      reg.current = { ...reg.current, backgroundWorkActive, backgroundJobs };
      sessions.set(session.id, reg.current);
      if (reg.registered) emit({ kind: 'upsert', session: reg.current });
    });
    compositionRefreshers.set(session.id, () => {
      if (hub.closed || sessions.get(session.id)?.host !== session.host) return;
      if (!reg.applyCompositions(true)) return;
      sessions.set(session.id, reg.current);
      if (reg.registered) emit({ kind: 'upsert', session: reg.current });
    });
    // Subscription replays synchronously, so the initial compositions must already be applied.
    const stopPresentation = session.host.onPresentationFrame(reg.receivePresentation);
    presentationCleanups.set(session.id, () => {
      stopPresentation();
      stopSelection?.();
      stopBackgroundWork?.();
    });
    attempt.signal.throwIfAborted();
    for (const { channel, source } of selectedChannels(reg.current)) {
      source.sessionAdded?.(scopeOf(session));
      attempt.signal.throwIfAborted();
      invalidateHomeSource(reg.current, channel.frameType);
    }
    hub.syncSessionChannelInterest(reg.current);
    const active = (): boolean => sessions.get(session.id)?.host === session.host && !hub.closed;
    const cleanup = (): void => {
      subscriptions.delete(cleanup);
      if (sessionCleanups.get(session.id) === cleanup) sessionCleanups.delete(session.id);
      if (!active()) return;
      void closeSession(session.id).catch((error: unknown) =>
        reportChannelCleanupFailure(
          `session ${session.id} cleanup failed (${error instanceof Error ? error.message : String(error)})`,
        ),
      );
    };
    sessionCleanups.set(session.id, cleanup);
    void session.host.runtime.exited.then(cleanup, (error: unknown) => {
      options.onNotice?.(
        `session ${session.id} runtime exit failed (${error instanceof Error ? error.message : String(error)})`,
      );
      cleanup();
    });
    subscriptions.add(cleanup);
    attempt.signal.throwIfAborted();
    lifecycle.transition(session.id, attempt.id, 'ready');
    reg.registered = true;
    queueHomeBump(reg.current);
    reg.publishGroups();
    emit({ kind: 'upsert', session: reg.current });
    reg.refreshGit();
  };
  return { register };
}
