import { PO_CHILD_INPUT_CUSTOM_TYPE } from '../systems/child/types/childSession';
import type { HeadlessSessionCloseOptions } from '../systems/main/types/headlessSessionManager';
import { generationContext } from './generationGate';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHubOptions, HeadlessHubSession } from './headlessHubTypes';

// A new session owns its package lifetimes. Borrowing them on the workflow's
// request would abort that workflow when it later closes its child.
export function createHubSession(
  options: HeadlessHubOptions,
  ...args: Parameters<NonNullable<HeadlessHubOptions['createSession']>>
) {
  const { createSession } = options;
  if (!createSession) throw new Error('The cockpit session service cannot create sessions in this host.');
  const caller = generationContext.current();
  if (caller?.kind === 'request' && !caller.scope.active)
    throw new Error('The submitting request is no longer active.');
  return generationContext.run(undefined, () => createSession(...args));
}

export function forgetSessionMetadata(hub: HeadlessHubState, sessionId: string): void {
  const {
    pendingApprovals,
    pendingApprovalCounts,
    durableApprovalSessions,
    pendingAsks,
    summaries,
    launchLinks,
    mentions,
    identities,
  } = hub;
  identities.delete(sessionId);
  pendingApprovals.delete(sessionId);
  pendingApprovalCounts.delete(sessionId);
  durableApprovalSessions.delete(sessionId);
  pendingAsks.delete(sessionId);
  summaries.delete(sessionId);
  for (const link of launchLinks) if ((JSON.parse(link) as string[]).includes(sessionId)) launchLinks.delete(link);
  mentions.delete(sessionId);
  for (const state of mentions.values()) {
    state.active.delete(sessionId);
    state.expired.delete(sessionId);
  }
}

export function createHubLifecycle(
  hub: HeadlessHubState,
): Pick<
  HeadlessHubState,
  'assertSessionCleanup' | 'unregisterSession' | 'startSessionShutdown' | 'closeSession' | 'promptTarget'
