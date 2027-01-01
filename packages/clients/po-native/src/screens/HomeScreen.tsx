import { t, type WebTemplateRailWorkspace } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  AlertIcon,
  Button,
  CheckIcon,
  Dot,
  EmptyState,
  fontOf,
  HostTag,
  type IconProps,
  ListRow,
  MessageIcon,
  Panel,
  SectionLabel,
  Spinner,
} from '@agimon-ai/po-native-components';
import {
  pageOf,
  setupChecklistVisible,
  TODAY_PAGE_SIZE,
  useRenderTrace,
  HOME_TODAY_TAB,
  WAITING_PAGE_SIZE,
  type HomeActivityItem,
  type HomeActivityModel,
  type HomeTabEntry,
  type HomeTarget,
  type HomeWaitingItem,
} from '@agimon-ai/po-web-dashboard/core';
import { Store, useStore } from '@tanstack/react-store';
import { type ComponentType, type ReactNode, memo, useCallback, useLayoutEffect, useState } from 'react';
import { FlatList, RefreshControl, ScrollView, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { CollapsibleTabs } from '../components/CollapsibleTabs';
import { ConnectCard, type ConnectCardProps } from '../components/ConnectCard';
import { DashboardTiles, type NativeDashboardTile } from '../components/DashboardTiles';
import { HomeTabWidgets } from '../components/HomeTabWidgets';
import { RestoreCard, type RestoreCardProps } from '../components/RestoreCard';
import { TAB_BAR_CLEARANCE } from '../components/TabBar';
import { homeSummary, keepEqual, type messageAttention, type HomeAttentionRow } from './homeModel';

export interface HomeView {
  /** The cockpit's Home model: summary, what waits, today's latest states and coverage. */
  activity?: HomeActivityModel;
  /** Nothing has answered yet: no session and no Home read. */
  loading?: boolean;
  workspaces: readonly WebTemplateRailWorkspace[];
  /** Whether the computer has a model connected; absent while unpaired or unread. */
  modelConnected?: boolean;
  /** When this phone first showed Home paired; getting started counts its three days from here. */
  firstHomeAt?: number;
}
export type HomeViewStore = Store<HomeView>;

const EMPTY_WORKSPACES: readonly WebTemplateRailWorkspace[] = [];
const equalSelection = <T,>(a: T, b: T) => keepEqual(a, b) === a;

export interface HomeScreenProps {
  view?: HomeViewStore;
  appsSlot?: ReactNode;
  /** Plugin `home-attention` fills, such as approvals; each draws its own section and hides while idle. */
  attentionSlot?: ReactNode;
  decisions?: ReactNode;
  blockers?: ReactNode;
  health?: ReactNode;
  grantNotices?: ReactNode;
  onSignInAgain?: () => void;
  activity?: HomeActivityModel;
  loading?: boolean;
  refreshing?: boolean;
  onRefresh?: () => void;
  /** Opens a row's session, and the Activity group that owns it when the row names one. */
  onOpenTarget?: (target: HomeTarget) => void;
  /** Present while older rows are hidden behind Show earlier. */
  onShowEarlier?: () => void;
  /** Host-framed dashboard tiles and compatible full-card plugin fills. */
  tiles?: readonly NativeDashboardTile[];
  /** Legacy callers can still supply full-width cards. */
  apps?: readonly ReactNode[];
  workspaces?: readonly WebTemplateRailWorkspace[];
  /** Set once a message has been sent from this phone; the app stores it locally. */
  sentFromPhone: boolean;
  onOpenSession: (sessionId: string) => void;
  /** Opens this computer's Providers screen from the getting-started model step. */
  onConnectProvider?: () => void;
  /** Present until this phone is paired: Home then shows how to connect. */
  connect?: ConnectCardProps;
  /** Present while a computer this phone already trusts is unreachable: Home offers to sign in again first. */
  restore?: RestoreCardProps;
  /** The host menu button above the title; see HostDrawer. */
  hostMenu?: ReactNode;
  /** The tabs after Today. Absent while no computer serves any: Home is then Today alone. */
  tabs?: readonly HomeTabEntry[];
  /** Tabs that plugins add, between Today and the saved ones. They show even where no computer saves tabs. */
  pluginTabs?: readonly { key: string; label: string; content: ReactNode }[];
  /** Opens where the person can ask an assistant to add or change a tab. */
  onAskPo?: () => void;
  /** Opens the organization chart; the quiet entry is left out when absent or while signed out. */
  onOpenOrgChart?: () => void;
}

interface Step {
  title: string;
  description: string;
  done: boolean;
  /** Po cannot work without it, so the steps stay until it is done. */
  required?: boolean;
  onPress?: () => void;
}

function GettingStarted({ steps, firstHomeAt }: { steps: readonly Step[]; firstHomeAt: number | undefined }) {
  if (!setupChecklistVisible(steps, firstHomeAt, Date.now())) return null;
  const done = steps.filter((step) => step.done).length;
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <SectionLabel>{t('native.home.gettingStarted', 'Getting started')}</SectionLabel>
        <Text style={styles.progress}>
          {t('native.home.gettingStarted.progress', '{done} of {total} done', {
            done: String(done),
            total: String(steps.length),
          })}
        </Text>
      </View>
      <Panel>
        {steps.map((step) => (
          <ListRow
            key={step.title}
            leading={
              <View style={[styles.check, step.done && styles.checkDone]}>
                {step.done ? <CheckIcon size={14} color="bg" /> : null}
              </View>
            }
            title={<Text style={styles.stepTitle(step.done)}>{step.title}</Text>}
            description={step.description}
            {...(step.done || step.onPress === undefined ? {} : { onPress: step.onPress })}
          />
        ))}
      </Panel>
    </View>
  );
}

