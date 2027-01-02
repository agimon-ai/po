import type { AssistantActionRef } from '@agimon-ai/po-core/apiContracts';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  EmptyState,
  fontOf,
  HostFilter,
  InfoStrip,
  ListRow,
  LoadingState,
  Panel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Switch,
} from '@agimon-ai/po-native-components';
import {
  ancestorChain,
  localHostId,
  orgChartGraph,
  orgWorkspaceNodeId,
  type OrgChartSelection,
  projectOrgChart,
  qualifyHostId,
  reportingTree,
  sessionDisplayName,
  sessionsStore,
  splitHostId,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard/core';
import { useIsFocused } from '@react-navigation/native';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { HostRuntimeState } from '../app/hostRuntimes';
import {
  reviewsNeedingAttention,
  setWorkspaceDecisionBoundary,
  setWorkspaceDelegationAuthority,
  useCoordination,
} from '../app/orgChart';
import { CoordinationReviewSheet } from '../components/CoordinationReviewSheet';
import { CoordinatorSeatReviewSheet } from '../components/CoordinatorSeatReviewSheet';
import { SessionPeersSheet } from '../components/SessionPeersSheet';
import { hostDisplayName } from '../services/deviceTrust';
import { DecisionControlSheet } from './DecisionControlSheet';
import { OrgChartTree } from './OrgChartTree';
import { orgInspectorTarget, orgRowPath, orgSelectedRowId, orgTreeRows } from './orgTreeModel';

interface Props {
  hosts: readonly HostRuntimeState[];
  selection: OrgChartSelection;
  openWorkspace: (id: string) => void;
  openActionTarget?: (hostId: string, ref: AssistantActionRef) => void;
  openSession: (id: string) => void;
  retryHost: (host: HostRuntimeState['host']) => Promise<void>;
  /** Wakes a dormant assistant session by its qualified session id. */
  wakeSession?: (id: string) => Promise<void>;
}

export function OrgChartScreen({ hosts, selection, ...actions }: Props) {
  const t = useT();
  const [filter, setFilter] = useState<string | null>(selection.host ?? null);
  const [includeOrdinarySessions, setIncludeOrdinarySessions] = useState(false);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
      <Text accessibilityRole="header" style={styles.heading}>
        {t('native.orgChart.title', 'Organization chart')}
      </Text>
      <HostFilter
        hosts={hosts.map(({ host }) => ({ id: host.id, label: hostDisplayName(host) }))}
        value={filter}
        onChange={setFilter}
      />
      <Panel>
        <ListRow
          title={t('native.orgChart.showOrdinarySessions', 'Show ordinary sessions')}
          trailing={
            <Switch
              value={includeOrdinarySessions}
              onValueChange={setIncludeOrdinarySessions}
              accessibilityLabel={t('native.orgChart.showOrdinarySessions', 'Show ordinary sessions')}
            />
          }
        />
      </Panel>
      {hosts.length === 0 && (
        <EmptyState
          title={t('native.orgChart.empty', 'No computers yet')}
          description={t('native.orgChart.emptyDetail', 'Workspaces and sessions appear when a computer is connected.')}
        />
      )}
      {hosts.map((host) => (
        <ChartHost
          key={host.host.id}
          host={host}
          hidden={filter !== null && filter !== host.host.id}
          includeOrdinarySessions={includeOrdinarySessions}
          selection={selection}
          {...actions}
        />
      ))}
    </ScrollView>
  );
}

export function CoordinationAttention({
  host,
  onReview,
}: {
  host: HostRuntimeState;
  onReview: (selection: OrgChartSelection) => void;
}) {
  const t = useT();
  const { coordination, coverage } = useCoordination(host);
  if (!coordination || coverage !== 'live') return null;
  const reviews = reviewsNeedingAttention(coordination);
  const review = reviews[0];
  if (!review) return null;
  const hostName = hostDisplayName(host.host);
  return (
    <Panel>
      <ListRow
        title={t('native.orgChart.attentionTitle', 'Repository coordination needs review')}
        description={
          reviews.length === 1
            ? hostName
            : t('native.orgChart.attentionCount', '{count} reviews on {hostName}', { count: reviews.length, hostName })
        }
        disclosure
        onPress={() =>
          onReview({
            host: host.host.id,
            workspace: review.coordinatorWorkspaceId,
            review: review.coordinatorWorkspaceId,
          })
        }
      />
    </Panel>
  );
}

