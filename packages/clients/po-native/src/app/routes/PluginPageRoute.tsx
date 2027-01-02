import type { AssistantActionRef } from '@agimon-ai/po-core/apiContracts';
import { t } from '@agimon-ai/po-core/native';
import { EmptyState } from '@agimon-ai/po-native-components';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import {
  subscribeWebPluginRegistry,
  applySessionUpsert,
  applyWorkspaceUpsert,
  waitForSession,
  sessionsStore,
  workspacesStore,
  qualifyHostId,
  splitHostId,
  webPluginRegistryForHost,
  HOST_SLOTS,
  hostSlotFills,
  webPluginRegistryRevision,
  ToolRendererBoundary,
  assistantCoordinatorBlocked,
} from '@agimon-ai/po-web-dashboard/core';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useMemo, useState, useSyncExternalStore } from 'react';

import { homePageRoute } from '../../components/homeApps';
import { createRichActivityRenderers, nativeSaveFile } from '../../components/richActivity/createRichActivityRenderers';
import { CoordinatorProfileSheet } from '../../components/SessionSheets';
import { apiTransportForHost, transportForHost } from '../../services/apiTransport';
import { isCloudHost } from '../../services/cloudHosts';
import { currentSession, hostDisplayName } from '../../services/deviceTrust';
import { addCoordinator, createGeneralSession, createWorkspaceSession } from '../../services/hostActions';
import { pushAssistantAction } from '../controllers/sessionTaps';
import type { HostRuntimeState } from '../hostRuntimes';
import { resolveNativeSpaceHostId, resolveNativeSpaceTransport } from '../spaceTransport';
import { notYetVisible, useCalendarHostProps, useOpenWorkspace } from './shared';
import type { Routes } from './types';

