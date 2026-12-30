import type { WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button, TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor, sessionsStore } from '@agimon-ai/po-web-dashboard';
import {
  railSession,
  StagedUpdateReady,
  templateRailStub,
  WORKFLOW_STEPS_EXPANDED_KEY,
  workflowStepRailWorkspaces,
} from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';

import { ElegantRail } from './ElegantRail';

// The bundled persona avatars (agents/<name>/avatar.png), inlined so the story needs no server.
const PONYTAIL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAACrElEQVR42u3dvVHDMBjG8YxAQcFRpuYyAENQUzADA1AwBjOkpGAbdvAM+C53nMGJEdL76v3QP/fUOvv5xU4ElrK73R+IYXZUAAAABAAACAAAEAAAIAAAQNwD3N/tRw4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAiD4dTfsAAAAAAAAAAMCYAGMa+FqkB4D9KknuQgDENhBYJ4yB/UJtDACIaiAD8Hl8ydHm8/G9s4EYQBqDCgmugMD3Ir6GGhswEzY24AoIDpDyE3j9gfyvE+wKcGr/V3KU/p2K8zIGCKSyLPpSkgA4ZChpvw6g3KA3gDeG8vZTAZw9pZvrK/F+C8f8s/q0AHPmjpaZpqldonrMs71nBlg3dXq1GGyMuV2i+J0zGMD087VdhMiYJaUPBLB+t/oZ0ymAbPvL+/UpTsZU/RjwdQUs42rMUW5BAAAwGMClvhyOWTeBDwCwbE1wNI0xc14BgQIAAAAAAIC9wcfro//2EwLMva8DwMGw/Z4GSs+nABAfoIPBRvt9DPSe0IoBYH4FAACAVwOf7ecEsJoHqD6oGxLA/xTMACCrQeMj+AAIALQY9P5B5z6lvD099Gy/xSA8wNx1eVQB6gwMftLcpHoNBpH1WDa/KW/YvpSB1IK4kACN7YsYCC5HNAAwN9B4+0e6AmwNlNofDsDqW1AeAL1pgd48QHxVujFArOmxxrYA9gBRDJT2ZXAB4N9AaW+M3n8NDWqgtzmJLwCfBnobxPT+j1g4Bu0devwCeDDQ3iWp955xsQy0d+o02LQvCoPswXvZMSsEg+rxt+xc6QJAlcHPCXoHkJVw3rtrgBaJKL3HANiAiXjYeQAyBQAAACAAAEAAAIAAAAABAAACwDj5AhT1O/OP126QAAAAAElFTkSuQmCC';
const CAVEMAN =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAC6ElEQVR42u3dvU3EQBCGYedESIgAiZSEGmiAgAqogAIohZAaaISUmJDINWDJEjrk053tndn5e08Tr3a/h/Vhe+wb7m+vKMMaiAAAACgAAKAAAIACAAAqEMDD3TU1FwAAAAAAAAB4Avj5/kyT79m1OAKY5rqsuLmvXIsLgKPTDcqwdS32AGdnHMhgx1oAqA2wcsYhDPatBQAAALAC2DRj5wa71xJpB2SqkIcgAABIB1DTIOSJGAAAZATgOwAAAADgTJgzYa4FAQAAANwR45YkAHRFlOuKoC/I5vkAOuNa0tcFoDEUAAAAAAAAAJSfkiR9AGoDVDbw8qA2APZPypM+ALUBqhk4fVkH6QNQG6CCgev3BX29v0yVOP15gd4Bshr8rS4AQD6Dw6XFAEjDsFyUU4CU6WsbKAIkPgTFAGAH2ANk/Q6IBBBX4vRy4gGEwFi/hNgATkhaJpwNoBuG1CQzA4hjaEzMHYDg2m4uLzYJKY3cx8DRDpjSWZaUqPjI2Q5By4DGcRRJSmnkVABHM5o/jUnpjZwZYPz/EQQQHJkdwA4QAjj6DXl4pN6dlN7I+XeA1H8seiMDAAAAIe4JtyelcRbmJH1HALHOhHMCKF2x0Rg5OYD/ct0bSvoAANCxPl4fATAwmHJfVrj0QwIcjb4bQ3WAs+lrG4T5QeeUAJF+URsA+580t0pfySDeb8on2wHxAAw3QZT01QFEDA573FYCyLbFqebjFOBEn+Gm9EV6FGMDKLWtb43evA3dEmCNwe7G2025b2XokIw9QGPn89vzk17vdB4AqUf4prjXlLeHgV0AtDxHvzL3Ron+6fcGmA2U/uqldkPP9A0AOqe/zyAtgEn6zg0Gt+nbAnQzGCqk79lg8Jm+hx3QxwCA7ADtJ7qG6Xcw8A7Q/zwgFYDU+wUM09c2iAHQ4VoQAGZXQwEo97ZcAGoA8MpodgCHIAAAAAAAAMoC5DCofjEOgNIGpW/IAFDdoPRN+SIAvwFH9uy4LIj2AAAAAElFTkSuQmCC';