function ChartHost({
  host,
  hidden,
  includeOrdinarySessions,
  selection,
  openWorkspace,
  openSession,
  openActionTarget,
  retryHost,
  wakeSession,
}: Omit<Props, 'hosts'> & { host: HostRuntimeState; hidden: boolean; includeOrdinarySessions: boolean }) {
  const t = useT();
  const focused = useIsFocused();
  const read = useCoordination(host);
  const [retrying, setRetrying] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  const id = host.host.id;
  const name = hostDisplayName(host.host);
  const workspaceIndex = useStore(workspacesStore, (state) => state.byId);
  const sessionIndex = useStore(sessionsStore, (state) => state.byId);
  const workspaces =
    read.coverage === 'stale'
      ? read.coordination.workspaces
      : Object.entries(workspaceIndex).flatMap(([key, workspace]) =>
          splitHostId(key)?.hostId === id && workspace ? [{ id: localHostId(id, key), name: workspace.name }] : [],
        );
  const sessions = Object.entries(sessionIndex).flatMap(([key, entry]) => {
    if (splitHostId(key)?.hostId !== id || !entry) return [];
    const { workspaceId, dormant, bot } = entry.summary;
    return [
      {
        id: localHostId(id, key),
        workspaceId: workspaceId && localHostId(id, workspaceId),
        name: sessionDisplayName(entry.summary) || t('native.orgChart.session', 'Session'),
        dormant,
        assistant: bot !== undefined,
      },
    ];
  });
  const input = [{ id, name, coverage: read.coverage, coordination: read.coordination, workspaces, sessions }];
  const local = selection.host === id ? selection : {};
  const group = projectOrgChart(input, local, { includeOrdinarySessions }).hosts[0];
  const graph = orgChartGraph(input, { includeOrdinarySessions });
  const tree = orgTreeRows(graph, reportingTree(input, id, { includeOrdinarySessions }), {
    hostId: id,
    coordination: read.coordination,
  });
  const [selectedId, setSelectedId] = useState<string | undefined>(() => orgSelectedRowId(tree, local));
  const [sheetOpen, setSheetOpen] = useState(
    () => selectedId !== undefined && (local.session !== undefined || local.workspace !== undefined),
  );
  const [spentToken, setSpentToken] = useState<string>();
  const [reviewFor, setReviewFor] = useState<string>();
  if (!group) return null;
  const treeHost = tree[0];
  const target = selectedId === undefined ? undefined : orgInspectorTarget(tree, selectedId);
  const pathNode =
    target?.kind === 'member' && target.workspaceId ? orgWorkspaceNodeId(id, target.workspaceId) : selectedId;
  const highlighted =
    treeHost?.explicit && selectedId !== undefined
      ? orgRowPath(treeHost, selectedId)
      : pathNode === undefined
        ? undefined
        : ancestorChain(graph, pathNode).nodeIds;
  const workspaceNames = new Map(group.workspaces.map((workspace) => [workspace.id, workspace.name ?? workspace.id]));
  const live = read.coverage === 'live';
  const writable = read.writable && live;
  const workspace = target?.workspaceId
    ? group.workspaces.find(({ id: wid }) => wid === target.workspaceId)
    : undefined;
  const token = writable ? workspace?.decisionBoundaryToken : undefined;
  const readOnlyReason =
    read.coverage === 'stale' || read.coverage === 'offline'
      ? t('native.orgChart.inspectorOffline', '{name} is offline. Decision controls are read only.', { name })
      : !read.writable && live
        ? t('native.orgChart.roleReadOnly', 'Coordinator seats are read only on this connection.')
        : undefined;
  const select = (next: string) => {
    setSelectedId(next);
    setSpentToken(undefined);
    setSheetOpen(true);
  };
  const sessionKey = target?.sessionId ? qualifyHostId(id, target.sessionId) : undefined;
  const entry = sessionKey ? sessionIndex[sessionKey] : undefined;
  const summary = entry?.summary;
  const seat = workspace ? (workspace.kind === 'session' ? group.homeSeat : workspace.seat) : undefined;
  const removeSeat =
    target?.kind === 'member' || target?.kind === 'coordinator'
      ? seat !== undefined &&
        'sessionId' in seat &&
        seat.sessionId === target.sessionId &&
        summary?.sessionProvenance === COORDINATOR_SESSION_PROVENANCE
      : false;
  const assignSeat =
    target?.kind === 'member' &&
    !target.dormant &&
    seat !== undefined &&
    seat.status !== 'not-visible' &&
    summary !== undefined &&
    summary.parentSessionId === undefined &&
    summary.sessionProvenance === undefined &&
    read.coordination?.workspaces.find((row) => row.id === workspace?.id)?.reporting.status !== 'sandboxed';
  return (
    <View style={hidden ? styles.hidden : undefined}>
      <Panel>
        <ListRow
          title={name}
          description={
            {
              live: t('native.orgChart.hostOnline', 'Host · Online'),
              unsupported: t('native.orgChart.hostUnsupported', 'Host · Coordination review unavailable'),
              stale: t('native.orgChart.hostStale', 'Host · Offline · Last confirmed'),
              offline: t('native.orgChart.hostOffline', 'Host · Offline'),
              loading: t('native.orgChart.hostLoading', 'Host · Loading'),
              denied: t('native.orgChart.hostDenied', 'Host · Access unavailable'),
              error: t('native.orgChart.hostError', 'Host · Could not load coordination'),
            }[read.coverage]
          }
        />
        {read.coverage === 'loading' && (
          <LoadingState label={t('native.orgChart.loading', 'Loading organization chart')} />
        )}
        {read.coverage === 'denied' && (
          <InfoStrip message={t('native.orgChart.denied', 'Access to repository coordination is unavailable.')} />
        )}
        {read.coverage === 'error' && (
          <Button size="card" onPress={read.refresh}>
            {t('native.orgChart.retryChart', 'Retry chart for {name}', { name })}
          </Button>
        )}
        {read.coverage === 'stale' && (
          <InfoStrip
            message={t(
              'native.orgChart.offlineSnapshot',
              'Showing last confirmed reporting. Review and role changes are unavailable while this host is offline.',
            )}
          />
        )}
        {(read.coverage === 'offline' || read.coverage === 'stale') && (
          <Button
            size="card"
            loading={retrying}
            onPress={() => {
              setRetrying(true);
              setRetryFailed(false);
              void retryHost(host.host)
                .catch(() => setRetryFailed(true))
                .finally(() => setRetrying(false));
            }}
          >
            {t('native.orgChart.retryHost', 'Retry {name}', { name })}
          </Button>
        )}
        {(read.coverage === 'offline' || read.coverage === 'stale') && retryFailed && (
          <InfoStrip
            message={t('native.orgChart.reconnectFailed', 'Could not reconnect. Check the host and try again.')}
          />
        )}
        {local.session !== undefined && selectedId === undefined && live && (
          <InfoStrip message={t('native.orgChart.sessionMissing', 'Session closed or no longer visible.')} />
        )}
        {group.workspaces.flatMap((entry) =>
          entry.declarationError ? [<InfoStrip key={entry.key} message={entry.declarationError} />] : [],
        )}
        {treeHost && (
          <OrgChartTree
            host={treeHost}
            selectedId={sheetOpen ? selectedId : undefined}
            highlighted={sheetOpen ? highlighted : undefined}
            dimmed={read.coverage === 'stale'}
            onSelect={select}
          />
        )}
        {group.reviews.map((review) => {
          const owner = group.workspaces.find(({ id: wid }) => wid === review.coordinatorWorkspaceId);
          const open = group.review === review || reviewFor === review.coordinatorWorkspaceId;
          return (
            <CoordinationReviewSheet
              key={review.coordinatorWorkspaceId + (open ? ':open' : '')}
              hostId={id}
              hostName={name}
              workspaceName={owner?.name ?? review.coordinatorWorkspaceId}
              workspaceNames={workspaceNames}
              review={review}
              writable={read.writable}
              initialOpen={open}
              refresh={read.refresh}
            />
          );
        })}
      </Panel>
      <DecisionControlSheet
        open={focused && sheetOpen}
        onOpenChange={(next) => {
          if (focused) setSheetOpen(next);
        }}
        openActionTarget={live && openActionTarget ? (ref) => openActionTarget(id, ref) : undefined}
        target={target}
        readOnlyReason={readOnlyReason}
        boundary={{
          ...(workspace?.decisionBoundary === undefined ? {} : { text: workspace.decisionBoundary }),
          ...(workspace?.decisionBoundaryAuthor === undefined ? {} : { author: workspace.decisionBoundaryAuthor.kind }),
          editable: token !== undefined,
        }}
        undoReady={token !== undefined && token !== spentToken}
        onRefresh={read.refresh}
        onSaveBoundary={async (next) => {
          if (!token || !workspace) return { error: t('native.orgChart.boundaryReadOnly', 'Refresh to edit.') };
          const result = await setWorkspaceDecisionBoundary(
            id,
            workspace.id,
            token,
            next,
            new AbortController().signal,
          );
          if ('error' in result) return { error: result.error };
          setSpentToken(token);
          read.refresh();
          return undefined;
        }}
        onPivot={select}
        {...(sessionKey ? { onOpenSession: () => openSession(sessionKey) } : {})}
        {...(sessionKey && wakeSession && live
          ? { onWake: () => void wakeSession(sessionKey).then(read.refresh, () => undefined) }
          : {})}
        {...(workspace && workspace.kind !== 'session'
          ? { onOpenWorkspace: () => openWorkspace(qualifyHostId(id, workspace.id)) }
          : {})}
        {...(target && target.pendingReviewCount > 0 && target.workspaceId
          ? {
              onReview: () => {
                setSheetOpen(false);
                setReviewFor(target.workspaceId);
              },
            }
          : {})}
      >
        {target?.kind === 'coordinator' && workspace?.delegationAuthority && (
          <DelegationAuthorityRow
            hostId={id}
            workspaceId={workspace.id}
            authority={workspace.delegationAuthority}
            workspaceLabels={workspaceNames}
            writable={writable}
            onUpdated={read.refresh}
          />
        )}
        {target?.sessionId &&
          workspace &&
          read.writable &&
          entry?.canInteract === true &&
          workspace.available &&
          (removeSeat || assignSeat) && (
            <CoordinatorSeatReviewSheet
              hostId={id}
              hostName={name}
              workspaceId={workspace.id}
              workspaceName={workspace.name ?? workspace.id}
              sessionId={target.sessionId}
              name={target.name}
              promote={!removeSeat}
              refresh={read.refresh}
            />
          )}
        {live && sessionKey && target && !target.dormant && (
          <SessionPeersSheet
            sessionId={sessionKey}
            sessionName={target.name}
            context={(target.workspaceName ?? name) + ' · ' + name}
            onOpenSession={openSession}
          />
        )}
      </DecisionControlSheet>
    </View>
  );
}