> {
  const {
    activities,
    workflows,
    activitySources,
    appliedOwnerKeys,
    avatarIcons,
    communicationEndpoints,
    compositionRefreshers,
    directEvents,
    emit,
    homeProjectionCandidates,
    lifecycle,
    options,
    peerProfileRebinders,
    pendingCreates,
    pendingSetups,
    presentationCleanups,
    profileRefreshers,
    queueHomeBump,
    removeHomeProjection,
    selectedChannels,
    selectedProfileNames,
    sessionCleanups,
    sessionShutdowns,
    sessions,
    statuses,
    subscriptions,
    voicePresences,
    workspacePresence,
  } = hub;
  const unregisterSession = (sessionId: string, closeOptions?: HeadlessSessionCloseOptions): void => {
    const current = sessions.get(sessionId);
    if (current === undefined) return;
    const cleanup = sessionCleanups.get(sessionId);
    if (cleanup !== undefined) subscriptions.delete(cleanup);
    communicationEndpoints.get(sessionId)?.endpoint.close();
    // Let scoped sources dispatch their final stop while the live-session boundary still admits it.
    try {
      hub.clearSessionChannelInterest(current);
      for (const { source } of selectedChannels(current)) source.sessionRemoved?.(sessionId);
      options.computerUse?.forgetSession?.(sessionId);
    } finally {
      // A failing external stop must not leave a closed host registered.
      sessions.delete(sessionId);
      hub.sessionHolds.delete(sessionId);
      if (current.workspaceId !== undefined) workspacePresence.get(current.workspaceId)?.forget(`session:${sessionId}`);
      for (const key of homeProjectionCandidates.keys())
        if (key.startsWith(`[${JSON.stringify(sessionId)},`)) removeHomeProjection(key);
      queueHomeBump(current);
      pendingSetups.delete(sessionId);
      activities.delete(sessionId);
      workflows.delete(sessionId);
      activitySources.delete(sessionId);
      voicePresences.delete(sessionId);
      statuses.delete(sessionId);
      if (closeOptions?.keepDormant !== true) forgetSessionMetadata(hub, sessionId);
      sessionCleanups.delete(sessionId);
      presentationCleanups.get(sessionId)?.();
      presentationCleanups.delete(sessionId);
      compositionRefreshers.delete(sessionId);
      profileRefreshers.delete(sessionId);
      peerProfileRebinders.delete(sessionId);
      selectedProfileNames.delete(sessionId);
      appliedOwnerKeys.delete(sessionId);
      avatarIcons.delete(sessionId);
      directEvents.clearSession?.(sessionId);
    }
    emit({
      kind: 'removed',
      sessionId,
      ...(closeOptions?.keepDormant === true ? { dormant: true as const } : {}),
    });
  };

  // Keep only the mount fence for scoped retries, for the lifetime of the failure snapshot.
  const failedScopes = new WeakMap<object, Parameters<HeadlessHubState['canClose']>[1]>();
  const assertSessionCleanup: HeadlessHubState['assertSessionCleanup'] = (id, mount) => {
    const state = lifecycle.snapshot(id);
    if (state?.reason !== 'stop_failed' && state?.reason !== 'startup_cleanup_failed') return;
    const scope = failedScopes.get(state);
    if (mount && (!scope || !hub.canClose(mount, scope))) throw new Error('Session is outside this mount.');
    throw new Error(`Session '${id}' did not clean up.`);
  };
  const startSessionShutdown = (
    session: HeadlessHubSession,
    closeOptions?: HeadlessSessionCloseOptions,
    origin?: 'sweep',
  ): Promise<void> => {
    const existing = sessionShutdowns.get(session.id);
    if (existing !== undefined) return existing.join();
    const { id, workspaceId, parentSessionId } = session;
    const attemptId = lifecycle.snapshot(id)?.attemptId;
    const cleanup = Promise.resolve().then(() =>
      closeOptions === undefined ? options.manager.closeSession(id) : options.manager.closeSession(id, closeOptions),
    );
    const promise = options.waitForSessionShutdown?.(id, cleanup, origin) ?? cleanup;
    const shutdown = {
      session: { id, workspaceId, parentSessionId },
      pending: true,
      // A joining stop has its own ordinary deadline. Only the owner updates the lifecycle.
      join: () => (origin === 'sweep' ? (options.waitForSessionShutdown?.(id, promise) ?? promise) : promise),
    };
    sessionShutdowns.set(id, shutdown);
    if (attemptId !== undefined) lifecycle.transition(id, attemptId, 'stopping');
    const finish = () => {
      if (attemptId !== undefined)
        lifecycle.transition(id, attemptId, closeOptions?.keepDormant ? 'dormant' : 'removed');
    };
    const release = () => {
      shutdown.pending = false;
      if (sessionShutdowns.get(id) === shutdown) sessionShutdowns.delete(id);
    };
    void promise.then(
      () => {
        release();
        finish();
      },
      (shutdownError: unknown) => {
        release();
        if (attemptId === undefined || !lifecycle.transition(id, attemptId, 'failed', 'stop_failed')) return;
        const failed = lifecycle.snapshot(id);
        if (!failed) return;
        failedScopes.set(failed, shutdown.session);
        // A deadline is not proof of disposal. Only this attempt's original cleanup can lift its fence.
        if (promise !== cleanup)
          void cleanup.then(
            () => {
              if (lifecycle.snapshot(id) === failed) finish();
            },
            (error: unknown) => {
              // The caller already received a direct rejection, but not a failure after its deadline.
              if (!Object.is(error, shutdownError))
                hub.reportChannelCleanupFailure(
                  `Session '${id}' cleanup failed after shutdown deadline: ${error instanceof Error ? error.message : String(error)}`,
                );
            },
          );
      },
    );
    return promise;
  };
  const closeSession = async (
    sessionId: string,
    closeOptions?: HeadlessSessionCloseOptions,
    origin?: 'sweep',
  ): Promise<void> => {
    assertSessionCleanup(sessionId);
    const pending = sessionShutdowns.get(sessionId);
    if (pending !== undefined) {
      await pending.join();
      return;
    }
    const session = sessions.get(sessionId);
    if (session === undefined) {
      const creation = pendingCreates.get(sessionId);
      const state = lifecycle.snapshot(sessionId);
      if (state === undefined || (creation === undefined && lifecycle.opening(sessionId) === undefined)) return;
      const alreadyStopping = state.state === 'stopping';
      if (!alreadyStopping) lifecycle.transition(sessionId, state.attemptId, 'stopping');
      if (creation !== undefined) {
        const [outcome] = await Promise.allSettled([creation]);
        if (outcome.status === 'rejected' && lifecycle.snapshot(sessionId)?.reason === 'startup_cleanup_failed') {
          const reason: unknown = outcome.reason;
          throw reason instanceof Error ? reason : new Error(String(reason), { cause: reason });
        }
      }
      if (!alreadyStopping)
        lifecycle.transition(sessionId, state.attemptId, closeOptions?.keepDormant ? 'dormant' : 'removed');
      return;
    }
    const stopping = startSessionShutdown(session, closeOptions, origin);
    try {
      unregisterSession(sessionId, closeOptions);
    } finally {
      await stopping;
    }
  };

  const promptTarget = (sessionId: string, parentSessionId: string | undefined): HeadlessHubSession => {
    const session = hub.closed ? undefined : sessions.get(sessionId);
    if (session === undefined) throw new Error('The session is not live.');
    if (parentSessionId !== undefined && session.parentSessionId !== parentSessionId)
      throw new Error('Only the parent session can drive this session.');
    return session;
  };
  return {
    assertSessionCleanup,
    unregisterSession,
    startSessionShutdown,
    // Teardown hooks may also resolve child providers before the final drain.
    closeSession: (...args) => generationContext.run(undefined, () => closeSession(...args)),
    promptTarget,
  };
}

