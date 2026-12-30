import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import type { PoSessionMemberStatus } from '@agimon-ai/po-core/hubChannel';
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
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { orgChartGraph } from '@agimon-ai/po-web-dashboard/core';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type PeerGraph, SessionPeersSheetContent } from '../components/SessionPeersSheet';
import { CoordinationReviewTarget, type ReviewState } from './CoordinationReviewSheet.stories';
import { DecisionControlSheet } from './DecisionControlSheet';
import { type DesignScheme, PhoneFrame } from './designFrame';
import { OrgChartTree } from './OrgChartTree';
import { orgInspectorTarget, orgTreeRows } from './orgTreeModel';

const hosts = [
  { id: 'studio', label: 'Studio Mac' },
  { id: 'travel', label: 'Travel Mac' },
  { id: 'cloud', label: 'Po Cloud' },
];
interface StoryPeer {
  id: string;
  name: string;
  relation: string;
  evidence: { id: string; label: string; name: string }[];
  navigable: boolean;
  status?: PoSessionMemberStatus;
}

const MEMBER_STATUS_NOW = Date.parse('2026-12-06T12:00:00.000Z');
const LONG_URL_NOTE =
  'Investigating webhook timeout at https://status.example.internal/incidents/2026-12-06/billing-retry-queue-backoff-analysis-long-unbroken-segment before re-enabling retries';

function formatStoryMemberStatus(status: PoSessionMemberStatus | undefined, now: number): string | undefined {
  if (!status) return undefined;
  const expiresMs = Date.parse(status.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now) return undefined;
  const text = status.text?.trim() ?? '';
  if (status.busy && text) return `Busy · ${text}`;
  if (status.busy) return 'Busy';
  return text || undefined;
}

const peers: StoryPeer[] = [
  {
    id: 'peer:rowan',
    name: 'Rowan',
    relation: 'Build checks reports to Rowan.',
    evidence: [{ id: 'rowan:configured', label: 'Configured for', name: 'repository-review' }],
    navigable: true,
  },
  {
    id: 'peer:release',
    name: 'Release checks',
    relation: 'Release checks reports to Build checks.',
    evidence: [{ id: 'release:applied', label: 'Applied in', name: 'repository-review' }],
    navigable: true,
  },
  {
    id: 'peer:docs',
    name: 'Documentation',
    relation: 'Reachable local session',
    evidence: [],
    navigable: false,
  },
];

const memberStatusGraph: PeerGraph = {
  nodes: [
    { id: 'peer:self', label: 'Build checks', role: 'peer', sessionId: 'self' },
    {
      id: 'peer:rowan',
      label: 'Rowan',
      role: 'peer',
      sessionId: 'rowan',
      status: { busy: true, expiresAt: '2099-01-01T00:00:00.000Z' },
    },
    {
      id: 'peer:release',
      label: 'Release checks',
      role: 'peer',
      sessionId: 'release',
      status: { text: 'Reviewing billing retries', expiresAt: '2026-12-06T12:30:00.000Z' },
    },
    {
      id: 'peer:billing',
      label: 'Billing triage',
      role: 'peer',
      sessionId: 'billing',
      status: { busy: true, text: LONG_URL_NOTE, expiresAt: '2026-12-06T13:00:00.000Z' },
    },
    { id: 'peer:docs', label: 'Documentation', role: 'peer', sessionId: 'docs' },
    { id: 'profile:rowan', label: 'Rowan profile', role: 'profile' },
    { id: 'cap:review', label: 'repository-review', role: 'peer-capability' },
    { id: 'cap:deploy', label: 'deploy', role: 'peer-capability' },
  ],
  links: [
    { source: 'peer:self', target: 'peer:rowan', kinds: ['reports-to'] },
    { source: 'peer:release', target: 'peer:self', kinds: ['reports-to'] },
    { source: 'peer:rowan', target: 'profile:rowan', kinds: ['uses-profile'] },
    { source: 'cap:review', target: 'profile:rowan', kinds: ['configured-for'] },
    { source: 'cap:review', target: 'peer:release', kinds: ['applied-in'] },
    { source: 'cap:deploy', target: 'peer:billing', kinds: ['applied-in'] },
  ],
  layerStatus: { peers: 'included' },
};

const navigableMemberStatusPeers = new Set(['peer:rowan', 'peer:release', 'peer:billing']);

type PeerState = 'list' | 'detail' | 'empty' | 'unavailable' | 'error' | 'status-list' | 'status-detail';

