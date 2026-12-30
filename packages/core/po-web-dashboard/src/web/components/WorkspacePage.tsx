import { useT } from '@agimon-ai/po-core/web';
import { AlertIcon, FolderIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { createElement } from 'react';

import { splitHostId } from '../lib/hostIdentity';
import { retryWebPluginCompositions, webPluginCompositionStore, webPluginMountState } from '../lib/pluginCompositions';
import { dashboardTileFills } from '../lib/pluginRegistry';
import { usePluginSlotProps } from '../stores/usePluginSlotProps';
import { useWebPluginRegistry } from '../stores/useWebPluginRegistry';
import { workspacesStore } from '../stores/workspacesStore';
import type { DashboardTileView } from './DashboardTileGrid';
import { HomeView } from './HomePage';
import { WorkspaceCoordinationSummary } from './WorkspaceCoordinationSummary';

export interface WorkspaceViewProps {
  title: string;
  state?: 'ready' | 'loading' | 'missing' | 'unavailable' | 'error';
  error?: string;
  tiles?: readonly DashboardTileView[];
  onShowSessions?: () => void;
  /** Reloads the workspace's apps after they failed to load. */
  onRetry?: () => void;
  navigationToggle?: 'mobile' | 'always';
}

/** The same tile surface as Home, with explicit workspace delivery states. */
export function WorkspaceView({
  title,
  state = 'ready',
  error,
  tiles = [],
  onRetry,
  ...navigation
}: WorkspaceViewProps) {
  const t = useT();
  const messages = {
    ready: [
      t('webDashboard.workspace.emptyTitle', 'Nothing in this workspace yet'),
      t('webDashboard.workspace.emptyDescription', 'Apps for this workspace will show up here.'),
    ],
    loading: [
      t('webDashboard.workspace.loadingTitle', 'Loading workspace'),
      t('webDashboard.workspace.loadingDescription', 'Your workspace is getting ready.'),
    ],
    missing: [
      t('webDashboard.workspace.missingTitle', 'Workspace not found'),
      t(
        'webDashboard.workspace.missingDescription',
        'This workspace may have been removed. Choose another from the session list.',
      ),
    ],
    unavailable: [
      t('webDashboard.workspace.unavailableTitle', 'Workspace unavailable'),
      t(
        'webDashboard.workspace.unavailableDescription',
        'Po cannot open this workspace right now. Reconnect to its host and try again.',
      ),
    ],
    error: [
      t('webDashboard.workspace.errorTitle', 'Workspace apps could not load'),
      error ?? t('webDashboard.workspace.errorDescription', 'Reconnect to this host and try again.'),
    ],
  } as const;
  return (
    <HomeView
      {...navigation}
      title={title}
      tiles={state === 'ready' ? tiles : []}
      emptyTitle={messages[state][0]}
      emptyDescription={messages[state][1]}
      empty={
        state === 'missing'
          ? {
              size: 'page',
              icon: <FolderIcon />,
              ...(navigation.onShowSessions === undefined
                ? {}
                : {
                    action: {
                      label: t('webDashboard.common.showSessions', 'Show sessions'),
                      onAction: navigation.onShowSessions,
                    },
                  }),
            }
          : state === 'error'
            ? {
                tone: 'error',
                icon: <AlertIcon />,
                ...(onRetry === undefined
                  ? {}
                  : { action: { label: t('webDashboard.common.retry', 'Retry'), onAction: onRetry } }),
              }
            : undefined
      }
    />
  );
}

/** Reads the explicit workspace mount, never the unrelated focused session. The host loads its composition. */
export function WorkspacePage({
  workspaceId,
  ...navigation
}: { workspaceId: string } & Pick<WorkspaceViewProps, 'onShowSessions' | 'navigationToggle'>) {
  const t = useT();
  useWebPluginRegistry();
  const workspace = useStore(workspacesStore, (state) => state.byId[workspaceId]);
  const hydrated = useStore(workspacesStore, (state) => state.hydrated);
  const mount = { scope: 'workspace', workspaceId } as const;
  const readiness = {
    phase: useStore(webPluginCompositionStore, (state) => webPluginMountState(mount, state).phase),
    error: useStore(webPluginCompositionStore, (state) => webPluginMountState(mount, state).error),
  };
  const props = usePluginSlotProps(null, undefined, undefined, workspaceId);
  const tiles: DashboardTileView[] = dashboardTileFills(mount).flatMap((fill) => {
    if (fill.component === undefined) return [];
    const data = fill.data;
    const destination = data.open;
    const open = destination?.kind === 'page' ? props.openPage : props.openSettings;
    return [
      {
        id: JSON.stringify([fill.pluginId, fill.id]),
        title: t(
          `plugin.${splitHostId(fill.pluginId)?.localId ?? fill.pluginId}.dashboardTiles.${fill.id}.label`,
          data.title,
        ),
        icon: data.icon,
        size: data.size ?? 'small',
        column: data.column,
        ...(destination === undefined || open === undefined ? {} : { onOpen: () => open(destination.id) }),
        body: createElement(fill.component, props),
      },
    ];
  });
  if (workspace && workspace.available !== false)
    tiles.unshift({
      id: 'workspace-reporting',
      title: 'Organization and reporting',
      size: 'wide',
      body: <WorkspaceCoordinationSummary workspaceId={workspaceId} />,
    });
  const state = !hydrated
    ? 'loading'
    : workspace === undefined
      ? 'missing'
      : workspace.available === false
        ? 'unavailable'
        : readiness.phase === 'error'
          ? 'error'
          : readiness.phase !== 'ready'
            ? 'loading'
            : 'ready';
  return (
    <WorkspaceView
      {...navigation}
      title={workspace?.name ?? t('webDashboard.workspace.fallbackTitle', 'Workspace')}
      state={state}
      error={readiness.error}
      tiles={tiles}
      // A failed retry is recorded in the mount state this page already reads.
      onRetry={() => void retryWebPluginCompositions().catch(() => undefined)}
    />
  );
}
