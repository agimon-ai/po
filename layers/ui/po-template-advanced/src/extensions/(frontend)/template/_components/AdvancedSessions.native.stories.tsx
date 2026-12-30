/*
 * Plain CSF objects; the style-system renderer resolves the default export by looking for a bare
 * `const meta`. The workspaces are the cockpit rail fixture, so the phone and the desktop rail are
 * reviewed against the same sessions. Render with `-a packages/clients/po-native`.
 */
import type { NativeTemplateSessionsProps } from '@agimon-ai/po-core/native';
import { EmptyState, fontOf, InfoStrip, PoNativeProvider } from '@agimon-ai/po-native-components';
import {
  SessionsScreen as AdvancedSessions,
  SessionCreateMenu,
  SessionViewSheet,
} from '@agimon-ai/po-native-dashboard';
import {
  defaultRailWorkspaces,
  templateRailStub,
  workflowStepRailWorkspaces,
} from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

const noop = () => {};
const actions = templateRailStub().rail.actions;

/** iPhone 17 Pro in points, so the cards wrap the way they will on the phone. */
function PhoneFrame({
  children,
  scheme,
  width = 402,
}: {
  children: ReactNode;
  scheme?: 'light' | 'dark';
  width?: number;
}) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  if (scheme !== undefined) {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(scheme);
  }
  return (
    <PoNativeProvider>
      <View style={{ width, height: 852 }}>{children}</View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Templates/Advanced/Native sessions',
  component: AdvancedSessions,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = {
  render: () => (
    <PhoneFrame>
      <AdvancedSessions workspaces={defaultRailWorkspaces()} openSession={noop} actions={actions} />
    </PhoneFrame>
  ),
};
export const Light = {
  render: () => (
    <PhoneFrame scheme="light">
      <AdvancedSessions workspaces={defaultRailWorkspaces()} openSession={noop} actions={actions} />
    </PhoneFrame>
  ),
};
export const Pinned = {
  render: () => {
    const base = defaultRailWorkspaces().map((ws, index) => {
      if (index !== 0) return ws;
      const seed = ws.sessions[0]!;
      const coordinator = {
        ...seed,
        id: 'po-coordinator',
        name: 'Workspace coordinator',
        active: false,
        nested: false,
        provenance: undefined,
        coordinator: true,
        coordinatorEligible: true,
        clock: undefined,
        running: false,
        status: 'idle · done 2m ago',
        pendingSetups: [],
      };
      return { ...ws, sessions: [coordinator, ...ws.sessions] };
    });
    const pinnedIds = base.flatMap((ws) => ws.sessions.filter((s) => !s.nested).map((s) => s.id)).slice(0, 2);
    const pinnedSet = new Set(pinnedIds);
    const workspaces = base.map((ws) => ({
      ...ws,
      sessions: ws.sessions.map((session) => {
        const eligible = !session.nested;
        return { ...session, pinEligible: eligible, pinned: eligible && pinnedSet.has(session.id) };
      }),
    }));
    return (
      <PhoneFrame>
        <AdvancedSessions
          workspaces={workspaces}
          pinnedSessionIds={pinnedIds}
          openSession={noop}
          actions={{ ...actions, setSessionPinned: async () => undefined }}
        />
      </PhoneFrame>
    );
  },
};
export const Empty = {
  render: () => (
    <PhoneFrame>
      <AdvancedSessions workspaces={[]} openSession={noop} actions={actions} />
    </PhoneFrame>
  ),
};
/** Waiting on the person, and restarting: the web Session card `States` set. The count follows the name; the avatar ends the status line. */
export const States = {
  render: () => {
    const [workspace] = defaultRailWorkspaces();
    const session = workspace!.sessions[0]!;
    const { profile: _profile, ...plain } = session;
    const profile = { name: 'ponytail', label: 'Pony Tail', initials: 'PT' };
    const sessions = [
      {
        ...session,
        id: 'waiting',
        name: 'needs you',
        status: 'waiting for approval · 2',
        active: false,
        awaitingInput: true,
        waitingCount: 2,
        profile,
      },
      {
        ...plain,
        id: 'waiting-plain',
        name: 'needs you, no avatar',
        status: 'waiting for approval · 3',
        active: false,
        awaitingInput: true,
        waitingCount: 3,
      },
      { ...session, id: 'restarting', name: 'restarting', active: false, restarting: true },
    ];
    return (
      <PhoneFrame>
        <AdvancedSessions workspaces={[{ ...workspace!, sessions }]} openSession={noop} actions={actions} />
      </PhoneFrame>
    );
  },
};

/** The app's Sessions title, drawn locally so the template's title action is reviewed in place. */
function WithTitle() {
  const [action, setAction] = useState<ReactNode>(null);
  return (
    <View style={titleStyles.page}>
      <View style={titleStyles.head}>
        <Text style={titleStyles.title}>Sessions</Text>
        {action}
      </View>
      <AdvancedSessions
        workspaces={defaultRailWorkspaces()}
        openSession={noop}
        actions={actions}
        setHeaderAction={setAction}
      />
    </View>
  );
}

const titleStyles = StyleSheet.create((theme) => ({
  page: { flex: 1, backgroundColor: theme.colors.rail, paddingTop: theme.spacing(6) },
  head: { flexDirection: 'row', alignItems: 'center', paddingRight: theme.spacing(5), paddingBottom: theme.spacing(2) },
  title: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['3xl'],
    lineHeight: theme.lineHeight['3xl'],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    paddingHorizontal: theme.spacing(5),
  },
}));