/** Home: what waits on the person, what is coming up, what Po did today, and the first steps until they are done. */
export function HomeScreen({
  workspaces = EMPTY_WORKSPACES,
  view: suppliedView,
  appsSlot,
  attentionSlot,
  decisions,
  blockers,
  health,
  sentFromPhone,
  onOpenSession,
  onConnectProvider,
  connect,
  restore,
  activity,
  loading = false,
  refreshing = false,
  onRefresh,
  onOpenTarget,
  onShowEarlier,
  apps,
  tiles,
  grantNotices,
  onSignInAgain,
  hostMenu,
  onOpenOrgChart,
  tabs,
  pluginTabs = [],
  onAskPo,
}: HomeScreenProps) {
  const { rt } = useUnistyles();
  const [localView] = useState(() => new Store<HomeView>({ activity, loading, workspaces }));
  useLayoutEffect(() => {
    if (!suppliedView) localView.setState((previous) => keepEqual(previous, { activity, loading, workspaces }));
  }, [suppliedView, localView, activity, loading, workspaces]);
  const view = suppliedView ?? localView;
  const connected = !connect && !restore;
  const open = useCallback(
    (target: HomeTarget) => (onOpenTarget ? onOpenTarget(target) : onOpenSession(target.sessionId)),
    [onOpenTarget, onOpenSession],
  );
  const operations = useStore(view, (state) => state.activity?.operations === true) && connected;
  const appTiles = appsSlot !== undefined ? appsSlot : <HomeAppsSection tiles={tiles} apps={apps} />;
  const waiting = useStore(view, (state) => state.activity?.waiting.length ?? 0);
  useRenderTrace('HomeScreen');
  const header = (
    <HomeHeader
      view={view}
      connect={connect}
      restore={restore}
      hostMenu={operations ? undefined : hostMenu}
      {...(connected && !operations && onOpenOrgChart ? { onOpenOrgChart } : {})}
    />
  );
  const today = (
    <>
      {!operations && grantNotices}
      {restore ? (
        <View style={styles.section}>
          <SectionLabel>{t('native.home.yourComputer', 'Your computer')}</SectionLabel>
          <RestoreCard {...restore} />
        </View>
      ) : null}
      {connect ? (
        <View style={styles.section}>
          <SectionLabel>
            {restore ? t('native.home.pairAgain', 'Or pair again') : t('native.home.connectToPo', 'Connect to Po')}
          </SectionLabel>
          <Text style={styles.hint}>
            {t(
              'native.home.connectHint',
              'On your computer, open Remote access in Po and show the QR code for the Po app.',
            )}
          </Text>
          <ConnectCard {...connect} />
        </View>
      ) : null}
      {onSignInAgain ? (
        <Panel>
          <ListRow
            title={t('native.providers.signInAgain', 'Sign in again')}
            description={t('native.home.sessionExpired', 'Your Po Cloud session expired.')}
            onPress={onSignInAgain}
          />
        </Panel>
      ) : null}
      {operations && decisions}
      {attentionSlot}
      {connected ? <HomeWaitingOn view={view} onOpen={open} /> : null}
      {operations ? (
        <>
          {blockers}
          {health}
        </>
      ) : (
        appTiles
      )}
      {connected ? <HomeToday view={view} onOpen={open} onShowEarlier={onShowEarlier} /> : null}
      {operations && (
        <>
          {hostMenu}
          {onOpenOrgChart && (
            <Button variant="outline" size="sm" style={styles.orgChart} onPress={onOpenOrgChart}>
              {t('native.home.orgChart', 'Organization chart')}
            </Button>
          )}
          {grantNotices}
          {appTiles}
        </>
      )}
      <HomeGettingStarted
        view={view}
        connect={connect}
        restore={restore}
        sentFromPhone={sentFromPhone}
        onConnectProvider={onConnectProvider}
      />
    </>
  );
  if (connected && (tabs !== undefined || pluginTabs.length > 0)) {
    const ask = (label: string) =>
      onAskPo ? (
        <Button variant="ghost" style={styles.ask} onPress={onAskPo}>
          {label}
        </Button>
      ) : null;
    return (
      <CollapsibleTabs
        topInset={rt.insets.top}
        bottomInset={rt.insets.bottom}
        {...(onRefresh
          ? {
              refreshControl: (offset: number) => (
                <RefreshControl refreshing={refreshing} onRefresh={onRefresh} progressViewOffset={offset} />
              ),
            }
          : {})}
        header={<View style={styles.tabsHeader}>{header}</View>}
        tabs={[
          {
            key: HOME_TODAY_TAB,
            label: t('native.home.today', 'Today'),
            ...(waiting > 0 ? { waiting } : {}),
            content: (
              <View style={styles.tabPage(operations)}>
                {today}
                {tabs === undefined ? null : ask(t('native.home.tabs.add', 'Ask Po to add a tab'))}
              </View>
            ),
          },
          ...pluginTabs,
          ...(tabs ?? []).map(({ key, label, tab }) => ({
            key,
            label,
            content: (
              <>
                <HomeTabWidgets tab={tab} />
                {ask(t('native.home.tabs.change', 'Ask Po to change this tab'))}
              </>
            ),
          })),
        ]}
      />
    );
  }
  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[styles.homeContent, operations && styles.operations]}
      refreshControl={
        connected && onRefresh ? <RefreshControl refreshing={refreshing} onRefresh={onRefresh} /> : undefined
      }
    >
      {header}
      {today}
    </ScrollView>
  );
}

