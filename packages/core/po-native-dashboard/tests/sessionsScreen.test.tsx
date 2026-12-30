import { railWork, type NativeTemplateSessionsProps } from '@agimon-ai/po-core/native';
import { railSummaries } from '@agimon-ai/po-web-dashboard/core';
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

import type {} from '../src/types/unistyles';

const hooks = vi.hoisted(() => ({ cursor: 0, values: [] as unknown[] }));
// Some tests invoke SessionsScreen directly, outside React's hook dispatcher.
vi.mock('@tanstack/react-store', async (original) => ({
  ...(await original<typeof import('@tanstack/react-store')>()),
  useStore: <T,>(store: { state: T }, select: (state: T) => unknown) => select(store.state),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useEffect: (fn: () => unknown) => {
    fn();
  },
  useRef: (initial: unknown) => {
    const index = hooks.cursor++;
    return hooks.values[index] ?? (hooks.values[index] = { current: initial });
  },
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial;
    return [
      hooks.values[index],
      (value: unknown) => {
        hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value;
      },
    ];
  },
}));
beforeEach(() => {
  hooks.cursor = 0;
  hooks.values = [];
  capture.menus = [];
  capture.choices = [];
  capture.presses = [];
  capture.list = null;
  capture.filter = null;
  capture.addOpen = false;
  capture.rows = [];
  capture.sessionMenu = null;
  capture.quietTones = [];
  capture.images = [];
  capture.avatars = [];
  capture.badges = [];
});

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: () => ({
      status: () => ({}),
      work: () => ({}),
      setupStatus: () => ({}),
      itemLabel: () => ({}),
      quietStatus: (tone: string) => {
        capture.quietTones.push(tone);
        return {};
      },
      quietAge: () => ({}),
      presence: (color: string) => {
        capture.presence.push(color);
        return {};
      },
    }),
  },
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const icon = () => null;
  return {
    ActivityIcon: icon,
    WorkflowIcon: () => 'hierarchy-icon',
    SparklesIcon: () => 'sparkle-icon',
    AgentAvatar: (props: Record<string, unknown>) => {
      capture.avatars.push(props);
      return null;
    },
    AlertIcon: icon,
    Badge: (props: { children?: ReactNode }) => {
      capture.badges.push(props.children);
      return null;
    },
    BranchIcon: icon,
    CheckIcon: icon,
    ChevronDownIcon: icon,
    ChevronRightIcon: icon,
    CloseIcon: icon,
    CountBadge: icon,
    ComputerRow: (props: Record<string, unknown>) => {
      capture.choices.push(props);
      return null;
    },
    Dot: (props: { tone?: string }) => <span data-dot={props.tone ?? ''} />,
    DropdownMenu: ({ children }: { children?: ReactNode }) => children,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => children,
    DropdownMenuTrigger: (props: Record<string, unknown>) => createElement('button', null, props.children as ReactNode),
    DropdownMenuItem: (props: Record<string, unknown>) => {
      capture.menus.push(props);
      return createElement('button', null, props.children as ReactNode);
    },
    EmptyState: icon,
    FolderIcon: icon,
    ListRow: (props: Record<string, unknown>) => {
      capture.rows.push(props);
      return null;
    },
    MessageIcon: icon,
    MonitorIcon: icon,
    SectionLabel: ({ children }: { children?: ReactNode }) => createElement('h3', null, children),
    SlidersIcon: icon,
    fontOf: icon,
    ForkIcon: icon,
    KebabIcon: icon,
    PlusIcon: icon,
    Spinner: () => createElement('span', null, 'SPINNER'),
    LockIcon: icon,
    UsersIcon: icon,
    HostFilter: (props: Record<string, unknown>) => {
      capture.filter = props;
      return null;
    },
    HostTag: ({ label }: { label: string }) => createElement('span', null, label),
    InfoStrip: (props: { message: string }) => createElement('p', null, props.message),
    LiveDuration: () => createElement('span', null, 'LIVE CLOCK'),
    Sheet: ({ children }: { children?: ReactNode }) => children,
    SheetBody: ({ children }: { children?: ReactNode }) => children,
    SheetContent: ({ children }: { children?: ReactNode }) => children,
    SheetHeader: icon,
    SheetTitle: icon,
  };
});
vi.mock('../src/components/SessionMenus', () => ({
  AddWorkspaceSheet: (props: { open: boolean }) => {
    capture.addOpen = props.open;
    return null;
  },
  SessionGroupsSheet: () => null,
  SessionMenuSheet: (props: Record<string, unknown>) => {
    capture.sessionMenu = props;
    return null;
  },
  SetupMenuSheet: () => null,
  WorkspaceMenuSheet: () => null,
}));
const capture = vi.hoisted(() => ({
  list: null as Record<string, unknown> | null,
  filter: null as Record<string, unknown> | null,
  choices: [] as Record<string, unknown>[],
  presses: [] as Record<string, unknown>[],
  menus: [] as Record<string, unknown>[],
  addOpen: false,
  rows: [] as Record<string, unknown>[],
  sessionMenu: null as Record<string, unknown> | null,
  presence: [] as string[],
  quietTones: [] as string[],
  images: [] as Record<string, unknown>[],
  avatars: [] as Record<string, unknown>[],
  badges: [] as unknown[],
}));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  Image: (props: Record<string, unknown>) => {
    capture.images.push(props);
    return createElement('img', null);
  },
  Pressable: (props: Record<string, unknown>) => {
    capture.presses.push(props);
    return createElement('button', null, props.children as ReactNode);
  },
  SectionList: (props: Record<string, unknown>) => {
    capture.list = props;
    return null;
  },
}));

import {
  SessionsScreen as AdvancedSessions,
  ageText,
  sessionSections,
  sessionTimeline,
} from '../src/screens/SessionsScreen';

type Section = ReturnType<typeof sessionSections>[number];
it('opens a workspace from its heading without opening a session', () => {
  capture.presses = [];
  const workspace = templateRailStub().rail.workspaces[0]!;
  const openWorkspace = vi.fn();
  const openSession = vi.fn();
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[workspace]}
      openSession={openSession}
      openWorkspace={openWorkspace}
      actions={templateRailStub().rail.actions}
    />,
  );
  const header = capture.list!.renderSectionHeader as (input: { section: unknown }) => ReactNode;
  const sections = capture.list!.sections as unknown[];
  renderToStaticMarkup(header({ section: sections[0] }));
  const heading = capture.presses.find((press) => press.accessibilityLabel === `Open ${workspace.name} workspace`)!;
  expect(heading.accessibilityRole).toBe('button');
  (heading.onPress as () => void)();
  expect(openWorkspace).toHaveBeenCalledExactlyOnceWith(workspace.id);
  expect(openSession).not.toHaveBeenCalled();
});

it('draws the notices the app hands it above the list', () => {
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      notices={[{ id: 'n1', message: 'Plugin x needs Po 2' }]}
      updateRequired="Update the app to reach your sessions."
    />,
  );
  const html = renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  expect(html).toContain('Plugin x needs Po 2');
  expect(html).toContain('Update the app to reach your sessions.');
});

it.each([true, false])('groups mixed sessions in workspace view (quiet: %s)', (quiet) => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const sessions = [railSession({ id: 'team-sync' }), railSession({ id: 'mine' })];
  const original = railSummaries.state;
  try {
    railSummaries.setState(
      () =>
        new Map(
          sessions.map(({ id }) => [
            id,
            {
              hostMode: 'team' as const,
              activeActorIds: ['me'],
              presentActorIds: [],
              attention: [],
              grantActorIds: id === 'mine' ? [] : ['reader'],
            },
          ]),
        ),
    );
    renderToStaticMarkup(
      <AdvancedSessions
        workspaces={[{ ...workspace, sessions }]}
        openSession={vi.fn()}
        actions={templateRailStub().rail.actions}
        quiet={quiet}
      />,
    );
    const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
    const section = (capture.list!.sections as Section[])[0]!;
    const rows = section.data.map((item) => renderToStaticMarkup(renderItem({ item, section })));
    expect(rows[0]).toContain('Personal');
    expect(rows[1]).toContain('Shared');
    expect(rows[0]).not.toContain('1 active');
    if (quiet) expect(rows.join('')).not.toContain('Private to you');
  } finally {
    railSummaries.setState(() => original);
  }
});