/** Concept B: add workspace beside the app's title, as the web rail's heading button. */
export const TitleAction = {
  render: () => (
    <PhoneFrame>
      <WithTitle />
    </PhoneFrame>
  ),
};
export const TitleActionLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <WithTitle />
    </PhoneFrame>
  ),
};

const targetHosts = [
  { id: 'studio', label: 'studio.local', status: 'connected' as const, onRetry: noop, addWorkspaceActions: actions },
  { id: 'travel', label: 'travel.local', status: 'disconnected' as const, onRetry: noop, addWorkspaceActions: actions },
];
function Target({
  scheme = 'light',
  state = 'all',
}: {
  scheme?: 'light' | 'dark';
  state?: 'one' | 'all' | 'offline' | 'duplicates' | 'long' | 'empty' | 'update' | 'loading';
}) {
  const [header, setHeader] = useState<ReactNode>(null);
  const source = defaultRailWorkspaces()[0]!;
  const hosts =
    state === 'loading'
      ? [
          {
            id: 'studio',
            label: 'Studio Mac',
            status: 'connecting' as const,
            ready: true,
            onRetry: noop,
            addWorkspaceActions: actions,
          },
          {
            id: 'staging',
            label: 'Staging',
            status: 'connecting' as const,
            ready: true,
            stalled: true,
            onRetry: noop,
            addWorkspaceActions: actions,
          },
          {
            id: 'travel',
            label: 'Travel Mac',
            status: 'disconnected' as const,
            onRetry: noop,
            addWorkspaceActions: actions,
          },
        ]
      : state === 'one'
        ? targetHosts.slice(0, 1)
        : targetHosts.map((host) => ({
            ...host,
            label: state === 'long' ? `${host.label}.a-very-long-computer-address.example.com` : host.label,
            status: state === 'update' && host.id === 'travel' ? ('update_required' as const) : host.status,
          }));
  const workspaces =
    state === 'empty'
      ? []
      : hosts
          .filter((host) => !(state === 'loading' && host.id === 'staging'))
          .map((host, index) => ({
            ...source,
            id: `${host.id}/workspace`,
            name: state === 'long' ? 'A very long workspace name for the customer release review' : 'Po',
            root: index === 0 ? '/Users/me/po' : '/work/projects/po',
            sessions: source.sessions.slice(0, state === 'duplicates' ? 2 : 1).map((session, i) => ({
              ...session,
              id: `${host.id}/session-${i}`,
              clock: undefined,
              active: host.status === 'connected' && i === 0,
              status: 'Quiet',
              restarting: false,
              pendingSetups: [],
            })),
          }));
  const presentation: NonNullable<NativeTemplateSessionsProps['hostPresentation']> = {
    hosts,
    ...(state === 'offline' ? { initialHostId: 'travel' } : {}),
    hostForId: Object.fromEntries(
      workspaces.flatMap((workspace) =>
        [workspace.id, ...workspace.sessions.map(({ id }) => id)].map((id) => [id, id.split('/')[0]!]),
      ),
    ),
  };
  return (
    <PhoneFrame scheme={scheme}>
      <View style={titleStyles.page}>
        <View style={titleStyles.head}>
          <Text style={titleStyles.title}>Sessions</Text>
          {header}
        </View>
        <AdvancedSessions
          workspaces={workspaces}
          openSession={noop}
          actions={actions}
          hostPresentation={presentation}
          setHeaderAction={setHeader}
        />
      </View>
    </PhoneFrame>
  );
}
export const OneHostLight = { render: () => <Target state="one" /> };
export const OneHostDark = { render: () => <Target state="one" scheme="dark" /> };
export const SeveralHostsAllLight = { render: () => <Target /> };
export const SeveralHostsAllDark = { render: () => <Target scheme="dark" /> };
export const HostLoadingStatesDark = { render: () => <Target state="loading" scheme="dark" /> };
export const FilteredOfflineLight = { render: () => <Target state="offline" /> };
export const FilteredOfflineDark = { render: () => <Target state="offline" scheme="dark" /> };
export const DuplicateNamesLight = { render: () => <Target state="duplicates" /> };
export const DuplicateNamesDark = { render: () => <Target state="duplicates" scheme="dark" /> };
export const LongNamesLight = { render: () => <Target state="long" /> };
export const LongNamesDark = { render: () => <Target state="long" scheme="dark" /> };
export const EmptyLight = { render: () => <Target state="empty" /> };
export const EmptyDark = { render: () => <Target state="empty" scheme="dark" /> };
export const UpdateRequiredLight = { render: () => <Target state="update" /> };
export const UpdateRequiredDark = { render: () => <Target state="update" scheme="dark" /> };

