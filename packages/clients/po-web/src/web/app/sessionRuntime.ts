import {
  classifyNotificationAlert,
  createPoNotificationEntryData,
  invalidatedIdleNoticeId,
  PO_IDLE_NOTICE_INVALIDATED_FRAME,
  notificationDialogEventKey,
  notificationEntryEventKey,
} from '@agimon-ai/po-core/notification';
import type { HubSessionView } from '@agimon-ai/po-core/sessionProtocol';
import { hostRevisionTopic, sessionApiPath, subscribeHubRevision, t } from '@agimon-ai/po-core/web';
import {
  closeIdleBrowserNotifications,
  deliverBrowserNotification,
  dismissIdleInAppNotices,
  isNoticeTargetVisible,
  navigateFromNotice,
  pushInAppNotice,
  readPreferInAppNotices,
} from '@agimon-ai/po-web-dashboard';
import { browserReadyDuration, recordBrowserPerformance } from '@agimon-ai/po-web-dashboard';
import { dispatchChannelFrame, dropPluginSessionData } from '@agimon-ai/po-web-dashboard';
import { createProtocolHubSocket } from '@agimon-ai/po-web-dashboard';
import { hasSessionProtocol } from '@agimon-ai/po-web-dashboard';
import { createToolCompletionTabs } from '@agimon-ai/po-web-dashboard';
import { bindTransport, notifyHubConnected, onHubConnected, releaseTransport } from '@agimon-ai/po-web-dashboard';
import { applyCaptureFrame, disconnectCaptures, pendingCaptureSessions } from '@agimon-ai/po-web-dashboard';
import {
  composerStore,
  dropComposerState,
  restoreComposerDrafts,
  saveComposerDrafts,
} from '@agimon-ai/po-web-dashboard';
import { bindSessionFileLinkModes } from '@agimon-ai/po-web-dashboard';
import { claimDialogMenu, clearPendingMenu } from '@agimon-ai/po-web-dashboard';
import { dispatchHeldSessionChannel, heldSessionChannels, heldSessionChannelTypes } from '@agimon-ai/po-web-dashboard';
import {
  applySessionsSnapshot,
  applySessionAssistantSettings,
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  applySessionRemoved,
  applySessionUpsert,
  applyWorkspacesSnapshot,
  beginSessionTransfer,
  completeSessionTransfer,
  markSocketClosed,
  markUpdateRequired,
  sessionsStore,
  uiStore,
  workspacesStore,
  listSessions,
  listWorkspaces,
  setActiveSession,
} from '@agimon-ai/po-web-dashboard';
import {
  applySessionFrame,
  applyThreadFrame,
  dropSessionStore,
  endSessionReplay,
  evictUnheldSessionStores,
  refreshSessionFacts,
  refreshSessionStats,
  sessionStoreFor,
} from '@agimon-ai/po-web-dashboard';
import {
  applyThreadTranscriptFrame,
  dropThreads,
  resubscribeThreads,
  threadStoreKey,
} from '@agimon-ai/po-web-dashboard';
import { dropTransientTabs, openTransientTab } from '@agimon-ai/po-web-dashboard';
import { splitHostId } from '@agimon-ai/po-web-dashboard';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { Effect, Record as EffectRecord, Result, Schema } from 'effect';

import { refreshVerifiedBundle as requestBundleRefresh } from '../../pwa/workerClient';
import { parseBundleUpdatedMessage } from '../../types/bundle';
import { RESOURCE_CATALOG_ENTRY_TYPE, type SessionWebComposition } from '../../types/hub';
import { parsePoNotificationEntry } from '../../types/notification';
import { clientLogger } from '../lib/clientLogger';
import { currentCloudOrg } from '../lib/cloudPageStore';
import {
  beginHostInventoryRequest,
  bindInventoryRefresh,
  publishHostConnectivity,
  evictUnheldSessionWebPlugins,
  focusSessionWebPlugins,
  readRemoteWebCompositions,
  removeSessionWebPluginRuntime,
  type RemoteWebCompositions,
} from '../lib/pluginRuntime';
import {
  bindCloudBrowserTransport,
  cloudHostRuntime,
  cloudSessionKey,
  isCloudId,
  readCloudPluginIds,
  watchCloudSessionChannels,
} from './cloudRuntime';
import { startPairedHostRuntime } from './pairedHostRuntime';
import { startProtocolRuntime, type ProtocolRuntime, type TranscriptHandoff } from './protocolRuntime';
import { scheduleTail } from './tailScheduler';
import { attachTranscriptHistory } from './transcriptHistory';

const VOICE_OWNERSHIP_FRAME_TYPE = 'voice_ownership';
const encodeSyncKeyResult = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
const encodeSyncKey = (value: unknown): string => Result.getOrThrow(encodeSyncKeyResult(value));

/** The running runtime's drop, which also ends a session's captures, transcript and voice ownership. */
let runtimeDropSession: ((sessionId: string) => void) | undefined;