function DelegationAuthorityRow({
  hostId,
  workspaceId,
  authority,
  workspaceLabels,
  writable,
  onUpdated,
}: {
  hostId: string;
  workspaceId: string;
  authority: {
    workspaceId: string | null;
    status: 'none' | 'active' | 'unavailable' | 'suspended';
    eligibleWorkspaceIds: readonly string[];
    reviewToken?: string;
  };
  workspaceLabels: ReadonlyMap<string, string>;
  writable: boolean;
  onUpdated: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const canEdit = writable && authority.reviewToken !== undefined;
  const currentLabel =
    authority.workspaceId === null
      ? t('native.orgChart.delegationAuthorityNone', 'None')
      : (workspaceLabels.get(authority.workspaceId) ?? authority.workspaceId);

  const select = async (next: string | null) => {
    if (!authority.reviewToken || busy) return;
    if (next === authority.workspaceId) {
      setOpen(false);
      return;
    }
    setBusy(true);
    setError(undefined);
    const controller = new AbortController();
    const result = await setWorkspaceDelegationAuthority(
      hostId,
      workspaceId,
      authority.reviewToken,
      next,
      controller.signal,
    );
    setBusy(false);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setOpen(false);
    onUpdated();
  };

  return (
    <>
      <ListRow
        title={t('native.orgChart.chartDelegationAuthority', 'Chart delegation authority')}
        description={currentLabel}
        disclosure={canEdit}
        {...(canEdit
          ? {
              onPress: () => {
                setError(undefined);
                setOpen(true);
              },
            }
          : {})}
      />
      {authority.status === 'unavailable' && (
        <InfoStrip
          message={t(
            'native.orgChart.delegationAuthorityUnavailable',
            'Nominated seat is unavailable or unassigned. Escalation is paused.',
          )}
        />
      )}
      {authority.status === 'suspended' && (
        <InfoStrip
          message={t(
            'native.orgChart.delegationAuthoritySuspended',
            'Nominated seat reporting is suspended. Escalation is paused.',
          )}
        />
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{t('native.orgChart.delegationAuthority', 'Delegation authority')}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <View style={styles.sheetBody}>
              {error ? <InfoStrip message={error} /> : null}
              <ListRow
                title={t('native.orgChart.delegationAuthorityNone', 'None')}
                selected={authority.workspaceId === null}
                onPress={() => void select(null)}
              />
              {authority.eligibleWorkspaceIds.map((candidateId) => (
                <ListRow
                  key={candidateId}
                  title={workspaceLabels.get(candidateId) ?? candidateId}
                  selected={authority.workspaceId === candidateId}
                  onPress={() => void select(candidateId)}
                />
              ))}
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  sheetBody: { gap: theme.spacing(3) },
  heading: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    fontWeight: theme.fontWeight.semibold,
    lineHeight: theme.lineHeight['2xl'],
  },
  hidden: { display: 'none' },
}));