/** Approved hierarchy concept, using the production list and illustrative paths, not live host data. */
function Hierarchy({ scheme = 'dark', width }: { scheme?: 'light' | 'dark'; width?: number }) {
  const [header, setHeader] = useState<ReactNode>(null);
  const source = defaultRailWorkspaces()[0]!;
  const labels = ['dev-workstation', 'build-workstation'];
  const names = [['acme-native-app'], ['pipeline', 'seo', 'Blog Refresh Post (marketing)']];
  const hosts = labels.map((label, index) => ({
    id: `computer-${index}`,
    label,
    status: 'connected' as const,
    onRetry: noop,
    addWorkspaceActions: actions,
  }));
  const workspaces = hosts.map((host, index) => ({
    ...source,
    id: `${host.id}/workspace`,
    name: 'atlas',
    root: index === 0 ? '/Users/dev/atlas' : '/work/atlas',
    sessions: names[index]!.map((name, sessionIndex) => ({
      ...source.sessions[0]!,
      id: `${host.id}/session-${sessionIndex}`,
      name,
      active: false,
      nested: sessionIndex === 2,
      provenance: sessionIndex === 2 ? 'workflow-session' : undefined,
      profile: { name: 'plan-reviewer', label: 'Plan reviewer', initials: 'PR' },
      clock: undefined,
      status:
        index === 1 && sessionIndex === 0
          ? 'done · waiting for you'
          : sessionIndex === 0
            ? 'running'
            : `running · ${sessionIndex === 1 ? '12m' : '3m'}`,
      git: { branch: 'main', dirty: index === 1 },
      pendingSetups: [],
      groups: [],
      restarting: false,
    })),
  }));
  const presentation = {
    hosts,
    hostForId: Object.fromEntries(
      workspaces.flatMap((workspace, index) =>
        [workspace.id, ...workspace.sessions.map(({ id }) => id)].map((id) => [id, hosts[index]!.id]),
      ),
    ),
  };
  return (
    <PhoneFrame scheme={scheme} width={width}>
      <View style={titleStyles.page}>
        <View style={titleStyles.head}>
          <Text style={titleStyles.title}>Sessions</Text>
          {header}
        </View>
        <AdvancedSessions
          workspaces={workspaces}
          actions={actions}
          openSession={noop}
          hostPresentation={presentation}
          setHeaderAction={setHeader}
        />
      </View>
    </PhoneFrame>
  );
}
export const HostHierarchyDark = { render: () => <Hierarchy /> };
export const HostHierarchyLight = { render: () => <Hierarchy scheme="light" /> };
export const HostHierarchyNarrow = { render: () => <Hierarchy width={320} /> };