function SessionPeersTarget({
  initial,
  onOpen,
  now = MEMBER_STATUS_NOW,
}: {
  initial?: PeerState;
  onOpen: (name: string) => void;
  now?: number;
}) {
  const isMemberStatusStory = initial === 'status-list' || initial === 'status-detail';
  const [open, setOpen] = useState(initial !== undefined);
  const [peer, setPeer] = useState<StoryPeer | undefined>(initial === 'detail' ? peers[0] : undefined);
  const [selection, setSelection] = useState<string | undefined>(
    initial === 'status-detail' ? 'peer:billing' : undefined,
  );
  const [failed, setFailed] = useState(initial === 'error');
  if (isMemberStatusStory) {
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <ListRow
          title="Build checks"
          description="Session · View reachable peers"
          disclosure
          onPress={() => setOpen(true)}
        />
        <SheetContent snapPoints={['75%']} onDismiss={() => setSelection(undefined)}>
          <SessionPeersSheetContent
            sessionName="Build checks"
            context="Build · Studio Mac"
            localSessionId="self"
            result={memberStatusGraph}
            selection={selection}
            onSelect={setSelection}
            canOpenPeer={(node) => navigableMemberStatusPeers.has(node.id)}
            onOpenPeer={(node) => {
              setOpen(false);
              onOpen(node.label);
            }}
            onRetry={() => {}}
            now={now}
          />
        </SheetContent>
      </Sheet>
    );
  }
  const list = peers;
  const selectedStatus = peer ? formatStoryMemberStatus(peer.status, now) : undefined;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <ListRow
        title="Build checks"
        description="Session · View reachable peers"
        disclosure
        onPress={() => setOpen(true)}
      />
      <SheetContent snapPoints={['75%']} onDismiss={() => setPeer(undefined)}>
        <SheetHeader>
          <SheetTitle>{peer?.name ?? 'Session peers'}</SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.stack}>
          <SheetDescription>Build checks · Build · Studio Mac</SheetDescription>
          {peer ? (
            <>
              <SheetDescription>{peer.relation}</SheetDescription>
              {selectedStatus && <SheetDescription>Session status: {selectedStatus}</SheetDescription>}
              {peer.evidence.map((item) => (
                <ListRow key={item.id} title={item.label} description={item.name} />
              ))}
              {peer.navigable && (
                <Button
                  size="card"
                  variant="primary"
                  onPress={() => {
                    setOpen(false);
                    onOpen(peer.name);
                  }}
                >
                  Open session
                </Button>
              )}
              <Button size="card" variant="ghost" onPress={() => setPeer(undefined)}>
                Back to peers
              </Button>
            </>
          ) : initial === 'empty' ? (
            <EmptyState
              size="compact"
              title="No other reachable peers"
              description="Only this session is reachable right now."
            />
          ) : initial === 'unavailable' ? (
            <EmptyState
              size="compact"
              title="Peer information unavailable"
              description="This host does not provide peer information for this session."
            />
          ) : failed ? (
            <EmptyState
              size="compact"
              tone="error"
              title="Couldn’t load session peers"
              description="The rest of the session is still available."
              action={{ label: 'Try again', onAction: () => setFailed(false) }}
            />
          ) : (
            list.map((entry) => {
              const statusLine = formatStoryMemberStatus(entry.status, now);
              return (
                <ListRow
                  key={entry.id}
                  title={entry.name}
                  description={
                    statusLine ? (
                      <>
                        <Text numberOfLines={2} style={styles.relation}>
                          {entry.relation}
                        </Text>
                        <Text numberOfLines={1} style={styles.copy}>
                          {statusLine}
                        </Text>
                      </>
                    ) : (
                      entry.relation
                    )
                  }
                  accessibilityLabel={statusLine ? `${entry.name}, ${entry.relation}, ${statusLine}` : undefined}
                  disclosure
                  onPress={() => setPeer(entry)}
                />
              );
            })
          )}
          <SheetClose size="card" variant="ghost">
            Close
          </SheetClose>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