const ponytail = { name: 'ponytail', label: 'Ponytail', initials: 'PT', avatarUrl: PONYTAIL };
const caveman = { name: 'caveman', label: 'Caveman', initials: 'CM', avatarUrl: CAVEMAN };
const architect = { name: 'architect', label: 'Ada Lovelace', initials: 'AL' };
const brokenProfile = { name: 'ops', label: 'Grace Hopper', initials: 'GH', avatarUrl: '/__missing-avatar__.png' };
const reviewer = { name: 'reviewer', label: 'Code Reviewer', initials: 'CR' };

/** Minutes ago, read when the story renders, so the row's age label stays stable across renders. */
const minutesAgo = (minutes: number): number => Date.now() - minutes * 60_000 - 1_000;

const workspaces: WebTemplateRailWorkspace[] = [
  {
    id: 'home',
    kind: 'session',
    name: 'Home',
    root: '/server/session-workspace',
    available: true,
    legacy: false,
    sessions: [
      railSession({
        id: 'weekend',
        name: 'Plan a quiet weekend',
        ordinal: 1,
        status: 'three options are ready for you',
        lastActivityAt: minutesAgo(120),
      }),
    ],
  },
  {
    id: 'po-studio',
    name: 'po-studio',
    root: '/workspace/po',
    available: true,
    legacy: false,
    sessions: [
      railSession({
        id: 'git',
        name: 'git',
        ordinal: 2,
        status: 'running · 12m',
        git: { branch: 'main', dirty: false },
        profile: ponytail,
        lastActivityAt: Date.now(),
      }),
      railSession({
        id: 'ui',
        name: 'ui',
        ordinal: 3,
        active: true,
        status: 'ready when you are',
        git: { branch: 'main', dirty: true },
        profile: ponytail,
        lastActivityAt: minutesAgo(3),
      }),
      railSession({
        id: 'review',
        name: 'Review the release notes',
        ordinal: 4,
        status: 'would like your eye on two things',
        waitingCount: 2,
        profile: caveman,
        lastActivityAt: minutesAgo(8),
      }),
      railSession({
        id: 'release',
        name: 'Release hardening',
        ordinal: 5,
        coordinator: true,
        status: 'two sessions on it',
        git: { branch: 'release/0.9', dirty: false },
        lastActivityAt: minutesAgo(20),
      }),
      railSession({
        id: 'audit',
        name: 'Token audit',
        ordinal: 6,
        nested: true,
        provenance: 'worktree',
        status: 'running · 4m',
        profile: caveman,
      }),
      railSession({
        id: 'nightly',
        name: 'nightly',
        ordinal: 7,
        nested: true,
        provenance: 'workflow-session',
        status: 'workflow failed · test',
        profile: ponytail,
      }),
    ],
  },
];

const onMain = { branch: 'main', dirty: true };