const HomeHeader = memo(function HomeHeader({
  view,
  connect,
  restore,
  hostMenu,
  onOpenOrgChart,
}: Pick<HomeScreenProps, 'connect' | 'restore' | 'hostMenu' | 'onOpenOrgChart'> & { view: HomeViewStore }) {
  const operations = useStore(view, (state) => state.activity?.operations === true);
  const coverage = useStore(view, (state) => state.activity?.coverage);
  const summary = useStore(view, (state) =>
    state.loading
      ? t('native.home.checking', 'Checking what Po has been doing.')
      : (state.activity?.summary ?? homeSummary(state.workspaces)),
  );
  return (
    <View style={operations ? styles.operationsHeader : styles.header}>
      {hostMenu}
      <Text style={operations ? styles.operationsTitle : styles.title} accessibilityRole="header">
        {t('native.home.title', 'Home')}
      </Text>
      <Text
        accessibilityRole={operations ? 'header' : undefined}
        style={operations ? styles.operationsHeading : styles.summary}
      >
        {restore
          ? t('native.home.summary.restore', 'Po on your computer is not connected right now.')
          : connect
            ? t('native.home.summary.connect', 'Connect this phone to Po on your computer to get started.')
            : summary}
      </Text>
      {operations && <Text style={styles.operationsMuted}>{coverage}</Text>}
      {onOpenOrgChart ? (
        <Button variant="outline" size="sm" style={styles.orgChart} onPress={onOpenOrgChart}>
          {t('native.home.orgChart', 'Organization chart')}
        </Button>
      ) : null}
    </View>
  );
});

