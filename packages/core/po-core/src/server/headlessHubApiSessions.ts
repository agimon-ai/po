import { resolveSessionMention } from '../exports/hubChannel';
import { dormantSessionProfile, resolveDormantSessionAvatar } from './headlessHubDormantProfile';
import { SESSION_MENTION, parseAvatarIcon } from './headlessHubHelpers';
import { forgetSessionMetadata } from './headlessHubLifecycle';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHub } from './headlessHubTypes';

const VIEWER_RECONNECT_MS = 60_000;

export function createHubApiSessions(
  hub: HeadlessHubState,
): Pick<
  HeadlessHub,
  | 'grantMentionedSessions'
  | 'setSessionPendingApprovals'
  | 'sessionPendingApprovalCount'
  | 'sessionPendingApprovalsDurable'
  | 'runtime'
  | 'sessionAvatar'
  | 'dormantSessionProfile'
  | 'resolveDormantSessionAvatar'
  | 'bindChannelConnection'
  | 'disconnectChannels'
  | 'onEvent'
  | 'recordNotificationDelivery'
  | 'hasNotificationDelivery'
  | 'onNotificationDelivery'
  | 'registerLiveRecipientChecker'
  | 'hasLiveRecipient'
  | 'acquireSessionHold'
  | 'sessionHoldCount'
  | 'dehydrateIfIdle'
  | 'lifecycle'
  | 'register'
  | 'notifySessionRemoved'
  | 'notifySessionDeleted'
  | 'notifyWorkspaceDeleted'
  | 'notifyDormantChanged'