/** Approved fixtures now exercise the production host-aware section and title action. */
const generalActions = { ...actions, createGeneralSession: noop };
function WorkspaceFreeTarget({
  scheme = 'light',
  state = 'mixed',
}: {
  scheme?: 'light' | 'dark';
  state?: 'mixed' | 'only' | 'empty' | 'offline' | 'hosts' | 'error';
}) {
  const [header, setHeader] = useState<ReactNode>(null);
  const source = defaultRailWorkspaces()[0]!;
  const sessions = source.sessions.slice(0, 2).map((session, index) => ({
    ...session,
    id: `general-${index}`,
    name: index === 0 ? 'Plan a quiet weekend' : 'Compare travel options',
    active: false,
    nested: false,
    git: undefined,
    groups: [],
    clock: undefined,
    status: index === 0 ? 'done · waiting for you' : 'fresh session · nothing sent yet',
    pendingSetups: [],
  }));
  const workspaces = [
    {
      ...source,
      id: 'internal',
      kind: 'session' as const,
      root: '/server/session-workspace',
      sessions: state === 'empty' ? [] : sessions,
    },
    ...(state === 'mixed'
      ? [
          {
            ...source,
            sessions: source.sessions
              .slice(0, 1)
              .map((session) => ({ ...session, clock: undefined, status: 'done · waiting for you' })),
          },
        ]
      : []),
  ];
  const presentation =
    state === 'offline' || state === 'hosts'
      ? {
          hosts: [
            {
              id: 'studio',
              label: 'studio.local',
              status: state === 'offline' ? ('disconnected' as const) : ('connected' as const),
              onRetry: noop,
              addWorkspaceActions: actions,
              createGeneralSession: noop,
            },
          ],
          hostForId: Object.fromEntries(
            workspaces.flatMap((workspace) =>
              [workspace.id, ...workspace.sessions.map((session) => session.id)].map((id) => [id, 'studio']),
            ),
          ),
        }
      : undefined;
  return (
    <PhoneFrame scheme={scheme}>
      <View style={titleStyles.page}>
        <View style={titleStyles.head}>
          <Text style={titleStyles.title}>Sessions</Text>
          {header}
        </View>
        {state === 'error' ? <InfoStrip message="The session could not be created. Try again." /> : null}
        <AdvancedSessions
          workspaces={workspaces}
          actions={generalActions}
          openSession={noop}
          setHeaderAction={setHeader}
          hostPresentation={presentation}
        />
      </View>
    </PhoneFrame>
  );
}
export const WorkspaceFreeLight = { render: () => <WorkspaceFreeTarget /> };
export const WorkspaceFreeDark = { render: () => <WorkspaceFreeTarget scheme="dark" /> };
export const WorkspaceFreeOnly = { render: () => <WorkspaceFreeTarget state="only" /> };
export const WorkspaceFreeEmpty = { render: () => <WorkspaceFreeTarget state="empty" /> };
export const WorkspaceFreeOffline = { render: () => <WorkspaceFreeTarget state="offline" /> };
export const WorkspaceFreeHosts = { render: () => <WorkspaceFreeTarget state="hosts" /> };
export const WorkspaceFreeError = { render: () => <WorkspaceFreeTarget state="error" /> };