it('draws the quiet Elegant rows: status, rose wait, no workspace path, persona only when it varies', () => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const waiting = railSession({ id: 'waiting', name: 'release notes', status: 'waiting', waitingCount: 2 });
  const other = railSession({
    id: 'other',
    profile: { name: 'ponytail', label: 'Ponytail', initials: 'PT' },
  });
  const render = (sessions: ReturnType<typeof railSession>[]) => {
    hooks.cursor = 0;
    hooks.values = [];
    renderToStaticMarkup(
      <AdvancedSessions
        workspaces={[{ ...workspace, sessions }]}
        openSession={vi.fn()}
        actions={templateRailStub().rail.actions}
        quiet
      />,
    );
    const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
    const sections = capture.list!.sections as Section[];
    return { sections, row: renderToStaticMarkup(renderItem({ item: waiting, section: sections[0] })) };
  };
  const label = `${waiting.profile?.label ?? 'Po'} ·`;
  const header = () => capture.list!.renderSectionHeader as (input: { section: unknown }) => ReactNode;
  capture.presses = [];
  const single = render([waiting]);
  expect(renderToStaticMarkup(header()({ section: single.sections[0] }))).not.toContain(workspace.root);
  expect(single.row).not.toContain(label);
  expect(single.row).toContain('waiting');
  expect(capture.presses.some((press) => press.accessibilityLabel === 'Open release notes, 2 waiting for you')).toBe(
    true,
  );
  expect(render([waiting, other]).row).toContain(label);
});

it.each([true, false])('names an assistant by its own name and position, awake or asleep (quiet: %s)', (quiet) => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const identity = { name: 'Mira', role: 'Director of Sales', initials: 'MI' };
  const awake = railSession({ id: 'awake', name: 'Pipeline review', profile: undefined, assistant: true, identity });
  const asleep = { ...awake, id: 'asleep', dormant: true };
  const plain = railSession({ id: 'plain', name: 'release', profile: undefined });
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[{ ...workspace, sessions: [awake, asleep, plain] }]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      quiet={quiet}
    />,
  );
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  const section = (capture.list!.sections as Section[])[0]!;
  const row = (item: typeof plain) => {
    capture.presses = [];
    const html = renderToStaticMarkup(renderItem({ item, section }));
    return { html, labels: capture.presses.map(({ accessibilityLabel }) => accessibilityLabel) };
  };
  for (const item of [awake, asleep]) {
    const { html, labels } = row(item);
    for (const text of ['Mira', 'Director of Sales', 'MI']) expect(html).toContain(text);
    expect(html).not.toContain('Pipeline review');
    expect(labels).toContain('Open Mira, Director of Sales');
    // The session title stays reachable from the row's menu.
    expect(labels).toContain('Pipeline review actions');
  }
  expect(row(plain).labels).toContain('Open release');
});

it.each([false, true])('shows yellow only while idle jobs remain (quiet: %s)', (quiet) => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const session = railSession({ id: 'release', status: 'background', running: false, backgroundJobs: ['Build'] });
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[{ ...workspace, sessions: [session] }]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      quiet={quiet}
    />,
  );
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  const section = (capture.list!.sections as Section[])[0];
  const yellow = (item: unknown) => {
    capture.presence = [];
    const html = renderToStaticMarkup(renderItem({ item, section }));
    return quiet ? capture.presence.includes('yellow') : html.includes('data-dot="yellow"');
  };
  expect(yellow(session)).toBe(true);
  expect(yellow({ ...session, backgroundJobs: [] })).toBe(false);
});

it('keeps a failed quiet row red even while it waits for you', () => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const failed = railSession({ id: 'failed', name: 'deploy', status: 'failed · 2m ago', waitingCount: 1 });
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[{ ...workspace, sessions: [failed] }]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      quiet
    />,
  );
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  const sections = capture.list!.sections as Section[];
  capture.quietTones = [];
  capture.presses = [];
  capture.presence = [];
  renderToStaticMarkup(renderItem({ item: failed, section: sections[0] }));
  expect(capture.presence).toEqual([]);
  expect(capture.quietTones).toEqual(['failed']);
  expect(capture.presses.some((press) => press.accessibilityLabel === 'Open deploy, 1 waiting for you')).toBe(true);
});

it('falls back to the initials when a quiet row avatar fails to load', () => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const session = railSession({
    id: 'broken',
    name: 'deploy',
    profile: { name: 'ponytail', label: 'Ponytail', initials: 'PT', avatarUrl: 'https://example.test/missing.png' },
  });
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[{ ...workspace, sessions: [session, railSession({ id: 'other' })] }]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      quiet
    />,
  );
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  const sections = capture.list!.sections as Section[];
  const cursor = hooks.cursor;
  capture.images = [];
  expect(renderToStaticMarkup(renderItem({ item: session, section: sections[0] }))).not.toContain('PT');
  expect(capture.images).toHaveLength(1);
  (capture.images[0]!.onError as () => void)();
  hooks.cursor = cursor;
  capture.images = [];
  const row = renderToStaticMarkup(renderItem({ item: session, section: sections[0] }));
  expect(row).toMatch(/DE.*deploy.*PT.*Ponytail/);
  expect(capture.images).toHaveLength(0);
});

it('uses profile initials when image is missing and session initials when no profile is selected', () => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const profiledNoImg = railSession({
    id: 'profiled-no-img',
    name: 'deploy',
    profile: { name: 'ponytail', label: 'Ponytail', initials: '' },
  });
  const unprofiledDeploy = railSession({
    id: 'unprofiled-deploy',
    name: 'deploy',
    profile: undefined,
  });
  const unprofiledPo = railSession({
    id: 'unprofiled-po',
    name: 'Po',
    profile: undefined,
  });
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[{ ...workspace, sessions: [profiledNoImg, unprofiledDeploy, unprofiledPo] }]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      quiet
    />,
  );
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  const sections = capture.list!.sections as Section[];

  capture.images = [];
  const profiledHtml = renderToStaticMarkup(renderItem({ item: profiledNoImg, section: sections[0] }));
  expect(profiledHtml).toContain('PO');
  expect(capture.images).toHaveLength(0);

  const deployHtml = renderToStaticMarkup(renderItem({ item: unprofiledDeploy, section: sections[0] }));
  expect(deployHtml).toContain('DE');
  expect(capture.images).toHaveLength(0);

  const poHtml = renderToStaticMarkup(renderItem({ item: unprofiledPo, section: sections[0] }));
  expect(poHtml).toContain('PO');
  expect(capture.images).toHaveLength(0);
});

it('shows internal sessions first without workspace heading, path or unavailable warning', () => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const internal = {
    ...workspace,
    id: 'internal',
    kind: 'session' as const,
    root: '/host/private',
    name: 'Hidden',
    available: false,
  };
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[workspace, internal]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
    />,
  );
  const list = capture.list!;
  const sections = list.sections as { workspace: typeof internal }[];
  expect(sections.map((section) => section.workspace.id)).toEqual(['internal', workspace.id]);
  const header = list.renderSectionHeader as (input: { section: (typeof sections)[number] }) => ReactNode;
  expect(renderToStaticMarkup(header({ section: sections[0]! }))).toBe('');
});