/** What the person can answer, a page at a time; nothing while nothing waits. */
const HomeWaitingOn = memo(function HomeWaitingOn({
  view,
  onOpen,
}: {
  view: HomeViewStore;
  onOpen: (target: HomeTarget) => void;
}) {
  const waiting = useStore(view, (state) => state.activity?.waiting ?? [], equalSelection);
  const [requestedPage, setPage] = useState(0);
  if (waiting.length === 0) return null;
  const { page, pages, first, shown } = pageOf(waiting, requestedPage, WAITING_PAGE_SIZE);
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <SectionLabel>{t('native.home.waiting', 'Waiting on you')}</SectionLabel>
        <Text
          style={styles.progress}
          accessibilityLabel={t('native.home.waiting.count', '{count} waiting', { count: String(waiting.length) })}
        >
          {String(waiting.length)}
        </Text>
      </View>
      <Panel>
        {shown.map((row) => (
          <WaitingRow key={row.id} row={row} onOpen={onOpen} />
        ))}
        {pages > 1 ? (
          <View style={styles.pager}>
            <Button
              testID="home-waiting-previous"
              variant="ghost"
              size="sm"
              disabled={page === 0}
              onPress={() => setPage(page - 1)}
            >
              {t('native.home.previous', 'Previous')}
            </Button>
            <Button
              testID="home-waiting-next"
              variant="ghost"
              size="sm"
              disabled={page === pages - 1}
              onPress={() => setPage(page + 1)}
            >
              {t('native.home.next', 'Next')}
            </Button>
            <Text style={styles.pageCount} accessibilityLiveRegion="polite">
              {t('native.home.pageCount', '{from}–{to} of {total}', {
                from: first + 1,
                to: first + shown.length,
                total: waiting.length,
              })}
            </Text>
          </View>
        ) : null}
      </Panel>
    </View>
  );
});

function WaitingRow({ row, onOpen }: { row: HomeWaitingItem; onOpen: (target: HomeTarget) => void }) {
  return (
    <ListRow
      leading={
        row.actor !== undefined ? (
          <AgentAvatar name={row.actor.name} image={row.actor.image} size="sm" />
        ) : (
          <View style={styles.dotWell}>
            <Dot tone={row.failed ? 'red' : 'magenta'} />
          </View>
        )
      }
      title={row.name}
      description={
        <View style={styles.detail}>
          <Text numberOfLines={2} style={styles.outcome(row.failed === true)}>
            {row.detail}
          </Text>
          {row.host !== undefined ? <HostTag label={row.host} /> : null}
        </View>
      }
      trailing={row.waited !== undefined ? <Text style={styles.quiet}>{row.waited}</Text> : undefined}
      onPress={() => onOpen(row.target)}
      disclosure
      accessibilityLabel={t('native.home.openRow', 'Open {name}, {detail}', { name: row.name, detail: row.detail })}
    />
  );
}

