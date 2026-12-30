import { useT } from '@agimon-ai/po-core/native';
import {
  EmptyState,
  FolderIcon,
  InfoStrip,
  ListRow,
  MonitorIcon,
  Panel,
  Spinner,
} from '@agimon-ai/po-native-components';
import { projectOrgChart } from '@agimon-ai/po-web-dashboard/core';
import type { ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { HostRuntimeState } from '../app/hostRuntimes';
import { seatLabel, useCoordination } from '../app/orgChart';
import { DashboardTiles, type NativeDashboardTile } from '../components/DashboardTiles';
import type { WorkspacePageState } from './workspaceModel';

/** Built at render so the copy follows the language. */
const messagesFor = (t: ReturnType<typeof useT>) => ({
  missing: {
    icon: <FolderIcon size={24} />,
    title: t('native.workspace.missing', 'Workspace not found'),
    description: t('native.workspace.missing.detail', 'This workspace or its computer is no longer available.'),
  },
  offline: {
    icon: <MonitorIcon size={24} />,
    title: t('native.workspace.offline', 'This computer is offline'),
    description: t('native.workspace.offline.detail', 'Reconnect to see this workspace’s tiles.'),
  },
  unavailable: {
    icon: <FolderIcon size={24} />,
    title: t('native.workspace.unavailable', 'Workspace unavailable'),
    description: t('native.workspace.unavailable.detail', 'Open Po on its computer to check this workspace.'),
  },
  error: {
    title: t('native.workspace.error', 'Workspace tiles could not load'),
    description: t('native.workspace.error.detail', 'Try reconnecting to this computer.'),
  },
});

/** The native stack owns the workspace title and Back navigation. */
export function WorkspaceScreen({
  state,
  tiles = [],
  error,
  onRetry,
  reporting,
}: {
  state: WorkspacePageState;
  tiles?: readonly NativeDashboardTile[];
  error?: string;
  reporting?: ReactNode;
  /** Reconnects to the workspace's computer; absent leaves the offline and failed cards without a button. */
  onRetry?: () => void;
}) {
  const t = useT();
  const messages = messagesFor(t);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
      {state === 'ready' && reporting}
      {state === 'loading' ? (
        <View style={styles.loading}>
          <Spinner label={t('native.workspace.loading', 'Loading workspace')} />
        </View>
      ) : state !== 'ready' ? (
        <EmptyState
          size="page"
          {...messages[state]}
          {...(state === 'error' ? { tone: 'error' as const, ...(error ? { description: error } : {}) } : {})}
          {...((state === 'error' || state === 'offline') && onRetry
            ? { action: { label: t('native.common.retry', 'Retry'), onAction: onRetry } }
            : {})}
        />
      ) : tiles.length === 0 ? (
        <EmptyState
          size="page"
          icon={<FolderIcon size={24} />}
          title={t('native.workspace.empty', 'No workspace tiles yet')}
          description={t('native.workspace.empty.detail', 'Apps that support this workspace appear here.')}
        />
      ) : (
        <DashboardTiles tiles={tiles} />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme, rt) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4), paddingBottom: theme.spacing(4) + rt.insets.bottom },
  loading: { minHeight: theme.spacing(36), alignItems: 'center', justifyContent: 'center' },
}));

export function WorkspaceReportingTile({
  host,
  workspaceId,
  onOpen,
}: {
  host: HostRuntimeState;
  workspaceId: string;
  onOpen: () => void;
}) {
  const t = useT();
  const read = useCoordination(host);
  const { id } = host.host;
  const { coordination } = read;
  const row = projectOrgChart(
    [{ id, name: id, coverage: read.coverage, coordination, workspaces: coordination?.workspaces ?? [], sessions: [] }],
    { host: id, workspace: workspaceId },
  ).hosts[0]?.workspaces.find(({ selected }) => selected);
  return (
    <Panel>
      <ListRow
        title={t('native.orgChart.workspaceSummary', 'Organization and reporting')}
        description={row?.reporting ?? t('native.orgChart.show', 'Show in chart')}
        disclosure
        onPress={onOpen}
      />
      {row?.seat && <ListRow title={t('native.orgChart.seat', 'Coordinator seat')} description={seatLabel(row.seat)} />}
      {row?.declarationError && <InfoStrip message={row.declarationError} />}
    </Panel>
  );
}