it('hands every session to section windowing in workspace order, folding workspaces without sessions', () => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const sessions = Array.from({ length: 192 }, (_, index) => railSession({ id: `session-${index}` }));
  const workspaces = [
    { ...workspace, sessions },
    { ...workspace, id: 'empty', name: 'Empty workspace', available: false, sessions: [] },
  ];
  const actions = { createSession: vi.fn() } as unknown as NativeTemplateSessionsProps['actions'];
  const setOtherWorkspacesOpen = vi.fn();
  const render = (otherWorkspacesOpen?: boolean) => {
    hooks.cursor = 0;
    renderToStaticMarkup(
      AdvancedSessions({ workspaces, openSession: vi.fn(), actions, otherWorkspacesOpen, setOtherWorkspacesOpen }),
    );
    return capture.list!;
  };
  const list = render();
  expect(list.initialNumToRender).toBe(12);
  expect(list.maxToRenderPerBatch).toBe(12);
  expect(list.windowSize).toBe(5);
  expect(list.stickySectionHeadersEnabled).toBe(false);
  const sections = list.sections as { key: string; workspace: typeof workspace; data: typeof sessions }[];
  expect(sections.map(({ key }) => key)).toEqual([workspace.id]);
  expect(sections[0]!.data).toBe(sessions);
  const keyExtractor = list.keyExtractor as (session: (typeof sessions)[number]) => string;
  expect(keyExtractor(sessions[191]!)).toBe('session-191');
  // Closed by default: one row names the group, never the workspace.
  capture.presses = [];
  const closed = renderToStaticMarkup(list.ListFooterComponent as ReactNode);
  expect(closed).toContain('Workspaces without sessions');
  expect(closed).not.toContain('Empty workspace');
  expect(closed).not.toContain('No sessions yet');
  const toggle = capture.presses.find((press) => press.accessibilityLabel === '1 workspaces without sessions')!;
  expect(toggle.accessibilityState).toEqual({ expanded: false });
  (toggle.onPress as () => void)();
  expect(setOtherWorkspacesOpen).toHaveBeenCalledExactlyOnceWith(true);
  // The phone's remembered choice wins over the template's own.
  const open = renderToStaticMarkup(render(true).ListFooterComponent as ReactNode);
  expect(open).toContain('Empty workspace');
  expect(open).toContain('Workspace unavailable');
  expect(open).not.toContain('No sessions yet');
  expect(renderToStaticMarkup(render(false).ListFooterComponent as ReactNode)).not.toContain('Empty workspace');
});

it('opens the folded group from its own state when the phone app keeps no choice', () => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const props = {
    workspaces: [{ ...workspace, sessions: [] }],
    openSession: vi.fn(),
    actions: templateRailStub().rail.actions,
  };
  const render = () => {
    hooks.cursor = 0;
    capture.presses = [];
    renderToStaticMarkup(AdvancedSessions(props));
    return renderToStaticMarkup(capture.list!.ListFooterComponent as ReactNode);
  };
  expect(render()).not.toContain(workspace.name);
  const toggle = capture.presses.find((press) => press.accessibilityLabel === '1 workspaces without sessions')!;
  (toggle.onPress as () => void)();
  expect(render()).toContain(workspace.name);
  // The compact row keeps its menu and its add button in view.
  const labels = capture.presses.map((press) => press.accessibilityLabel);
  expect(labels).toContain(`${workspace.name} actions`);
  expect(labels).toContain(`New session in ${workspace.name}`);
});

const workspace = templateRailStub().rail.workspaces[0]!;
const workspaces = ['a', 'b'].map((host) => ({
  ...workspace,
  id: `${host}/w`,
  name: 'Po',
  root: `/${host}/po`,
  sessions: [
    railSession({
      id: `${host}/same`,
      active: true,
      status: 'running',
      clock: { label: 'running', since: 100 },
      restarting: true,
    }),
  ],
}));
const presentation: NonNullable<NativeTemplateSessionsProps['hostPresentation']> = {
  hosts: [
    { id: 'a', label: 'a.local', status: 'connected', onRetry: () => undefined },
    { id: 'b', label: 'b.local', status: 'disconnected', onRetry: () => undefined },
  ],
  hostForId: { 'a/w': 'a', 'a/same': 'a', 'b/w': 'b', 'b/same': 'b' },
};
it('merges same names only for display, retaining different paths and qualified duplicate session ids', () => {
  const sections = sessionSections(workspaces, presentation);
  expect(sections).toHaveLength(2);
  expect(sections.map(({ key, showWorkspace }) => [key, showWorkspace])).toEqual([
    ['a/w', true],
    ['b/w', false],
  ]);
  expect(sections[0]!.members.map(({ id, root }) => [id, root])).toEqual([
    ['a/w', '/a/po'],
    ['b/w', '/b/po'],
  ]);
  expect(sections.flatMap(({ data }) => data.map(({ id }) => id))).toEqual(['a/same', 'b/same']);
  expect(sections[0]!.data).toBe(workspaces[0]!.sessions);
  expect(sections[1]!.data).toBe(workspaces[1]!.sessions);
  expect(sessionSections(workspaces, presentation, 'b')[0]!.data.map(({ id }) => id)).toEqual(['b/same']);
  expect(sessionSections(workspaces, { ...presentation, hosts: presentation.hosts.slice(0, 1) }, 'b')).toHaveLength(1);
  expect(sessionSections(workspaces, presentation, 'unknown')).toHaveLength(2);
  expect(sessionSections([], presentation, 'a')).toEqual([]);
});
it('shows host and path once above multiple sessions, retaining nested order and per-session actions', () => {
  const child = railSession({ id: 'a/child', name: 'Child', nested: true, provenance: 'workflow-session' });
  const grouped = [{ ...workspaces[0]!, sessions: [...workspaces[0]!.sessions, child] }, workspaces[1]!];
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={grouped}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      hostPresentation={{ ...presentation, hostForId: { ...presentation.hostForId, 'a/child': 'a' } }}
    />,
  );
  const list = capture.list!;
  const sections = list.sections as Section[];
  const header = list.renderSectionHeader as (info: { section: Section }) => ReactNode;
  const item = list.renderItem as (info: { item: Section['data'][number]; section: Section }) => ReactNode;
  const headings = sections.map((section) => renderToStaticMarkup(header({ section }))).join('');
  const rows = sections
    .flatMap((section) => section.data.map((session) => renderToStaticMarkup(item({ item: session, section }))))
    .join('');
  expect(headings.match(/>Po</g)).toHaveLength(1);
  for (const label of ['a.local', 'b.local', '/a/po', '/b/po']) {
    expect(headings.split(label)).toHaveLength(2);
    expect(rows).not.toContain(label);
  }
  expect(sections[0]!.data).toBe(grouped[0]!.sessions);
  expect(sections[0]!.data[1]).toBe(child);
  expect(rows).toContain('Child');
  expect(capture.presses.some((button) => button.accessibilityLabel === 'Child actions')).toBe(true);
});

it('shows the shared branch once under a single checkout but keeps row branches across hosts', () => {
  const branched = (git: { branch: string; dirty: boolean }) =>
    workspaces.map((entry, index) => ({
      ...entry,
      git,
      sessions: entry.sessions.map((session) => ({ ...session, git: { branch: `b${index}`, dirty: true } })),
    }));
  const rows = (input: ReturnType<typeof branched>, hosts = presentation) => {
    hooks.cursor = 0;
    hooks.values = [];
    renderToStaticMarkup(
      <AdvancedSessions
        workspaces={input}
        openSession={vi.fn()}
        actions={templateRailStub().rail.actions}
        hostPresentation={hosts}
      />,
    );
    const sections = capture.list!.sections as Section[];
    const header = capture.list!.renderSectionHeader as (info: { section: Section }) => ReactNode;
    const item = capture.list!.renderItem as (info: { item: Section['data'][number]; section: Section }) => ReactNode;
    return {
      headings: sections.map((section) => renderToStaticMarkup(header({ section }))).join(''),
      rows: sections
        .flatMap((section) => section.data.map((s) => renderToStaticMarkup(item({ item: s, section }))))
        .join(''),
    };
  };
  // Merged across hosts, the header could stand for either checkout, so it shows no branch and rows keep theirs.
  const merged = rows(branched({ branch: 'b0', dirty: true }));
  expect(merged.headings).not.toContain('b0');
  expect(merged.rows).toContain('b0');
  expect(merged.rows).toContain('b1');
  // One checkout: the header shows the branch and the matching row drops it.
  const single = rows(branched({ branch: 'b0', dirty: true }).slice(0, 1), {
    ...presentation,
    hosts: presentation.hosts.slice(0, 1),
  });
  expect(single.headings).toContain('b0');
  expect(single.rows).not.toContain('b0');
});