function CreateMenuTarget({ scheme = 'light', open = true }: { scheme?: 'light' | 'dark'; open?: boolean }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={titleStyles.page}>
        <View style={titleStyles.head}>
          <Text style={titleStyles.title}>Sessions</Text>
          <SessionCreateMenu defaultOpen={open} onCreateWorkspace={noop} onCreateSession={noop} />
        </View>
        <EmptyState title="No sessions yet." description="Start a session to work with Po. No workspace needed." />
      </View>
    </PhoneFrame>
  );
}
export const CreateMenuLight = { render: () => <CreateMenuTarget /> };
export const CreateMenuDark = { render: () => <CreateMenuTarget scheme="dark" /> };
export const CreateMenuClosed = { render: () => <CreateMenuTarget open={false} /> };

/** Approved concept: workspaces without sessions fold into one group below the list. */
const idleNames = ['Acme', 'Beacon', 'Cartwheel', 'Driftwood', 'Evergreen', 'Fieldnote', 'Greenhouse', 'Harbor'];
function OtherWorkspacesTarget({ scheme = 'dark', open = false }: { scheme?: 'light' | 'dark'; open?: boolean }) {
  const [header, setHeader] = useState<ReactNode>(null);
  const [otherOpen, setOtherOpen] = useState(open);
  const source = defaultRailWorkspaces()[0]!;
  const workspaces = [
    ...['po-studio', 'Platform'].map((name, index) => ({
      ...source,
      id: name,
      name,
      sessions: source.sessions.slice(0, 1).map((session) => ({ ...session, id: `${name}/session`, clock: undefined })),
      ...(index === 1 ? { root: '/work/platform' } : {}),
    })),
    ...idleNames.map((name) => ({ ...source, id: name, name, root: `/work/${name.toLowerCase()}`, sessions: [] })),
  ];
  return (
    <PhoneFrame scheme={scheme}>
      <View style={titleStyles.page}>
        <View style={titleStyles.head}>
          <Text style={titleStyles.title}>Sessions</Text>
          {header}
        </View>
        <AdvancedSessions
          workspaces={workspaces}
          openSession={noop}
          actions={actions}
          setHeaderAction={setHeader}
          otherWorkspacesOpen={otherOpen}
          setOtherWorkspacesOpen={setOtherOpen}
        />
      </View>
    </PhoneFrame>
  );
}
export const OtherWorkspacesDark = { render: () => <OtherWorkspacesTarget /> };
export const OtherWorkspacesLight = { render: () => <OtherWorkspacesTarget scheme="light" /> };
export const OtherWorkspacesOpenDark = { render: () => <OtherWorkspacesTarget open /> };
export const OtherWorkspacesOpenLight = { render: () => <OtherWorkspacesTarget scheme="light" open /> };

/** Approved concept: one list, needs-you first, then latest change, each card naming its workspace. */
function SessionsViewTarget({ scheme = 'dark', sheet = false }: { scheme?: 'light' | 'dark'; sheet?: boolean }) {
  const [header, setHeader] = useState<ReactNode>(null);
  const [view, setView] = useState<'workspaces' | 'sessions'>('sessions');
  const source = defaultRailWorkspaces()[0]!;
  const card = source.sessions[0]!;
  // No lastActivityAt: its age is a LiveDuration, which the web preview cannot render (as with clock),
  // so the fixture is listed in recency order and the stable sort keeps it.
  const workspaces = ['po-studio', 'Platform', 'Acme'].map((name, index) => ({
    ...source,
    id: name,
    name,
    sessions: [1, 2].map((at) => ({
      ...card,
      id: `${name}/${at}`,
      name: `${name} task ${at}`,
      clock: undefined,
      ...(index === 1 && at === 1 ? { awaitingInput: true, waitingCount: 2 } : {}),
    })),
  }));
  return (
    <PhoneFrame scheme={scheme}>
      <View style={titleStyles.page}>
        <View style={titleStyles.head}>
          <Text style={titleStyles.title}>Sessions</Text>
          {header}
        </View>
        <AdvancedSessions
          workspaces={workspaces}
          openSession={noop}
          actions={actions}
          setHeaderAction={setHeader}
          sessionView={view}
          setSessionView={setView}
        />
      </View>
      {sheet ? <SessionViewSheet open view={view} onClose={noop} onChoose={setView} /> : null}
    </PhoneFrame>
  );
}
export const SessionsViewDark = { render: () => <SessionsViewTarget /> };
export const SessionsViewLight = { render: () => <SessionsViewTarget scheme="light" /> };
export const ViewSheetDark = { render: () => <SessionsViewTarget sheet /> };
export const ViewSheetLight = { render: () => <SessionsViewTarget scheme="light" sheet /> };