const HomeToday = memo(function HomeToday({
  view,
  onOpen,
  onShowEarlier,
}: {
  view: HomeViewStore;
  onOpen: (target: HomeTarget) => void;
  onShowEarlier?: () => void;
}) {
  const { loading, rows, earlier, coverage, operations } = useStore(
    view,
    (state) => ({
      loading: state.loading === true,
      rows: state.activity?.activity ?? [],
      earlier: state.activity?.earlier === true,
      operations: state.activity?.operations,
      coverage: state.activity?.operations ? undefined : state.activity?.coverage,
    }),
    equalSelection,
  );
  const [requestedPage, setPage] = useState(0);
  const { page, pages, first, shown } = pageOf(rows, requestedPage, TODAY_PAGE_SIZE);
  const showEarlier = earlier && onShowEarlier !== undefined;
  if (operations && shown.length > 0 && pages === 1 && !showEarlier)
    return (
      <>
        <Text accessibilityRole="header" style={styles.operationsHeading}>
          {t('native.home.today', 'Today')}
        </Text>
        {shown.map((row) => (
          <Text
            key={row.id}
            accessibilityRole="button"
            onPress={() => onOpen(row.target)}
            style={styles.operationsMuted}
          >
            {[row.at, row.host, row.name + ' · ' + row.outcome].filter(Boolean).join(' · ')}
          </Text>
        ))}
      </>
    );
  return (
    <>
      <View style={styles.section}>
        <SectionLabel>{t('native.home.today', 'Today')}</SectionLabel>
        <Panel>
          {loading ? (
            <View style={styles.loading}>
              <Spinner label={t('native.home.readingToday', 'Reading today')} />
            </View>
          ) : rows.length === 0 ? (
            <EmptyState
              title={t('native.home.today.empty.title', 'Nothing yet today')}
              description={t('native.home.today.empty.description', 'What Po works on shows up here as it happens.')}
            />
          ) : (
            shown.map((row, index) => <TimelineRow key={row.id} row={row} divided={index > 0} onOpen={onOpen} />)
          )}
          {!loading && (pages > 1 || showEarlier) ? (
            <View style={styles.pager}>
              {showEarlier ? (
                <Button variant="ghost" size="sm" onPress={onShowEarlier}>
                  {t('native.home.showEarlier', 'Show earlier')}
                </Button>
              ) : null}
              {pages > 1 ? (
                <>
                  <Text style={styles.pageCount} accessibilityLiveRegion="polite">
                    {t('native.home.pageCount', '{from}–{to} of {total}', {
                      from: first + 1,
                      to: first + shown.length,
                      total: rows.length,
                    })}
                  </Text>
                  <Button
                    testID="home-page-newer"
                    variant="ghost"
                    size="sm"
                    disabled={page === 0}
                    onPress={() => setPage(page - 1)}
                  >
                    {t('native.home.newer', 'Newer')}
                  </Button>
                  <Button
                    testID="home-page-older"
                    variant="ghost"
                    size="sm"
                    disabled={page === pages - 1}
                    onPress={() => setPage(page + 1)}
                  >
                    {t('native.home.older', 'Older')}
                  </Button>
                </>
              ) : null}
            </View>
          ) : null}
        </Panel>
      </View>
      {coverage !== undefined ? <Text style={styles.coverage}>{coverage}</Text> : null}
    </>
  );
});

/** One timeline row: the time, a status dot and who worked lead in a fixed column, then what happened and where. */
function TimelineRow({
  row,
  divided,
  onOpen,
}: {
  row: HomeActivityItem;
  divided: boolean;
  onOpen: (target: HomeTarget) => void;
}) {
  // Each host passes its own icon component through the shared model; the phone's are native icons.
  const Icon = row.icon as unknown as ComponentType<IconProps> | undefined;
  return (
    <ListRow
      style={divided && styles.divided}
      leading={
        <View style={styles.lead}>
          <Text style={styles.time}>{row.at}</Text>
          <Dot tone={row.tone} />
          {/* The slot stays when empty, so every title starts at the same indent. */}
          <View style={styles.dotWell}>
            {row.actor !== undefined ? (
              <AgentAvatar name={row.actor.name} image={row.actor.image} size="sm" />
            ) : Icon ? (
              <Icon size={14} color="dim" />
            ) : null}
          </View>
        </View>
      }
      title={row.name}
      description={
        <View style={styles.meta}>
          <Text numberOfLines={2} style={styles.metaText}>
            <Text style={styles.outcome(row.tone === 'red')}>{row.outcome}</Text>
            {row.branch !== undefined ? ' · ' : null}
            {row.branch !== undefined ? <Text style={styles.branch}>{row.branch}</Text> : null}
            {row.source !== undefined ? ` · ${row.source}` : null}
          </Text>
          {row.host !== undefined ? <HostTag label={row.host} /> : null}
        </View>
      }
      onPress={() => onOpen(row.target)}
      accessibilityLabel={t('native.home.openRow', 'Open {name}, {detail}', { name: row.name, detail: row.outcome })}
    />
  );
}