type RoleState = 'preview' | 'busy' | 'changed';
function RoleTarget({ initial }: { initial?: RoleState }) {
  const [open, setOpen] = useState(initial !== undefined);
  const [state, setState] = useState(initial ?? 'preview');
  const [removed, setRemoved] = useState(false);
  const incumbent = state === 'changed' ? 'Morgan' : 'Rowan';
  const action = `Remove ${incumbent} as coordinator`;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <ListRow title="Coordinator seat" description={removed ? 'Unassigned' : `Assigned to ${incumbent} (Dormant)`} />
      {!removed && (
        <Button size="card" onPress={() => setOpen(true)}>
          Manage seat
        </Button>
      )}
      <SheetContent snapPoints={['75%']}>
        <SheetHeader>
          <SheetTitle>{action}?</SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.stack}>
          {state === 'busy' && (
            <InfoStrip message="The role could not change because the session is busy. Your draft is unchanged. Refresh the seat before deciding." />
          )}
          {state === 'changed' && (
            <InfoStrip message="The incumbent changed from Rowan to Morgan. Review the refreshed impact before confirming." />
          )}
          <ListRow
            title="Verified impact preview"
            description={
              <Text style={styles.copy}>
                Platform · Studio Mac. {incumbent} holds the seat now. No replacement is assigned.
              </Text>
            }
          />
          <SheetDescription>{incumbent} stays dormant. This will not wake or restart the session.</SheetDescription>
          <SheetDescription>
            Downstream: Build reports to Platform. Changing a session role does not approve or clear a repository
            coordination pin.
          </SheetDescription>
          <Button
            size="card"
            variant="primary"
            disabled={state === 'busy'}
            onPress={() => {
              setRemoved(true);
              setOpen(false);
            }}
          >
            {action}
          </Button>
          {state === 'busy' && (
            <Button size="card" onPress={() => setState('changed')}>
              Refresh seat
            </Button>
          )}
          <SheetClose size="card" variant="ghost">
            Not now
          </SheetClose>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

type ChartProps = {
  scheme?: DesignScheme;
  narrow?: boolean;
  review?: ReviewState;
  peer?: PeerState;
  role?: RoleState;
  status?: 'empty' | 'loading' | 'error' | 'restricted';
};
function OrgChartTarget({ scheme = 'light', narrow, review, peer, role, status }: ChartProps) {
  const [host, setHost] = useState<string | null>(null);
  const [selection, setSelection] = useState<string>();
  const [retrying, setRetrying] = useState(false);
  const visibility = (id: string) => host === null || host === id;
  return (
    <PhoneFrame scheme={scheme} width={narrow ? 320 : 402} fontScale={narrow ? 1.5 : 1}>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.heading}>
          Organization chart
        </Text>
        {status === 'empty' ? (
          <EmptyState
            title="No computers yet"
            description="Workspaces and sessions appear when a computer is connected."
          />
        ) : status === 'loading' ? (
          <LoadingState label="Loading organization chart" />
        ) : status === 'error' ? (
          <EmptyState
            tone="error"
            title="Couldn’t load organization chart"
            description="Check the connection to your computers."
            action={{ label: 'Try again', onAction: () => setRetrying(true) }}
          />
        ) : (
          <>
            <HostFilter
              hosts={hosts}
              value={host}
              onChange={(id) => {
                setHost(id);
                setSelection(undefined);
              }}
            />
            <Text style={styles.copy} accessibilityLiveRegion="polite">
              {host === null ? 'Showing all hosts' : `Showing ${hosts.find((item) => item.id === host)?.label}`}
            </Text>
            {selection && <InfoStrip message={`Selected: ${selection}`} />}
            {visibility('studio') && (
              <Panel>
                <ListRow title="Studio Mac" description="Host · Online" />
                <View style={styles.workspace}>
                  <ListRow title="Home coordinator" description="Live" />
                  <ListRow
                    title="Platform"
                    description="Workspace · Reports to Home"
                    disclosure
                    selected={selection === 'Platform'}
                    onPress={() => setSelection('Platform')}
                  />
                  {status === 'restricted' ? (
                    <ListRow title="Coordinator seat" description="Seat unavailable" />
                  ) : (
                    <RoleTarget {...(role ? { initial: role } : {})} />
                  )}
                  <ListRow
                    title="Build"
                    description={
                      <Text style={styles.copy}>
                        {status === 'restricted'
                          ? 'Workspace · Upstream workspace unavailable'
                          : 'Workspace · Reporting to Platform is paused. Home has not taken over.'}
                      </Text>
                    }
                    disclosure
                    selected={selection === 'Build'}
                    onPress={() => setSelection('Build')}
                  />
                  <View style={styles.workspace}>
                    <SessionPeersTarget {...(peer ? { initial: peer } : {})} onOpen={setSelection} />
                  </View>
                  {status !== 'restricted' && <CoordinationReviewTarget {...(review ? { initial: review } : {})} />}
                </View>
              </Panel>
            )}
            {visibility('travel') && (
              <Panel>
                <ListRow title="Travel Mac" description="Host · Offline" />
                <View style={styles.workspace}>
                  <InfoStrip message="Showing last confirmed topology. Review is unavailable while this host is offline." />
                  <Button
                    size="card"
                    loading={retrying}
                    loadingLabel="Retrying Travel Mac"
                    onPress={() => setRetrying(true)}
                  >
                    Retry Travel Mac
                  </Button>
                  <ListRow
                    title="Research"
                    description="Workspace · Last confirmed"
                    disclosure
                    selected={selection === 'Research'}
                    onPress={() => setSelection('Research')}
                  />
                </View>
              </Panel>
            )}
            {visibility('cloud') && (
              <Panel>
                <ListRow title="Po Cloud" description="Host · Coordination review unavailable" />
                <View style={styles.workspace}>
                  <ListRow
                    title="Customer research"
                    description="Workspace"
                    disclosure
                    selected={selection === 'Customer research'}
                    onPress={() => setSelection('Customer research')}
                  />
                  <View style={styles.workspace}>
                    <ListRow
                      title="Feedback digest"
                      description="Session"
                      disclosure
                      selected={selection === 'Feedback digest'}
                      onPress={() => setSelection('Feedback digest')}
                    />
                  </View>
                </View>
              </Panel>
            )}
          </>
        )}
        {status === 'error' && retrying && <LoadingState label="Retrying organization chart" />}
      </ScrollView>
    </PhoneFrame>
  );
}