/** A plugin's full page, opened from Home, a workspace, or a conversation. */
export function PluginPageRoute({
  combinedHostIds,
  pageId,
  workspaceId,
  hostStates,
  detailEventId,
  pageItemId,
  pageTab,
}: {
  pageId: string;
  workspaceId?: string;
  hostStates: readonly HostRuntimeState[];
  combinedHostIds?: string[];
  detailEventId?: string;
  pageItemId?: string;
  pageTab?: string;
}) {
  const navigation = useNavigation<NativeStackNavigationProp<Routes>>();
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const [assistantTarget, setAssistantTarget] = useState<{
    hostId: string;
    workspaceId?: string;
    owner: string;
    initialProfile?: string;
  } | null>(null);
  const owner = splitHostId(pageId);
  const registry = owner ? webPluginRegistryForHost(owner.hostId) : undefined;
  const scopeMatches =
    workspaceId === undefined || (owner !== undefined && splitHostId(workspaceId)?.hostId === owner.hostId);
  const fill = scopeMatches
    ? [
        ...(registry && workspaceId ? registry.workspaceSlotFills(workspaceId, HOST_SLOTS.page) : []),
        ...(registry?.hostSlotFills(HOST_SLOTS.page) ?? hostSlotFills(HOST_SLOTS.page)),
      ].find((fill) => fill.id === (owner?.localId ?? pageId))
    : undefined;
  const Page = fill?.component;
  const pageHostId = owner?.hostId ?? (fill ? splitHostId(fill.pluginId)?.hostId : undefined);
  const spaceHostId = resolveNativeSpaceHostId({
    pageId,
    pluginId: fill?.pluginId,
    hostStates,
    activeHostId: currentSession()?.hostId,
  });
  const request = useMemo(() => (pageHostId === undefined ? undefined : apiTransportForHost(pageHostId)), [pageHostId]);
  const spaceTransport = useMemo(
    () =>
      resolveNativeSpaceTransport({
        hostId: spaceHostId,
        hostStates,
        transportForHost,
        hostDisplayName,
      }),
    [spaceHostId, hostStates],
  );
  const calendarHost = useCalendarHostProps(hostStates, pageHostId);
  const openWorkspace = useOpenWorkspace(pageHostId);
  const richRenderers = useMemo(createRichActivityRenderers, []);
  if (!Page)
    return (
      <EmptyState
        size="page"
        tone="error"
        title={t('native.app.pageMissing', 'This page is not installed')}
        description={t('native.app.pageMissing.hint', 'The plugin that adds it is off or not on this computer.')}
        action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
      />
    );
  const createAssistant =
    pageHostId === undefined
      ? undefined
      : (() => {
          const pageHost = hostStates.find((entry) => entry.host.id === pageHostId)?.host;
          if (!pageHost || isCloudHost(pageHost)) return undefined;
          return (profile: string) => {
            const targetWorkspace =
              workspaceId !== undefined && workspacesStore.state.byId[workspaceId]?.kind !== 'session'
                ? workspaceId
                : undefined;
            const owner = targetWorkspace ?? qualifyHostId(pageHostId, 'home');
            setAssistantTarget({ hostId: pageHostId, workspaceId: targetWorkspace, owner, initialProfile: profile });
          };
        })();

  const props = {
    ...nativeSlotProps('', {}, () => undefined, undefined, { ...richRenderers, nativeSaveFile }),
    sessionId: null,
    workspaceId,
    dashboardApi:
      pageHostId !== undefined && request
        ? {
            key: pageHostId,
            workspaceId: workspaceId === undefined ? undefined : splitHostId(workspaceId)?.localId,
            request,
          }
        : undefined,
    spaceTransport,
    ...calendarHost,
    openWorkspace,
    ...(combinedHostIds && pageHostId ? { combinedHostIds } : {}),
    detailEventId,
    pageItemId,
    ...(pageTab === undefined ? {} : { pageTab }),
    onPushDetail: (eventId: string) => navigation.push('CalendarDetail', { pageId, eventId, workspaceId }),
    ...(pageHostId === undefined
      ? {}
      : {
          openPage: (target: string, itemId?: string) => {
            const route = homePageRoute(pageHostId, target);
            const ownerId = splitHostId(route.pageId)?.hostId;
            // A combined page may only open pages of the computers it shows.
            if (combinedHostIds && (!ownerId || !combinedHostIds.includes(ownerId))) return;
            navigation.push('Page', {
              ...route,
              ...(workspaceId !== undefined && ownerId === pageHostId ? { workspaceId } : {}),
              ...(itemId === undefined ? {} : { pageItemId: itemId }),
            });
          },
          openActionTarget: (ref: AssistantActionRef) => pushAssistantAction(navigation, hostStates, pageHostId, ref),
          openSession: (target: string) => {
            const qualified = target.includes('/') ? target : qualifyHostId(pageHostId, target);
            void waitForSession(qualified).then((found) => {
              if (!found) return;
              navigation.navigate('Session', {
                sessionId: qualified,
                title: sessionsStore.state.byId[qualified]?.summary.name || t('native.app.session', 'Session'),
              });
            });
          },
          createAssistant,
          // A Profile page on a paired computer opens that computer's chart unless the caller names another.
          openOrgChart: (selection?: { host?: string; workspace?: string; session?: string }) =>
            navigation.push('OrgChart', { ...selection, host: selection?.host ?? pageHostId }),
          startChat: async (profile: string): Promise<string | undefined> => {
            const useWorkspace =
              workspaceId !== undefined && workspacesStore.state.byId[workspaceId]?.kind !== 'session';
            const result = await (useWorkspace
              ? createWorkspaceSession(workspaceId, undefined, profile)
              : createGeneralSession(pageHostId, undefined, profile));
            if ('error' in result) return result.error;
            if ('workspace' in result && result.workspace)
              applyWorkspaceUpsert({ workspace: result.workspace }, pageHostId);
            if (result.session) applySessionUpsert({ session: result.session }, pageHostId);
            const sessionId = qualifyHostId(pageHostId, result.sessionId);
            if (!(await waitForSession(sessionId))) return notYetVisible();
            navigation.navigate('Session', {
              sessionId,
              title: sessionsStore.state.byId[sessionId]?.summary.name || t('native.app.session', 'Session'),
            });
            return undefined;
          },
        }),
    onCloseDetail: () => navigation.goBack(),
  };
  const page = (
    <ToolRendererBoundary
      key={JSON.stringify([pageHostId, workspaceId, pageId, pageItemId, detailEventId])}
      toolName={pageId}
    >
      {(failed) =>
        failed ? (
          <EmptyState
            size="page"
            tone="error"
            title={t('native.app.activityGone', 'This activity is no longer available')}
            action={{ label: t('native.common.goBack', 'Go back'), onAction: () => navigation.goBack() }}
          />
        ) : (
          <Page {...props} />
        )
      }
    </ToolRendererBoundary>
  );
  if (assistantTarget === null) return page;
  return (
    <>
      {page}
      <CoordinatorProfileSheet
        target={assistantTarget}
        coordinatorBlocked={assistantCoordinatorBlocked(
          assistantTarget,
          workspacesStore.state.byId,
          Object.values(sessionsStore.state.byId).map(({ summary }) => summary),
        )}
        onClose={() => setAssistantTarget(null)}
        onCreate={async (target, profile, actAsCoordinator) => {
          const result = actAsCoordinator
            ? await addCoordinator(target.workspaceId, target.hostId, profile, true)
            : target.workspaceId === undefined
              ? await createGeneralSession(target.hostId, undefined, profile, true)
              : await createWorkspaceSession(target.workspaceId, undefined, profile, true);
          if ('error' in result) return result.error;
          if ('workspace' in result && result.workspace)
            applyWorkspaceUpsert({ workspace: result.workspace }, target.hostId);
          if ('session' in result && result.session) applySessionUpsert({ session: result.session }, target.hostId);
          const sessionId = qualifyHostId(target.hostId, result.sessionId);
          if (!(await waitForSession(sessionId))) return notYetVisible();
          navigation.navigate('Session', {
            sessionId,
            title: sessionsStore.state.byId[sessionId]?.summary.name || t('native.app.session', 'Session'),
          });
          return undefined;
        }}
      />
    </>
  );
}
