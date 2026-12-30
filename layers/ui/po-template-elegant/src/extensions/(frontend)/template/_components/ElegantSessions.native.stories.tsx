/*
 * Plain CSF objects; the style-system renderer resolves the default export by looking for a bare
 * `const meta`. The workspaces are the cockpit rail fixture, so the phone list and the web Elegant
 * rail are reviewed against the same sessions. Render with `-a packages/clients/po-native`.
 */
import type { NativeTemplateSessionsProps } from '@agimon-ai/po-core/native';
import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import { defaultRailWorkspaces, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ElegantSessions } from './ElegantSessions.native';

const noop = () => {};
const actions = templateRailStub().rail.actions;
const hosts = [
  { id: 'studio', label: 'studio.local', status: 'connected' as const, onRetry: noop, addWorkspaceActions: actions },
  { id: 'travel', label: 'travel.local', status: 'disconnected' as const, onRetry: noop, addWorkspaceActions: actions },
];

type State = 'populated' | 'waiting' | 'empty' | 'hosts' | 'update' | 'single';

const onMain = { branch: 'main', dirty: true };
const ponytail = { name: 'ponytail', label: 'Ponytail', initials: 'PT' };

/**
 * One persona: a clocked run, background work with its age, a wait and the rest on one checkout on the
 * connected computer, so its header carries the branch; a stale row on the offline one keeps its age.
 */
function singlePersona(): NativeTemplateSessionsProps['workspaces'] {
  const base = defaultRailWorkspaces()[0]!;
  const session = base.sessions[0]!;
  const now = Date.now();
  const row = (id: string, name: string, minutes: number, extra: Partial<typeof session>) => ({
    ...session,
    id,
    name,
    active: false,
    clock: undefined,
    running: false,
    git: onMain,
    profile: ponytail,
    lastActivityAt: now - minutes * 60_000,
    pendingSetups: [],
    ...extra,
  });
  return [
    {
      ...base,
      id: 'studio/po',
      name: 'po-studio',
      git: onMain,
      sessions: [
        row('studio/turn', 'Fix the rail', 0, {
          running: true,
          status: 'running · 12m',
          clock: { label: 'running', since: now - 12 * 60_000 },
        }),
        row('studio/background', 'Watch the build', 6, { running: true, status: 'running' }),
        row('studio/waiting', 'Ship the fix', 3, { status: 'waiting for approval · 2', waitingCount: 2 }),
        row('studio/done', 'Tidy locales', 25, { status: 'done' }),
      ],
    },
    // Folds closed under Workspaces without sessions.
    { ...base, id: 'studio/spikes', name: 'spikes', root: '/Users/me/spikes', sessions: [] },
    {
      ...base,
      id: 'travel/notes',
      name: 'notes',
      root: '/work/notes',
      sessions: [row('travel/stale', 'Plan the trip', 90, { running: true, status: 'running · 1h' })],
    },
  ];
}

/**
 * The shared fixture gives Ponytail a 1x1 transparent picture and Po's own initials, which reads as a blank
 * circle on the phone. A person without a picture shows their own initials, so the review does too.
 */
function withPonytailInitials(workspaces: NativeTemplateSessionsProps['workspaces']) {
  return workspaces.map((workspace) => ({
    ...workspace,
    sessions: workspace.sessions.map((session) =>
      session.profile?.name === 'ponytail'
        ? { ...session, profile: { name: 'ponytail', label: 'Ponytail', initials: 'PT' } }
        : session,
    ),
  }));
}

/** The cockpit rail fixture, plus a waiting and a failed session so every tone shows. */
function fixture(state: State): NativeTemplateSessionsProps['workspaces'] {
  if (state === 'empty') return [];
  const workspaces = defaultRailWorkspaces();
  if (state !== 'waiting') return workspaces;
  const [first, ...rest] = workspaces;
  const session = first!.sessions[0]!;
  // The age reads against the live clock, so the fixture sits a fixed distance before it.
  const now = Date.now();
  return [
    {
      ...first!,
      sessions: [
        {
          ...session,
          id: 'waiting',
          name: 'release notes',
          status: 'waiting for approval',
          active: false,
          clock: undefined,
          awaitingInput: true,
          waitingCount: 2,
          lastActivityAt: now - 4 * 60_000,
          profile: { name: 'ponytail', label: 'Ponytail', initials: 'PT' },
        },
        { ...session, id: 'failed', name: 'nightly', status: 'failed · tests', active: false, clock: undefined },
        ...first!.sessions,
      ],
    },
    ...rest,
  ];
}