it('drops an empty member beside a busy one, keeping it on the heading for its actions', () => {
  const other = { ...workspaces[0]!, id: 'a/other', root: '/another/po', available: false, sessions: [] };
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[other, workspaces[0]!]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      hostPresentation={{ ...presentation, hostForId: { ...presentation.hostForId, 'a/other': 'a' } }}
    />,
  );
  const sections = capture.list!.sections as Section[];
  expect(sections.map(({ key, showWorkspace }) => [key, showWorkspace])).toEqual([['a/w', true]]);
  expect(sections[0]!.members.map(({ id }) => id)).toEqual(['a/other', 'a/w']);
  const header = capture.list!.renderSectionHeader as (info: { section: Section }) => ReactNode;
  const markup = renderToStaticMarkup(header({ section: sections[0]! }));
  expect(markup).not.toContain('/another/po');
  expect(markup).not.toContain('No sessions yet');
  expect(capture.list!.ListFooterComponent).toBeUndefined();
});

it('keeps workspace-free sessions heading-free and path-free while retaining host identification', () => {
  const internal = workspaces.map((entry) => ({ ...entry, kind: 'session' as const }));
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={internal}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      hostPresentation={presentation}
    />,
  );
  const list = capture.list!;
  const sections = list.sections as Section[];
  expect(sections).toHaveLength(1);
  const section = sections[0]!;
  const header = list.renderSectionHeader as (info: { section: Section }) => ReactNode;
  expect(renderToStaticMarkup(header({ section }))).toBe('');
  const item = list.renderItem as (info: { item: Section['data'][number]; section: Section }) => ReactNode;
  const rows = section.data.map((session) => renderToStaticMarkup(item({ item: session, section }))).join('');
  expect(rows).toContain('a.local');
  expect(rows).toContain('b.local');
  expect(rows).not.toContain('/a/po');
  expect(rows).not.toContain('/b/po');
});

it('keeps offline cards without clocks, spinners, menus or opening actions and reports one strip per host', () => {
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={workspaces}
      openSession={() => undefined}
      actions={templateRailStub().rail.actions}
      hostPresentation={presentation}
    />,
  );
  const list = capture.list!;
  const sections = list.sections as Section[];
  const item = list.renderItem as (info: { item: Section['data'][number]; section: Section }) => ReactNode;
  const offline = renderToStaticMarkup(item({ item: workspaces[1]!.sessions[0]!, section: sections[1]! }));
  expect(offline).toContain('Last known');
  expect(offline).not.toContain('/b/po');
  const renderHeader = list.renderSectionHeader as (info: { section: Section }) => ReactNode;
  const workspaceHeader = renderToStaticMarkup(renderHeader({ section: sections[1]! }));
  expect(workspaceHeader).toContain('/b/po');
  expect(workspaceHeader).toContain('b.local');
  expect(offline).not.toContain('LIVE CLOCK');
  expect(offline).not.toContain('SPINNER');
  expect(capture.presses.at(-1)!.disabled).toBe(true);
  const header = renderToStaticMarkup(list.ListHeaderComponent as ReactNode);
  expect(header.match(/is offline/g)).toHaveLength(1);
});
it('shows a connecting host quietly and never calls its cached workspaces unavailable', () => {
  const cached = workspaces.map((entry) => ({ ...entry, available: false }));
  const render = (status: 'connected' | 'connecting' | 'disconnected') => {
    hooks.cursor = 0;
    renderToStaticMarkup(
      <AdvancedSessions
        workspaces={cached}
        openSession={() => undefined}
        actions={templateRailStub().rail.actions}
        hostPresentation={{
          ...presentation,
          hosts: presentation.hosts.map((host) => (host.id === 'b' ? { ...host, status } : host)),
        }}
      />,
    );
    const list = capture.list!;
    const renderHeader = list.renderSectionHeader as (info: { section: Section }) => ReactNode;
    return {
      list: renderToStaticMarkup(list.ListHeaderComponent as ReactNode),
      workspace: renderToStaticMarkup(renderHeader({ section: (list.sections as Section[])[1]! })),
    };
  };
  const connecting = render('connecting');
  expect(connecting.list).toContain('Connecting to b.local');
  expect(connecting.list).toContain('SPINNER');
  expect(connecting.list).not.toContain('is offline');
  expect(connecting.list).not.toContain('Retry');
  expect(connecting.workspace).not.toContain('Workspace unavailable');
  expect(render('disconnected').workspace).not.toContain('Workspace unavailable');
  expect(render('connected').workspace).toContain('Workspace unavailable');
});
it('routes identical local ids to the right computer and asks every time before creating in a merged heading', () => {
  const actions = templateRailStub().rail.actions;
  const createSession = vi.fn();
  const open = vi.fn();
  const props = {
    workspaces,
    openSession: open,
    actions: { ...actions, createSession },
    hostPresentation: presentation,
  };
  const render = () => {
    hooks.cursor = 0;
    capture.choices = [];
    renderToStaticMarkup(AdvancedSessions(props));
  };
  render();
  const item = capture.list!.renderItem as (info: { item: Section['data'][number]; section: Section }) => ReactNode;
  capture.presses = [];
  renderToStaticMarkup(item({ item: workspaces[0]!.sessions[0]!, section: (capture.list!.sections as Section[])[0]! }));
  (capture.presses[0]!.onPress as () => void)();
  expect(open).toHaveBeenCalledWith('a/same');
  const header = capture.list!.renderSectionHeader as (info: { section: unknown }) => ReactNode;
  capture.presses = [];
  renderToStaticMarkup(header({ section: (capture.list!.sections as unknown[])[0] }));
  const newSession = capture.presses.find((button) => button.accessibilityLabel === 'New session in Po')!;
  (newSession.onPress as () => void)();
  expect(createSession).not.toHaveBeenCalled();
  render();
  expect(capture.choices).toHaveLength(2);
  expect(capture.choices[1]!.disabled).toBe(true);
  (capture.choices[0]!.onPress as () => void)();
  expect(createSession).toHaveBeenCalledExactlyOnceWith('a/w');
  render();
  (newSession.onPress as () => void)();
  render();
  expect(capture.choices).toHaveLength(2);
});
it.each([undefined, 'b'])('keeps merged workspace navigation qualified with initial host %s', (initialHostId) => {
  const openWorkspace = vi.fn();
  const openSession = vi.fn();
  const createSession = vi.fn();
  const props = {
    workspaces,
    openWorkspace,
    openSession,
    actions: { ...templateRailStub().rail.actions, createSession },
    hostPresentation: { ...presentation, ...(initialHostId ? { initialHostId } : {}) },
  };
  const render = () => {
    hooks.cursor = 0;
    capture.choices = [];
    renderToStaticMarkup(AdvancedSessions(props));
  };
  render();
  const header = capture.list!.renderSectionHeader as (info: { section: Section }) => ReactNode;
  for (const section of capture.list!.sections as Section[]) renderToStaticMarkup(header({ section }));
  const headings = capture.presses.filter((press) => press.accessibilityLabel === 'Open Po workspace');
  expect(headings).toHaveLength(1);
  (headings[0]!.onPress as () => void)();
  expect(openWorkspace).not.toHaveBeenCalled();
  render();
  expect(capture.choices).toHaveLength(2);
  // Opening cached workspace details stays available even while its host is offline.
  expect(capture.choices[1]!.disabled).toBe(false);
  (capture.choices[1]!.onPress as () => void)();
  expect(openWorkspace).toHaveBeenCalledExactlyOnceWith('b/w');
  expect(openSession).not.toHaveBeenCalled();
  expect(createSession).not.toHaveBeenCalled();
});
it('chooses the owning computer for workspace-free creation and refuses an offline choice', () => {
  const create = vi.fn();
  const offline = vi.fn();
  const props = {
    workspaces,
    openSession: vi.fn(),
    actions: templateRailStub().rail.actions,
    hostPresentation: {
      ...presentation,
      hosts: presentation.hosts.map((host, index) => ({
        ...host,
        createGeneralSession: index === 0 ? create : offline,
      })),
    },
  };
  const render = () => {
    hooks.cursor = 0;
    capture.choices = [];
    renderToStaticMarkup(AdvancedSessions(props));
  };
  render();
  renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  const start = capture.menus.find((item) => item.children === 'Create session without a workspace')!;
  (start.onSelect as () => void)();
  render();
  expect(capture.choices).toHaveLength(2);
  expect(capture.choices[1]!.disabled).toBe(true);
  (capture.choices[0]!.onPress as () => void)();
  expect(create).toHaveBeenCalledOnce();
  expect(offline).not.toHaveBeenCalled();
});