/** Plugin tiles such as Calendar's Coming up; each tile carries its own title. */
export const HomeAppsSection = memo(function HomeAppsSection({ tiles, apps }: Pick<HomeScreenProps, 'tiles' | 'apps'>) {
  return (
    <>
      {(tiles?.length ?? 0) > 0 || (apps?.length ?? 0) > 0 ? (
        <View style={styles.section}>
          {tiles && tiles.length > 0 ? <DashboardTiles tiles={tiles} /> : null}
          {apps}
        </View>
      ) : null}
    </>
  );
});
const HomeGettingStarted = memo(function HomeGettingStarted({
  view,
  connect,
  restore,
  sentFromPhone,
  onConnectProvider,
}: Pick<HomeScreenProps, 'connect' | 'restore' | 'sentFromPhone' | 'onConnectProvider'> & { view: HomeViewStore }) {
  const hasSession = useStore(view, (state) => state.workspaces.some((workspace) => workspace.sessions.length > 0));
  const modelConnected = useStore(view, (state) => state.modelConnected);
  const firstHomeAt = useStore(view, (state) => state.firstHomeAt);
  const steps: Step[] = [
    {
      title: t('native.home.step.pair', 'Pair this phone'),
      description: restore
        ? t('native.home.step.pair.restore', 'This phone is paired with your computer.')
        : connect
          ? t('native.home.step.pair.connect', 'Scan the code or paste the link above.')
          : t('native.home.step.pair.done', 'This phone can reach Po on your computer.'),
      done: connect === undefined || restore !== undefined,
      required: true,
    },
    // Shown once the computer answers, so the phone never ticks or asks for what it cannot see.
    ...(modelConnected === undefined
      ? []
      : [
          {
            title: t('native.home.step.model', 'Connect a model'),
            description: modelConnected
              ? t('native.home.step.model.done', 'Po has a model to think with.')
              : t('native.home.step.model.missing', 'Po needs one before it can answer.'),
            done: modelConnected,
            required: true,
            ...(onConnectProvider === undefined ? {} : { onPress: onConnectProvider }),
          },
        ]),
    {
      title: t('native.home.step.session', 'Start your first session'),
      description: t('native.home.step.session.description', 'Start one in Po on your computer. It shows up here.'),
      done: hasSession,
    },
    {
      title: t('native.home.step.message', 'Send Po a message from here'),
      description: t('native.home.step.message.description', 'Open a session and reply from this phone.'),
      done: sentFromPhone,
    },
  ];
  return <GettingStarted steps={steps} firstHomeAt={firstHomeAt} />;
});

function AttentionRow({ row, onOpen }: { row: HomeAttentionRow; onOpen: (row: HomeAttentionRow) => void }) {
  return (
    <ListRow
      leading={
        row.kind === 'decision' ? (
          <MessageIcon color="magenta" size={18} />
        ) : (
          <AlertIcon color={row.kind === 'failure' ? 'red' : 'dim'} size={18} />
        )
      }
      title={row.title}
      description={
        row.hostLabel ? (
          <View style={styles.attentionDetail}>
            <Text numberOfLines={2} style={styles.overviewDetail}>
              {row.detail}
            </Text>
            <HostTag label={row.hostLabel} />
          </View>
        ) : (
          row.detail
        )
      }
      onPress={() => onOpen(row)}
      disclosure
      accessibilityLabel={t('native.home.openTitle', 'Open {name}', { name: row.title })}
    />
  );
}

export interface HomeAttentionFilter {
  workspaceId?: string;
  source?: string;
}
export interface HomeAttentionScreenProps {
  coverage?: string;
  complete?: boolean;
  rows: readonly HomeAttentionRow[];
  loading: boolean;
  refreshing?: boolean;
  error?: string;
  hasMore: boolean;
  onLoadMore: () => void;
  onRefresh: () => void;
  workspaces: readonly { id: string; label: string }[];
  sources: readonly { id: string; label: string }[];
  filter: HomeAttentionFilter;
  onFilter: (filter: HomeAttentionFilter) => void;
  onOpenAttention: (row: HomeAttentionRow) => void;
  onBack: () => void;
}