/** Workflow jobs nest inside their workflow: open under it in Workspaces, folded to a summary in Sessions. */
function WorkflowJobsTarget({ view, scheme = 'dark' }: { view: 'workspaces' | 'sessions'; scheme?: 'light' | 'dark' }) {
  return (
    <PhoneFrame scheme={scheme}>
      <AdvancedSessions
        workspaces={workflowStepRailWorkspaces()}
        openSession={noop}
        actions={actions}
        sessionView={view}
        quiet
      />
    </PhoneFrame>
  );
}
export const WorkflowJobsWorkspacesDark = { render: () => <WorkflowJobsTarget view="workspaces" /> };
export const WorkflowJobsWorkspacesLight = { render: () => <WorkflowJobsTarget view="workspaces" scheme="light" /> };
export const WorkflowJobsSessionsDark = { render: () => <WorkflowJobsTarget view="sessions" /> };
export const WorkflowJobsSessionsLight = { render: () => <WorkflowJobsTarget view="sessions" scheme="light" /> };

function CoordinatorTarget({ offline = false, scheme = 'dark' }: { offline?: boolean; scheme?: 'light' | 'dark' }) {
  const source = defaultRailWorkspaces()[0]!;
  const workspaces = [
    {
      ...source,
      id: 'studio/home',
      kind: 'session' as const,
      sessions: [
        {
          ...source.sessions[0]!,
          id: 'studio/coordinator',
          name: 'Home coordinator',
          coordinator: true,
          nested: false,
        },
      ],
    },
    {
      ...source,
      id: 'laptop/workspace',
      sessions: [
        {
          ...source.sessions[0]!,
          id: 'laptop/coordinator',
          name: 'Workspace coordinator',
          coordinator: true,
          nested: false,
        },
      ],
    },
  ];
  const hostPresentation: NonNullable<NativeTemplateSessionsProps['hostPresentation']> = {
    hosts: ['studio', 'laptop'].map((id) => ({
      id,
      label: id,
      status: offline ? 'disconnected' : 'connected',
      onRetry: noop,
      createCoordinator: async () => undefined,
    })),
    hostForId: {
      'studio/home': 'studio',
      'studio/coordinator': 'studio',
      'laptop/workspace': 'laptop',
      'laptop/coordinator': 'laptop',
    },
  };
  return (
    <PhoneFrame scheme={scheme}>
      <AdvancedSessions
        workspaces={workspaces}
        openSession={noop}
        actions={actions}
        hostPresentation={hostPresentation}
      />
    </PhoneFrame>
  );
}
export const CoordinatorAllHosts = { render: () => <CoordinatorTarget /> };
export const CoordinatorAllHostsLight = { render: () => <CoordinatorTarget scheme="light" /> };
export const CoordinatorOffline = { render: () => <CoordinatorTarget offline /> };
export const CoordinatorOfflineLight = { render: () => <CoordinatorTarget offline scheme="light" /> };
export const CreateCoordinatorMenu = {
  render: () => (
    <PhoneFrame>
      <SessionCreateMenu defaultOpen onCreateCoordinator={noop} onCreateSession={noop} onCreateWorkspace={noop} />
    </PhoneFrame>
  ),
};
export const CreateCoordinatorMenuLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <SessionCreateMenu defaultOpen onCreateCoordinator={noop} onCreateSession={noop} onCreateWorkspace={noop} />
    </PhoneFrame>
  ),
};