it('shows the initial computer without actions and resets a forgotten one to All', () => {
  const props = {
    workspaces,
    openSession: vi.fn(),
    actions: templateRailStub().rail.actions,
  };
  const render = (hostPresentation: typeof presentation) => {
    hooks.cursor = 0;
    renderToStaticMarkup(AdvancedSessions({ ...props, hostPresentation }));
    renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  };
  render({ ...presentation, initialHostId: 'b' });
  const section = (capture.list!.sections as Section[])[0]!;
  expect(section.data.map(({ id }) => id)).toEqual(['b/same']);
  const header = capture.list!.renderSectionHeader as (info: { section: Section }) => ReactNode;
  const markup = renderToStaticMarkup(header({ section }));
  expect(markup.split('/b/po')).toHaveLength(2);
  expect(markup).not.toContain('b.local');
  // The phone's host drawer owns the choice now, so the list draws no filter of its own.
  expect(capture.filter).toBeNull();
  render({ ...presentation, initialHostId: 'b', hosts: presentation.hosts.filter(({ id }) => id !== 'b') });
  expect(capture.list!.sections as unknown[]).toHaveLength(1);
  expect(props.openSession).not.toHaveBeenCalled();
});

it.each([true, false])('routes both creation menu items with host header support %s', (hasHeader) => {
  const fixture = templateRailStub();
  const setHeaderAction = vi.fn();
  const props = {
    workspaces: [],
    openSession: vi.fn(),
    actions: fixture.rail.actions,
    ...(hasHeader ? { setHeaderAction } : {}),
  };
  const render = () => {
    hooks.cursor = 0;
    renderToStaticMarkup(AdvancedSessions(props));
  };
  render();
  const listHeader = renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  if (hasHeader) {
    expect(listHeader).not.toContain('Create workspace');
    renderToStaticMarkup(setHeaderAction.mock.lastCall![0] as ReactNode);
  }
  expect(capture.menus.map((item) => item.children)).toEqual([
    'Create workspace',
    'Create session without a workspace',
  ]);
  expect(fixture.actions).toEqual([]);
  (capture.menus[1]!.onSelect as () => void)();
  expect(fixture.actions).toEqual([{ action: 'createGeneralSession', args: [] }]);
  (capture.menus[0]!.onSelect as () => void)();
  render();
  expect(capture.addOpen).toBe(true);
});

it('keeps offline creation disabled and hides unavailable capabilities', () => {
  const fixture = templateRailStub();
  const create = vi.fn();
  const render = (hostPresentation?: NativeTemplateSessionsProps['hostPresentation']) => {
    hooks.cursor = 0;
    capture.menus = [];
    renderToStaticMarkup(
      AdvancedSessions({
        workspaces: [],
        openSession: vi.fn(),
        actions: { ...fixture.rail.actions, createGeneralSession: undefined },
        hostPresentation,
      }),
    );
    renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  };
  render();
  expect(capture.menus.map((item) => item.children)).toEqual(['Create workspace']);
  render({
    hosts: [
      {
        id: 'offline',
        label: 'Offline',
        status: 'disconnected',
        onRetry: vi.fn(),
        createGeneralSession: create,
        addWorkspaceActions: fixture.rail.actions,
      },
    ],
    hostForId: {},
  });
  expect(capture.menus.map((item) => item.disabled)).toEqual([true, true]);
  (capture.menus[1]!.onSelect as () => void)();
  expect(create).not.toHaveBeenCalled();
});

it('asks which computer before creating a session without a workspace on two hosts', () => {
  const fixture = templateRailStub();
  const first = vi.fn();
  const second = vi.fn();
  const host = (id: string, createGeneralSession: () => void) => ({
    id,
    label: id,
    status: 'connected' as const,
    onRetry: vi.fn(),
    createGeneralSession,
    addWorkspaceActions: fixture.rail.actions,
  });
  const props = {
    workspaces: [],
    openSession: vi.fn(),
    actions: fixture.rail.actions,
    hostPresentation: { hosts: [host('a', first), host('b', second)], hostForId: {} },
  };
  const render = () => {
    hooks.cursor = 0;
    capture.menus = [];
    capture.choices = [];
    renderToStaticMarkup(AdvancedSessions(props));
    renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  };
  render();
  (capture.menus.find((item) => item.children === 'Create session without a workspace')!.onSelect as () => void)();
  expect(first).not.toHaveBeenCalled();
  render();
  expect(capture.choices).toHaveLength(2);
  (capture.choices[1]!.onPress as () => void)();
  expect(second).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
});

it('lists sessions waiting first, then by latest change with untimed ones last, each naming its workspace', () => {
  const [workspace] = templateRailStub().rail.workspaces;
  const sessions = [
    railSession({ id: 'old', lastActivityAt: 100 }),
    railSession({ id: 'untimed' }),
    railSession({ id: 'asking', awaitingInput: true, lastActivityAt: 50 }),
    railSession({ id: 'approving', waitingCount: 1, lastActivityAt: 60 }),
  ];
  const other = { ...workspace!, id: 'w2', name: 'Other', sessions: [railSession({ id: 'new', lastActivityAt: 300 })] };
  const timeline = sessionTimeline(sessionSections([{ ...workspace!, sessions }, other]));
  expect(timeline.map(({ title, data }) => [title, data.map(({ session }) => session.id)])).toEqual([
    ['Needs you', ['approving', 'asking']],
    ['Recent', ['new', 'old', 'untimed']],
  ]);
  expect(timeline[1]!.data[0]!.workspaceName).toBe('Other');
  expect([0, 12, 180, 2880].map((minutes) => ageText(0, minutes * 60_000).text)).toEqual(['<1m', '12m', '3h', '2d']);
});

it('folds every session below its top-level one and lifts that one when a job waits', () => {
  const [workspace] = templateRailStub().rail.workspaces;
  const sessions = [
    railSession({ id: 'launcher', lastActivityAt: 10 }),
    railSession({ id: 'flow', nested: true, parentId: 'launcher', provenance: 'workflow-session', lastActivityAt: 20 }),
    railSession({ id: 'lead', nested: true, parentId: 'flow', provenance: 'workflow', lastActivityAt: 30 }),
    railSession({ id: 'inspect', nested: true, parentId: 'lead', provenance: 'fork', awaitingInput: true }),
  ];
  const { sessions: top, work } = railWork(sessions);
  const rows = [{ ...workspace!, sessions: [...top, railSession({ id: 'other', lastActivityAt: 40 })] }];
  expect(
    sessionTimeline(sessionSections(rows), work).map(({ key, data }) => [key, data.map(({ session }) => session.id)]),
  ).toEqual([
    ['needs', ['launcher']],
    ['recent', ['other']],
  ]);
});