export const meta = {
  title: 'Native/Design/Organization chart',
  component: OrgChartTarget,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
const story = (props: ChartProps = {}) => ({ render: () => <OrgChartTarget {...props} /> });
export const Playground = { render: () => <OrgChartTarget /> };
export const Light = story();
export const Dark = story({ scheme: 'dark' });
export const NarrowLight = story({ narrow: true });
export const NarrowDark = story({ narrow: true, scheme: 'dark' });
export const ReviewLight = story({ review: 'ready' });
export const ReviewDark = story({ review: 'ready', scheme: 'dark' });
export const ReviewNarrowLight = story({ review: 'ready', narrow: true });
export const ReviewNarrowDark = story({ review: 'ready', narrow: true, scheme: 'dark' });
export const ResolvedMemberUnavailable = story({ narrow: true, review: 'unavailable' });
export const UnresolvedDeclaration = story({ narrow: true, review: 'unresolved' });
export const ProposalChanged = story({ narrow: true, review: 'stale' });
export const ClearConfirm = story({ narrow: true, review: 'clear' });
export const ClearOverlapping = story({ narrow: true, review: 'overlapping', scheme: 'dark' });
export const Restricted = story({ status: 'restricted' });
export const Empty = story({ status: 'empty' });
export const Loading = story({ status: 'loading' });
export const Error = story({ status: 'error' });
export const PeersLight = story({ peer: 'list' });
export const PeersDark = story({ peer: 'list', scheme: 'dark' });
export const PeersNarrowLight = story({ peer: 'list', narrow: true });
export const PeersNarrowDark = story({ peer: 'list', narrow: true, scheme: 'dark' });
export const PeerDetail = story({ peer: 'detail', narrow: true });
export const PeersEmpty = story({ peer: 'empty', narrow: true });
export const PeersUnavailable = story({ peer: 'unavailable', narrow: true });
export const PeersError = story({ peer: 'error', narrow: true });
export const PeersMemberStatusLight = story({ peer: 'status-list' });
export const PeersMemberStatusDark = story({ peer: 'status-list', scheme: 'dark' });
export const PeersMemberStatusNarrowLarge = story({ peer: 'status-list', narrow: true });
export const PeerDetailMemberStatus = story({ peer: 'status-detail', narrow: true });
export const RolePreviewLight = story({ role: 'preview' });
export const RolePreviewDark = story({ role: 'preview', scheme: 'dark' });
export const RolePreviewNarrowLight = story({ role: 'preview', narrow: true });
export const RolePreviewNarrowDark = story({ role: 'preview', narrow: true, scheme: 'dark' });
export const RoleBusy = story({ role: 'busy', narrow: true });
export const RoleChanged = story({ role: 'changed', narrow: true, scheme: 'dark' });
export const DecisionBoundariesAndNominee = {
  render: () => (
    <PhoneFrame scheme="light">
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.heading}>
          Organization chart
        </Text>
        <Panel>
          <ListRow title="Platform" description="Coordinator seat · Platform lead · Live" />
          <View style={styles.workspace}>
            <ListRow
              title="Delegation authority"
              description="Can request optional owner escalations for this chart."
            />
            <ListRow
              title="Decision boundary (member coordinator)"
              description="Approve routine dependency updates and CI retries inside Platform. Escalate production key rotations to the owner."
            />
            <ListRow title="Chart delegation authority" description="Platform" />
          </View>
        </Panel>
        <Panel>
          <ListRow title="API" description="Reports to Platform" />
          <View style={styles.workspace}>
            <ListRow
              title="Decision boundary (owner)"
              description="Handle bug fixes and backwards-compatible endpoints. Ask Platform coordinator before changing shared auth middleware."
            />
          </View>
        </Panel>
      </ScrollView>
    </PhoneFrame>
  ),
};

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  stack: { gap: theme.spacing(3) },
  workspace: { paddingLeft: theme.spacing(3), borderLeftWidth: 1, borderColor: theme.colors.border },
  heading: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    fontWeight: theme.fontWeight.semibold,
    lineHeight: theme.lineHeight['2xl'],
  },
  relation: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  copy: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));