export function installHubSessionService(hub: HeadlessHubState): void {
  const {
    bindCommunication,
    canCommunicate,
    closeSession,
    createInWorkspace,
    mentionService,
    options,
    promptTarget,
    registerReservedWorktreeProvisioner,
    sessions,
    workspaces,
    worktreeProvisionerFor,
  } = hub;
  hub.sessionService = {
    create: async (request) => {
      if (request.workspaceId !== undefined)
        return createInWorkspace({
          ...request,
          workspaceId: request.workspaceId,
        });
      return createHubSession(options, request);
    },
    close: closeSession,
    isLive: (sessionId) => !hub.closed && sessions.has(sessionId),
    homeWorkspaceId: () => [...workspaces.values()].find((workspace) => workspace.kind === 'session')?.id,
    submitScoped: async (id, message, requestId, scope, verify) => {
      const target = promptTarget(id, undefined);
      if (!target.host.submitScoped) return false;
      const current = () =>
        !hub.closed &&
        sessions.get(id) === target &&
        (!target.awaitingInput || !!scope?.frozenPendingFeedbackIds.length) &&
        (hub.pendingApprovalCounts.get(id) ?? 0) <= (scope?.frozenPendingApprovalIds.length ?? 0);
      return target.host.submitScoped(current, id, message, requestId, scope, verify);
    },
    readExecutionState: async (sessionId, readOptions) => {
      const target = promptTarget(sessionId, readOptions?.parentSessionId);
      if (!target.host.readExecutionState) throw new Error('The session cannot report execution state.');
      const {
        scopedWaitAdmission,
        awaitingInput: stateAwaiting,
        pendingApprovalCount: stateRawPending,
        ...rest
      } = await target.host.readExecutionState();
      if (sessions.get(sessionId) !== target) throw new Error('Session changed while reading execution state.');
      // A host that owns placement must itself confirm both wait sources. Hub projections may only add holds.
      if (target.host.submitScoped && (stateAwaiting === undefined || stateRawPending === undefined)) return rest;
      const live = target;
      const statePending =
        typeof stateRawPending === 'number' && Number.isSafeInteger(stateRawPending) && stateRawPending >= 0
          ? stateRawPending
          : undefined;
      const hubPending = hub.pendingApprovalCounts.get(sessionId);
      const pendingApprovalCount =
        hubPending !== undefined || statePending !== undefined
          ? Math.max(hubPending ?? 0, statePending ?? 0)
          : undefined;
      const awaitingInput =
        typeof live.awaitingInput === 'boolean' || typeof stateAwaiting === 'boolean'
          ? live.awaitingInput === true || stateAwaiting === true
          : undefined;
      return {
        ...rest,
        ...(scopedWaitAdmission &&
        scopedWaitAdmission.frozenPendingApprovalIds.length === pendingApprovalCount &&
        scopedWaitAdmission.frozenPendingFeedbackIds.length > 0 === awaitingInput
          ? { scopedWaitAdmission }
          : {}),
        ...(awaitingInput === undefined ? {} : { awaitingInput }),
        ...(pendingApprovalCount === undefined ? {} : { pendingApprovalCount }),
      };
    },
    readMessages: async (sessionId, readOptions) => {
      const target = promptTarget(sessionId, readOptions?.parentSessionId);
      if (!target.host.readMessages) throw new Error('The session cannot read its messages.');
      return target.host.readMessages(Math.min(Math.max(readOptions?.limit ?? 20, 1), 200));
    },
    prompt: async (sessionId, text, promptOptions) => {
      promptOptions?.signal?.throwIfAborted();
      const { settled, handledCommand } = await promptTarget(
        sessionId,
        promptOptions?.parentSessionId,
      ).host.runtime.submitPrompt(text);
      return handledCommand ? { settled, handledCommand } : { settled };
    },
    abort: async (sessionId, abortOptions) => {
      await promptTarget(sessionId, abortOptions?.parentSessionId).host.runtime.abort();
    },
    steer: async (sessionId, message, steerOptions) => {
      const { runtime } = promptTarget(sessionId, steerOptions?.parentSessionId).host;
      // The attributed shape childInputMessage writes: the sender rides in details, the model reads the text.
      await runtime.steer(
        typeof message === 'string'
          ? message
          : {
              role: 'custom',
              customType: PO_CHILD_INPUT_CUSTOM_TYPE,
              content: message.text,
              display: true,
              details: { sender: message.sender },
              timestamp: Date.now(),
            },
      );
    },
    release: async (sessionId, releaseOptions) => {
      const target = promptTarget(sessionId, releaseOptions?.parentSessionId);
      if (releaseOptions?.onlyIfIdle) {
        let shutdown: Promise<void> | undefined;
        // The host owns the idle check and shutdown, not the request that scheduled it.
        await generationContext.run(undefined, () =>
          target.host.runIfIdle?.(() => {
            // Generation fence: only close if this exact host instance is still registered.
            if (sessions.get(sessionId)?.host !== target.host) return;
            // closeSession unregisters synchronously before its first await.
            shutdown = closeSession(sessionId, {
              keepDormant: true,
              reason: 'released',
            });
          }),
        );
        await shutdown;
        return;
      }
      if (sessions.get(sessionId)?.host !== target.host) return;
      await closeSession(sessionId, { keepDormant: true, reason: 'released' });
    },
    reservations: options.sessionReservations,
    provisionReservedWorktree: async (request) => {
      const parent = sessions.get(request.parentSessionId);
      const provisioner = parent === undefined ? undefined : worktreeProvisionerFor(parent);
      if (provisioner === undefined) throw new Error('Automatic conversation worktree provisioning is unavailable.');
      return provisioner(request);
    },
    registerReservedWorktreeProvisioner: (provisioner) =>
      registerReservedWorktreeProvisioner({ scope: 'host' }, provisioner),
    canCommunicate,
    mentions: mentionService,
    bindCommunication,
  };
}