/** Drops one host's sessions from this page (drafts, attachments, transcripts, threads, tabs); other hosts keep theirs. */
export function dropHostSessions(hostId: string): void {
  const ids = new Set([...EffectRecord.keys(sessionsStore.state.byId), ...EffectRecord.keys(composerStore.state)]);
  for (const sessionId of ids) {
    if (splitHostId(sessionId)?.hostId !== hostId) continue;
    if (runtimeDropSession) runtimeDropSession(sessionId);
    else {
      dropComposerState(sessionId);
      dropSessionStore(sessionId);
      dropThreads(sessionId);
      dropTransientTabs(sessionId);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function committedVoiceOwner(frame: Record<string, unknown>): string | null | undefined {
  if (frame.type !== VOICE_OWNERSHIP_FRAME_TYPE || !isRecord(frame.payload)) return undefined;
  const { activeSessionId, handoff } = frame.payload;
  // Rebinding exposes the provisional target to media before readiness. The
  // coordinator clears handoff on commit; a null selection still releases the hold.
  if (activeSessionId !== null && handoff !== undefined) return undefined;
  return activeSessionId === null || typeof activeSessionId === 'string' ? activeSessionId : undefined;
}

function navigateToTransferredSession(sessionId: string): void {
  window.history.pushState(null, '', `/session/${encodeURIComponent(sessionId)}`);
  window.dispatchEvent(new Event('popstate'));
}

function openCompletedToolTab(sessionId: string, tab: Parameters<typeof openTransientTab>[1]): void {
  const { activeId, tabOwnerId } = sessionsStore.state;
  const owner = sessionId === activeId ? (tabOwnerId ?? sessionId) : sessionId;
  openTransientTab(owner, owner === sessionId ? tab : { ...tab, targetSessionId: tab.targetSessionId ?? sessionId });
  if (activeId !== sessionId) return;
  window.history.pushState(null, '', `/session/${encodeURIComponent(owner)}/${encodeURIComponent(tab.id)}`);
  window.dispatchEvent(new Event('popstate'));
}

/** Every reload this runtime triggers is unasked for, so unsent text is kept first. */
function reloadForBundle(): void {
  saveComposerDrafts();
  window.location.reload();
}

/**
 * Keeps an open cockpit aware of verified bundle commits.
 *
 * The worker verifies replacement bytes before announcing them; the runtime only
 * reloads after that announcement arrives.
 */
function watchVerifiedBundleUpdates(): () => void {
  if (
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator) ||
    typeof document === 'undefined' ||
    typeof window === 'undefined'
  )
    return () => {};

  let pendingRefresh: Promise<void> | undefined;
  const refresh = (): void => {
    if (document.visibilityState !== 'visible' || pendingRefresh !== undefined) return;
    pendingRefresh = requestBundleRefresh()
      .then(
        () => undefined,
        // The open page keeps its current bundle; the next focus, reconnect or revision asks again.
        (error: unknown) => clientLogger.warn('Bundle refresh failed.', error),
      )
      .finally(() => {
        pendingRefresh = undefined;
      });
  };
  const onMessage = (event: MessageEvent<unknown>): void => {
    if (parseBundleUpdatedMessage(event.data) === undefined) return;
    reloadForBundle();
  };
  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') refresh();
  };
  const onOnline = (): void => refresh();
  const stopRevision = subscribeHubRevision(hostRevisionTopic('web-bundle'), refresh);
  const stopReconnect = onHubConnected(refresh);

  navigator.serviceWorker.addEventListener('message', onMessage);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);
  refresh();

  return () => {
    stopRevision();
    stopReconnect();
    navigator.serviceWorker.removeEventListener('message', onMessage);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', onOnline);
  };
}

/**
 * Wires the hub socket to the stores.
 *
 * One socket carries every session. The rail runs on the hub's session views;
 * the focused session's timeline comes from its own protocol binding, and the
 * extension channels of every session something on the page watches are held
 * for as long as it watches. Session facts are pulled after every bind and
 * again once a run settles, because Pi reports model, stats and commands on
 * request rather than pushing them as events.
 */

