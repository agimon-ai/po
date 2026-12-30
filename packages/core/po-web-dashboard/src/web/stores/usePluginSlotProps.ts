import {
  t,
  type OpenSettingsOptions,
  type SlotDeclaration,
  type SpaceHandoffOutcome,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { browserTransport, fetchWithStepUp, fetchWithStepUpForHost } from '@agimon-ai/po-web-security/browser';
import { useNavigate, useRouter } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useCallback, useContext, useMemo, useSyncExternalStore } from 'react';

import { resolveModes } from '../lib/composition';
import { dashboardLogger } from '../lib/dashboardLogger';
import { DashboardRendererContext } from '../lib/dashboardRenderers';
import { handoffDraft } from '../lib/draftHandoff';
import { defaultHostId, isHostId, qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { createGeneralSessionRequest, createWorkspaceSession } from '../lib/hubApi';
import { organizationNavigation } from '../lib/organizationNavigation';
import { HOST_SLOTS, hostSlotFillsForHost, subscribeWebPluginRegistry } from '../lib/pluginRegistry';
import { pluginSessionContext, pluginSlotFills, pluginSlotProps } from '../lib/pluginSlotProps';
import { focusDraft } from '../lib/promptFocus';
import { liveSessionOptions } from '../lib/sessionRailModel';
import { canonicalSettingsSection, isVaultEnvironmentId } from '../lib/settingsNavigation';
import { movedSettingsLayer, REPOSITORY_SECTION_PREFIX, settingsSection } from '../lib/settingsSections';
import {
  type AuthorOpenSourceAdapter,
  createOriginBoundSpaceTransport,
  executeSpaceHandoff,
} from '../lib/spaceHandoff';
import { accountStore } from './accountStore';
import { submitCapture } from './captureStore';
import {
  appendComposerDraft,
  attachComposerCapture,
  attachComposerContext,
  takeComposerDraft,
  composerStore,
  isProtectedComposerDraft,
} from './composerStore';
import { dashboardStateFor } from './dashboardStateStore';
import { pushInAppNotice } from './inAppNoticeStore';
import { OrganizationBindings } from './organizationBindingsStore';
import { addDashboardCoordinator } from './railDialogStore';
import { holdSessionChannels, holdSessionChannelTypes, holdVoiceSession } from './sessionChannelHoldsStore';
import { resolveSessionLiveStatus, useSessionLiveStatus } from './sessionLiveStatusStore';
import { applySessionUpsert, sessionsStore, waitForSession } from './sessionsStore';
import { sessionStoreFor } from './sessionStore';
import { transcriptEntry } from './transcriptEntryStore';
import {
  closeTransientTab,
  openTransientTab,
  setTransientTabSession,
  resolveTransientTab,
  retargetTransientTab,
  updateTransientTabLabel,
} from './transientTabsStore';
import { setDockOpen, setDockTab } from './uiStore';
import { useOpenTab } from './useOpenTab';
import { useWebPluginRegistry } from './useWebPluginRegistry';
import { applyWorkspaceUpsert, workspaceHostLabelsStore, workspacesStore } from './workspacesStore';

let pendingSessionNavigation: AbortController | undefined;
const NO_SUBSCRIPTION = (): void => undefined;

/**
 * Opens a settings page on the computer `settingsHost` names, such as a sign-in a plugin needs. A page that moved
 * goes to its plugin's own page; an unknown id is logged and left alone, since the plugin asked for a page this
 * host does not have.
 */
export function useOpenSettings(
  settingsHost: string | undefined,
  settingsWorkspace: string | undefined,
  onOpen?: () => void,
  canOpenVault = true,
): (section: string, options?: OpenSettingsOptions) => void {
  const navigate = useNavigate();
  return useCallback(
    (section: string, options?: OpenSettingsOptions) => {
      const destination = canonicalSettingsSection(section);
      const owner = splitHostId(destination);
      const environmentId = options?.environmentId;
      if (
        environmentId !== undefined &&
        ((owner?.localId ?? destination) !== 'vault' || !isVaultEnvironmentId(environmentId))
      )
        return;
      if (
        (owner?.localId ?? destination) === 'vault' &&
        (!canOpenVault || (owner && owner.hostId !== (settingsHost ?? defaultHostId())))
      )
        return;
      const id =
        settingsHost && settingsHost !== defaultHostId() && !owner
          ? qualifyHostId(settingsHost, destination)
          : destination;
      const moved = movedSettingsLayer(id);
      if (moved === undefined && settingsSection(id) === undefined) {
        dashboardLogger.warn(`openSettings: no settings page '${id}' on this host.`);
        return;
      }
      onOpen?.();
      const scope =
        moved !== undefined && id.startsWith(REPOSITORY_SECTION_PREFIX) ? ('workspace' as const) : undefined;
      const search =
        settingsWorkspace === undefined && environmentId === undefined && scope === undefined
          ? {}
          : {
              search: {
                ...(settingsWorkspace === undefined ? {} : { workspace: settingsWorkspace }),
                ...(environmentId === undefined ? {} : { environmentId }),
                ...(scope === undefined ? {} : { scope }),
              },
            };
      if (moved !== undefined)
        void navigate({ to: '/plugins/$pluginId', params: { pluginId: moved }, hash: 'settings', ...search });
      else void navigate({ to: '/settings/$section', params: { section: id }, hash: options?.anchor, ...search });
    },
    [navigate, onOpen, settingsHost, settingsWorkspace, canOpenVault],
  );
}
function useSummaryField(
  sessionId: string | null,
  key: 'workspaceId' | 'parentSessionId' | 'sessionProvenance',
): string | undefined {
  return useStore(sessionsStore, (state) => (sessionId === null ? undefined : state.byId[sessionId]?.summary[key]));
}

/** The props a plugin component receives for a session, with the host's navigation and facts bound in. */
export function usePluginSlotProps(
  sessionId: string | null,
  onOpen?: () => void,
  sessionReservationId?: string,
  workspaceId?: string,
  pageHostId?: string,
  {
    outbackVoiceMode,
    externalVoiceControls = false,
    insertDraftAtCaret = false,
    outbackVoice = false,
  }: {
    outbackVoiceMode?: WebPluginSlotProps['outbackVoiceMode'];
    externalVoiceControls?: boolean;
    insertDraftAtCaret?: boolean | undefined;
    outbackVoice?: boolean;
  } = {},
): WebPluginSlotProps {
  const tabOwnerId = useStore(sessionsStore, (state) =>
    sessionId === state.activeId ? (state.tabOwnerId ?? sessionId) : sessionId,
  );
  const ownerLiveStatus = useSessionLiveStatus(sessionId);
  const renderers = useContext(DashboardRendererContext);
  const store = sessionStoreFor(sessionId);
  const compacting = useStore(store, (state) => state.compacting);
  const statuses = useStore(store, (state) => state.statuses);
  const catalog = useStore(store, (state) => state.modes);
  const widgets = useStore(store, (state) => state.widgets);
  const context = useStore(store, (state) => state.context);
  const contextInventory = useMemo(() => context?.groups.flatMap((group) => group.items) ?? [], [context]);
  // Selected field by field so a summary upsert that changes none of them keeps the same object.
  const known = useStore(sessionsStore, (state) => sessionId !== null && state.byId[sessionId] !== undefined);
  const voiceSessionName = useStore(sessionsStore, (state) =>
    outbackVoice && sessionId ? state.byId[sessionId]?.summary.name : undefined,
  );
  const sessionWorkspaceId = useSummaryField(sessionId, 'workspaceId');
  const parentSessionId = useSummaryField(sessionId, 'parentSessionId');
  const sessionProvenance = useSummaryField(sessionId, 'sessionProvenance');
  const sessionContext = useMemo(
    () =>
      pluginSessionContext(
        sessionId,
        known ? { workspaceId: sessionWorkspaceId, parentSessionId, sessionProvenance } : undefined,
      ),
    [known, parentSessionId, sessionId, sessionProvenance, sessionWorkspaceId],
  );
  // Only Po Desktop binds an account, and its sign-in reaches Po Cloud through the loopback proxy.
  const signedIn = useStore(accountStore, (state) => state.status.signedIn);
  const accountChecked = useStore(accountStore, (state) => state.checked);
  const draftOwnerKey = useStore(accountStore, (state) => state.draftOwnerKey);
  const sessionHostId = sessionId === null ? undefined : splitHostId(sessionId)?.hostId;
  const hostAuthOwnerEpoch = useStore(
    sessionsStore,
    (state) => state.hostAuthOwnerEpochs?.[sessionHostId ?? 'default'] ?? 0,
  );
  const canInteract = useStore(sessionsStore, (state) =>
    sessionId === null ? false : state.byId[sessionId]?.canInteract === true && !state.byId[sessionId]?.summary.dormant,
  );
  const authGeneration =
    accountChecked && sessionId !== null
      ? `${draftOwnerKey ?? 'local'}:${sessionHostId ?? 'default'}:${hostAuthOwnerEpoch}`
      : undefined;
  const openTab = useOpenTab();
  const registryRevision = useWebPluginRegistry();
  const openPluginTab = useCallback(
    (tabId: string | null) => {
      onOpen?.();
      openTab(tabId);
    },
    [onOpen, openTab],
  );
  const openPluginTransientTab = useCallback(
    (tab: Parameters<typeof openTransientTab>[1]) => {
      if (sessionId === null || tabOwnerId === null) return;
      onOpen?.();
      openTransientTab(
        tabOwnerId,
        tabOwnerId === sessionId ? tab : { ...tab, targetSessionId: tab.targetSessionId ?? sessionId },
      );
      openTab(tab.id);
    },
    [onOpen, openTab, sessionId, tabOwnerId],
  );
  const navigate = useNavigate();
  // Another session the page lists, such as a child a plugin just started. Its upsert can trail the plugin's own
  // response, so wait briefly for it; an id that never shows up is left alone.
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | null;
  const openSession = useCallback<NonNullable<WebPluginSlotProps['openSession']>>(
    (target, options) => {
      pendingSessionNavigation?.abort();
      const controller = new AbortController();
      pendingSessionNavigation = controller;
      const host = pageHostId ?? (options?.transientTab ? splitHostId(sessionId ?? '')?.hostId : undefined);
      if (options?.transientTab && target.includes('/') && splitHostId(target)?.hostId !== (host ?? defaultHostId()))
        return;
      const qualified = host !== undefined && !target.includes('/') ? qualifyHostId(host, target) : target;
      const unsubscribe = options?.transientTab ? router?.history.subscribe(() => controller.abort()) : undefined;
      void waitForSession(qualified)
        .then(async (found) => {
          if (controller.signal.aborted) return;
          const request = options?.transientTab;
          const unavailable = () =>
            pushInAppNotice({
              eventKey: 'child-unavailable:' + qualified,
              title: t('webDashboard.child.unavailable', 'Conversation unavailable'),
              tone: 'info',
            });
          if (!found) {
            if (request) unavailable();
            return;
          }
          if (request) {
            const status = resolveSessionLiveStatus(qualified);
            if (
              status.connection !== 'connected' ||
              status.freshness !== 'live' ||
              status.authorization === 'unknown' ||
              status.authorization === 'denied'
            ) {
              unavailable();
              return;
            }
            const props = pluginSlotProps(
              qualified,
              () => {},
              sessionStoreFor(qualified).state.statuses,
              { open: () => {}, close: () => {} },
              () => {},
              () => {},
              undefined,
              [],
              undefined,
              undefined,
              sessionsStore.state.byId[qualified]?.summary.workspaceId,
            );
            props.ownerLiveStatus = status;
            props.resolveSessionLiveStatus = resolveSessionLiveStatus;
            props.authGeneration = status.authGeneration;
            props.canInteract =
              status.authorization === 'interactive' && !sessionsStore.state.byId[qualified]?.summary.dormant;
            props.holdSessionChannels = holdSessionChannels;
            props.sessionApiTransport = sessionApiTransport;
            const result = await resolveTransientTab(request, {
              sessionId: qualified,
              slotProps: props,
              signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            onOpen?.();
            const latest = resolveSessionLiveStatus(qualified);
            if (
              result.status === 'resolved' &&
              latest.connection === 'connected' &&
              (!props.canInteract || !sessionsStore.state.byId[qualified]?.summary.dormant) &&
              (latest.authorization === 'interactive' || latest.authorization === 'read-only') &&
              latest.authGeneration === status.authGeneration &&
              (!result.tab.targetSessionId ||
                splitHostId(result.tab.targetSessionId)?.hostId === splitHostId(qualified)?.hostId)
            ) {
              openTransientTab(qualified, result.tab);
              void navigate({
                to: '/session/$sessionId/$tabId',
                params: { sessionId: qualified, tabId: result.tab.id },
              });
              return;
            }
            unavailable();
            void navigate({ to: '/session/$sessionId', params: { sessionId: qualified } });
            return;
          }
          onOpen?.();
          if (options?.dockFace) {
            setDockTab(qualified, options.dockFace);
            setDockOpen(true);
            void navigate({ to: '/session/$sessionId', params: { sessionId: qualified } });
            return;
          }
          if (options?.destination) {
            setDockTab(qualified, 'activity');
            setDockOpen(true);
          }
          void navigate({ to: '/session/$sessionId', params: { sessionId: qualified } });
        })
        .finally(() => {
          unsubscribe?.();
          if (pendingSessionNavigation === controller) pendingSessionNavigation = undefined;
        });
    },
    [navigate, onOpen, pageHostId, sessionId, router],
  );
  const openHome = useCallback(
    (options?: { section?: 'approvals'; hostId?: string }) => {
      onOpen?.();
      const targetHost = options?.hostId ?? pageHostId ?? splitHostId(sessionId ?? '')?.hostId;
      if (targetHost !== undefined) {
        dashboardStateFor('home/reporting-host-filter', 'all').setState(() => targetHost);
      }
      void navigate({ to: '/' });
    },
    [navigate, onOpen, pageHostId, sessionId],
  );
  const settingsWorkspace = workspaceId ?? sessionWorkspaceId;
  const settingsHost = pageHostId ?? splitHostId(settingsWorkspace ?? sessionId ?? '')?.hostId;
  const openSettings = useOpenSettings(
    settingsHost,
    settingsWorkspace,
    onOpen,
    sessionId === null || (canInteract && settingsHost === sessionHostId),
  );
  // A plugin page, such as the Calendar or Space; supports host-qualified <hostId>/<pageId> routes.
  const openPage = useCallback(
    (pageId: string, itemId?: string) => {
      const owner = splitHostId(pageId);
      const defaultHost = defaultHostId();
      if (owner !== undefined) {
        const available = hostSlotFillsForHost(HOST_SLOTS.page, owner.hostId).some((fill) => fill.id === owner.localId);
        if (!available) {
          if (owner.localId === 'space') {
            const host = workspaceHostLabelsStore.state[owner.hostId] ?? owner.hostId.slice(0, 8);
            pushInAppNotice({
              eventKey: `space-unavailable:${owner.hostId}:${Date.now()}`,
              title: t('space.handoff.unavailableOnHost', 'Space is not available on {host}.', { host }),
              tone: 'info',
            });
          }
          return;
        }
        onOpen?.();
        const targetPageId = owner.hostId === defaultHost ? owner.localId : pageId;
        void navigate({
          to: '/page/$pageId',
          params: { pageId: targetPageId },
          ...(itemId === undefined ? {} : { search: { item: itemId } }),
        });
        return;
      }

      if (workspaceId === undefined && pageId === 'space') {
        if (!hostSlotFillsForHost(HOST_SLOTS.page, defaultHost).some((fill) => fill.id === 'space')) return;
        onOpen?.();
        void navigate({
          to: '/page/$pageId',
          params: { pageId: 'space' },
          ...(itemId === undefined ? {} : { search: { item: itemId } }),
        });
        return;
      }

      if (!pluginSlotFills(HOST_SLOTS.page, sessionId, workspaceId).some((fill) => fill.id === pageId)) return;
      onOpen?.();
      const search = {
        ...(workspaceId === undefined ? {} : { workspace: workspaceId }),
        ...(itemId === undefined ? {} : { item: itemId }),
      };
      void navigate({
        to: '/page/$pageId',
        params: { pageId },
        ...(Object.keys(search).length === 0 ? {} : { search }),
      });
    },
    [navigate, onOpen, sessionId, workspaceId],
  );
  const openWorkspace = useCallback(
    (target: string) => {
      if (!target.trim()) return;
      onOpen?.();
      void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: target } });
    },
    [navigate, onOpen],
  );
  // Profile pages on a paired host open that host's chart unless the plugin names another host.
  const bindings = useContext(OrganizationBindings);
  const openOrgChart = useCallback(
    (selection?: { host?: string; workspace?: string; session?: string }) => {
      onOpen?.();
      const host =
        selection?.host ??
        pageHostId ??
        splitHostId(workspaceId ?? sessionId ?? '')?.hostId ??
        defaultHostId() ??
        'local';
      void navigate(organizationNavigation({ ...selection, host, view: 'canvas' }, bindings ?? []));
    },
    [navigate, onOpen, pageHostId, workspaceId, sessionId, bindings],
  );
  const openDockFace = useCallback(
    (faceId: string) => {
      if (!faceId.trim()) return;
      setDockTab(sessionId, faceId);
      setDockOpen(true);
    },
    [sessionId],
  );
  // Host surfaces also render outside a router, in tests and stories; there no page is shown.

  const currentPath = (): string => router?.history.location.pathname ?? '';
  const pathname = useSyncExternalStore(
    (listener) => router?.history.subscribe(listener) ?? NO_SUBSCRIPTION,
    currentPath,
    currentPath,
  );
  const rawActivePageId = /^\/page\/([^/]+)/.exec(pathname)?.[1];
  const activePageId = rawActivePageId ? decodeURIComponent(rawActivePageId) : undefined;
  const workspaceOwner = workspaceId === undefined ? undefined : splitHostId(workspaceId);
  const dashboardHost = pageHostId ?? workspaceOwner?.hostId ?? defaultHostId();
  const localWorkspaceId = workspaceOwner?.localId ?? workspaceId;
  const dashboardApi = useMemo(
    () => ({
      key: dashboardHost ?? 'local',
      workspaceId: localWorkspaceId,
      request: dashboardHost === undefined ? fetchWithStepUp : fetchWithStepUpForHost(dashboardHost),
    }),
    [dashboardHost, localWorkspaceId],
  );
  const defaultSpaceHost = defaultHostId();
  const spaceOrigin =
    pageHostId ?? splitHostId(sessionId ?? '')?.hostId ?? splitHostId(settingsWorkspace ?? '')?.hostId;
  const spaceHostLabel = useStore(workspaceHostLabelsStore, (labels) => labels[spaceOrigin ?? defaultSpaceHost ?? '']);
  const spaceTransport = useMemo(
    () =>
      createOriginBoundSpaceTransport(
        { pageHostId: spaceOrigin, sessionId: null },
        {
          defaultHostId: () => defaultSpaceHost,
          isPairedHost: () => spaceHostLabel !== undefined,
          hostLabel: () => spaceHostLabel,
          localRequest: fetchWithStepUp,
          hostRequest: fetchWithStepUpForHost,
        },
      ),
    [defaultSpaceHost, spaceHostLabel, spaceOrigin],
  );
  const openSpaceItemInSession = useCallback<NonNullable<WebPluginSlotProps['openSpaceItemInSession']>>(
    async (request) => {
      const targetHost = request.hostId ?? spaceTransport.hostId;
      const resolveStoredKey = (
        rawId: string | undefined,
        byId: Readonly<Record<string, unknown>>,
      ): string | undefined => {
        if (!rawId) return undefined;
        if (splitHostId(rawId) !== undefined) return rawId;
        if (targetHost && isHostId(targetHost)) {
          const qualified = qualifyHostId(targetHost, rawId);
          if (byId[qualified] !== undefined || targetHost !== defaultSpaceHost) {
            return qualified;
          }
        }
        return rawId;
      };
      const resolvedRequest = {
        ...request,
        sessionId: resolveStoredKey(request.sessionId, sessionsStore.state.byId),
        workspaceId: resolveStoredKey(request.workspaceId, workspacesStore.state.byId),
      };

      const outcome: SpaceHandoffOutcome = await executeSpaceHandoff(resolvedRequest, {
        originHostId: spaceTransport.hostId,
        defaultHostId: defaultSpaceHost,
        isHostAvailable: (hostId) =>
          hostId === defaultSpaceHost || workspaceHostLabelsStore.state[hostId] !== undefined,
        createSession: async ({ hostId, workspaceId: targetWorkspace }) => {
          const outcome = await (targetWorkspace !== undefined
            ? createWorkspaceSession(targetWorkspace, {})
            : createGeneralSessionRequest({}, hostId));
          if (!('sessionId' in outcome)) return { error: outcome.error };
          if (outcome.workspace !== undefined) applyWorkspaceUpsert({ workspace: outcome.workspace }, hostId);
          if (outcome.session !== undefined) applySessionUpsert({ session: outcome.session }, hostId);
          const sessionHost = hostId ?? (targetWorkspace ? splitHostId(targetWorkspace)?.hostId : undefined);
          let qualified = outcome.sessionId;
          if (sessionHost !== undefined && isHostId(sessionHost) && !splitHostId(outcome.sessionId)) {
            const candidate = qualifyHostId(sessionHost, outcome.sessionId);
            if (sessionHost !== defaultSpaceHost || sessionsStore.state.byId[candidate] !== undefined) {
              qualified = candidate;
            }
          }
          return { sessionId: qualified };
        },
        waitForSession,
        navigateToSession: (target) => {
          onOpen?.();
          void navigate({ to: '/session/$sessionId', params: { sessionId: target } });
        },
        openTransientTab,
        getAuthorOpenSource: (targetSessionId) => {
          const targetWs = sessionsStore.state.byId[targetSessionId]?.summary.workspaceId;
          const fills = pluginSlotFills('author.open-source', targetSessionId, targetWs);
          for (const fill of fills) {
            const candidate = fill.data as Record<string, unknown> | undefined;
            if (
              candidate &&
              candidate.version === 1 &&
              (typeof candidate.createTab === 'function' || typeof candidate.createCanvasTab === 'function')
            ) {
              return candidate as unknown as AuthorOpenSourceAdapter;
            }
          }
          return undefined;
        },
        getTargetSlotData: (targetSessionId) => {
          const targetWs = sessionsStore.state.byId[targetSessionId]?.summary.workspaceId;
          return <Data>(declaration: SlotDeclaration<Data>) =>
            pluginSlotFills(declaration.slot, targetSessionId, targetWs).flatMap((fill) =>
              fill.data === undefined
                ? []
                : [{ pluginId: fill.pluginId, id: fill.id, order: fill.order, data: fill.data as Data }],
            );
        },
        subscribePluginRegistry: subscribeWebPluginRegistry,
      });

      if (outcome.outcome !== 'editor' && outcome.reasonCode) {
        const host =
          (targetHost ? workspaceHostLabelsStore.state[targetHost] : undefined) ??
          spaceTransport.hostLabel ??
          t('space.ui.thisComputer', 'This computer');
        const localized =
          outcome.reasonCode === 'host_unavailable'
            ? t('space.handoff.unavailableOnHost', 'Space is not available on {host}.', { host })
            : outcome.reasonCode === 'cross_host'
              ? t(
                  'space.handoff.crossHostRejected',
                  'That session belongs to another computer. Choose a session on {host}.',
                  { host },
                )
              : outcome.reasonCode === 'preview_only'
                ? t('space.handoff.sessionCreatedPreviewOnly', 'Opened as preview only because this file is read-only.')
                : t('space.handoff.authorLoadFailed', 'Session was created, but Author could not open this file.');
        pushInAppNotice({
          eventKey: `space-handoff:${outcome.reasonCode}:${outcome.sessionId ?? targetHost ?? 'local'}:${Date.now()}`,
          title: localized,
          sessionId: outcome.sessionId,
          tone: outcome.outcome === 'failed' ? 'error' : 'info',
        });
        return { ...outcome, reason: localized };
      }

      return outcome;
    },
    [defaultSpaceHost, navigate, onOpen, spaceTransport.hostId, spaceTransport.hostLabel],
  );
  // A chat with one profile: in this surface's workspace when it is a non-session workspace,
  // or a plain general chat on the computer that owns this page or workspace otherwise.
  const chatHost = pageHostId ?? workspaceOwner?.hostId;
  const startChat = useCallback(
    async (profile: string): Promise<string | undefined> => {
      const useWorkspace = workspaceId !== undefined && workspacesStore.state.byId[workspaceId]?.kind !== 'session';
      const outcome = await (useWorkspace
        ? createWorkspaceSession(workspaceId, { selection: { profile } })
        : createGeneralSessionRequest({ selection: { profile } }, chatHost));
      if (!('sessionId' in outcome)) return outcome.error;
      if (outcome.workspace !== undefined) applyWorkspaceUpsert({ workspace: outcome.workspace }, chatHost);
      if (outcome.session !== undefined) applySessionUpsert({ session: outcome.session }, chatHost);
      const target = chatHost === undefined ? outcome.sessionId : qualifyHostId(chatHost, outcome.sessionId);
      if (!(await waitForSession(target)))
        return 'The chat was started but has not appeared yet. It will show up in the list.';
      onOpen?.();
      void navigate({ to: '/session/$sessionId', params: { sessionId: target } });
      return undefined;
    },
    [chatHost, navigate, onOpen, workspaceId],
  );
  const createAssistant = useCallback(
    (profile: string) => {
      const targetWorkspace =
        workspaceId !== undefined && workspacesStore.state.byId[workspaceId]?.kind !== 'session'
          ? workspaceId
          : undefined;
      void addDashboardCoordinator(targetWorkspace, chatHost, profile);
    },
    [chatHost, workspaceId],
  );
  const closePluginTransientTab = useCallback(
    (tabId: string) => {
      if (tabOwnerId !== null) closeTransientTab(tabOwnerId, tabId);
    },
    [tabOwnerId],
  );
  const retargetTab = useCallback<NonNullable<WebPluginSlotProps['setTransientTabSession']>>(
    (tabId, target, retainComposer) => {
      if (tabOwnerId !== null) setTransientTabSession(tabOwnerId, tabId, target, retainComposer);
    },
    [tabOwnerId],
  );
  const appendDraft = useCallback(
    (text: string) => appendComposerDraft(sessionId, text, insertDraftAtCaret),
    [sessionId, insertDraftAtCaret],
  );
  const takeDraft = useCallback(() => takeComposerDraft(sessionId), [sessionId]);
  const attachContext = useCallback(
    (item: Parameters<typeof attachComposerContext>[1]) => attachComposerContext(sessionId, item),
    [sessionId],
  );
  const attachCapture = useCallback(
    (capture: Parameters<typeof attachComposerCapture>[1]) => attachComposerCapture(sessionId, capture),
    [sessionId],
  );
  const capture = useCallback(
    (value: Parameters<typeof submitCapture>[1]) =>
      sessionId && isProtectedComposerDraft(composerStore.state[sessionId])
        ? Promise.resolve()
        : submitCapture(sessionId, value),
    [sessionId],
  );
  const registeredModes = useMemo(() => catalog?.modes.map((mode) => mode.id), [catalog]);
  const activeModes = useMemo(
    () =>
      resolveModes(statuses, widgets, catalog)
        .filter((mode) => mode.availability === 'on')
        .map((mode) => mode.name),
    [catalog, statuses, widgets],
  );

  return useMemo(() => {
    const props = pluginSlotProps(
      sessionId,
      openPluginTab,
      statuses,
      { open: openPluginTransientTab, close: closePluginTransientTab },
      appendDraft,
      attachContext,
      attachCapture,
      contextInventory,
      capture,
      sessionReservationId,
      workspaceId,
    );
    if (sessionId) props.sessionApiTransport = sessionApiTransport;
    props.renderThread = (threadId, options) =>
      sessionId === null ? null : (renderers?.thread(sessionId, threadId, options) ?? null);
    props.renderSessionActivity = () =>
      sessionId === null ? null : (renderers?.activity(sessionId, () => openPluginTab(null)) ?? null);
    props.renderSessionTranscript = (targetId, options) => renderers?.transcript(targetId, options) ?? null;
    props.compacting = compacting;
    props.activeModes = activeModes;
    if (outbackVoiceMode) props.outbackVoiceMode = outbackVoiceMode;
    if (externalVoiceControls) props.externalVoiceControls = true;
    if (voiceSessionName) props.outbackVoiceSessionName = voiceSessionName;
    if (registeredModes !== undefined) props.registeredModes = registeredModes;
    if (sessionContext !== undefined) props.sessionContext = sessionContext;
    props.holdSessionChannels = holdSessionChannels;
    props.holdSessionChannelTypes = holdSessionChannelTypes;
    props.holdVoiceSession = holdVoiceSession;
    props.ownerLiveStatus = ownerLiveStatus;
    props.resolveSessionLiveStatus = resolveSessionLiveStatus;
    if (sessionId && renderers?.childConversation)
      props.renderChildConversation = (spec) => renderers.childConversation?.(sessionId, spec);
    if (tabOwnerId) {
      props.retargetTransientTab = (id, patch) => retargetTransientTab(tabOwnerId, id, patch);
      props.updateTransientTabLabel = (id, label) => updateTransientTabLabel(tabOwnerId, id, label);
    }
    props.supportsSessionTransientTab = true;
    props.openSession = openSession;
    props.startChat = startChat;
    props.createAssistant = createAssistant;
    props.openSettings = openSettings;
    props.openPage = openPage;
    props.dashboardApi = dashboardApi;
    props.spaceTransport = spaceTransport;
    props.draftOwnerKey = draftOwnerKey;
    props.canInteract = canInteract;
    if (sessionId && canInteract) {
      props.handoffComposerDraft = (text) =>
        handoffDraft(sessionId, text, {
          eligible: () => {
            const { activeId, tabOwnerId, byId } = sessionsStore.state;
            const entry = byId[sessionId];
            return (
              !isProtectedComposerDraft(composerStore.state[sessionId]) &&
              activeId === sessionId &&
              (tabOwnerId ?? activeId) === sessionId &&
              entry?.canInteract === true &&
              !entry.summary.dormant
            );
          },
          append: appendDraft,
          reveal: () => openPluginTab(null),
          focus: () => focusDraft(sessionId),
        });
    }
    if (authGeneration !== undefined) props.authGeneration = authGeneration;
    props.transcriptEntry = transcriptEntry;
    props.openSpaceItemInSession = openSpaceItemInSession;
    props.openWorkspace = openWorkspace;
    props.openOrgChart = openOrgChart;
    props.openDockFace = openDockFace;
    props.supportsSessionDestination = true;
    props.supportsSessionDockFace = true;
    props.openHome = openHome;
    if (activePageId !== undefined) props.activePageId = activePageId;
    if (signedIn) props.poCloud = { label: 'Po Cloud' };
    props.setTransientTabSession = retargetTab;
    props.takeComposerDraft = takeDraft;
    // ponytail: global server methods go to the default host only, so linked hosts' sessions stay out until a call can name its host.
    props.listSessions = () =>
      liveSessionOptions(sessionsStore.state, workspacesStore.state.byId, sessionId, undefined, Date.now());
    return props;
  }, [
    ownerLiveStatus,
    tabOwnerId,
    registeredModes,
    activeModes,
    compacting,
    appendDraft,
    voiceSessionName,
    externalVoiceControls,
    outbackVoiceMode,
    takeDraft,
    attachCapture,
    attachContext,
    capture,
    closePluginTransientTab,
    contextInventory,
    openPluginTab,
    openPluginTransientTab,
    openPage,
    openSession,
    openHome,
    startChat,
    createAssistant,
    openSettings,
    openWorkspace,
    openOrgChart,
    openDockFace,
    workspaceId,
    activePageId,
    dashboardApi,
    spaceTransport,
    draftOwnerKey,
    canInteract,
    authGeneration,
    openSpaceItemInSession,
    signedIn,
    registryRevision,
    renderers,
    sessionId,
    retargetTab,
    sessionContext,
    sessionReservationId,
    statuses,
  ]);
}

function sessionApiTransport(input: string, init?: RequestInit) {
  return browserTransport.fetch(input, init);
}
