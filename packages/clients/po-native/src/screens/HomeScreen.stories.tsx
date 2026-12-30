import {
  Badge,
  Button,
  EmptyState,
  GearIcon,
  HomeIcon,
  ListRow,
  MessageIcon,
  Panel,
  PoNativeProvider,
  TaskIcon,
  WorkflowIcon,
} from '@agimon-ai/po-native-components';
/*
 * Home's pairing, restore, no-computer and tile states with the floating tab bar, in an iPhone 17 Pro
 * frame. The connected Home's approved target is `Native/Design/Home` in HomeDesign.stories.tsx.
 */
import { PAIRING_REQUEST_TTL_MS } from '@agimon-ai/po-remote/remoteContract';
import { NATIVE_THEMES, type PoNativeTheme } from '@agimon-ai/po-theme';
import { defaultRailWorkspaces } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { ConnectCard, type ConnectCardProps } from '../components/ConnectCard';
import { DashboardTiles, type NativeDashboardTile } from '../components/DashboardTiles';
import { TabBar, type TabBarItem } from '../components/TabBar';
import { AccountView } from './AccountScreen';
import { PhoneFrame, type DesignScheme } from './designFrame';
import { HomeScreen, HomeAttentionScreen } from './HomeScreen';
import { AddHostView } from './HostsView';

const noop = () => {};

function tabs(badge: number): TabBarItem[] {
  return [
    { key: 'home', label: 'Home', Icon: HomeIcon, badge },
    { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
    { key: 'settings', label: 'Settings', Icon: GearIcon },
  ];
}

function Phone({
  scheme,
  connect,
  restore,
  expired,
}: {
  expired?: boolean;
  scheme?: 'light' | 'dark';
  connect?: Pick<ConnectCardProps, 'busy' | 'error' | 'errorNeedsCloud' | 'now' | 'waitStartedAt'>;
  restore?: { busy?: boolean; reason?: string };
}) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  if (scheme !== undefined) {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(scheme);
  }
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <HomeScreen
          {...(expired ? { onSignInAgain: noop } : {})}
          sentFromPhone={false}
          onOpenSession={noop}
          {...(connect
            ? { connect: { ...connect, onPair: noop, onCancel: noop, onUseCloud: noop, cameraEnabled: false } }
            : {})}
          {...(restore ? { restore: { ...restore, hostLabel: 'MacBook Pro', onRestore: noop } } : {})}
        />
        <TabBar items={tabs(0)} activeKey="home" onSelect={noop} />
      </View>
    </PoNativeProvider>
  );
}