/** One persona, five cards on one checkout: no team row, no name prefix, the branch once on the header. */
const singlePersona: WebTemplateRailWorkspace[] = [
  {
    id: 'po-studio',
    name: 'po-studio',
    root: '/workspace/po',
    available: true,
    legacy: false,
    git: onMain,
    sessions: [
      railSession({
        id: 'turn',
        name: 'Fix the rail',
        active: true,
        running: true,
        status: 'running · 12m',
        clock: { label: 'running', since: minutesAgo(12) },
        git: onMain,
        profile: ponytail,
        lastActivityAt: Date.now(),
      }),
      railSession({
        id: 'background',
        name: 'Watch the build',
        running: true,
        status: 'running',
        git: onMain,
        profile: ponytail,
        lastActivityAt: minutesAgo(6),
      }),
      railSession({
        id: 'done',
        name: 'Tidy locales',
        running: false,
        status: 'done',
        git: onMain,
        profile: ponytail,
        lastActivityAt: minutesAgo(25),
      }),
      railSession({
        id: 'ready',
        name: 'Draft release notes',
        running: false,
        status: 'ready when you are',
        git: onMain,
        profile: ponytail,
        lastActivityAt: minutesAgo(40),
      }),
      railSession({
        id: 'approvals',
        name: 'Ship the fix',
        running: false,
        status: 'waiting for approval · 2',
        waitingCount: 2,
        git: onMain,
        profile: ponytail,
        lastActivityAt: minutesAgo(3),
      }),
    ],
  },
];

/** Two registered workspaces with nothing in them, folded under the busy one. */
const withoutSessions: WebTemplateRailWorkspace[] = [
  ...singlePersona,
  ...['spikes', 'website'].map((name) => ({
    id: name,
    name,
    root: `/workspace/${name}`,
    available: true,
    legacy: false,
    sessions: [],
  })),
];