type HierarchyState = 'tree' | 'coordinator' | 'member' | 'empty' | 'offline';

const HIERARCHY_COORDINATION = {
  revision: 3,
  homeSeat: { status: 'live', sessionId: 'po', name: 'Po' },
  workspaces: [
    {
      id: 'platform',
      name: 'Platform',
      available: true,
      seat: { status: 'live', sessionId: 'rowan', name: 'Rowan' },
      reporting: { status: 'implicit-home' },
      decisionBoundary:
        'Approve routine dependency updates and CI retries inside Platform. Escalate production key rotations to the owner.',
      decisionBoundaryAuthor: { kind: 'member' },
      decisionBoundaryToken: 'story-token',
      isDelegationAuthorityNominee: true,
    },
    {
      id: 'api',
      name: 'API',
      available: true,
      seat: { status: 'dormant', sessionId: 'mira', name: 'Mira' },
      reporting: { status: 'approved', coordinatorWorkspaceId: 'platform' },
      decisionBoundary: 'Handle bug fixes and backwards compatible endpoints.',
      decisionBoundaryAuthor: { kind: 'owner' },
    },
    {
      id: 'billing',
      name: 'Billing',
      available: true,
      seat: { status: 'live', sessionId: 'ledger', name: 'Ledger' },
      reporting: { status: 'suspended', coordinatorWorkspaceId: 'platform' },
    },
    {
      id: 'web',
      name: 'Web app',
      available: true,
      seat: { status: 'unassigned' },
      reporting: { status: 'implicit-home' },
    },
    {
      id: 'labs',
      name: 'Labs sandbox',
      available: true,
      seat: { status: 'live', sessionId: 'quill', name: 'Quill' },
      reporting: { status: 'sandboxed' },
    },
  ],
  reviews: [
    {
      coordinatorWorkspaceId: 'api',
      root: 'api',
      pinnedMemberIds: [],
      proposedMemberIds: [],
      unavailableWorkspaceIds: [],
      approvePreview: [],
      clearPreview: [],
      permittedActions: { approve: true, clear: true },
      reviewToken: 'story-review',
    },
  ],
} as unknown as WorkspaceCoordination;

const HIERARCHY_SESSIONS = [
  { id: 'rowan', workspaceId: 'platform', name: 'Rowan', assistant: true },
  { id: 'docs', workspaceId: 'platform', name: 'Docs writer', assistant: true, dormant: true },
  { id: 'mira', workspaceId: 'api', name: 'Mira', assistant: true, dormant: true },
  { id: 'build', workspaceId: 'api', name: 'Build checks', assistant: true },
  { id: 'release', workspaceId: 'api', name: 'Release checks', assistant: true },
  { id: 'ledger', workspaceId: 'billing', name: 'Ledger', assistant: true },
  { id: 'quill', workspaceId: 'labs', name: 'Quill', assistant: true },
  { id: 'probe', workspaceId: 'labs', name: 'Probe', assistant: true },
];