export const meta = {
  title: 'Native/Screens/Home',
  component: HomeScreen,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const SessionExpiredLight = { render: () => <Phone scheme="light" expired /> };
export const SessionExpiredDark = { render: () => <Phone scheme="dark" expired /> };
export const Playground = { render: () => <Phone scheme="dark" connect={{}} /> };
export const Connect = { render: () => <Phone scheme="light" connect={{}} /> };
export const ConnectWaiting = { render: () => <Phone scheme="light" connect={{ busy: true }} /> };
/** The approval wait on a pinned clock: under a minute left, then expired with Scan again. */
const WAIT_NOW = Date.parse('2026-10-14T12:00:00Z');
const pinnedNow = () => WAIT_NOW;
export const ConnectWaitingExpiry = {
  render: () => (
    <Phone
      scheme="light"
      connect={{ busy: true, now: pinnedNow, waitStartedAt: WAIT_NOW - PAIRING_REQUEST_TTL_MS + 40_000 }}
    />
  ),
};
export const ConnectWaitingExpired = {
  render: () => (
    <Phone scheme="light" connect={{ busy: true, now: pinnedNow, waitStartedAt: WAIT_NOW - PAIRING_REQUEST_TTL_MS }} />
  ),
};
function EnrollmentTarget({
  stage,
  fontScale = 1,
}: {
  stage: 'claiming' | 'waiting' | 'finishing' | 'camera';
  fontScale?: number;
}) {
  const theme = NATIVE_THEMES.light;
  return (
    <PhoneFrame scheme="light" fontScale={fontScale}>
      <View style={{ padding: theme.spacing(4), gap: theme.spacing(4) }}>
        <AddHostView>
          {stage === 'camera' ? (
            <ConnectCard cameraEnabled={false} cameraBlocked onPair={noop} />
          ) : (
            <ConnectCard
              busy
              cameraEnabled={false}
              onPair={noop}
              onCancel={noop}
              now={pinnedNow}
              progress={{
                phase: stage,
                fontScale,
                startedAt: WAIT_NOW,
                ...(stage === 'waiting' ? { code: '5NEG' } : {}),
              }}
            />
          )}
        </AddHostView>
      </View>
    </PhoneFrame>
  );
}
export const ConnectClaiming = { render: () => <EnrollmentTarget stage="claiming" /> };
export const ConnectMatch = { render: () => <EnrollmentTarget stage="waiting" /> };
export const ConnectFinishing = { render: () => <EnrollmentTarget stage="finishing" /> };
export const ConnectLargeText = { render: () => <EnrollmentTarget stage="waiting" fontScale={1.5} /> };
export const ConnectCameraDenied = { render: () => <EnrollmentTarget stage="camera" /> };
export const ConnectDenied = {
  render: () => (
    <Phone scheme="light" connect={{ error: 'Pairing denied on your computer. Show a new code to try again.' }} />
  ),
};
export const ConnectRedemptionLost = {
  render: () => (
    <Phone
      scheme="light"
      connect={{ error: 'The connection dropped during approval. Show a new code and scan again.' }}
    />
  ),
};
export const ConnectFailed = {
  render: () => (
    <Phone
      scheme="light"
      connect={{ error: 'That code has expired. Show a new code on your computer and try again.' }}
    />
  ),
};
/** A pasted Po Cloud relay link: a gentle ask to sign in, not a failure. */
export const RelayLinkRedirect = {
  render: () => (
    <Phone scheme="light" connect={{ error: 'Sign in to Po Cloud to use this computer.', errorNeedsCloud: true }} />
  ),
};
const UNREACHABLE =
  'Po on your computer is not reachable. Check that Po is running with remote access on, then try again.';
export const Restore = { render: () => <Phone scheme="light" connect={{}} restore={{ reason: UNREACHABLE }} /> };
export const RestoreDark = { render: () => <Phone scheme="dark" connect={{}} restore={{ reason: UNREACHABLE }} /> };
export const Restoring = { render: () => <Phone scheme="light" connect={{}} restore={{ busy: true }} /> };

// With no hosts, App renders AccountRoute firstRun inside Home. Freeze its pages without auth or network effects.
function NoHostsPhone({
  page,
  scheme,
  signInUnavailable = false,
  busy = false,
  error,
  width = 402,
  height = 852,
  fontScale = 1,
}: {
  page: 'welcome' | 'account' | 'wait';
  scheme: DesignScheme;
  signInUnavailable?: boolean;
  busy?: boolean;
  error?: string;
  width?: number;
  height?: number;
  fontScale?: number;
}) {
  const base = NATIVE_THEMES[scheme];
  // Deterministic token scaling for story review, not an emulation of OS Dynamic Type.
  const scaled = (ramp: PoNativeTheme['fontSize']) =>
    Object.fromEntries(
      Object.entries(ramp).map(([key, value]) => [key, value * fontScale]),
    ) as PoNativeTheme['fontSize'];
  UnistylesRuntime.updateTheme(scheme, () => ({
    ...base,
    fontSize: scaled(base.fontSize),
    lineHeight: scaled(base.lineHeight),
    lineHeightRelaxed: scaled(base.lineHeightRelaxed),
  }));
  return (
    <PhoneFrame scheme={scheme} width={width} height={height}>
      <AccountView
        page={page}
        firstRun
        signInUnavailable={signInUnavailable}
        busy={busy}
        error={error}
        providers={['apple', 'google', 'microsoft', 'github']}
        emailOtp
        deviceName="Alex’s iPhone"
        issuer="https://identity.po.example"
        hubs={[]}
        signedIn={page === 'account'}
        dueAt="2026-11-01T10:00:00.000Z"
        onAction={noop}
      />
      <TabBar items={tabs(0)} activeKey="home" onSelect={noop} />
    </PhoneFrame>
  );
}

export const NoHostsWelcomeLight = { render: () => <NoHostsPhone page="welcome" scheme="light" /> };
export const NoHostsWelcomeDark = { render: () => <NoHostsPhone page="welcome" scheme="dark" /> };
export const NoHostsSignInUnavailableLight = {
  render: () => <NoHostsPhone page="welcome" scheme="light" signInUnavailable />,
};
export const NoHostsSignInUnavailableDark = {
  render: () => <NoHostsPhone page="welcome" scheme="dark" signInUnavailable />,
};
export const NoHostsWelcomeSmall = {
  render: () => <NoHostsPhone page="welcome" scheme="light" signInUnavailable width={320} height={568} />,
};
export const NoHostsWelcomeLargeText = {
  render: () => <NoHostsPhone page="welcome" scheme="light" signInUnavailable fontScale={1.5} />,
};
export const NoHostsWelcomeBusy = { render: () => <NoHostsPhone page="welcome" scheme="light" busy /> };
export const NoHostsWelcomeError = {
  render: () => (
    <NoHostsPhone
      page="welcome"
      scheme="light"
      error="Your account could not be restored. Try again from Settings › Account."
    />
  ),
};
export const NoHostsSignedInLight = { render: () => <NoHostsPhone page="account" scheme="light" /> };
export const NoHostsSignedInDark = { render: () => <NoHostsPhone page="account" scheme="dark" /> };
export const NoHostsRecoveryPendingLight = { render: () => <NoHostsPhone page="wait" scheme="light" /> };
export const NoHostsRecoveryPendingDark = { render: () => <NoHostsPhone page="wait" scheme="dark" /> };

// A stand-in for one plugin's Home app card; the host never imports a plugin, so the story draws it from shared parts.
const appCard = (
  <Panel key="calendar">
    <ListRow
      leading={<TaskIcon size={18} color="hi" />}
      title="Calendar"
      onPress={noop}
      trailing={<Badge tone="magenta">2 today</Badge>}
      disclosure
    />
    <ListRow title="09:30 · Summarise overnight CI" description="Workspace · sample-site" />
    <ListRow title="14:00 · Review open pull requests" description="Global" />
  </Panel>
);

const tileFixtures: readonly NativeDashboardTile[] = [
  {
    key: 'tasks',
    title: 'Tasks',
    Icon: TaskIcon,
    size: 'small',
    onOpen: noop,
    body: <ListRow title="3 ready" description="Po has things in hand." />,
  },
  {
    key: 'calendar',
    title: 'Calendar',
    Icon: HomeIcon,
    size: 'wide',
    onOpen: noop,
    body: (
      <>
        <ListRow title="09:30 · Summarise overnight CI" description="Po workspace" />
        <ListRow title="14:00 · Review open pull requests" description="Agiflow workspace" />
      </>
    ),
  },
  {
    key: 'messages',
    title: 'A longer workspace title that stays readable',
    Icon: MessageIcon,
    size: 'tall',
    body: (
      <>
        <ListRow title="No reply needed" description="Po is keeping an eye on your messages." />
        <ListRow title="Checked at 09:41" description="Everything is up to date." />
      </>
    ),
  },
  {
    key: 'projects',
    title: 'Product work',
    Icon: TaskIcon,
    size: 'large',
    onOpen: noop,
    body: (
      <>
        <ListRow title="Agiflow" description="Project overview" />
        <ListRow title="Unsendbox" description="Mailbox overview" />
        <ListRow title="Search Console" description="Property overview" />
      </>
    ),
  },
  { key: 'legacy-calendar', legacy: true, size: 'wide', body: appCard },
];

function TilesPhone({
  scheme,
  width = 402,
  fontScale = 1,
  tiles = tileFixtures,
}: {
  scheme: DesignScheme;
  width?: number;
  fontScale?: number;
  tiles?: readonly NativeDashboardTile[];
}) {
  const base = NATIVE_THEMES[scheme];
  const scaled = (ramp: PoNativeTheme['fontSize']) =>
    Object.fromEntries(
      Object.entries(ramp).map(([key, value]) => [key, value * fontScale]),
    ) as PoNativeTheme['fontSize'];
  UnistylesRuntime.updateTheme(scheme, () => ({
    ...base,
    fontSize: scaled(base.fontSize),
    lineHeight: scaled(base.lineHeight),
    lineHeightRelaxed: scaled(base.lineHeightRelaxed),
  }));
  return (
    <PhoneFrame scheme={scheme} width={width}>
      <HomeScreen
        workspaces={defaultRailWorkspaces()}
        sentFromPhone
        onOpenSession={noop}
        activity={{
          summary: 'Po has things in hand. Nothing needs you right now.',
          activity: [],
          earlier: false,
          waiting: [],
          coverage: 'Each item shows its latest state.',
        }}
        tiles={tiles}
      />
      <TabBar items={tabs(0)} activeKey="home" onSelect={noop} />
    </PhoneFrame>
  );
}

export const TilesLight = { render: () => <TilesPhone scheme="light" /> };
export const TilesDark = { render: () => <TilesPhone scheme="dark" /> };
const emptyAppTiles: readonly NativeDashboardTile[] = [
  {
    key: 'agiflow',
    title: 'Agiflow',
    Icon: WorkflowIcon,
    size: 'wide',
    body: (
      <EmptyState
        title="No queues yet"
        description="Queues from Agiflow will appear here."
        style={{ flex: 0, flexBasis: 'auto' }}
      >
        <Button variant="outline" onPress={noop}>
          Open Agiflow
        </Button>
      </EmptyState>
    ),
  },
  {
    key: 'calendar',
    title: 'Calendar',
    Icon: TaskIcon,
    size: 'wide',
    body: (
      <EmptyState
        title="Nothing scheduled"
        description="Scheduled prompts and workflows will appear here."
        style={{ flex: 0, flexBasis: 'auto' }}
      >
        <Button variant="outline" onPress={noop}>
          Open Calendar
        </Button>
      </EmptyState>
    ),
  },
  {
    key: 'unsendbox',
    title: 'Unsendbox',
    Icon: MessageIcon,
    size: 'wide',
    body: (
      <EmptyState
        title="Choose a mailbox"
        description="Choose which mailboxes Po can use."
        style={{ flex: 0, flexBasis: 'auto' }}
      >
        <Badge tone="green">Account connected</Badge>
        <Button variant="outline" onPress={noop}>
          Choose mailboxes
        </Button>
      </EmptyState>
    ),
  },
];
export const CompactAppsDark = { render: () => <TilesPhone scheme="dark" tiles={emptyAppTiles} /> };
export const CompactAppsLight = { render: () => <TilesPhone scheme="light" tiles={emptyAppTiles} /> };
export const CompactAppsLargeText = {
  render: () => <TilesPhone scheme="dark" tiles={emptyAppTiles} fontScale={1.5} />,
};
export const TilesNarrow = { render: () => <TilesPhone scheme="light" width={320} /> };
export const TilesEmpty = { render: () => <TilesPhone scheme="light" tiles={[]} /> };
export const TilesLargeText = { render: () => <TilesPhone scheme="light" fontScale={1.5} /> };
function UnavailableTile(): never {
  throw new Error('Deterministic unavailable tile fixture');
}
export const TilesFailure = {
  render: () => (
    <TilesPhone
      scheme="light"
      tiles={[{ key: 'failed', title: 'Unavailable app', size: 'small', body: <UnavailableTile /> }, tileFixtures[1]!]}
    />
  ),
};
export const TilesWide = {
  render: () => (
    <PhoneFrame scheme="light" width={1080}>
      <DashboardTiles tiles={tileFixtures} />
    </PhoneFrame>
  ),
};

function AttentionPhone({ scheme }: { scheme: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <HomeAttentionScreen
          coverage="3 of 3 sources checked · Updated at 09:41"
          complete
          rows={Array.from({ length: 20 }, (_, index) => ({
            id: String(index),
            title: `Release ${index + 1}`,
            detail: 'Workflows · Waiting for deploy',
            kind: 'blocked' as const,
            updatedAt: '2026-01-01T09:38:00Z',
          }))}
          loading={false}
          hasMore
          onLoadMore={noop}
          onRefresh={noop}
          workspaces={[{ id: 'po', label: 'Po' }]}
          sources={[{ id: 'workflows', label: 'Workflows' }]}
          filter={{}}
          onFilter={noop}
          onOpenAttention={noop}
          onBack={noop}
        />
      </View>
    </PoNativeProvider>
  );
}
export const AttentionPaginated = { render: () => <AttentionPhone scheme="dark" /> };
export const AttentionPaginatedLight = { render: () => <AttentionPhone scheme="light" /> };

type OperationalState =
  | 'shared'
  | 'healthy'
  | 'offline'
  | 'partial'
  | 'denied'
  | 'conflict'
  | 'escalated'
  | 'recovering';
function OperationalHome({
  state = 'shared',
  dark = false,
  large = false,
}: {
  state?: OperationalState;
  dark?: boolean;
  large?: boolean;
}) {
  const [details, setDetails] = useState(false);
  const [notice, setNotice] = useState('');
  const [review, setReview] = useState(false);
  const unavailable = state === 'offline' || state === 'denied';
  const healthy = state === 'healthy';
  const decision = !healthy && state !== 'recovering';
  const late = state === 'escalated';
  const stale = state === 'conflict' && !notice;
  const scheme = dark ? 'dark' : 'light';
  const theme = NATIVE_THEMES[scheme];
  const scale = large ? 1.35 : 1;
  const body = {
    color: theme.colors.text,
    fontSize: theme.fontSize.base * scale,
    lineHeight: theme.lineHeightRelaxed.base * scale,
  };
  const heading = { ...body, fontWeight: '600' as const };
  const muted = { ...body, color: theme.colors.dim };
  return (
    <PhoneFrame scheme={scheme} width={large ? 350 : 402} fontScale={scale}>
      <ScrollView
        style={{ backgroundColor: theme.colors.bg }}
        contentContainerStyle={{ padding: theme.spacing(4), gap: theme.spacing(3) }}
      >
        <Text accessibilityRole="header" style={{ ...heading, fontSize: theme.fontSize.xl * scale }}>
          Home
        </Text>
        {unavailable ? (
          <Text style={body}>
            {state === 'offline'
              ? 'Offline · Coverage unavailable. Reconnect to check your work.'
              : 'Permission denied · Ask the computer owner for access.'}
          </Text>
        ) : (
          <>
            <Text accessibilityRole="header" style={heading}>
              {healthy
                ? '8 completed · 0 blocked · 0 need you · 0 objectives at risk'
                : '8 completed · 1 blocked · ' + (decision ? '1 needs you' : '0 need you') + ' · 1 objective at risk'}
            </Text>
            <Text style={muted}>
              {state === 'partial'
                ? 'Partial coverage · 2 of 3 sources checked. Workflows unavailable.'
                : 'Mac Studio · 3 of 3 sources checked at 09:45'}
            </Text>
            {decision && (
              <Panel>
                <View style={{ gap: theme.spacing(2) }}>
                  <Text accessibilityRole="header" style={heading}>
                    Needs you · Publish release notes?
                  </Text>
                  <Text style={body}>Review the public draft before Polo posts it.</Text>
                  {review && <Text style={body}>“Version 2 adds offline reading.” · Public changelog</Text>}
                  {stale ? (
                    <>
                      <Text style={body}>This decision changed. Nothing was sent.</Text>
                      <Button onPress={() => setNotice('Updated draft loaded. Review it again.')}>Refresh</Button>
                    </>
                  ) : (
                    <Button onPress={() => setReview(!review)}>{review ? 'Hide draft' : 'Review draft'}</Button>
                  )}
                  {notice && <Text style={body}>{notice}</Text>}
                </View>
              </Panel>
            )}
            {!healthy && (
              <Panel>
                <View style={{ gap: theme.spacing(2) }}>
                  <Text accessibilityRole="header" style={heading}>
                    {late ? 'Escalated · Build overdue' : 'Recovering · Build paused'}
                  </Text>
                  <Text style={body}>Registry timeout blocks 3 sessions.</Text>
                  <Text style={muted}>Polo · 18 min blocked · Last attempt 09:42</Text>
                  <Text style={muted}>
                    {late ? 'Retry limit reached · Owner notified' : 'Automatic retry at 09:47'}
                  </Text>
                  {details && (
                    <Text style={body}>
                      Build, Test and Package share one registry connection. No files were published.
                    </Text>
                  )}
                  <Button variant="outline" onPress={() => setDetails(!details)}>
                    {details ? 'Hide details' : 'Details'}
                  </Button>
                </View>
              </Panel>
            )}
            <Text accessibilityRole="header" style={heading}>
              Team health
            </Text>
            <Text style={body}>
              {healthy ? 'Release on track' : 'Release at risk · Build due at ' + (late ? '09:40' : '10:00')}
            </Text>
            <Text accessibilityRole="header" style={heading}>
              Today
            </Text>
            <Text style={muted}>09:38 · Polo finished the release checklist</Text>
          </>
        )}
      </ScrollView>
    </PhoneFrame>
  );
}
export const OperationsShared = { render: () => <OperationalHome state="shared" /> };
export const OperationsHealthy = { render: () => <OperationalHome state="healthy" /> };
export const OperationsOffline = { render: () => <OperationalHome state="offline" /> };
export const OperationsPartial = { render: () => <OperationalHome state="partial" /> };
export const OperationsDenied = { render: () => <OperationalHome state="denied" /> };
export const OperationsConflict = { render: () => <OperationalHome state="conflict" /> };
export const OperationsEscalated = { render: () => <OperationalHome state="escalated" /> };
export const OperationsRecovering = { render: () => <OperationalHome state="recovering" /> };
export const OperationsDark = { render: () => <OperationalHome dark /> };
export const OperationsLargeText = { render: () => <OperationalHome large /> };