export function startSessionRuntime(): () => void {
  // A bundle update reloads this page mid-sentence; the text it saved is put
  // back before anything can render an empty composer over it.
  restoreComposerDrafts();
  window.addEventListener?.('pagehide', saveComposerDrafts);
  const stopBundleWatch = watchVerifiedBundleUpdates();
  const stopFileLinkModes = bindSessionFileLinkModes();
  const stopCloudHttp = bindCloudBrowserTransport(window.location);
  // Focus, voice ownership, and pending captures each own a hub subscription.
  // Socket loss ends captures; a fresh snapshot restores the remaining owners.
  const subscribed = new Set<string>();
  let subscriptionReady = false;
  const toolCompletionTabs = createToolCompletionTabs(openCompletedToolTab);
  const applyToolFrame = (sessionId: string, frame: Record<string, unknown>, replay: boolean): void =>
    toolCompletionTabs.apply(sessionId, frame, replay, sessionStoreFor(sessionId).state.statuses);
  let currentVoiceOwner: string | null = null;
  let pendingVoiceTransferTarget: string | undefined;
  let pendingVoiceTransferFocus: Promise<void> | undefined;
  let deferredVoiceOwnershipFrame: Record<string, unknown> | undefined;
  const applyPresentationFrame = (
    sessionId: string,
    frame: Record<string, unknown>,
    replay: boolean,
    source?: 'hub',
  ): void => {
    applySessionFrame(sessionId, frame, { replay, source, scheduleTail });
    // The direct protocol callback has no hub envelope, but channel demux needs the session identity.
    dispatchChannelFrame({ ...frame, sessionId });
    if (replay) return;
    applyCaptureFrame(sessionId, frame);
    if (sessionId !== sessionsStore.state.activeId) return;
    if (frame.type === 'extension_ui_request' && frame.method === 'select')
      claimDialogMenu(typeof frame.id === 'string' ? frame.id : '');
    if (frame.type === 'entry_appended') {
      const entry = isRecord(frame.entry) ? frame.entry : undefined;
      if (entry?.type === 'custom' && entry.customType === RESOURCE_CATALOG_ENTRY_TYPE && hasSessionProtocol(sessionId))
        refreshSessionFacts(sessionId);
    }
    if (frame.type === 'message_end' && hasSessionProtocol(sessionId)) refreshSessionStats(sessionId);
    if (frame.type === 'agent_settled') {
      clearPendingMenu();
      if (hasSessionProtocol(sessionId)) refreshSessionFacts(sessionId);
    }
  };
  /**
   * The hub sends notification entries and agent dialogs for every session, live
   * only, so it is the single source of browser alerts. The focused transcript
   * stream cannot be: its reloads replay entries that arrived moments ago.
   */
  let ackDelivery: ((sessionId: string, eventKey: string) => void) | undefined;
  const recallIdleNotices = (matchesSession: (sessionId: string) => boolean, refId?: string) => {
    dismissIdleInAppNotices(matchesSession, refId);
    closeIdleBrowserNotifications(matchesSession, refId);
  };
  const alertFromHub = (sessionId: string, frame: Record<string, unknown>): void => {
    if (frame.type === PO_IDLE_NOTICE_INVALIDATED_FRAME) {
      const refId = invalidatedIdleNoticeId(frame);
      if (refId !== undefined) recallIdleNotices((id) => id === sessionId, refId);
      return;
    }
    const summary = sessionsStore.state.byId[sessionId]?.summary;
    const appActive = typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();
    const notification = parsePoNotificationEntry(frame);
    if (notification) {
      const category = classifyNotificationAlert({ source: 'entry', entry: notification.data });
      if (category === 'none') return;
      const eventKey = notificationEntryEventKey(sessionId, notification.entryId);
      const targetVisible = appActive && isNoticeTargetVisible(sessionId, notification.data.ref);
      if (targetVisible) {
        ackDelivery?.(sessionId, eventKey);
        return;
      }
      if (appActive && readPreferInAppNotices()) {
        pushInAppNotice({
          eventKey,
          sessionId,
          title:
            notification.data.title ||
            (category === 'approvals'
              ? t('approval.notice.title', 'Approval needed')
              : t('web.notification.inputNeeded', 'Input needed')),
          body: summary?.name ? `${summary.name} · ${notification.data.body}` : notification.data.body,
          ...(notification.data.ref ? { ref: notification.data.ref } : {}),
          tone: 'accent',
        });
        ackDelivery?.(sessionId, eventKey);
        return;
      }
      deliverBrowserNotification(sessionId, notification.entryId, notification.data, summary?.name, {
        genericCategory: category === 'approvals' ? 'approvals' : 'input',
        onClick: () =>
          navigateFromNotice({
            sessionId,
            ...(notification.data.ref ? { ref: notification.data.ref } : {}),
            eventKey,
          }),
      });
      return;
    }
    // An idle session's dialog comes from a command the user just ran.
    if (frame.type !== 'extension_ui_request' || typeof frame.id !== 'string' || summary?.phase !== 'turn') return;
    const category = classifyNotificationAlert({ source: 'dialog', eligible: true });
    if (category === 'none') return;
    const eventKey = notificationDialogEventKey(sessionId, frame.id);
    const targetVisible = appActive && isNoticeTargetVisible(sessionId, { kind: 'dialog', id: frame.id });
    if (targetVisible) {
      ackDelivery?.(sessionId, eventKey);
      return;
    }
    const question = [frame.title, frame.message].find((text) => typeof text === 'string' && text.trim() !== '');
    const body =
      typeof question === 'string' ? question : t('web.notification.waiting', 'The agent is waiting for your answer.');
    if (appActive && readPreferInAppNotices()) {
      pushInAppNotice({
        eventKey,
        sessionId,
        title: t('web.notification.inputNeeded', 'Input needed'),
        body: summary?.name ? `${summary.name} · ${body}` : body,
        tone: 'accent',
      });
      ackDelivery?.(sessionId, eventKey);
      return;
    }
    const data = createPoNotificationEntryData({
      title: t('web.notification.inputNeeded', 'Input needed'),
      body,
      attention: true,
    });
    if (data) {
      deliverBrowserNotification(sessionId, `input:${frame.id}`, data, summary.name, {
        genericCategory: 'input',
        onClick: () => navigateFromNotice({ sessionId, eventKey }),
      });
    }
  };
  const protocol = startProtocolRuntime(window.location, applyPresentationFrame, applyToolFrame);
  // A focused Po Cloud session gets its own protocol runtime over the proxied cloud socket; refocus ends it.
  let cloud: { key: string; runtime: ProtocolRuntime; stopChannels: () => void } | undefined;
  const stopCloud = (): void => {
    const previous = cloud;
    cloud = undefined;
    previous?.stopChannels();
    previous?.runtime.stop();
  };
  const focusCloud = (sessionId: string, workspaceId: string | undefined): void => {
    if (workspaceId !== undefined && cloud?.key === cloudSessionKey(workspaceId, sessionId)) return;
    stopCloud();
    // Before the cloud list names its workspace the socket has no address; the next snapshot binds it.
    if (workspaceId === undefined) return;
    const runtime = startProtocolRuntime(
      window.location,
      applyPresentationFrame,
      applyToolFrame,
      cloudHostRuntime(window.location, workspaceId, sessionId),
    );
    // The local hub does not know this session, so its extension channels come over its own connection.
    cloud = {
      key: cloudSessionKey(workspaceId, sessionId),
      runtime,
      stopChannels: watchCloudSessionChannels(runtime.client, sessionId, alertFromHub, () =>
        recallIdleNotices(isCloudId),
      ),
    };
    runtime.focus(sessionId);
  };
  let saved: TranscriptHandoff | undefined;
  const detachSaved = () => {
    saved?.detach?.();
    if (saved) saved.detach = undefined;
  };
  const disposeSaved = () => {
    detachSaved();
    saved?.transcript?.dispose();
    saved = undefined;
  };

  const clearSubscriptions = (): void => {
    for (const sessionId of subscribed) endSessionReplay(sessionId);
    subscribed.clear();
  };
  const reportPluginFocusFailure = (error: unknown): void => {
    clientLogger.error(error instanceof Error ? error : new Error(String(error)));
  };
  // ponytail: the cloud's plugin list is read once per organization; a cloud deploy that adds a plugin shows after a reload.
  let namedHosts: ReturnType<typeof startPairedHostRuntime> | undefined;
  let pluginOrg: string | undefined;
  let cloudPluginIds: Promise<string[]> | undefined;
  // Po Cloud sessions run this hub's signed copies of the plugins the cloud runs. Until they load, none mount.
  let cloudPlugins: RemoteWebCompositions | undefined;
  const loadCloudPlugins = (): void => {
    const org = currentCloudOrg();
    if (pluginOrg !== org) {
      pluginOrg = org;
      cloudPluginIds = undefined;
      cloudPlugins = undefined;
    }
    const ids = (cloudPluginIds ??= readCloudPluginIds());
    void ids.then(readRemoteWebCompositions).then(
      (compositions) => {
        if (ids !== cloudPluginIds || org !== currentCloudOrg() || compositions === cloudPlugins) return;
        cloudPlugins = compositions;
        syncSubscription();
      },
      (error: unknown) => {
        if (ids !== cloudPluginIds) return;
        cloudPluginIds = undefined;
        reportPluginFocusFailure(error);
      },
    );
  };

  // Only the visible stopped session owns a sidebar. Its plugins load their own data on demand.
  let sidebar:
    | { key: string; id: string; controller: AbortController; composition: SessionWebComposition | null }
    | undefined;
  let sidebarRevision = 0;
  const sidebarKey = (): string | undefined => {
    const { activeId, byId, hostAuthOwnerEpochs } = sessionsStore.state;
    if (!uiStore.state.dockOpen || !activeId || isCloudId(activeId) || splitHostId(activeId)) return;
    const meta = byId[activeId];
    if (!meta?.canInteract || meta.attach === 'refused') return;
    const { summary } = meta;
    if (!summary.dormant || !summary.workspaceId) return;
    // The saved route is unavailable until the host admits this workspace after restart.
    const workspace = workspacesStore.state.byId[summary.workspaceId];
    if (!workspace || workspace.available === false || workspace.sandbox) return;
    const key = encodeSyncKey([
      activeId,
      summary.workspaceId,
      hostAuthOwnerEpochs?.default,
      sidebarRevision,
      'preset' in summary ? summary.preset : undefined,
      'selection' in summary ? summary.selection : undefined,
      summary.webComposition?.id,
      summary.webComposition?.revision,
    ]);
    if (!subscriptionReady || meta.attach === 'offline')
      return sidebar?.composition && sidebar.key === key ? key : undefined;
    return key;
  };
  const clearSidebar = (preserveMount = false): void => {
    if (!sidebar) return;
    sidebar.controller.abort();
    if (!preserveMount) removeSessionWebPluginRuntime(sidebar.id);
    sidebar = undefined;
  };
  const loadSidebar = async (resource: NonNullable<typeof sidebar>, workspaceId: string): Promise<void> => {
    const { signal } = resource.controller;
    try {
      const response = await browserTransport.fetch(sessionApiPath(resource.id) + '/sidebar', {
        cache: 'no-store',
        signal,
      });
      if (!response.ok || signal.aborted) return;
      const { webComposition } = (await response.json()) as { webComposition?: SessionWebComposition };
      if (signal.aborted || !webComposition) return;
      resource.composition = webComposition;
      await focusSessionWebPlugins(resource.id, webComposition, workspaceId, undefined, true);
    } catch (error) {
      if (!signal.aborted) reportPluginFocusFailure(error);
    }
  };

  let lastSyncKey: string | undefined;
  const subscriptionSyncKey = (resourceKey?: string): string => {
    const { activeId, byId } = sessionsStore.state;
    const target = activeId !== null && activeId in byId ? activeId : null;
    const meta = target === null ? undefined : byId[target];
    const composition = meta?.summary.webComposition;
    const captures = [...pendingCaptureSessions.state].filter((id) => id in byId).sort();
    const held = [...heldSessionChannels.state.keys()].filter((id) => id in byId && !byId[id].summary.dormant).sort();
    const heldTypes = [...heldSessionChannelTypes.state.entries()]
      .filter(([id, counts]) => id in byId && !byId[id].summary.dormant && counts.size > 0)
      .map(([id, counts]) => [id, [...counts.keys()].sort()] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    return encodeSyncKey([
      subscriptionReady,
      resourceKey,
      target !== null && isCloudId(target) ? currentCloudOrg() : null,
      target,
      meta?.attach ?? null,
      target && sessionsStore.state.hostAuthOwnerEpochs?.[splitHostId(target)?.hostId ?? 'default'],
      meta?.summary.dormant === true,
      meta?.summary.workspaceId ?? null,
      composition?.id ?? null,
      composition?.revision ?? null,
      cloudPlugins !== undefined,
      target !== null && splitHostId(target)?.hostId !== undefined
        ? (namedHosts?.compositions(splitHostId(target)!.hostId)?.session?.revision ?? null)
        : null,
      currentVoiceOwner !== null && currentVoiceOwner in byId ? currentVoiceOwner : null,
      pendingVoiceTransferTarget ?? null,
      deferredVoiceOwnershipFrame !== undefined,
      captures,
      held,
      heldTypes,
    ]);
  };

  const panelOwners = new Map<string, string>();
  const syncSubscription = (force = false): void => {
    const resourceKey = sidebarKey();
    const key = subscriptionSyncKey(resourceKey);
    if (!force && key === lastSyncKey) return;
    lastSyncKey = key;
    const { activeId, byId } = sessionsStore.state;
    const target = activeId !== null && activeId in byId ? activeId : null;
    if (target !== null) {
      const meta = byId[target];
      const epoch = sessionsStore.state.hostAuthOwnerEpochs?.[splitHostId(target)?.hostId ?? 'default'] ?? 0;
      const owner = encodeSyncKey([meta.summary.workspaceId, epoch]);
      const previous = panelOwners.get(target);
      if (meta.attach === 'refused' || (previous !== undefined && previous !== owner)) dropPluginSessionData(target);
      panelOwners.set(target, owner);
    }
    const dormantTarget = target !== null && byId[target].summary.dormant === true;
    const cloudTarget = target !== null && isCloudId(target);
    const namedHostId = target === null || cloudTarget ? undefined : splitHostId(target)?.hostId;
    const namedPlugins = namedHostId === undefined ? undefined : namedHosts?.compositions(namedHostId);
    if (sidebar?.key !== resourceKey) {
      clearSidebar(target !== null && sidebar?.id === target && !dormantTarget && byId[target].attach !== 'refused');
      if (resourceKey && target) {
        sidebar = { key: resourceKey, id: target, controller: new AbortController(), composition: null };
        void loadSidebar(sidebar, byId[target].summary.workspaceId!);
      }
    }
    if (cloudTarget) loadCloudPlugins();
    const focused = focusSessionWebPlugins(
      target,
      target === null
        ? undefined
        : dormantTarget
          ? (sidebar?.composition ?? null)
          : cloudTarget
            ? (cloudPlugins?.session ?? null)
            : namedHostId !== undefined
              ? (namedPlugins?.session ?? null)
              : byId[target].summary.webComposition,
      target === null ? undefined : byId[target].summary.workspaceId,
      cloudTarget ? cloudPlugins?.workspace : namedPlugins?.workspace,
      dormantTarget,
    );
    if (saved && (saved.sessionId !== target || cloudTarget)) disposeSaved();
    if (target !== null && dormantTarget && !cloudTarget) saved ??= { sessionId: target };
    if (saved && namedHostId !== undefined && !dormantTarget) detachSaved();
    namedHosts?.focus(namedHostId !== undefined && !dormantTarget ? target : null, saved);
    if (namedHostId !== undefined) {
      protocol.focus(null);
      stopCloud();
    } else if (cloudTarget) {
      protocol.focus(null);
      focusCloud(target, byId[target].summary.workspaceId);
    } else {
      stopCloud();
      const refused = target !== null && byId[target].attach === 'refused';
      protocol.focus(dormantTarget || refused ? null : target, saved);
    }
    if (saved) {
      const meta = byId[saved.sessionId];
      if (!dormantTarget || meta.attach === 'refused') disposeSaved();
      else if (meta.attach === 'offline') detachSaved();
      else saved.detach ??= attachTranscriptHistory(saved, applyPresentationFrame, applyToolFrame);
    }
    if (deferredVoiceOwnershipFrame !== undefined && target !== null && pendingVoiceTransferTarget === target) {
      const deferred = deferredVoiceOwnershipFrame;
      const transferFocus = (pendingVoiceTransferFocus ??= focused);
      void transferFocus.then(
        () => {
          if (sessionsStore.state.activeId !== target || pendingVoiceTransferTarget !== target) return;
          deferredVoiceOwnershipFrame = undefined;
          pendingVoiceTransferFocus = undefined;
          pendingVoiceTransferTarget = undefined;
          dispatchChannelFrame(deferred);
          completeSessionTransfer(target);
        },
        (error: unknown) => {
          if (pendingVoiceTransferFocus === transferFocus) pendingVoiceTransferFocus = undefined;
          reportPluginFocusFailure(error);
        },
      );
    } else {
      void focused.catch(reportPluginFocusFailure);
    }

    const desired = new Set<string>();
    if (target !== null && !dormantTarget && byId[target].attach !== 'refused') desired.add(target);
    if (currentVoiceOwner !== null && currentVoiceOwner in byId) desired.add(currentVoiceOwner);
    for (const sessionId of pendingCaptureSessions.state) {
      if (sessionId in byId) desired.add(sessionId);
    }
    for (const sessionId of heldSessionChannels.state.keys()) {
      if (sessionId in byId && !byId[sessionId].summary.dormant) desired.add(sessionId);
    }
    const held = new Set<string>(desired);
    if (target !== null) held.add(target);
    if (currentVoiceOwner !== null) held.add(currentVoiceOwner);
    if (pendingVoiceTransferTarget !== undefined) held.add(pendingVoiceTransferTarget);
    for (const sessionId of pendingCaptureSessions.state) held.add(sessionId);
    for (const sessionId of heldSessionChannels.state.keys()) held.add(sessionId);
    namedHosts?.watchSessions(desired);
    // The local hub knows only its own sessions; other hosts are watched by their own runtime.
    for (const sessionId of desired) if (splitHostId(sessionId) !== undefined) desired.delete(sessionId);
    if (force) clearSubscriptions();
    if (!subscriptionReady) {
      evictUnheldSessionStores(held);
      evictUnheldSessionWebPlugins(held);
      return;
    }
    for (const sessionId of subscribed) {
      if (desired.has(sessionId)) continue;
      subscribed.delete(sessionId);
      endSessionReplay(sessionId);
      disconnectCaptures(sessionId);
    }
    for (const sessionId of desired) subscribed.add(sessionId);
    socket.watchSessions(desired);
    const allSelectedTypes = new Map<string, readonly string[]>();
    const selectedTypes = new Map<string, readonly string[]>();
    for (const [sessionId, counts] of heldSessionChannelTypes.state) {
      const summary = sessionsStore.state.byId[sessionId]?.summary;
      if (summary === undefined || summary.dormant === true || byId[sessionId].attach === 'refused') continue;
      const types = [...counts.keys()];
      if (types.length === 0) continue;
      allSelectedTypes.set(sessionId, types);
      if (splitHostId(sessionId) === undefined) selectedTypes.set(sessionId, types);
    }
    namedHosts?.watchSelectedChannels(allSelectedTypes);
    socket.watchSelectedChannels?.(selectedTypes);
    evictUnheldSessionStores(held);
    evictUnheldSessionWebPlugins(held);
  };

  /** A session that left takes its page state with it. */
  const dropSession = (sessionId: string): void => {
    recallIdleNotices((id) => id === sessionId);
    disconnectCaptures(sessionId);
    if (saved?.sessionId === sessionId) disposeSaved();
    dropComposerState(sessionId);
    dropSessionStore(sessionId);
    removeSessionWebPluginRuntime(sessionId);
    dropThreads(sessionId);
    dropTransientTabs(sessionId);
    subscribed.delete(sessionId);
    panelOwners.delete(sessionId);
    if (currentVoiceOwner === sessionId) currentVoiceOwner = null;
  };
  runtimeDropSession = dropSession;

  let reportedReady = false;
  let stopped = false;
  // Baseline timings of the local hub socket: each wait for it to open, then the first list read after it opened.
  let socketWaitingSince: number | undefined = performance.now();
  let socketOpened = false;
  let backlogSince: number | undefined;

  // The latest Chord rows. An HTTP answer can be older than them, so live status always wins over it.
  let hubSessions: readonly (Omit<HubSessionView, 'backgroundWorkActive'> & {
    backgroundWorkActive?: boolean | null;
  })[] = [];

  // Until the first whole list answers, only the routed session opens, from whichever names it first: the hub or its
  // own workspace's list. Both answer for this caller's rights, and routing still waits for the whole list.
  const listedRows = new Map<string, Record<string, unknown>>();
  /** Sessions opened early. True once the hub has named one, so a hub snapshot without it is a withdrawal. */
  const boundEarly = new Map<string, boolean>();
  const bindRoutedSession = (): void => {
    const { activeId, byId } = sessionsStore.state;
    if (reportedReady || activeId === null || splitHostId(activeId) !== undefined || EffectRecord.has(byId, activeId))
      return;
    const live = hubSessions.find((session) => session.id === activeId);
    const listed = listedRows.get(activeId);
    if (live === undefined && listed === undefined) return;
    boundEarly.set(activeId, live !== undefined);
    applySessionUpsert({ session: { ...listed, ...live } });
  };
  /** Follows the hub for sessions opened early, since a stalled list cannot. */
  const followEarlySessions = (
    sessions: readonly (Omit<HubSessionView, 'backgroundWorkActive'> & { backgroundWorkActive?: boolean | null })[],
  ): void => {
    for (const [id, live] of boundEarly) {
      const session = sessions.find((row) => row.id === id);
      if (session !== undefined) {
        boundEarly.set(id, true);
        applySessionUpsert({ session });
      } else if (live) {
        boundEarly.delete(id);
        // An answer already on its way may still list it. Unsent text is kept, since the hub can miss a session briefly.
        abandonListing();
        applySessionRemoved({ sessionId: id });
        removeSessionWebPluginRuntime(id);
        dropSessionStore(id);
        dropThreads(id);
      }
    }
  };

  /** Replaces the whole list; a session that left takes its page state with it. */
  const applySessionList = (sessions: unknown[], atStart: typeof sessionsStore.state.byId): void => {
    if (!reportedReady) {
      reportedReady = true;
      recordBrowserPerformance({ name: 'web.browser.ready', duration_ms: browserReadyDuration() });
    }
    const present = new Set(
      sessions.flatMap((session) => (isRecord(session) && typeof session.id === 'string' ? [session.id] : [])),
    );
    // The local list owns only unqualified ids; another host's sessions belong to that host's list.
    for (const [id, meta] of EffectRecord.toEntries(sessionsStore.state.byId)) {
      if (present.has(id) || splitHostId(id) !== undefined) continue;
      // A create response or authorized hub addition may have arrived during either request.
      // Only protect new rows from this older answer, not from the next reconciliation.
      if (!EffectRecord.has(atStart, id)) sessions.push(meta.summary);
      else dropSession(id);
    }
    const live = new Map(hubSessions.map((session) => [session.id, session]));
    applySessionsSnapshot({
      sessions: sessions.map((session) =>
        isRecord(session) && typeof session.id === 'string' ? { ...session, ...live.get(session.id) } : session,
      ),
    });
    syncSubscription();
  };

  // The session and workspace lists come from HTTP. One refresh runs at a time; a request
  // during one runs again after it, so the last answer always reflects the latest change.
  let listing = false;
  let listingGeneration = 0;
  let listingAbort: AbortController | undefined;
  let relist = false;
  /** Drops the running list, whose answers may predate a change of connection or rights. */
  const abandonListing = (): void => {
    listingGeneration += 1;
    listingAbort?.abort();
    listedRows.clear();
  };
  const refreshSessions = (): void => {
    if (listing) {
      relist = true;
      return;
    }
    listing = true;
    const generation = listingGeneration;
    // A list requested before the socket opened can miss what changed meanwhile, so it settles no backlog.
    const backlog = backlogSince;
    const atStart = sessionsStore.state.byId;
    const controller = new AbortController();
    listingAbort = controller;
    const aborted = Effect.callback<never, { _tag: 'Abort'; reason: unknown }>((resume) => {
      const onAbort = () => resume(Effect.fail({ _tag: 'Abort' as const, reason: controller.signal.reason }));
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener('abort', onAbort, { once: true });
      return Effect.sync(() => {
        controller.signal.removeEventListener('abort', onAbort);
      });
    });
    const listTask = Effect.gen(function* () {
      const current = (): boolean => !stopped && generation === listingGeneration && !controller.signal.aborted;
      const lists = new Map<string, ReturnType<typeof listSessions>>();
      const list = (workspaceId: string): ReturnType<typeof listSessions> => {
        const started = lists.get(workspaceId);
        if (started !== undefined) return started;
        const answer = listSessions([workspaceId], controller.signal).then((listed) => {
          if (!reportedReady && 'sessions' in listed && current()) {
            for (const row of listed.sessions) {
              if (isRecord(row) && typeof row.id === 'string' && !listedRows.has(row.id)) listedRows.set(row.id, row);
            }
            bindRoutedSession();
          }
          return listed;
        });
        lists.set(workspaceId, answer);
        return answer;
      };
      // Workspaces this page already knows answer beside the workspace list; only new ones wait for it.
      for (const id of EffectRecord.keys(workspacesStore.state.byId)) if (splitHostId(id) === undefined) void list(id);
      const workspaces = yield* Effect.tryPromise({
        try: () => listWorkspaces(controller.signal),
        catch: (error: unknown) => ({ _tag: 'ListError' as const, error }),
      });
      if ('error' in workspaces || !current()) return;
      // The routed session may need its workspace while another workspace's list is still out.
      if (!reportedReady) applyWorkspacesSnapshot({ workspaces: workspaces.workspaces });
      const answers = yield* Effect.forEach(
        workspaces.workspaces,
        (workspace) =>
          Effect.tryPromise({
            try: () => list(workspace.id),
            catch: (error: unknown) => ({ _tag: 'ListError' as const, error }),
          }),
        { concurrency: 'unbounded' },
      );
      if (!current()) return;
      const sessions: unknown[] = [];
      for (const answer of answers) {
        // One failed workspace fails the whole list, so a partial answer never drops live sessions.
        if ('error' in answer) return;
        sessions.push(...answer.sessions);
      }
      const count = sessions.length;
      applyWorkspacesSnapshot({ workspaces: workspaces.workspaces });
      applySessionList(sessions, atStart);
      if (backlog === undefined || backlog !== backlogSince) return;
      backlogSince = undefined;
      recordBrowserPerformance({
        name: 'web.browser.backlog',
        duration_ms: performance.now() - backlog,
        count,
      });
    });
    void Effect.runPromise(
      listTask.pipe(
        Effect.raceFirst(aborted),
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.sync(() => {
              controller.abort();
            }),
        }),
        Effect.result,
      ),
    )
      .then((result) => {
        if (result._tag === 'Failure' && !controller.signal.aborted) {
          clientLogger.error(
            'Session listing failed.',
            result.failure._tag === 'ListError' ? result.failure.error : result.failure.reason,
          );
        }
      })
      .finally(() => {
        if (listingAbort === controller) listingAbort = undefined;
        controller.abort();
        listedRows.clear();
        listing = false;
        if (!relist || stopped) return;
        relist = false;
        refreshSessions();
      });
  };

  const socket = createProtocolHubSocket(protocol.client, {
    onAccess(rights) {
      const previous = sessionsStore.state.interactions ?? {};
      applySessionInteractions(rights);
      // New keys accompany creates. Changed or withdrawn rights require a fresh authorized list.
      if (
        subscriptionReady &&
        EffectRecord.keys(previous).some((id) => splitHostId(id) === undefined && previous[id] !== rights[id])
      ) {
        abandonListing();
        refreshSessions();
      }
    },
    onLifecycle: (snapshots) => applySessionLifecycleSnapshot(snapshots),
    onAssistantSettings: (settings) => applySessionAssistantSettings(settings),
    // Chord is caller-filtered. Accept only additive snapshots in known local workspaces;
    // interaction rights still come exclusively from the separate access feed.
    onSessions(sessions) {
      const previous = hubSessions;
      hubSessions = sessions;
      // The router treats a hydrated list as authoritative for missing sessions. Keep early
      // hub status for applySessionList, but let the first HTTP list establish membership.
      if (!reportedReady) {
        followEarlySessions(sessions);
        bindRoutedSession();
        refreshSessions();
        return;
      }
      const { byId } = sessionsStore.state;
      const ids = new Set(sessions.map((session) => session.id));
      const missing = EffectRecord.keys(byId).some((id) => splitHostId(id) === undefined && !ids.has(id));
      const ambiguous = sessions.some(({ id, workspaceId }) => {
        if (!id || splitHostId(id) !== undefined) return true;
        if (EffectRecord.has(byId, id)) return byId[id].summary.workspaceId !== workspaceId;
        return (
          !subscriptionReady ||
          !workspaceId ||
          splitHostId(workspaceId) !== undefined ||
          !EffectRecord.has(workspacesStore.state.byId, workspaceId)
        );
      });
      if (missing || ambiguous || ids.size !== sessions.length || previous.some(({ id }) => !ids.has(id))) {
        // Membership needs HTTP confirmation, but a stalled list must not freeze known rows at their
        // pre-disconnect phase. Never add, remove or move a session from an ambiguous snapshot.
        if (subscriptionReady && ids.size === sessions.length) {
          const live = new Map(sessions.map((session) => [session.id, session]));
          const local = EffectRecord.values(byId).filter(({ summary }) => splitHostId(summary.id) === undefined);
          applySessionsSnapshot({
            sessions: local.map(({ summary }) => {
              const row = live.get(summary.id);
              return row && row.workspaceId === summary.workspaceId ? row : summary;
            }),
          });
        }
        refreshSessions();
        return;
      }
      applySessionsSnapshot({ sessions });
    },
    onWorkspaces() {
      refreshSessions();
    },
    onNotice(sessionId, frame) {
      // The focused presentation already renders its own frames. The hub trims
      // dialog frames to their prompt text, so those only ever raise an alert.
      if (
        frame.type !== 'extension_ui_request' &&
        frame.type !== PO_IDLE_NOTICE_INVALIDATED_FRAME &&
        sessionId !== sessionsStore.state.activeId
      )
        applyPresentationFrame(sessionId, frame, false);
      alertFromHub(sessionId, frame);
    },
    // A thread folds like a session of its own, under a key of its own.
    onThreadFrame(sessionId, threadId, frame) {
      if (applyThreadTranscriptFrame(sessionId, threadId, frame)) return;
      applyThreadFrame(threadStoreKey(sessionId, threadId), frame);
    },
    onChannel(frame) {
      if (typeof frame.sessionId === 'string' && sessionsStore.state.byId[frame.sessionId]?.attach === 'refused')
        return;
      // A voice handoff must focus the destination plugin runtime before its
      // ownership frame starts capture there. Otherwise route-driven plugin
      // teardown disconnects the fresh capture and leaves it only looking live.
      const owner = committedVoiceOwner(frame);
      if (owner !== undefined) {
        const transfer = currentVoiceOwner !== null && owner !== null && owner !== currentVoiceOwner;
        currentVoiceOwner = owner;
        if (transfer) {
          pendingVoiceTransferTarget = owner;
          pendingVoiceTransferFocus = undefined;
          deferredVoiceOwnershipFrame = frame;
          beginSessionTransfer(owner);
          navigateToTransferredSession(owner);
          setActiveSession(owner);
          syncSubscription();
          return;
        }
        if (pendingVoiceTransferTarget !== undefined && pendingVoiceTransferTarget !== owner) {
          const cancelledTarget = pendingVoiceTransferTarget;
          pendingVoiceTransferTarget = undefined;
          pendingVoiceTransferFocus = undefined;
          deferredVoiceOwnershipFrame = undefined;
          completeSessionTransfer(cancelledTarget);
        }
        if (pendingVoiceTransferTarget === owner) {
          deferredVoiceOwnershipFrame = frame;
          return;
        }
      }
      // Unclaimed channel types are dropped silently.
      dispatchChannelFrame(frame);
      dispatchHeldSessionChannel(frame);
      if (owner !== undefined) syncSubscription();
    },
    onOpen() {
      backlogSince = performance.now();
      if (socketWaitingSince !== undefined)
        recordBrowserPerformance({
          name: 'web.browser.session_socket_ready',
          duration_ms: backlogSince - socketWaitingSince,
          attributes: { kind: socketOpened ? 'reconnect' : 'initial' },
        });
      socketWaitingSince = undefined;
      socketOpened = true;
      publishHostConnectivity('local', 'connected');
      subscriptionReady = true;
      syncSubscription(true);
      notifyHubConnected();
      // A reconnect may have missed list changes.
      refreshSessions();
    },
    onClose() {
      // The hub also closes before its first open; that wait keeps its start.
      socketWaitingSince ??= performance.now();
      backlogSince = undefined;
      publishHostConnectivity('local', 'reconnecting');
      recallIdleNotices((id) => splitHostId(id) === undefined);
      hubSessions = [];
      abandonListing();
      subscriptionReady = false;
      disconnectCaptures();
      if (saved && !splitHostId(saved.sessionId)) detachSaved();
      markSocketClosed();
      clearSubscriptions();
    },
    // Plugins changed on the server: re-read what the page derives from it, as after a reconnect.
    onCompositions() {
      sidebarRevision += 1;
      syncSubscription();
      notifyHubConnected('composition');
    },
    // Heard once, after onClose: the socket stays down until the page reloads with newer code.
    onUpdateRequired: markUpdateRequired,
  });

  ackDelivery = (sessionId, eventKey) => socket.ackNotificationDelivery?.(sessionId, eventKey);
  bindTransport(
    (frame) => socket.send(frame),
    (...args) => socket.invokePlugin(...args),
    (sessionId, threadId) => socket.watchThread(sessionId, threadId),
    (request, signal) => socket.readHome(request, signal),
  );
  resubscribeThreads();
  // Focus changes come from routing; the runtime follows them with
  // subscribe/unsubscribe so features never touch the wire protocol.
  namedHosts = startPairedHostRuntime({
    beginInventory: beginHostInventoryRequest,
    onConnectivity: publishHostConnectivity,
    onFrame: applyPresentationFrame,
    onToolFrame: applyToolFrame,
    onNotice: alertFromHub,
    onDisconnect: (hostId) => recallIdleNotices((id) => splitHostId(id)?.hostId === hostId),
    onChanged: () => syncSubscription(),
    onRemoved: dropSession,
  });
  const unbindInventory = bindInventoryRefresh(namedHosts.refresh);
  const dockSubscription = uiStore.subscribe(() => syncSubscription());
  const workspaceSubscription = workspacesStore.subscribe(() => syncSubscription());
  const subscription = sessionsStore.subscribe(() => {
    bindRoutedSession();
    syncSubscription();
  });
  refreshSessions();
  const captureSubscription = pendingCaptureSessions.subscribe(() => syncSubscription());
  const heldSubscription = heldSessionChannels.subscribe(() => syncSubscription());
  const heldTypesSubscription = heldSessionChannelTypes.subscribe(() => syncSubscription());

  return () => {
    stopped = true;
    publishHostConnectivity('local', 'offline');
    recallIdleNotices(() => true);
    if (runtimeDropSession === dropSession) runtimeDropSession = undefined;
    abandonListing();
    window.removeEventListener?.('pagehide', saveComposerDrafts);
    stopBundleWatch();
    stopFileLinkModes();
    stopCloudHttp();
    namedHosts?.stop();
    unbindInventory();
    toolCompletionTabs.dispose();
    subscription.unsubscribe();
    dockSubscription.unsubscribe();
    workspaceSubscription.unsubscribe();
    clearSidebar();
    captureSubscription.unsubscribe();
    heldSubscription.unsubscribe();
    heldTypesSubscription.unsubscribe();
    disposeSaved();
    clearSubscriptions();
    void focusSessionWebPlugins(null, undefined);
    stopCloud();
    protocol.stop();
    disconnectCaptures();
    releaseTransport();
    socket.close();
  };
}