function RailStory({
  scheme = 'dark',
  empty = false,
  compact = false,
  steps,
  shown: given,
  otherOpen = false,
  pinnedIds,
  homeAttentionCount,
  homeActive,
}: {
  scheme?: 'light' | 'dark';
  empty?: boolean;
  compact?: boolean;
  /** Workflow steps that run as sessions, with these workflow rows unfolded. */
  steps?: readonly string[];
  /** Workspaces in place of the mixed-persona fixture. */
  shown?: WebTemplateRailWorkspace[];
  /** Whether the workspaces-without-sessions fold starts open. */
  otherOpen?: boolean;
  /** Top-level regular and coordinator session IDs pinned to the top shortcut section. */
  pinnedIds?: readonly string[];
  /** Actionable approvals and feedback waiting on Home. */
  homeAttentionCount?: number;
  /** Whether Home is the active page. */
  homeActive?: boolean;
}) {
  dashboardStateFor<readonly string[]>(WORKFLOW_STEPS_EXPANDED_KEY, []).setState(() => steps ?? []);
  dashboardStateFor<boolean>('rail/other-workspaces-open', false).setState(() => otherOpen);
  // The hub has answered, so an empty rail reads as no sessions rather than loading.
  sessionsStore.setState((state) => ({ ...state, hydrated: true }));
  const baseShown = given ?? (steps === undefined ? workspaces : workflowStepRailWorkspaces());
  const pinnedSet = new Set(pinnedIds ?? []);
  const shown =
    pinnedIds === undefined
      ? baseShown
      : baseShown.map((ws) => ({
          ...ws,
          sessions: ws.sessions.map((session) => {
            const eligible = !session.nested;
            return { ...session, pinEligible: eligible, pinned: eligible && pinnedSet.has(session.id) };
          }),
        }));
  const { rail: baseRail } = templateRailStub({ workspaces: empty ? [] : shown });
  const pinnedSessions =
    pinnedIds === undefined
      ? undefined
      : pinnedIds
          .map((id) => {
            for (const ws of shown) {
              const session = ws.sessions.find((entry) => entry.id === id && entry.pinned);
              if (session)
                return {
                  session,
                  workspaceId: ws.id,
                  ...(ws.kind === 'session' ? {} : { workspaceName: ws.name }),
                };
            }
            return undefined;
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  const baseWithHome = {
    ...baseRail,
    ...(homeAttentionCount === undefined ? {} : { homeAttentionCount }),
    ...(homeActive === undefined ? {} : { homeActive }),
  };
  const rail =
    pinnedSessions === undefined
      ? baseWithHome
      : {
          ...baseWithHome,
          pinnedSessions,
          actions: { ...baseRail.actions, setSessionPinned: async () => undefined },
        };
  return (
    <TooltipProvider>
      <nav
        aria-label="Sessions"
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className={`${compact ? 'h-160' : 'h-264'} w-80 overflow-hidden bg-po-rail font-sans text-po-text`}
      >
        <ElegantRail rail={rail} onClose={() => undefined} />
      </nav>
    </TooltipProvider>
  );
}

const meta = { title: 'Templates/ElegantRail', component: ElegantRail, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = { render: () => <RailStory /> };
export const Light = { render: () => <RailStory scheme="light" /> };
/** A staged update waits at the end of the Settings row. */
export const UpdateReady = {
  tags: ['mockup'],
  render: () => (
    <StagedUpdateReady>
      <RailStory />
    </StagedUpdateReady>
  ),
};
const backgroundStates: WebTemplateRailWorkspace[] = [
  {
    ...workspaces[1]!,
    sessions: [
      railSession({
        id: 'build',
        name: 'Build release',
        ordinal: 1,
        running: false,
        status: 'background · 4m',
        backgroundJobs: ['Build web', 'Test packages'],
      }),
      railSession({ id: 'review', name: 'Review changes', ordinal: 2, running: true, status: 'running · 2m' }),
      railSession({ id: 'notes', name: 'Draft release notes', ordinal: 3, running: false, status: 'done' }),
    ],
  },
];
export const BackgroundWork = { render: () => <RailStory shown={backgroundStates} scheme="light" compact /> };
export const BackgroundWorkDark = { render: () => <RailStory shown={backgroundStates} compact /> };
export const Empty = { render: () => <RailStory empty /> };
export const Overflow = { render: () => <RailStory compact /> };
/** One persona: a clocked run, background work with its age, done, ready, and two approvals waiting. */
export const SinglePersona = { render: () => <RailStory shown={singlePersona} /> };
/** The fold of workspaces without sessions, open. */
export const WorkspacesWithoutSessions = { render: () => <RailStory shown={withoutSessions} otherOpen /> };
export const WorkspacesWithoutSessionsClosed = { render: () => <RailStory shown={withoutSessions} /> };

/** Folded: each workflow shows only its selected step; the other running step waits behind the chevron. */
export const WorkflowStepsFolded = { render: () => <RailStory steps={[]} /> };
export const WorkflowStepsFoldedLight = { render: () => <RailStory scheme="light" steps={[]} /> };
/** Unfolded: every running step, one level under its workflow. */
export const WorkflowStepsExpanded = { render: () => <RailStory steps={['flow', 'nightly']} /> };
/** Pinned coordinator and regular sessions at the top of the rail, while canonical cards stay in their workspaces. */
export const Pinned = { render: () => <RailStory pinnedIds={['release', 'ui']} /> };
export const PinnedLight = { render: () => <RailStory scheme="light" pinnedIds={['release', 'ui']} /> };

function HomeBadgeTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  const staticWorkspace: WebTemplateRailWorkspace[] = [
    {
      id: 'po-studio',
      name: 'po-studio',
      root: '/workspace/po',
      available: true,
      legacy: false,
      sessions: [
        railSession({
          id: 'ui',
          name: 'Home attention alert',
          active: true,
          status: 'ready when you are',
          profile: ponytail,
        }),
      ],
    },
  ];
  const states = [
    { key: 'waiting-inactive', homeAttentionCount: 3, homeActive: false },
    { key: 'waiting-active', homeAttentionCount: 3, homeActive: true },
    { key: 'zero-inactive', homeAttentionCount: 0, homeActive: false },
  ] as const;
  const { rail: baseRail } = templateRailStub({ workspaces: staticWorkspace });
  const themeStyle = {
    ...storyTheme(scheme),
    ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
  };
  return (
    <TooltipProvider>
      <div style={themeStyle} className="flex flex-wrap gap-4 bg-po-bg p-4 font-sans text-po-text">
        {states.map(({ key, homeAttentionCount, homeActive }) => (
          <div key={key} className="overflow-hidden rounded-xl border border-po-border-soft">
            <nav
              aria-label="Sessions"
              style={themeStyle}
              className="h-160 w-80 overflow-hidden bg-po-rail font-sans text-po-text"
            >
              <ElegantRail rail={{ ...baseRail, homeAttentionCount, homeActive }} onClose={() => undefined} />
            </nav>
          </div>
        ))}
      </div>
    </TooltipProvider>
  );
}

/** Deterministic Home attention states: inactive with badge, active with badge, and hidden at zero. */
export const HomeBadgeLight = { render: () => <HomeBadgeTarget /> };
export const HomeBadgeDark = { render: () => <HomeBadgeTarget scheme="dark" /> };

/** Deterministic avatar states across conversations and workspace sessions: profile image, missing/failed image initials, and unprofiled name initials. */
const profileAvatarStates: WebTemplateRailWorkspace[] = [
  {
    id: 'home',
    kind: 'session',
    name: 'Home',
    root: '/server/session-workspace',
    available: true,
    legacy: false,
    sessions: [
      railSession({
        id: 'conv-image',
        name: 'Design sync',
        ordinal: 1,
        status: 'ready when you are',
        profile: ponytail,
        lastActivityAt: minutesAgo(2),
      }),
      railSession({
        id: 'conv-missing-image',
        name: 'Architecture notes',
        ordinal: 2,
        status: 'profile without image',
        profile: architect,
        lastActivityAt: minutesAgo(5),
      }),
      railSession({
        id: 'conv-failed-image',
        name: 'Incident triage',
        ordinal: 3,
        status: 'profile image failed to load',
        profile: brokenProfile,
        lastActivityAt: minutesAgo(9),
      }),
      railSession({
        id: 'conv-unprofiled',
        name: 'Plan a quiet weekend',
        ordinal: 4,
        status: 'three options are ready for you',
        lastActivityAt: minutesAgo(14),
      }),
      railSession({
        id: 'conv-po-name',
        name: 'Po',
        ordinal: 5,
        status: 'unprofiled conversation named Po',
        lastActivityAt: minutesAgo(20),
      }),
    ],
  },
  {
    id: 'po-studio',
    name: 'po-studio',
    root: '/workspace/po',
    available: true,
    legacy: false,
    sessions: [
      railSession({
        id: 'ws-image',
        name: 'ui',
        ordinal: 6,
        active: true,
        running: true,
        status: 'running · 4m',
        git: { branch: 'main', dirty: true },
        profile: caveman,
        lastActivityAt: Date.now(),
      }),
      railSession({
        id: 'ws-missing-image',
        name: 'review',
        ordinal: 7,
        status: 'waiting for review',
        git: { branch: 'main', dirty: false },
        profile: reviewer,
        lastActivityAt: minutesAgo(7),
      }),
      railSession({
        id: 'ws-unprofiled-deploy',
        name: 'deploy',
        ordinal: 8,
        status: 'ready when you are',
        git: { branch: 'release/0.9', dirty: false },
        lastActivityAt: minutesAgo(18),
      }),
      railSession({
        id: 'ws-nested-unprofiled',
        name: 'Release hardening',
        ordinal: 9,
        nested: true,
        provenance: 'worktree',
        status: 'running · 2m',
        running: true,
      }),
    ],
  },
];

export const ProfileAvatars = { render: () => <RailStory shown={profileAvatarStates} /> };
export const ProfileAvatarsLight = { render: () => <RailStory scheme="light" shown={profileAvatarStates} /> };

/** Assistant cues: Home assistant seat, a workspace coordinator with its header chip, a dormant assistant, and plain sessions. */
const assistantCues: WebTemplateRailWorkspace[] = [
  {
    id: 'home',
    kind: 'session',
    name: 'Home',
    root: '/server/session-workspace',
    available: true,
    legacy: false,
    sessions: [
      railSession({
        id: 'po-home',
        name: 'Po',
        ordinal: 1,
        assistant: true,
        coordinator: true,
        status: 'keeping an eye on three workspaces',
        lastActivityAt: minutesAgo(4),
      }),
      railSession({
        id: 'general',
        name: 'Plan a quiet weekend',
        ordinal: 2,
        status: 'three options are ready for you',
        lastActivityAt: minutesAgo(120),
      }),
    ],
  },
  {
    id: 'po-studio',
    name: 'po-studio',
    root: '/workspace/po',
    available: true,
    legacy: false,
    sessions: [
      railSession({
        id: 'lead',
        name: 'Release lead with a deliberately long title',
        ordinal: 3,
        assistant: true,
        coordinator: true,
        running: true,
        status: 'running · 6m',
        profile: architect,
        lastActivityAt: Date.now(),
      }),
      railSession({
        id: 'reviewer',
        name: 'Code reviewer',
        ordinal: 4,
        assistant: true,
        active: true,
        status: 'ready when you are',
        profile: reviewer,
        lastActivityAt: minutesAgo(2),
      }),
      railSession({
        id: 'nightly-watch',
        name: 'Nightly watcher',
        ordinal: 5,
        assistant: true,
        dormant: true,
        wakePeriodMs: 3_600_000,
        status: 'asleep, wakes hourly',
        lastActivityAt: minutesAgo(45),
      }),
      railSession({
        id: 'oneoff',
        name: 'Fix the flaky test',
        ordinal: 6,
        status: 'done',
        profile: caveman,
        lastActivityAt: minutesAgo(30),
      }),
    ],
  },
];

export const AssistantCues = { tags: ['mockup'], render: () => <RailStory shown={assistantCues} /> };
export const AssistantCuesLight = {
  tags: ['mockup'],
  render: () => <RailStory scheme="light" shown={assistantCues} />,
};

const rooms = [
  ['Launch checklist', 'Shared with Acme Cloud (12 members)', 'Priya mentioned you', '2m'],
  ['Draft release notes', 'Private to you', 'Maya updated the draft', '14m'],
  ['Review build logs', 'Shared · 3 people', 'Ari attached build.log', '1h'],
] as const;
function TeamRail({ initial, scheme }: { initial: 'all' | 'priya'; scheme: 'light' | 'dark' }) {
  const [filtered, filter] = useState(initial === 'priya');
  const [active, select] = useState(0);
  const [read, markRead] = useState(false);
  return (
    <nav
      style={storyTheme(scheme)}
      aria-label="Sessions"
      className="min-h-screen w-screen max-w-sm space-y-3 border-r border-po-border bg-po-panel p-4 font-sans text-base text-po-hi"
    >
      <h1 className="text-xl font-semibold">Po · Sessions</h1>
      <h2 className="font-semibold">Active assistants</h2>
      <p className="text-po-dim">Maya · Draft release notes</p>
      <Button
        variant="ghost"
        aria-pressed={filtered}
        onClick={() => {
          filter(!filtered);
          select(0);
        }}
      >
        {filtered ? 'Priya Shah ×' : 'Filter by Priya Shah'}
      </Button>
      {['Acme Cloud', 'Mini Studio'].map((host, h) => (
        <section key={host} className="border-t border-po-border-soft pt-3">
          <h2 className="mb-2 font-semibold">{host}</h2>
          {rooms.map(
            ([title, audience, activity, time], i) =>
              Number(i === 2) === h &&
              (!filtered || !i) && (
                <button
                  key={title}
                  aria-current={active === i}
                  className="block w-full rounded-lg p-3 text-left hover:bg-po-tint-green aria-[current=true]:bg-po-tint-green"
                  onClick={() => {
                    select(i);
                    if (!i) markRead(true);
                  }}
                >
                  <span className="flex justify-between">
                    <strong>{title}</strong>
                    <span className="text-sm text-po-dim">{time}</span>
                  </span>
                  <span className="my-1 block text-sm">{audience}</span>
                  {i === 0 && (
                    <span className="my-2 flex flex-wrap gap-2 text-sm">
                      <span className="rounded-full bg-po-panel px-2 py-1 text-po-green">3 active contributors</span>
                      <span className="rounded-full border border-po-border px-2 py-1">Assistant off</span>
                    </span>
                  )}
                  <span className="text-sm text-po-dim">{activity}</span>
                  {!i && !read && <strong className="ml-2 text-sm text-po-magenta">@2 unread</strong>}
                </button>
              ),
          )}
          {filtered && h === 1 && <p className="text-po-dim">No sessions with Priya here.</p>}
        </section>
      ))}{' '}
    </nav>
  );
}
export const SharedCloudTenancyAndAssistantOff = {
  tags: ['mockup'],
  render: () => <TeamRail initial="all" scheme="light" />,
};
export const SharedCloudTenancyAndAssistantOffDark = {
  tags: ['mockup'],
  render: () => <TeamRail initial="all" scheme="dark" />,
};
export const TeammateActivityFilter = { tags: ['mockup'], render: () => <TeamRail initial="priya" scheme="light" /> };
export const TeammateActivityFilterDark = {
  tags: ['mockup'],
  render: () => <TeamRail initial="priya" scheme="dark" />,
};
