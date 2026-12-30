import type { WebTemplateRailSession } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssText, themeCssVariables } from '@agimon-ai/po-theme';
import { AudioLinesIcon, Dot, DropdownMenuItem, TooltipProvider } from '@agimon-ai/po-web-components';
import { dashboardStateFor } from '@agimon-ai/po-web-dashboard';
import { defaultRailWorkspaces, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { AdvancedSessionCard } from './AdvancedSessionCard';

const sessions = defaultRailWorkspaces().flatMap((workspace) => workspace.sessions);
const actions = templateRailStub().rail.actions;

function Cards({
  list,
  scheme = 'light',
  readOnly = false,
  coordinator = false,
  pinMenu = false,
}: {
  list: readonly WebTemplateRailSession[];
  scheme?: 'light' | 'dark';
  readOnly?: boolean;
  coordinator?: boolean;
  pinMenu?: boolean;
}) {
  const cardActions = {
    ...actions,
    ...(coordinator ? { setSessionRole: async () => undefined } : {}),
    ...(pinMenu
      ? {
          setSessionPinned: async () => undefined,
          renderSessionMenuItems: (sessionId: string) => {
            const match = list.find((entry) => entry.id === sessionId);
            if (!match?.pinEligible) return null;
            return (
              <DropdownMenuItem data-testid={`session-pin-${sessionId}`} onSelect={() => undefined}>
                {match.pinned ? 'Unpin session' : 'Pin session'}
              </DropdownMenuItem>
            );
          },
        }
      : {}),
  };
  return (
    <TooltipProvider>
      <div
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="flex w-[300px] flex-col gap-1 bg-po-rail p-2 font-sans text-po-text"
      >
        <style>
          {themeCssText(
            builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!,
            '[data-slot="dropdown-menu-content"], [data-slot="dialog-content"]',
          )}
        </style>
        {list.map((session) => (
          <AdvancedSessionCard
            key={session.id}
            session={{ ...session, coordinatorEligible: coordinator && !session.nested }}
            actions={cardActions}
            readOnly={readOnly}
            coordinates={coordinator ? 'Po' : undefined}
            coordinatorEligible={coordinator && !session.nested}
            coordinator={coordinator && !session.coordinator ? 'Project guide' : undefined}
          />
        ))}
      </div>
    </TooltipProvider>
  );
}

const meta = {
  title: 'Templates/Advanced/Session card',
  component: AdvancedSessionCard,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** Every card branch the rail fixture carries: active, nested, pending setup, workflow states. */
export const Playground = { render: () => <Cards list={sessions} /> };

export const Dark = { render: () => <Cards list={sessions} scheme="dark" /> };

/** On a self-hosted Worker: the cards open their sessions but carry no session menu. */
export const ReadOnly = { render: () => <Cards list={sessions} readOnly /> };

const PROFILE = { name: 'ponytail', label: 'Pony Tail', initials: 'PT' };

/**
 * Waiting on the person, and restarting. The count takes the shortcut number's place
 * with or without an avatar; the avatar trails the detail lines.
 */
const STATES: readonly WebTemplateRailSession[] = [
  {
    ...sessions[0]!,
    id: 'waiting',
    name: 'needs you',
    status: 'waiting for approval · 2',
    active: false,
    awaitingInput: true,
    waitingCount: 2,
    profile: PROFILE,
  },
  {
    ...sessions[0]!,
    id: 'waiting-active',
    name: 'needs you, open',
    status: 'waiting for your input',
    active: true,
    awaitingInput: true,
    waitingCount: 1,
    profile: PROFILE,
  },
  (({ profile: _profile, ...plain }) => ({
    ...plain,
    id: 'waiting-plain',
    name: 'needs you, no avatar',
    status: 'waiting for approval · 3',
    active: false,
    awaitingInput: true,
    waitingCount: 3,
  }))(sessions[0]!),
  { ...sessions[0]!, id: 'restarting', name: 'restarting', active: false, restarting: true },
];

export const States = { render: () => <Cards list={STATES} /> };

export const StatesDark = { render: () => <Cards list={STATES} scheme="dark" /> };

/** The remove confirmation: the session leaves the rail and stays restorable for 7 days. */
export const RemoveConfirm = {
  render: () => {
    const session = sessions[0]!;
    dashboardStateFor(`rail/session/${session.id}/mode`, 'confirm').setState(() => 'confirm');
    return <Cards list={[session]} />;
  },
};

const COORDINATOR = { ...sessions[0]!, id: 'coordinator', name: 'Project guide', coordinator: true };
const CANDIDATE = { ...sessions[0]!, id: 'candidate', name: 'Release plan', coordinator: false };
export const Coordinator = { render: () => <Cards list={[COORDINATOR, CANDIDATE]} coordinator /> };
export const CoordinatorDark = { render: () => <Cards list={[COORDINATOR, CANDIDATE]} coordinator scheme="dark" /> };
export const PromoteCoordinator = {
  render: () => {
    dashboardStateFor('rail/session/candidate/mode', 'promote').setState(() => 'promote');
    return <Cards list={[CANDIDATE]} coordinator />;
  },
};
export const CoordinatorMenu = {
  render: () => {
    dashboardStateFor('rail/session/coordinator/mode', 'menu').setState(() => 'menu');
    return <Cards list={[COORDINATOR]} coordinator />;
  },
};
export const CoordinatorMenuDark = {
  render: () => {
    dashboardStateFor('rail/session/coordinator/mode', 'menu').setState(() => 'menu');
    return <Cards list={[COORDINATOR]} coordinator scheme="dark" />;
  },
};

const PINNABLE = { ...sessions[0]!, id: 'pinnable', name: 'Release plan', pinEligible: true, pinned: false };
const PINNED = { ...sessions[0]!, id: 'pinned', name: 'Release plan', pinEligible: true, pinned: true };

/** Open session menu showing the Pin session action on an unpinned regular session. */
export const PinMenu = {
  render: () => {
    dashboardStateFor('rail/session/pinnable/mode', 'menu').setState(() => 'menu');
    return <Cards list={[PINNABLE]} pinMenu />;
  },
};

/** Open session menu showing the Unpin session action on a pinned regular session. */
export const UnpinMenu = {
  render: () => {
    dashboardStateFor('rail/session/pinned/mode', 'menu').setState(() => 'menu');
    return <Cards list={[PINNED]} pinMenu />;
  },
};

export const UnpinMenuDark = {
  render: () => {
    dashboardStateFor('rail/session/pinned/mode', 'menu').setState(() => 'menu');
    return <Cards list={[PINNED]} pinMenu scheme="dark" />;
  },
};

interface StoryVoicePresence {
  mode: 'live' | 'daily';
  state: 'connecting' | 'active' | 'muted';
}

const VOICE_PRESENCE_CASES: ReadonlyArray<{
  key: string;
  caption: string;
  session: WebTemplateRailSession;
  voicePresence: StoryVoicePresence;
}> = [
  {
    key: 'idle-live-active',
    caption: 'Idle + Live active (no fake running clock)',
    session: {
      ...sessions[0]!,
      id: 'vp-idle-active',
      name: 'Research',
      status: 'ready when you are',
      active: true,
      running: false,
    },
    voicePresence: { mode: 'live', state: 'active' },
  },
  {
    key: 'idle-live-connecting',
    caption: 'Idle + Live connecting',
    session: {
      ...sessions[0]!,
      id: 'vp-idle-connecting',
      name: 'Planning',
      status: 'ready when you are',
      active: false,
      running: false,
    },
    voicePresence: { mode: 'live', state: 'connecting' },
  },
  {
    key: 'idle-live-muted',
    caption: 'Idle + Live muted',
    session: {
      ...sessions[0]!,
      id: 'vp-idle-muted',
      name: 'Docs cleanup',
      status: 'ready when you are',
      active: false,
      running: false,
    },
    voicePresence: { mode: 'live', state: 'muted' },
  },
  {
    key: 'running-live-active',
    caption: 'Running + Live active (existing running status preserved)',
    session: {
      ...sessions[0]!,
      id: 'vp-running',
      name: 'Voice bridge',
      status: 'running tests · 0:42',
      active: false,
      running: true,
    },
    voicePresence: { mode: 'live', state: 'active' },
  },
  {
    key: 'paused-daily-active',
    caption: 'Paused + Daily Work active',
    session: {
      ...sessions[0]!,
      id: 'vp-paused',
      name: 'Release notes',
      status: 'paused',
      active: false,
      running: false,
    },
    voicePresence: { mode: 'daily', state: 'active' },
  },
  {
    key: 'failed-live-active',
    caption: 'Failed + Live active (failure priority preserved)',
    session: {
      ...sessions[0]!,
      id: 'vp-failed',
      name: 'CI triage',
      status: 'failed · exit code 1',
      active: false,
      running: false,
    },
    voicePresence: { mode: 'live', state: 'active' },
  },
  {
    key: 'approval-live-active',
    caption: 'Pending approval + Live active (approval priority preserved)',
    session: {
      ...sessions[0]!,
      id: 'vp-approval',
      name: 'Deploy check',
      status: 'waiting for approval · 2',
      active: false,
      running: false,
      awaitingInput: true,
      waitingCount: 2,
      profile: PROFILE,
    },
    voicePresence: { mode: 'live', state: 'active' },
  },
];

function VoicePresenceBadge({ presence }: { presence: StoryVoicePresence }) {
  const modeLabel = presence.mode === 'live' ? 'Live' : 'Daily';
  const dotTone = presence.state === 'connecting' ? 'yellow' : presence.state === 'muted' ? 'muted' : 'green';
  const textTone =
    presence.state === 'connecting' ? 'text-po-yellow' : presence.state === 'muted' ? 'text-po-dim' : 'text-po-green';
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border border-po-border-soft bg-po-bg px-2 py-0.5 text-2xs font-medium ${textTone}`}
    >
      <Dot tone={dotTone} pulse={presence.state !== 'muted'} />
      <AudioLinesIcon aria-hidden className="size-3 shrink-0" />
      <span>
        {modeLabel} · {presence.state}
      </span>
    </span>
  );
}

function VoicePresenceRail({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <TooltipProvider>
      <div
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        data-theme={scheme === 'dark' ? 'po-nord-dark' : 'po-one-light'}
        className="flex w-[320px] max-w-full flex-col gap-3 bg-po-rail p-3 font-sans text-po-text"
      >
        {VOICE_PRESENCE_CASES.map(({ key, caption, session, voicePresence }) => (
          <div key={key} className="flex flex-col gap-1">
            <span className="text-2xs text-po-dim">{caption}</span>
            <div className="flex flex-col gap-1.5 rounded-md border border-po-border-soft bg-po-panel/40 p-1">
              <AdvancedSessionCard session={session} actions={actions} />
              <div className="flex items-center justify-end px-2 pb-1">
                <VoicePresenceBadge presence={voicePresence} />
              </div>
            </div>
          </div>
        ))}
      </div>
    </TooltipProvider>
  );
}

/** Target: independent optional voicePresence alongside truthful rail status without faking running state. */
export const VoicePresenceStates = { render: () => <VoicePresenceRail /> };
export const VoicePresenceStatesDark = { render: () => <VoicePresenceRail scheme="dark" /> };
