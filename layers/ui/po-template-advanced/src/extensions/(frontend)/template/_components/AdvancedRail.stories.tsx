import type { WebTemplateRail } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssText, themeCssVariables } from '@agimon-ai/po-theme';
import { Button, TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor } from '@agimon-ai/po-web-dashboard';
import {
  StagedUpdateReady,
  templateRailStub,
  WORKFLOW_STEPS_EXPANDED_KEY,
  workflowStepRailWorkspaces,
} from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';

import { AdvancedHomeRow, AdvancedRail, AdvancedSessionList } from './AdvancedRail';

const noop = (): void => undefined;

function Rail({
  scheme = 'light',
  cloud = false,
  selfHost = false,
  pinned = false,
}: {
  scheme?: 'light' | 'dark';
  cloud?: boolean;
  selfHost?: boolean;
  pinned?: boolean;
}) {
  const { rail: baseRail } = templateRailStub();
  const rail = !pinned
    ? baseRail
    : (() => {
        const seededWorkspaces = baseRail.workspaces.map((ws, index) => {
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
        const pinnedIds = seededWorkspaces
          .flatMap((ws) => ws.sessions.filter((s) => !s.nested).map((s) => s.id))
          .slice(0, 2);
        const pinnedSet = new Set(pinnedIds);
        const ordinalIndex = new Map<string, number>();
        let nextOrdinal = 1;
        for (const id of pinnedIds) ordinalIndex.set(id, nextOrdinal++);
        for (const ws of seededWorkspaces) {
          for (const s of ws.sessions) {
            if (!pinnedSet.has(s.id) && s.ordinal > 0) ordinalIndex.set(s.id, nextOrdinal++);
          }
        }
        const workspaces = seededWorkspaces.map((ws) => ({
          ...ws,
          sessions: ws.sessions.map((session) => {
            const eligible = !session.nested;
            return {
              ...session,
              pinEligible: eligible,
              pinned: eligible && pinnedSet.has(session.id),
              ordinal: ordinalIndex.get(session.id) ?? session.ordinal,
            };
          }),
        }));
        const pinnedSessions = pinnedIds
          .map((id) => {
            for (const ws of workspaces) {
              const session = ws.sessions.find((entry) => entry.id === id && entry.pinned);
              if (session) return { session, workspaceId: ws.id, workspaceName: ws.name };
            }
            return undefined;
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
        return {
          ...baseRail,
          workspaces,
          pinnedSessions,
          actions: { ...baseRail.actions, setSessionPinned: async () => undefined },
        };
      })();
  return (
    <TooltipProvider>
      <div style={storyTheme(scheme)} className="h-[720px] w-[320px] bg-po-rail font-sans text-po-text">
        <AdvancedRail rail={rail} onClose={noop} cloud={cloud} selfHost={selfHost} />
      </div>
    </TooltipProvider>
  );
}

const meta = { title: 'Templates/Advanced/Rail', component: AdvancedRail, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = { render: () => <Rail /> };

export const Dark = { render: () => <Rail scheme="dark" /> };
/** A staged update waits at the end of the Settings row. */
export const UpdateReady = {
  tags: ['mockup'],
  render: () => (
    <StagedUpdateReady>
      <Rail scheme="dark" />
    </StagedUpdateReady>
  ),
};
/** Pinned coordinator and regular sessions at the top of the rail, with canonical cards unchanged below. */
export const Pinned = { render: () => <Rail pinned /> };
export const PinnedDark = { render: () => <Rail scheme="dark" pinned /> };

/** Inside Po Desktop: the Po Cloud entry sits under Settings. A browser cockpit (Playground) has none. */
export const DesktopCloud = { render: () => <Rail cloud /> };
export const DesktopCloudDark = { render: () => <Rail cloud scheme="dark" /> };

/**
 * A self-hosted Worker's shell: no Settings, create menu or workspace and session menus, since
 * that host has no local hub. Sessions still open, and Po Cloud is where they are created and deleted.
 */
export const SelfHost = { render: () => <Rail cloud selfHost /> };
export const SelfHostDark = { render: () => <Rail cloud selfHost scheme="dark" /> };

/** Workspaces without sessions, unfolded at the bottom. Seeds the choice the browser keeps. */
export const OtherWorkspacesOpen = {
  render: () => {
    localStorage.setItem('po.other-workspaces-open', 'true');
    return <Rail />;
  },
};

/** The Sessions view: Needs you first, then Recent, each card naming its workspace. */
export const SessionsView = {
  render: () => {
    localStorage.setItem('po.session-view', 'sessions');
    return <Rail />;
  },
};

/** Workflow steps that run as sessions, folded by default to the selected one or unfolded under their workflow. */
function StepsRail({
  expanded = [],
  scheme = 'light',
  view = 'workspaces',
}: {
  expanded?: readonly string[];
  scheme?: 'light' | 'dark';
  view?: 'workspaces' | 'sessions';
}) {
  dashboardStateFor<readonly string[]>(WORKFLOW_STEPS_EXPANDED_KEY, []).setState(() => expanded);
  dashboardStateFor('rail/session-view', 'workspaces').setState(() => view);
  return (
    <TooltipProvider>
      <div style={storyTheme(scheme)} className="h-[720px] w-[320px] bg-po-rail font-sans text-po-text">
        <AdvancedRail rail={templateRailStub({ workspaces: workflowStepRailWorkspaces() }).rail} onClose={noop} />
      </div>
    </TooltipProvider>
  );
}

/** Folded: each workflow shows only its selected step; the other running step waits behind the chevron. */
export const WorkflowStepsFolded = { render: () => <StepsRail /> };
export const WorkflowStepsFoldedDark = { render: () => <StepsRail scheme="dark" /> };
/** Unfolded: every running step of release-hardening, one level under it. */
export const WorkflowStepsExpanded = { render: () => <StepsRail expanded={['flow', 'nightly']} /> };
/** The Sessions view keeps each workflow's steps with it; nightly's waiting step moves its group to Needs you. */
export const WorkflowStepsSessionsView = { render: () => <StepsRail view="sessions" /> };

export const Empty = {
  render: () => (
    <TooltipProvider>
      <div style={storyTheme('light')} className="h-[720px] w-[320px] bg-po-rail font-sans text-po-text">
        <AdvancedRail rail={templateRailStub({ workspaces: [] }).rail} onClose={noop} />
      </div>
    </TooltipProvider>
  ),
};

/** Only the changed Sessions section; existing brand, Home, rail status and Settings stay unchanged. */
function WorkspaceFreeTarget({ scheme = 'light', empty = false }: { scheme?: 'light' | 'dark'; empty?: boolean }) {
  const { rail } = templateRailStub();
  const source = rail.workspaces[0]!;
  const sessions = source.sessions.slice(0, 2).map((session, index) => ({
    ...session,
    id: `general-${index}`,
    name: index === 0 ? 'Plan a quiet weekend' : 'Compare travel options',
    active: false,
    nested: false,
    git: undefined,
    groups: [],
    clock: undefined,
    pendingSetups: [],
    status: index === 0 ? 'done · waiting for you' : 'fresh session · nothing sent yet',
  }));
  return (
    <TooltipProvider>
      <section
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="min-h-96 w-80 bg-po-rail font-sans text-po-text"
      >
        <AdvancedSessionList
          rail={{
            ...rail,
            workspaces: empty
              ? []
              : [
                  { ...source, id: 'internal', kind: 'session', root: '/server/session-workspace', sessions },
                  {
                    ...source,
                    sessions: source.sessions
                      .slice(0, 1)
                      .map((session) => ({ ...session, clock: undefined, status: 'done · waiting for you' })),
                  },
                ],
          }}
        />
      </section>
    </TooltipProvider>
  );
}
export const WorkspaceFreeLight = { render: () => <WorkspaceFreeTarget /> };
export const WorkspaceFreeDark = { render: () => <WorkspaceFreeTarget scheme="dark" /> };
export const WorkspaceFreeEmpty = { render: () => <WorkspaceFreeTarget empty /> };

/** The shared creation menu target for both web template rails. */
function CreateMenuTarget({
  scheme = 'light',
  open = true,
  coordinator = false,
  hosts,
}: {
  scheme?: 'light' | 'dark';
  open?: boolean;
  coordinator?: boolean;
  hosts?: WebTemplateRail['coordinatorHosts'];
}) {
  const theme = {
    ...storyTheme(scheme),
    ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
  };
  return (
    <section style={theme} className="min-h-64 w-80 bg-po-rail font-sans text-po-text">
      <style>
        {themeCssText(
          builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!,
          '[data-slot="dropdown-menu-content"]',
        )}
      </style>
      <AdvancedSessionList
        rail={{
          ...templateRailStub({
            workspaces: [],
            ...(coordinator ? { actions: { addCoordinator: async () => undefined } } : {}),
          }).rail,
          ...(coordinator ? { coordinatorHosts: hosts ?? [{ label: 'This computer', coordinated: false }] } : {}),
        }}
        createMenuDefaultOpen={open}
      />
    </section>
  );
}
export const CreateMenuLight = { render: () => <CreateMenuTarget /> };
export const CreateMenuDark = { render: () => <CreateMenuTarget scheme="dark" /> };
export const CreateMenuClosed = { render: () => <CreateMenuTarget open={false} /> };

export const CreateCoordinator = { render: () => <CreateMenuTarget coordinator /> };
export const CreateCoordinatorDark = { render: () => <CreateMenuTarget coordinator scheme="dark" /> };
const COORDINATOR_HOSTS = [
  { label: 'This computer', coordinated: false },
  { hostId: '11111111-1111-1111-1111-111111111111', label: 'Po Cloud', coordinated: false },
];
export const CreateCoordinatorAllHosts = { render: () => <CreateMenuTarget coordinator hosts={COORDINATOR_HOSTS} /> };
export const CreateCoordinatorAllHostsDark = {
  render: () => <CreateMenuTarget coordinator hosts={COORDINATOR_HOSTS} scheme="dark" />,
};

function HomeBadgeTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <div style={storyTheme(scheme)} className="flex w-80 flex-col gap-2 bg-po-rail p-3 font-sans text-po-text">
      <AdvancedHomeRow active={false} count={2} />
      <AdvancedHomeRow active count={2} />
      <AdvancedHomeRow active={false} count={0} />
    </div>
  );
}

export const HomeBadgeLight = { render: () => <HomeBadgeTarget /> };
export const HomeBadgeDark = { render: () => <HomeBadgeTarget scheme="dark" /> };

function ShortcutRail({ scheme }: { scheme: 'light' | 'dark' }) {
  const [expanded, setExpanded] = useState(true);
  const [selected, setSelected] = useState('Release review');
  const rows = [
    'Release review',
    ...(expanded
      ? [
          'Nightly workflow',
          'Build',
          'Test',
          'Publish',
          'Release notes',
          'Check dependencies',
          'Review changes',
          'Update docs',
          'Run benchmarks',
        ]
      : []),
  ];
  return (
    <nav
      aria-label="Sessions"
      style={storyTheme(scheme)}
      className="flex min-h-screen w-80 max-w-full flex-col gap-1 bg-po-rail p-3 font-sans text-base text-po-text"
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !/^[1-9]$/.test(event.key)) return;
        const row = rows[Number(event.key) - 1];
        if (row) setSelected(row);
      }}
    >
      <h2 className="px-3 py-2 font-semibold">Pinned</h2>
      {rows.map((row, i) => (
        <div key={row}>
          {i === 1 && (
            <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(false)}>
              ▾ Po
            </Button>
          )}
          <Button
            variant={selected === row ? 'outline' : 'ghost'}
            aria-current={selected === row ? 'page' : undefined}
            className="min-h-11 w-full justify-between"
            onClick={() => setSelected(row)}
          >
            <span className={i >= 2 && i <= 4 ? 'pl-5' : ''}>{row}</span>
            {i < 9 && <kbd className="font-mono text-sm text-po-dim">{i + 1}</kbd>}
          </Button>
        </div>
      ))}
      {!expanded && (
        <Button variant="ghost" aria-expanded={false} onClick={() => setExpanded(true)}>
          ▸ Po
        </Button>
      )}
    </nav>
  );
}
export const CommittedVisibleShortcuts = { render: () => <ShortcutRail scheme="light" /> };
export const CommittedVisibleShortcutsDark = { render: () => <ShortcutRail scheme="dark" /> };