it('opens the View sheet from the title and remembers the chosen arrangement', () => {
  const setHeaderAction = vi.fn();
  const setSessionView = vi.fn();
  renderToStaticMarkup(
    AdvancedSessions({
      workspaces: templateRailStub().rail.workspaces,
      openSession: vi.fn(),
      actions: templateRailStub().rail.actions,
      setHeaderAction,
      sessionView: 'sessions',
      setSessionView,
    }),
  );
  expect((capture.list!.sections as { title: string }[]).map(({ title }) => title)).not.toContain(undefined);
  capture.presses = [];
  renderToStaticMarkup(setHeaderAction.mock.lastCall![0] as ReactNode);
  expect(capture.presses.some((press) => press.accessibilityLabel === 'View: Sessions')).toBe(true);
  expect(capture.rows.map(({ title, selected }) => [title, selected])).toEqual([
    ['Workspaces', false],
    ['Sessions', true],
  ]);
  (capture.rows[0]!.onPress as () => void)();
  expect(setSessionView).toHaveBeenCalledExactlyOnceWith('workspaces');
});

it.each([true, false, undefined])(
  'passes the shared native promotion hint without recomputing: %j',
  (coordinatorEligible) => {
    const source = workspaces[0]!;
    const workspace = { ...source, sessions: source.sessions.map((session) => ({ ...session, coordinatorEligible })) };
    const render = () => {
      hooks.cursor = 0;
      renderToStaticMarkup(
        <AdvancedSessions workspaces={[workspace]} openSession={vi.fn()} actions={templateRailStub().rail.actions} />,
      );
    };
    render();
    const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
    const sections = capture.list!.sections as Section[];
    const session = workspace.sessions[0]!;
    renderToStaticMarkup(renderItem({ item: session, section: sections[0] }));
    const menu = capture.presses.find((item) => item.accessibilityLabel === `${session.name} actions`)!;
    (menu.onPress as () => void)();
    render();
    expect(capture.sessionMenu?.session).toMatchObject({ id: session.id, coordinatorEligible });
  },
);

it('chooses a home assistant host in All and keeps disconnected hosts disabled', async () => {
  const create = vi.fn(async () => ({ error: 'Cannot create coordinator' }));
  const offline = vi.fn(async () => undefined);
  const props = {
    workspaces,
    openSession: vi.fn(),
    actions: templateRailStub().rail.actions,
    hostPresentation: {
      ...presentation,
      hosts: presentation.hosts.map((host, index) => ({ ...host, createCoordinator: index === 0 ? create : offline })),
    },
  };
  const render = () => {
    hooks.cursor = 0;
    capture.choices = [];
    capture.menus = [];
    renderToStaticMarkup(AdvancedSessions(props));
    return renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  };
  render();
  (capture.menus.find((item) => item.children === 'Create assistant')!.onSelect as () => void)();
  render();
  expect(capture.choices).toHaveLength(2);
  expect(capture.choices[1]!.disabled).toBe(true);
  (capture.choices[0]!.onPress as () => void)();
  await Promise.resolve();
  expect(create).toHaveBeenCalledOnce();
  expect(offline).not.toHaveBeenCalled();
  expect(render()).toContain('Cannot create coordinator');
});

it('creates a home assistant with the latest actions a host rebuilt on rerender', async () => {
  const stale = vi.fn(async () => undefined);
  const latest = vi.fn(async () => undefined);
  const render = (addCoordinator: typeof stale) => {
    hooks.cursor = 0;
    capture.menus = [];
    renderToStaticMarkup(
      AdvancedSessions({
        workspaces,
        openSession: vi.fn(),
        actions: { ...templateRailStub().rail.actions, addCoordinator },
      }),
    );
    renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  };
  render(stale);
  render(latest);
  (capture.menus.find((item) => item.children === 'Create assistant')!.onSelect as () => void)();
  await Promise.resolve();
  expect(latest).toHaveBeenCalledOnce();
  expect(stale).not.toHaveBeenCalled();
});
it('still offers a Home assistant on an already coordinated selected host', () => {
  const source = workspaces[0]!;
  const createCoordinator = vi.fn(async () => undefined);
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[
        { ...source, kind: 'session', sessions: source.sessions.map((session) => ({ ...session, coordinator: true })) },
      ]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      hostPresentation={{
        ...presentation,
        initialHostId: 'a',
        hosts: presentation.hosts.map((host) => ({ ...host, createCoordinator })),
      }}
    />,
  );
  renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  expect(capture.menus.some((item) => item.children === 'Create assistant')).toBe(true);
});

it('labels home and workspace coordinators without enabling offline cards', () => {
  const source = workspaces[0]!;
  const home = {
    ...source,
    kind: 'session' as const,
    id: 'a/home',
    sessions: [railSession({ id: 'a/home-session', coordinator: true })],
  };
  const workspace = {
    ...source,
    id: 'b/workspace',
    sessions: [railSession({ id: 'b/workspace-session', coordinator: true })],
  };
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[home, workspace]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      hostPresentation={{
        ...presentation,
        hostForId: { 'a/home': 'a', 'a/home-session': 'a', 'b/workspace': 'b', 'b/workspace-session': 'b' },
      }}
    />,
  );
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  const sections = capture.list!.sections as Section[];
  const homeHtml = renderToStaticMarkup(renderItem({ item: home.sessions[0], section: sections[0] }));
  expect(homeHtml).toContain('Home');
  const offlineHtml = renderToStaticMarkup(renderItem({ item: workspace.sessions[0], section: sections[1] }));
  expect(offlineHtml).toContain(`${workspace.name}`);
  expect(offlineHtml).toContain('Last known');
  expect(
    capture.presses.find(
      (item) => item.accessibilityLabel === `Open ${workspace.sessions[0]!.name}` && item.disabled === true,
    ),
  ).toBeDefined();
});

it('offers only the next step the phone can take when there are no sessions', () => {
  const fixture = templateRailStub();
  const empty = (actions: NativeTemplateSessionsProps['actions']) => {
    hooks.cursor = 0;
    renderToStaticMarkup(AdvancedSessions({ workspaces: [], openSession: vi.fn(), actions }));
    return (capture.list!.ListEmptyComponent as { props: Record<string, unknown> }).props as {
      title: string;
      description: string;
      action?: { label: string; onAction: () => void };
    };
  };
  const general = empty(fixture.rail.actions);
  expect(general.title).toBe('No sessions yet');
  expect(general.action?.label).toBe('New session');
  general.action!.onAction();
  expect(fixture.actions).toEqual([{ action: 'createGeneralSession', args: [] }]);
  expect(empty({ ...fixture.rail.actions, createGeneralSession: undefined }).action?.label).toBe('Add workspace');
  const neither = empty({
    ...fixture.rail.actions,
    createGeneralSession: undefined,
    addWorkspace: undefined,
  });
  expect(neither.action).toBeUndefined();
  expect(neither.description).toBe('Sessions you start in Po on your computer show here.');
});