function hierarchyTree(coverage: 'live' | 'stale') {
  return orgTreeRows(
    orgChartGraph([
      {
        id: 'studio',
        name: 'Studio Mac',
        coverage,
        coordination: HIERARCHY_COORDINATION,
        workspaces: HIERARCHY_COORDINATION.workspaces.map(({ id, name }) => ({ id, name })),
        sessions: HIERARCHY_SESSIONS,
      },
    ]),
  );
}

function HierarchyTarget({ state, scheme }: { state: HierarchyState; scheme: DesignScheme }) {
  const offline = state === 'offline';
  const tree = hierarchyTree(offline ? 'stale' : 'live');
  const initial =
    state === 'coordinator' ? 'ws:studio:platform' : state === 'member' ? 'member:studio:api:build' : undefined;
  const [selected, setSelected] = useState(initial);
  const [open, setOpen] = useState(initial !== undefined);
  const host = tree[0]!;
  const target = selected ? orgInspectorTarget(tree, selected) : undefined;
  const pathNode = target?.kind === 'member' && target.workspaceId ? 'ws:studio:' + target.workspaceId : selected;
  const boundaryRow = HIERARCHY_COORDINATION.workspaces.find(({ id }) => id === target?.workspaceId);
  const select = (id: string) => {
    setSelected(id);
    setOpen(true);
  };
  return (
    <PhoneFrame scheme={scheme} width={390} height={844}>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.heading}>
          Organization chart
        </Text>
        <HostFilter hosts={hosts.slice(0, 2)} value="studio" onChange={() => {}} />
        {state === 'empty' ? (
          <EmptyState
            title="No assistants yet"
            description="Assistants and coordinators appear here once a workspace has one. Ordinary sessions stay in your session list."
          />
        ) : (
          <Panel>
            <ListRow title="Studio Mac" description={offline ? 'Host · Offline · Last confirmed' : 'Host · Online'} />
            {offline && (
              <>
                <InfoStrip message="Showing last confirmed reporting. Review and role changes are unavailable while this host is offline." />
                <Button size="card">Retry Studio Mac</Button>
              </>
            )}
            <OrgChartTree
              host={host}
              selectedId={open ? selected : undefined}
              highlighted={open && pathNode ? pathSet(host, pathNode) : undefined}
              dimmed={offline}
              onSelect={select}
            />
          </Panel>
        )}
      </ScrollView>
      <DecisionControlSheet
        open={open}
        onOpenChange={setOpen}
        target={target}
        readOnlyReason={offline ? 'Studio Mac is offline. Decision controls are read only.' : undefined}
        boundary={{
          ...(boundaryRow?.decisionBoundary ? { text: boundaryRow.decisionBoundary } : {}),
          ...(boundaryRow?.decisionBoundaryAuthor ? { author: boundaryRow.decisionBoundaryAuthor.kind } : {}),
          editable: !offline && boundaryRow?.decisionBoundaryToken !== undefined,
        }}
        undoReady
        onSaveBoundary={async () => undefined}
        onPivot={select}
        onOpenSession={() => {}}
        onOpenWorkspace={() => {}}
        onWake={() => {}}
        onReview={() => {}}
      />
    </PhoneFrame>
  );
}

/** The selected row's path to Home, read from the tree rows' parent edges. */
function pathSet(host: ReturnType<typeof hierarchyTree>[number], id: string): Set<string> {
  const rows = [...host.rows, ...host.lane];
  const ids = new Set<string>([id]);
  let row = rows.find((entry) => entry.id === id);
  while (row?.edge && !ids.has(row.edge.source)) {
    ids.add(row.edge.source);
    const source = row.edge.source;
    row = rows.find((entry) => entry.id === source);
  }
  return ids;
}

const hierarchy = (state: HierarchyState, scheme: DesignScheme) => ({
  render: () => <HierarchyTarget state={state} scheme={scheme} />,
});
export const HierarchyTreeLight = hierarchy('tree', 'light');
export const HierarchyTreeDark = hierarchy('tree', 'dark');
export const HierarchySheetCoordinatorLight = hierarchy('coordinator', 'light');
export const HierarchySheetCoordinatorDark = hierarchy('coordinator', 'dark');
export const HierarchySheetMemberLight = hierarchy('member', 'light');
export const HierarchySheetMemberDark = hierarchy('member', 'dark');
export const HierarchyEmptyLight = hierarchy('empty', 'light');
export const HierarchyEmptyDark = hierarchy('empty', 'dark');
export const HierarchyOfflineLight = hierarchy('offline', 'light');
export const HierarchyOfflineDark = hierarchy('offline', 'dark');