/** iPhone 17 Pro in points, with the app's own Sessions title so the header action is reviewed in place. */
function Target({
  scheme = 'dark',
  state = 'populated',
  pinned = false,
}: {
  scheme?: 'light' | 'dark';
  state?: State;
  pinned?: boolean;
}) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [header, setHeader] = useState<ReactNode>(null);
  const rawWorkspaces = withPonytailInitials(
    state === 'single'
      ? singlePersona()
      : state === 'hosts' || state === 'update'
        ? hosts.map((host, index) => ({
            ...defaultRailWorkspaces()[0]!,
            id: `${host.id}/workspace`,
            root: index === 0 ? '/Users/me/po' : '/work/projects/po',
            sessions: defaultRailWorkspaces()[0]!
              .sessions.slice(0, 1)
              .map((session) => ({
                ...session,
                id: `${host.id}/session`,
                active: false,
                clock: undefined,
                status: 'idle',
                pendingSetups: [],
              })),
          }))
        : fixture(state),
  );
  const sourceWorkspaces = !pinned
    ? rawWorkspaces
    : rawWorkspaces.map((ws, index) => {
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
  const pinnedIds = pinned
    ? sourceWorkspaces.flatMap((ws) => ws.sessions.filter((s) => !s.nested).map((s) => s.id)).slice(0, 2)
    : [];
  const pinnedSet = new Set(pinnedIds);
  const workspaces = !pinned
    ? sourceWorkspaces
    : sourceWorkspaces.map((ws) => ({
        ...ws,
        sessions: ws.sessions.map((session) => {
          const eligible = !session.nested;
          return { ...session, pinEligible: eligible, pinned: eligible && pinnedSet.has(session.id) };
        }),
      }));
  const effectiveActions = pinned ? { ...actions, setSessionPinned: async () => undefined } : actions;
  const presentation =
    state === 'hosts' || state === 'update' || state === 'single'
      ? {
          hosts: hosts.map((host) =>
            state === 'update' && host.id === 'travel' ? { ...host, status: 'update_required' as const } : host,
          ),
          hostForId: Object.fromEntries(
            workspaces.flatMap((workspace) =>
              [workspace.id, ...workspace.sessions.map(({ id }) => id)].map((id) => [id, id.split('/')[0]!]),
            ),
          ),
        }
      : undefined;
  return (
    <PoNativeProvider>
      <View style={styles.page}>
        <View style={styles.head}>
          <Text style={styles.title}>Sessions</Text>
          {header}
        </View>
        <ElegantSessions
          workspaces={workspaces}
          pinnedSessionIds={pinned ? pinnedIds : undefined}
          openSession={noop}
          openWorkspace={noop}
          actions={effectiveActions}
          setHeaderAction={setHeader}
          {...(presentation ? { hostPresentation: presentation } : {})}
        />
      </View>
    </PoNativeProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: { width: 402, height: 852, backgroundColor: theme.colors.rail, paddingTop: theme.spacing(6) },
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

const meta = {
  title: 'Templates/Elegant/Native sessions',
  component: ElegantSessions,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const Waiting = { render: () => <Target state="waiting" /> };
export const WaitingLight = { render: () => <Target state="waiting" scheme="light" /> };
export const SeveralHosts = { render: () => <Target state="hosts" /> };
/** One persona: no name prefix, one time per running row, the shared branch on the header, a stale row's age. */
export const SinglePersona = { render: () => <Target state="single" /> };
export const SeveralHostsLight = { render: () => <Target state="hosts" scheme="light" /> };
export const UpdateRequired = { render: () => <Target state="update" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const EmptyLight = { render: () => <Target state="empty" scheme="light" /> };
export const Pinned = { render: () => <Target pinned /> };
export const PinnedLight = { render: () => <Target pinned scheme="light" /> };

export const PhoneHintsHidden = { tags: ['mockup'], render: () => <Target pinned state="hosts" scheme="light" /> };
export const PhoneHintsHiddenDark = { tags: ['mockup'], render: () => <Target pinned state="hosts" scheme="dark" /> };