it('keeps ready stale cards openable with hint, makes non-ready cards inert, shows loading/stalled rows, and hides empty copy until all hosts answer', () => {
  const openSession = vi.fn();
  const onRetry = vi.fn();
  const loadingHosts: NonNullable<NativeTemplateSessionsProps['hostPresentation']> = {
    hosts: [
      { id: 'a', label: 'Studio Mac', status: 'connecting', ready: true, onRetry },
      { id: 'b', label: 'Staging', status: 'connecting', ready: true, stalled: true, onRetry },
      { id: 'c', label: 'Travel Mac', status: 'disconnected', onRetry },
    ],
    hostForId: {
      'a/w': 'a',
      'a/same': 'a',
      'c/w': 'c',
      'c/same': 'c',
    },
  };
  const cWorkspace = {
    ...workspaces[1]!,
    id: 'c/w',
    sessions: [railSession({ id: 'c/same', name: 'Offline card', active: true, status: 'running' })],
  };
  hooks.cursor = 0;
  hooks.values = [];
  capture.presses = [];
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[workspaces[0]!, cWorkspace]}
      openSession={openSession}
      actions={templateRailStub().rail.actions}
      hostPresentation={loadingHosts}
    />,
  );
  const headerHtml = renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  expect(headerHtml).toContain('Loading live updates from Studio Mac');
  expect(headerHtml).toContain('Couldn&#x27;t load live updates from Staging.');
  expect(headerHtml).toContain('Travel Mac is offline.');

  const sections = capture.list!.sections as Section[];
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  renderToStaticMarkup(renderItem({ item: workspaces[0]!.sessions[0], section: sections[0] }));
  renderToStaticMarkup(renderItem({ item: cWorkspace.sessions[0], section: sections[1] }));

  const readyCard = capture.presses.find(
    (press) => press.accessibilityLabel === `Open ${workspaces[0]!.sessions[0]!.name}`,
  );
  expect(readyCard?.disabled).toBe(false);
  expect(readyCard?.accessibilityHint).toBe('Last known');
  (readyCard!.onPress as () => void)();
  expect(openSession).toHaveBeenCalledExactlyOnceWith('a/same');

  const inertCard = capture.presses.find((press) => press.accessibilityLabel === 'Open Offline card');
  expect(inertCard?.disabled).toBe(true);
  expect(inertCard?.accessibilityHint).toBe('Last known');

  // No empty copy while a host is still connecting.
  hooks.cursor = 0;
  hooks.values = [];
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      hostPresentation={loadingHosts}
    />,
  );
  expect(capture.list!.ListEmptyComponent).toBeUndefined();
});

it('moves pinned sessions into the top Pinned section using session cards, filtered by host and excluding stale hosts', async () => {
  const sA = railSession({ id: 'a/s1', name: 'Alpha Live', pinned: true, pinEligible: true });
  const sB = railSession({ id: 'b/s2', name: 'Beta Offline', pinned: true, pinEligible: true });
  const sC = railSession({ id: 'c/s3', name: 'Gamma Live', pinned: true, pinEligible: true });
  const base = templateRailStub().rail.workspaces[0]!;
  const workspaces = [
    { ...base, id: 'a/w', name: 'Repo A', sessions: [sA] },
    { ...base, id: 'b/w', name: 'Repo B', sessions: [sB] },
    { ...base, id: 'c/w', name: 'Repo C', sessions: [sC] },
  ];
  const hostPresentation: NonNullable<NativeTemplateSessionsProps['hostPresentation']> = {
    hosts: [
      { id: 'a', label: 'Studio Mac', status: 'connected', onRetry: vi.fn() },
      { id: 'b', label: 'Travel Mac', status: 'disconnected', onRetry: vi.fn() },
      { id: 'c', label: 'Linux Box', status: 'connected', onRetry: vi.fn() },
    ],
    hostForId: {
      'a/w': 'a',
      'a/s1': 'a',
      'b/w': 'b',
      'b/s2': 'b',
      'c/w': 'c',
      'c/s3': 'c',
    },
  };
  const setSessionPinned = vi.fn(async () => undefined);
  const openSession = vi.fn();

  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={workspaces}
      openSession={openSession}
      actions={{ ...templateRailStub().rail.actions, setSessionPinned }}
      hostPresentation={hostPresentation}
      pinnedSessionIds={['b/s2', 'c/s3', 'a/s1']}
    />,
  );

  const headerHtml = renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  expect(headerHtml).toContain('Pinned');
  expect(headerHtml).toContain('Gamma Live');
  expect(headerHtml).toContain('Alpha Live');
  expect(headerHtml).not.toContain('Beta Offline');
  // Pinned sessions are moved out of the lower workspace sections so they render only once.
  const lowerSections = capture.list!.sections as { data: { id?: string; session?: { id: string } }[] }[];
  const lowerIds = lowerSections.flatMap((section) => section.data.map((item) => item.session?.id ?? item.id));
  expect(lowerIds).toEqual(['b/s2']);
  // Each pinned card keeps its standard actions button to open the session menu (which hosts Unpin).
  const actionsBtn = capture.presses.find((press) => press.accessibilityLabel === 'Gamma Live actions');
  expect(actionsBtn).toBeDefined();

  // Filtered to host 'a' only shows host 'a' pinned sessions and omits the empty state while pinned rows exist.
  hooks.cursor = 0;
  hooks.values = [];
  capture.presses = [];
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={workspaces}
      openSession={openSession}
      actions={{ ...templateRailStub().rail.actions, setSessionPinned }}
      hostPresentation={{ ...hostPresentation, initialHostId: 'a' }}
      pinnedSessionIds={['c/s3', 'a/s1']}
    />,
  );
  const filteredHeaderHtml = renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  expect(filteredHeaderHtml).toContain('Alpha Live');
  expect(filteredHeaderHtml).not.toContain('Gamma Live');
  expect(capture.list!.ListEmptyComponent).toBeUndefined();
});

it("opens and closes a session's work with its one toggle, whatever the work is doing", () => {
  const base = templateRailStub().rail.workspaces[0]!;
  const step = (id: string, job: string, extra: Partial<ReturnType<typeof railSession>>) =>
    railSession({
      id,
      nested: true,
      parentId: 'nell',
      provenance: 'workflow',
      workflowStep: {
        runId: 'r1',
        workflow: 'Social posts',
        job,
        step: job,
        ...(job === 'images' ? { parentJob: 'write' } : {}),
      },
      ...extra,
    });
  const sessions = [
    railSession({ id: 'nell', name: 'Nell' }),
    step('lead', 'write', { running: true, active: true }),
    step('child', 'images', { awaitingInput: true, waitingCount: 1 }),
    railSession({ id: 'fork', name: 'Fork', nested: true, parentId: 'nell', provenance: 'fork' }),
  ];
  const draw = () => {
    hooks.cursor = 0;
    capture.presses = [];
    renderToStaticMarkup(
      <AdvancedSessions
        workspaces={[{ ...base, sessions }]}
        openSession={vi.fn()}
        actions={templateRailStub().rail.actions}
        quiet
      />,
    );
    const { sections, renderItem } = capture.list as unknown as {
      sections: Section[];
      renderItem: (info: { item: Section['data'][number]; section: Section }) => ReactNode;
    };
    expect(sections.flatMap(({ data }) => data.map(({ id }) => id))).toEqual(['nell']);
    return renderToStaticMarkup(renderItem({ item: sections[0]!.data[0]!, section: sections[0]! }));
  };
  const toggles = () =>
    capture.presses.filter(({ accessibilityLabel }) => / work of Nell/u.test(String(accessibilityLabel)));
  // Closed even though a job waits and another is the open session; the toggle says so instead.
  const closed = draw();
  expect(closed).toContain('1 workflow · 1 sub session');
  expect(closed).toContain('1 waiting');
  expect(closed).not.toContain('Social posts');
  expect(toggles()).toHaveLength(1);
  (toggles()[0]!.onPress as () => void)();
  const open = draw();
  for (const label of ['Social posts', 'write', 'images', 'Waiting for you', 'Fork']) expect(open).toContain(label);
  expect(toggles()).toHaveLength(1);
  (toggles()[0]!.onPress as () => void)();
  expect(draw()).toBe(closed);
});