/** The host supplies filtered pages, so changing a filter can reset pagination safely. */
export function HomeAttentionScreen({
  coverage,
  complete = false,
  rows,
  loading,
  refreshing = loading,
  error,
  hasMore,
  onLoadMore,
  onRefresh,
  workspaces,
  sources,
  filter,
  onFilter,
  onOpenAttention,
  onBack,
}: HomeAttentionScreenProps) {
  return (
    <FlatList
      style={styles.screen}
      contentContainerStyle={styles.content}
      data={rows}
      keyExtractor={(row) => row.id}
      renderItem={({ item }) => <AttentionRow row={item} onOpen={onOpenAttention} />}
      refreshing={refreshing}
      onRefresh={onRefresh}
      onEndReached={() => {
        if (hasMore && !loading && !error) onLoadMore();
      }}
      onEndReachedThreshold={0.5}
      ListHeaderComponent={
        <View style={styles.section}>
          <Button variant="outline" onPress={onBack}>
            {t('native.common.back', 'Back')}
          </Button>
          <Text style={styles.title} accessibilityRole="header">
            {t('native.home.attention.title', 'Needs your eye')}
          </Text>
          <SectionLabel>{t('native.home.attention.workspace', 'Workspace')}</SectionLabel>
          <ScrollView horizontal>
            <View style={styles.filters}>
              {[{ id: '', label: t('native.home.attention.allWorkspaces', 'All workspaces') }, ...workspaces].map(
                (choice) => (
                  <Button
                    key={choice.id}
                    variant={(filter.workspaceId ?? '') === choice.id ? 'secondary' : 'outline'}
                    accessibilityState={{ selected: (filter.workspaceId ?? '') === choice.id }}
                    onPress={() => onFilter({ ...filter, workspaceId: choice.id || undefined })}
                  >
                    {choice.label}
                  </Button>
                ),
              )}
            </View>
          </ScrollView>
          <SectionLabel>{t('native.home.attention.source', 'Source')}</SectionLabel>
          <ScrollView horizontal>
            <View style={styles.filters}>
              {[{ id: '', label: t('native.home.attention.allSources', 'All sources') }, ...sources].map((choice) => (
                <Button
                  key={choice.id}
                  variant={(filter.source ?? '') === choice.id ? 'secondary' : 'outline'}
                  accessibilityState={{ selected: (filter.source ?? '') === choice.id }}
                  onPress={() => onFilter({ ...filter, source: choice.id || undefined })}
                >
                  {choice.label}
                </Button>
              ))}
            </View>
          </ScrollView>
        </View>
      }
      ListEmptyComponent={
        <Text style={styles.hint}>
          {loading
            ? t('native.home.attention.checking', 'Checking what needs your eye…')
            : error
              ? t('native.home.attention.loadFailed', 'Could not load attention items.')
              : complete
                ? t('native.home.attention.empty', 'Nothing needs your eye in the checked sources.')
                : t('native.home.attention.incomplete', 'No items in the available results. Coverage is incomplete.')}
        </Text>
      }
      ListFooterComponent={
        <View style={styles.section}>
          <SectionLabel>{t('native.home.attention.coverage', 'Coverage')}</SectionLabel>
          <Text style={styles.hint}>
            {coverage ?? t('native.home.attention.coverageUnavailable', 'Coverage is unavailable.')}
          </Text>
          {error ? (
            <Text accessibilityRole="alert" style={styles.hint}>
              {error}
            </Text>
          ) : null}
          {loading ? (
            <Text style={styles.hint}>{t('native.home.attention.loading', 'Loading…')}</Text>
          ) : hasMore || error ? (
            <Button variant="outline" onPress={error ? onRefresh : onLoadMore}>
              {error ? t('native.common.tryAgain', 'Try again') : t('native.home.attention.loadMore', 'Load more')}
            </Button>
          ) : null}
        </View>
      }
    />
  );
}