> {
  const {
    NOTIFICATION_RECEIPT_TTL_MS,
    addMention,
    announceCommunicationReady,
    avatarIcons,
    channels,
    closeSession,
    deliver,
    emit,
    lifecycle,
    listeners,
    liveRecipientCheckers,
    mentionsOf,
    notificationReceiptListeners,
    notificationReceipts,
    options,
    pendingApprovals,
    durableApprovalSessions,
    persistMentions,
    pruneNotificationReceipts,
    receiptCacheKey,
    register,
    reportChannelCleanupFailure,
    sessionHolds,
    sessionShutdowns,
    sessions,
    setSessionPendingApprovals,
    unregisterSession,
  } = hub;
  return {
    grantMentionedSessions(sessionId, text, mayActIn) {
      if (!sessions.has(sessionId)) return;
      // The saved directory also contains live sessions. Use the current title once per id.
      const names = new Map<string, string>();
      for (const session of sessions.values()) names.set(session.id, session.name);
      for (const entry of options.dormantSessions?.() ?? []) {
        if (!names.has(entry.sessionId)) names.set(entry.sessionId, entry.name);
      }
      names.delete(sessionId);
      const named = Array.from(names, ([id, name]) => ({ id, name }));
      const own = mentionsOf(sessionId);
      let linked = false;
      for (const [, token] of text.matchAll(SESSION_MENTION)) {
        const target = resolveSessionMention(token, named);
        if (target === undefined || own.active.has(target) || (mayActIn !== undefined && !mayActIn(target))) continue;
        own.expired.delete(target);
        addMention(own.active, target);
        linked = true;
      }
      if (!linked) return;
      persistMentions(sessionId);
      // Tell both sides of a new link, as a shared group edit does.
      announceCommunicationReady(sessionId);
    },
    setSessionPendingApprovals,
    sessionPendingApprovalCount: (sessionId) => pendingApprovals.get(sessionId),
    sessionPendingApprovalsDurable: (sessionId) => durableApprovalSessions.has(sessionId),
    runtime: (sessionId) => sessions.get(sessionId)?.host.runtime,
    sessionAvatar(sessionId) {
      const raw = avatarIcons.get(sessionId);
      const parsed = parseAvatarIcon(raw);
      return parsed === undefined ? undefined : { mimeType: parsed.mimeType, bytes: parsed.bytes };
    },
    dormantSessionProfile: (record, pass) => dormantSessionProfile(hub, record, pass),
    resolveDormantSessionAvatar: (record) => resolveDormantSessionAvatar(hub, record),
    bindChannelConnection(connectionId, binding) {
      hub.channelConnections.set(connectionId, binding);
    },
    disconnectChannels(connectionId) {
      hub.channelConnections.delete(connectionId);
      if (connectionId === '') return;
      for (const { channel } of hub.channels.values()) channel.disconnected?.({ connectionId });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    recordNotificationDelivery(receipt) {
      if (hub.closed) return;
      const now = Date.now();
      pruneNotificationReceipts(now);
      const key = receiptCacheKey(receipt.recipientId, receipt.sessionId, receipt.eventKey);
      notificationReceipts.delete(key);
      notificationReceipts.set(key, now);
      deliver(notificationReceiptListeners, { ...receipt, receivedAt: now });
    },
    hasNotificationDelivery(recipientId, sessionId, eventKey) {
      const key = receiptCacheKey(recipientId, sessionId, eventKey);
      const receivedAt = notificationReceipts.get(key);
      if (receivedAt === undefined) return false;
      if (Date.now() - receivedAt > NOTIFICATION_RECEIPT_TTL_MS) {
        notificationReceipts.delete(key);
        return false;
      }
      return true;
    },
    onNotificationDelivery(listener) {
      notificationReceiptListeners.add(listener);
      return () => notificationReceiptListeners.delete(listener);
    },
    registerLiveRecipientChecker(check) {
      liveRecipientCheckers.add(check);
      return () => liveRecipientCheckers.delete(check);
    },
    hasLiveRecipient(recipientId, sessionId) {
      for (const check of liveRecipientCheckers) {
        if (check(recipientId, sessionId)) return true;
      }
      return false;
    },
    acquireSessionHold(sessionId, kind) {
      const holds = sessionHolds.get(sessionId) ?? { count: 0, viewers: 0 };
      sessionHolds.set(sessionId, holds);
      holds.count++;
      if (kind === 'viewer') {
        holds.viewers++;
        delete holds.departedAt;
      }
      let released = false;
      return () => {
        // Unregister detaches this record even if a stream outlives its session.
        if (released || sessionHolds.get(sessionId) !== holds) return;
        released = true;
        holds.count--;
        if (kind === 'viewer' && --holds.viewers === 0 && sessions.has(sessionId)) holds.departedAt = Date.now();
        if (holds.count === 0 && holds.departedAt === undefined) sessionHolds.delete(sessionId);
      };
    },
    sessionHoldCount(sessionId) {
      return sessionHolds.get(sessionId)?.count ?? 0;
    },
    async dehydrateIfIdle(sessionId, source, canReleaseAssistant) {
      const held = () => {
        const holds = sessionHolds.get(sessionId);
        if (!holds) return false;
        if (holds.count > 0) return true;
        return (
          source === 'sweep' && holds.departedAt !== undefined && Date.now() - holds.departedAt < VIEWER_RECONNECT_MS
        );
      };
      const target = sessions.get(sessionId);
      if (target === undefined) return false;
      const assistant = target.bot;
      const eligible = () => assistant === undefined || (source === 'sweep' && canReleaseAssistant?.() === true);
      if (!eligible()) return false;
      if (held()) return false;
      const approvalBlocked = () => {
        const count = pendingApprovals.get(sessionId) ?? 0;
        return count > 0 && !durableApprovalSessions.has(sessionId);
      };
      if (approvalBlocked() || target.awaitingInput === true) return false;
      for (const candidate of sessions.values()) {
        if (candidate.parentSessionId === sessionId) return false;
      }
      let shutdown: Promise<void> | undefined;
      await target.host.runIfIdle?.(() => {
        if (sessions.get(sessionId)?.host !== target.host) return;
        if (sessions.get(sessionId)?.bot !== assistant || !eligible()) return;
        if (held()) return;
        if (approvalBlocked() || sessions.get(sessionId)?.awaitingInput === true) return;
        for (const candidate of sessions.values()) {
          if (candidate.parentSessionId === sessionId) return;
        }
        shutdown = closeSession(
          sessionId,
          { keepDormant: true, reason: 'released' },
          source === 'sweep' ? source : undefined,
        );
      });
      if (shutdown === undefined) return false;
      await shutdown;
      return true;
    },
    lifecycle,
    register(session, publishCompositions) {
      // A mirror has already opened on its owning hub. This hub owns only the local registration.
      if (hub.closed) throw new Error('The headless hub is closed.');
      if (sessions.has(session.id)) throw new Error(`Session '${session.id}' is already registered.`);
      if (sessionShutdowns.get(session.id)?.pending) throw new Error(`Session '${session.id}' is still shutting down.`);
      const attempt = lifecycle.begin(session.id, 'create');
      try {
        register(session, attempt, publishCompositions);
      } catch (error) {
        lifecycle.fail(session.id, attempt.id, error, { cancelled: false, recorded: false });
        if (sessions.get(session.id)?.host === session.host) unregisterSession(session.id);
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    },
    notifySessionRemoved(sessionId) {
      const state = lifecycle.snapshot(sessionId);
      // A record disappearing is not evidence that its host finished disposing.
      if (state?.reason === 'stop_failed' || state?.reason === 'startup_cleanup_failed') return;
      if (state?.state === 'dormant' || state?.state === 'failed' || state?.state === 'paused')
        lifecycle.transition(sessionId, state.attemptId, 'removed');
      emit({ kind: 'removed', sessionId });
      for (const { channel, source } of channels.values()) {
        try {
          source.sessionDeleted?.(sessionId);
        } catch (error) {
          reportChannelCleanupFailure(
            `hub channel '${channel.frameType}' removal of ${sessionId} failed (${String(error)})`,
          );
        }
      }
    },
    notifySessionDeleted(sessionId) {
      forgetSessionMetadata(hub, sessionId);
      for (const { channel, source } of channels.values()) {
        try {
          source.sessionPermanentlyDeleted?.(sessionId);
        } catch (error) {
          reportChannelCleanupFailure(
            `hub channel '${channel.frameType}' deletion of ${sessionId} failed (${String(error)})`,
          );
        }
      }
    },
    notifyWorkspaceDeleted(workspaceId) {
      for (const { channel, source } of channels.values()) {
        try {
          source.workspaceDeleted?.(workspaceId);
        } catch (error) {
          reportChannelCleanupFailure(
            `hub channel '${channel.frameType}' deletion of ${workspaceId} failed (${String(error)})`,
          );
        }
      }
    },
    notifyDormantChanged(sessionId, assistantChange) {
      if (assistantChange) {
        for (const { channel, source } of channels.values()) {
          try {
            source.sessionBotChanged?.(assistantChange);
          } catch (error) {
            reportChannelCleanupFailure(
              'Assistant notification failed for ' + channel.frameType + ': ' + String(error),
            );
          }
        }
      }
      lifecycle.rememberDormant(sessionId);
      emit({ kind: 'dormant_changed', sessionId });
    },
  };
}