it('pins connected workspace and Home coordinators once across standard and quiet variants, handles offline reconnect, and avoids false empty state', () => {
  const base = templateRailStub().rail.workspaces[0]!;
  const homeCoord = railSession({
    id: 'a/home-coord',
    name: 'Home Lead',
    coordinator: true,
    coordinatorEligible: true,
    pinned: true,
    pinEligible: true,
  });
  const wsCoord = railSession({
    id: 'a/ws-coord',
    name: 'Alpha Lead',
    coordinator: true,
    coordinatorEligible: true,
    pinned: true,
    pinEligible: true,
  });
  const offlineCoord = railSession({
    id: 'b/offline-coord',
    name: 'Travel Lead',
    coordinator: true,
    coordinatorEligible: true,
    pinned: true,
    pinEligible: true,
  });
  const otherHostSession = railSession({ id: 'c/regular', name: 'Linux Worker', pinEligible: true });
  const listWorkspaces = [
    { ...base, id: 'a/home', kind: 'session' as const, name: 'Home', sessions: [homeCoord] },
    { ...base, id: 'a/alpha', name: 'Alpha', sessions: [wsCoord] },
    { ...base, id: 'b/travel', name: 'Travel', sessions: [offlineCoord] },
    { ...base, id: 'c/linux', name: 'Linux', sessions: [otherHostSession] },
  ];
  const savedPins = ['b/offline-coord', 'a/home-coord', 'a/ws-coord'];
  const hostForId = {
    'a/home': 'a',
    'a/home-coord': 'a',
    'a/alpha': 'a',
    'a/ws-coord': 'a',
    'b/travel': 'b',
    'b/offline-coord': 'b',
    'c/linux': 'c',
    'c/regular': 'c',
  };

  for (const quiet of [false, true]) {
    hooks.cursor = 0;
    hooks.values = [];
    capture.presses = [];
    renderToStaticMarkup(
      <AdvancedSessions
        workspaces={listWorkspaces}
        openSession={vi.fn()}
        actions={{ ...templateRailStub().rail.actions, setSessionPinned: vi.fn(async () => undefined) }}
        hostPresentation={{
          hosts: [
            { id: 'a', label: 'Studio Mac', status: 'connected', onRetry: vi.fn() },
            { id: 'b', label: 'Travel Mac', status: 'disconnected', onRetry: vi.fn() },
            { id: 'c', label: 'Linux Box', status: 'connected', onRetry: vi.fn() },
          ],
          hostForId,
        }}
        pinnedSessionIds={savedPins}
        quiet={quiet}
      />,
    );

    const headerHtml = renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
    expect(headerHtml).toContain('Pinned');
    expect(headerHtml).toContain('Home Lead');
    expect(headerHtml).toContain('Home');
    expect(headerHtml).toContain('Alpha Lead');
    expect(headerHtml).toContain('Alpha');
    expect(headerHtml).toContain('Studio Mac');
    expect(headerHtml).not.toContain('Travel Lead');

    // Connected pinned coordinators are removed from lower sections; offline coordinator remains below as Last known.
    const lowerSections = capture.list!.sections as Section[];
    const lowerIds = lowerSections.flatMap((section) => section.data.map((item) => item.id));
    expect(lowerIds).toEqual(['b/offline-coord', 'c/regular']);

    const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
    const offlineHtml = renderToStaticMarkup(renderItem({ item: offlineCoord, section: lowerSections[0] }));
    expect(offlineHtml).toContain('Travel');
    expect(offlineHtml).toContain('Last known');
    expect(capture.presses.find((press) => press.accessibilityLabel === 'Alpha Lead actions')).toBeDefined();
    expect(capture.presses.find((press) => press.accessibilityLabel === 'Home Lead actions')).toBeDefined();
    expect(capture.list!.ListEmptyComponent).toBeUndefined();
  }

  // Reconnecting host 'b' restores the saved offline Coordinator into Pinned without rewriting savedPins.
  hooks.cursor = 0;
  hooks.values = [];
  capture.presses = [];
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={listWorkspaces.slice(0, 3)}
      openSession={vi.fn()}
      actions={{ ...templateRailStub().rail.actions, setSessionPinned: vi.fn(async () => undefined) }}
      hostPresentation={{
        hosts: [
          { id: 'a', label: 'Studio Mac', status: 'connected', onRetry: vi.fn() },
          { id: 'b', label: 'Travel Mac', status: 'connected', onRetry: vi.fn() },
        ],
        hostForId,
      }}
      pinnedSessionIds={savedPins}
    />,
  );
  const reconnectedHeader = renderToStaticMarkup(capture.list!.ListHeaderComponent as ReactNode);
  expect(reconnectedHeader).toContain('Travel Lead');
  expect(reconnectedHeader).toContain('Travel');
  expect(reconnectedHeader).toContain('Travel Mac');
  const reconnectedLowerIds = (capture.list!.sections as Section[]).flatMap((s) => s.data.map((i) => i.id));
  expect(reconnectedLowerIds).toEqual([]);
  // No false empty state when all visible sessions are pinned.
  expect(capture.list!.ListEmptyComponent).toBeUndefined();
});

it.each([false, true])('marks assistant and coordinator rows and keeps ordinary rows plain (quiet: %s)', (quiet) => {
  const workspace = templateRailStub().rail.workspaces[0]!;
  const assistant = railSession({ id: 'assistant', name: 'Tuck', assistant: true, dormant: true });
  const coordinator = railSession({ id: 'lead', name: 'Po', assistant: true, coordinator: true });
  const ordinary = railSession({ id: 'plain', name: 'scratch' });
  renderToStaticMarkup(
    <AdvancedSessions
      workspaces={[{ ...workspace, sessions: [assistant, coordinator, ordinary] }]}
      openSession={vi.fn()}
      actions={templateRailStub().rail.actions}
      quiet={quiet}
    />,
  );
  const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
  const sections = capture.list!.sections as Section[];
  const draw = (item: unknown) => {
    capture.avatars = [];
    capture.badges = [];
    const html = renderToStaticMarkup(renderItem({ item, section: sections[0] }));
    return { html, avatars: capture.avatars, badges: capture.badges };
  };
  const tuck = draw(assistant);
  expect(tuck.html.includes('sparkle-icon')).toBe(!quiet);
  expect(tuck.avatars).toEqual([]);
  expect(tuck.badges).not.toContain('Assistant');
  const po = draw(coordinator);
  expect(po.html.includes('hierarchy-icon')).toBe(!quiet);
  expect(po.html).not.toContain('sparkle-icon');
  expect(po.avatars).toEqual([]);
  expect(po.badges).not.toContain('Coordinator');
  const plain = draw(ordinary);
  expect(plain.html).not.toMatch(/hierarchy-icon|sparkle-icon/);
  expect(plain.avatars).toEqual([]);
  expect(plain.badges).not.toContain('Assistant');
  expect(plain.badges).not.toContain('Coordinator');
});

it.each([false, true])(
  'renders independent voicePresence on live rows and omits it when stale (quiet: %s)',
  (quiet) => {
    const workspace = templateRailStub().rail.workspaces[0]!;
    const live = railSession({
      id: 'live-1',
      name: 'Voice Session',
      voicePresence: { mode: 'live', state: 'active' },
    });
    const stale = railSession({
      id: 'stale-1',
      name: 'Offline Voice',
      voicePresence: { mode: 'live', state: 'muted' },
    });
    const plain = railSession({ id: 'plain-1', name: 'Plain' });
    renderToStaticMarkup(
      <AdvancedSessions
        workspaces={[{ ...workspace, sessions: [live, stale, plain] }]}
        openSession={vi.fn()}
        actions={templateRailStub().rail.actions}
        hostPresentation={{
          ...presentation,
          hostForId: { [workspace.id]: 'a', 'live-1': 'a', 'stale-1': 'b', 'plain-1': 'a' },
        }}
        quiet={quiet}
      />,
    );
    const renderItem = capture.list!.renderItem as (input: { item: unknown; section: unknown }) => ReactNode;
    const sections = capture.list!.sections as Section[];
    capture.badges = [];
    renderToStaticMarkup(renderItem({ item: live, section: sections[0] }));
    const liveBadges = capture.badges.map((child) => renderToStaticMarkup(<>{child}</>)).join('');
    expect(liveBadges).toContain('Live');
    expect(liveBadges).toContain('data-dot="green"');
    capture.badges = [];
    renderToStaticMarkup(renderItem({ item: stale, section: sections[0] }));
    const staleBadges = capture.badges.map((child) => renderToStaticMarkup(<>{child}</>)).join('');
    expect(staleBadges).not.toContain('Live · Muted');
    capture.badges = [];
    renderToStaticMarkup(renderItem({ item: plain, section: sections[0] }));
    const plainBadges = capture.badges.map((child) => renderToStaticMarkup(<>{child}</>)).join('');
    expect(plainBadges).not.toContain('Live');
  },
);