const styles = StyleSheet.create((theme, rt) => {
  const sans = fontOf(theme.fontFamily.sans);
  const small = { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeightRelaxed.sm };
  return {
    operations: { gap: theme.spacing(3), paddingTop: rt.insets.top + theme.spacing(4) },
    operationsHeader: { gap: theme.spacing(3) },
    operationsTitle: {
      fontFamily: sans,
      color: theme.colors.text,
      fontSize: theme.fontSize.xl,
      lineHeight: theme.lineHeightRelaxed.base,
      fontWeight: '600',
    },
    operationsHeading: {
      fontFamily: sans,
      color: theme.colors.text,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeightRelaxed.base,
      fontWeight: '600',
    },
    operationsMuted: {
      fontFamily: sans,
      color: theme.colors.dim,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeightRelaxed.base,
    },
    homeContent: {
      gap: theme.spacing(6),
      paddingHorizontal: theme.spacing(4),
      // Home hides the stack header, so it clears the status bar and the floating tab bar itself.
      paddingTop: rt.insets.top + theme.spacing(6),
      paddingBottom: rt.insets.bottom + TAB_BAR_CLEARANCE,
    },
    overviewDetail: { ...small, color: theme.colors.dim },
    // Pinned to the title's line, so the time reads beside the title however tall the row grows.
    lead: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: theme.spacing(2),
      minHeight: theme.lineHeight.base,
    },
    time: { ...small, width: 40, color: theme.colors.dim, fontVariant: ['tabular-nums'] },
    divided: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
    // The computer's tag sits beside a short status and drops to its own line under a long one.
    meta: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: theme.spacing(2),
      rowGap: theme.spacing(0.5),
    },
    metaText: { ...small, maxWidth: '100%', color: theme.colors.dim },
    dotWell: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
    detail: { gap: theme.spacing(0.5), alignItems: 'flex-start' },
    outcome: (failed: boolean) => ({ ...small, color: failed ? theme.colors.red : theme.colors.text }),
    branch: { ...small, fontFamily: fontOf(theme.fontFamily.mono), color: theme.colors.dim },
    quiet: { ...small, color: theme.colors.dim },
    loading: { padding: theme.spacing(4) },
    pager: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1),
      padding: theme.spacing(2),
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },
    pageCount: { ...small, flex: 1, textAlign: 'right', color: theme.colors.dim, fontVariant: ['tabular-nums'] },
    coverage: { ...small, color: theme.colors.dim, paddingHorizontal: theme.spacing(1) },
    attentionDetail: { gap: theme.spacing(1.5), alignItems: 'flex-start' },
    filters: { flexDirection: 'row', gap: theme.spacing(2) },
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    content: {
      gap: theme.spacing(7),
      paddingHorizontal: theme.spacing(4),
      // Home hides the stack header, so it clears the status bar and the floating tab bar itself.
      paddingTop: rt.insets.top + theme.spacing(6),
      paddingBottom: rt.insets.bottom + TAB_BAR_CLEARANCE,
    },
    header: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(1) },
    orgChart: { alignSelf: 'flex-start' },
    ask: { alignSelf: 'center' },
    tabsHeader: {
      paddingTop: theme.spacing(4),
      paddingHorizontal: theme.spacing(4),
      paddingBottom: theme.spacing(1),
    },
    tabPage: (compact: boolean) => ({ gap: theme.spacing(compact ? 3 : 6) }),
    hint: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.dim,
      paddingHorizontal: theme.spacing(1),
    },
    title: {
      fontFamily: sans,
      fontSize: theme.fontSize['3xl'],
      lineHeight: theme.lineHeight['3xl'],
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    summary: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeightRelaxed.base,
      color: theme.colors.dim,
    },
    section: { gap: theme.spacing(2) },
    sectionHead: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      paddingRight: theme.spacing(1),
    },
    progress: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
    check: {
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 1.5,
      borderColor: theme.colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkDone: { backgroundColor: theme.colors.green, borderColor: theme.colors.green },
    stepTitle: (done: boolean) => ({
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.medium,
      color: done ? theme.colors.dim : theme.colors.hi,
    }),
  };
});

export function HomeMessages({
  attention,
  offline,
  onOpen,
}: {
  attention: ReturnType<typeof messageAttention>;
  offline: boolean;
  onOpen: (sessionId: string, messageId: string) => void;
}) {
  const { rows, mentions, replies, partial, shared } = attention;
  if (!shared && !rows.length) return null;
  return (
    <View style={styles.section}>
      <SectionLabel>{t('native.home.attention.messages', 'Your attention')}</SectionLabel>
      {offline || partial ? (
        <Text style={styles.hint}>{t('native.home.attention.partial', 'Some sessions could not be checked.')}</Text>
      ) : null}
      {rows.length ? (
        <>
          <Text style={styles.summary}>
            {t(
              'native.home.attention.breakdown',
              'Messages: {total} · Mentions: {mentions} · Direct replies: {replies}',
              { total: String(rows.length), mentions: String(mentions), replies: String(replies) },
            )}
          </Text>
          <Panel>
            {rows.map((row) => (
              <ListRow
                key={JSON.stringify([row.sessionId, row.mentionId])}
                title={row.name}
                description={
                  row.kind === 'mention'
                    ? t('native.home.attention.mention', 'Mentioned you')
                    : t('native.home.attention.reply', 'Replied to you')
                }
                disclosure
                onPress={() => onOpen(row.sessionId, row.messageId)}
              />
            ))}
          </Panel>
        </>
      ) : !offline && !partial ? (
        <Text style={styles.hint}>{t('native.home.attention.caughtUp', 'All caught up. No mentions or replies.')}</Text>
      ) : null}
    </View>
  );
}
